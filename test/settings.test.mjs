// 安装向导、配置入库（重启后仍生效）、个人中心接口、数据库备份到 Telegram。
// 和别的用例不同：这里用临时文件数据库，才能验证“配置写进库、换进程还在”和备份恢复。
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import worker from '../src/index.js';
import { openSqliteD1 } from '../src/db/driver.js';
import { __resetSchemaCache, initSchema } from '../src/db/schema.js';
import { applySettings, isInstalled } from '../src/settings.js';
import { hasSqliteMagic, maybeAutoBackup } from '../src/backup.js';
import { installRelay, RELAY_BASE } from './helpers/relay-stub.mjs';
import { installTelegram } from './helpers/telegram-stub.mjs';
import { createAssert } from './helpers/assert.mjs';

const t = createAssert();
const tg = installTelegram();

const KEY = 'relay-key-0123456789';
const PASSWORD = 'secret123';
const CSRF = { 'X-File-Go-Csrf': '1' };

const root = mkdtempSync(join(tmpdir(), 'fg-settings-'));
const dbFile = join(root, 'db.sqlite');

let open = null;

// 每次“重启”都重新打开同一个库文件，用来验证配置确实来自数据库而不是进程内存
async function boot(extra = {}) {
  if (open) {
    try { open.db.close(); } catch { /* 忽略 */ }
  }
  __resetSchemaCache();
  open = openSqliteD1(dbFile);
  const env = Object.assign(
    {
      DB: open.DB,
      DB_PATH: dbFile,
      RELAY_URL: '',
      RELAY_KEY: '',
      BOT_TOKEN: 'tok',
      CHAT_ID: '-100',
    },
    extra,
  );
  installRelay(env);
  await initSchema(env);
  await applySettings(env);
  return env;
}

function call(env, path, opts = {}) {
  const headers = Object.assign({}, opts.headers);
  if (opts.cookie) headers.Cookie = opts.cookie;
  let body;
  if (opts.body !== undefined) {
    headers['Content-Type'] = 'application/json';
    body = JSON.stringify(opts.body);
  }
  return worker.fetch(
    new Request('http://local' + path, { method: opts.method || 'GET', headers, body }),
    env,
  );
}

const post = (env, path, body, opts = {}) =>
  call(env, path, { ...opts, method: 'POST', body });

function cookieOf(res) {
  return (res.headers.get('set-cookie') || '').split(';')[0];
}

const sha256 = (buf) => createHash('sha256').update(buf).digest('hex');

// ---- 未安装：只能看安装页 ----
let env = await boot();

{
  const list = await call(env, '/api/list');
  const listJson = await list.json();
  t.eq(list.status, 403, '未安装时接口 403');
  t.eq(listJson.setup, '/setup', '403 指引去安装页');

  const home = await call(env, '/');
  t.eq(home.status, 302, '未安装访问首页跳转');
  t.eq(home.headers.get('Location'), '/setup', '跳转到安装页');

  const page = await call(env, '/setup');
  const html = await page.text();
  t.eq(page.status, 200, '安装页可见');
  t.ok(html.includes('完成安装'), '安装页有完成按钮');
  t.ok(html.includes('relayKey'), '安装页有中继密钥输入');

  t.eq((await post(env, '/api/setup/test', { relayUrl: 'ftp://x', relayKey: KEY })).status, 400, '非法中继地址拒绝');
  t.eq((await post(env, '/api/setup/test', { relayUrl: RELAY_BASE, relayKey: 'short' })).status, 400, '密钥太短拒绝');

  // 中继的 RELAY_KEY 还没配（未安装），真实 ping 会 401 → 提示密钥不一致
  const ping = await post(env, '/api/setup/test', { relayUrl: RELAY_BASE, relayKey: KEY });
  const pingJson = await ping.json();
  t.eq(ping.status, 400, '中继密钥不匹配时测试连接失败');
  t.ok(String(pingJson.error).includes('密钥'), '给出密钥不一致的提示');

  const evil = await post(env, '/api/setup', { relayUrl: RELAY_BASE, relayKey: KEY, password: PASSWORD }, {
    headers: { Origin: 'http://evil.example' },
  });
  t.eq(evil.status, 403, '跨站来源拒绝安装');

  const shortPw = await post(env, '/api/setup', { relayUrl: RELAY_BASE, relayKey: KEY, password: '123' });
  const shortJson = await shortPw.json();
  t.eq(shortPw.status, 400, '弱口令拒绝安装');
  t.ok(shortJson.errors[0].includes('密码'), '提示密码太短');

  const setupPage = await call(env, '/setup');
  t.eq(setupPage.status, 200, '安装前可打开发装页');
  const setupHtml = await setupPage.text();
  t.ok(setupHtml.includes('id="botToken"'), '安装页有可选的 Bot Token 字段');
  t.ok(setupHtml.includes('id="botOwnerId"'), '安装页有 Bot 所有者字段');

  const noOwner = await post(env, '/api/setup', {
    relayUrl: RELAY_BASE,
    relayKey: KEY,
    password: PASSWORD,
    botToken: '123456789:AAEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEE',
  });
  const noOwnerJson = await noOwner.json();
  t.eq(noOwner.status, 400, '配置 Bot 但缺所有者时拒绝安装');
  t.ok(String(noOwnerJson.errors[0]).includes('所有者'), '提示填写 Bot 所有者');

  const done = await post(env, '/api/setup', {
    relayUrl: RELAY_BASE + '/',
    relayKey: KEY,
    password: PASSWORD,
    siteName: 'MyCloud',
    publicRead: true,
    botToken: '123456789:AAEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEE',
    botOwnerId: '12345',
    chatId: '-1001234567890',
    publicUrl: 'https://nas.example.com/',
  });
  var setupCookie = cookieOf(done);
  const doneJson = await done.json();
  t.eq(done.status, 200, '安装成功');
  t.ok(setupCookie.startsWith('fg_session='), '安装后直接给会话');
  t.ok(await isInstalled(env), 'meta.installed 已写');
  t.ok(doneJson.webhook && doneJson.webhook.ok, '安装时自动注册 Webhook');
  t.eq(tg.state.webhook.url, 'https://nas.example.com/webhook', 'Webhook 指向本站公网地址');

  const rows = await env.DB.prepare('SELECT key, value FROM settings').all();
  const map = Object.fromEntries(rows.results.map((r) => [r.key, r.value]));
  t.eq(map.RELAY_URL, RELAY_BASE, '中继地址入库（去掉结尾斜杠）');
  t.eq(map.RELAY_KEY, KEY, '中继密钥入库');
  t.eq(map.PUBLIC_READ, '1', '公开只读入库');
  t.eq(map.SITE_NAME, 'MyCloud', '站点名入库');
  t.eq(map.BOT_OWNER_ID, '12345', 'Bot 所有者入库');
  t.ok(String(map.PASSWORD_HASH).startsWith('pbkdf2-sha256$'), '口令只存哈希');
  t.ok(String(map.SESSION_SECRET).length >= 32, '会话密钥入库');

  const again = await post(env, '/api/setup', { relayUrl: RELAY_BASE, relayKey: KEY, password: PASSWORD });
  t.eq(again.status, 401, '装好后安装接口关闭（需要登录）');

  const setupAfter = await call(env, '/setup', { cookie: setupCookie });
  t.eq(setupAfter.status, 302, '装好后 /setup 跳走');
  t.eq(setupAfter.headers.get('Location'), '/', '有会话回首页');

  t.eq((await call(env, '/api/list')).status, 200, '公开只读生效后接口可匿名访问');
  t.eq((await call(env, '/')).status, 200, '首页可访问');
}

// ---- 重启：配置从数据库恢复 ----
env = await boot();
{
  t.eq(env.RELAY_URL, RELAY_BASE, '重启后中继地址来自数据库');
  t.eq(env.SITE_NAME, 'MyCloud', '重启后站点名来自数据库');
  t.ok(env.PASSWORD_HASH, '重启后口令哈希来自数据库');

  const login = await post(env, '/api/login', { password: PASSWORD });
  var cookie = cookieOf(login);
  t.eq(login.status, 200, '重启后用原密码登录');
  t.ok(cookie.startsWith('fg_session='), '登录拿到 Cookie');

  const info = await call(env, '/api/account', { cookie });
  const infoJson = await info.json();
  t.eq(info.status, 200, '个人中心接口可读');
  t.eq(infoJson.config.siteName, 'MyCloud', '站点名回显');
  t.eq(infoJson.config.relayKeyMasked, '••••••••' + KEY.slice(-4), '中继密钥脱敏');
  t.ok(!JSON.stringify(infoJson.config).includes(KEY), '接口里不出现完整密钥');
  t.eq(infoJson.stats.files, 0, '初始没有文件');

  const page = await call(env, '/account', { cookie });
  const html = await page.text();
  t.eq(page.status, 200, '个人中心页面可访问');
  t.ok(html.includes('个人中心'), '页面标题');
  t.ok(html.includes('MyCloud'), '页面显示站点名');

  const anonAccount = await call(env, '/account');
  t.eq(anonAccount.status, 302, '未登录访问个人中心跳转');
  t.ok(String(anonAccount.headers.get('Location')).startsWith('/login'), '跳转到登录页');
}

// ---- 写接口：会话 + CSRF ----
{
  t.eq((await post(env, '/api/account/settings', { siteName: 'x' }, { cookie })).status, 403, '缺少 CSRF 头拒绝');
  t.eq(
    (await post(env, '/api/account/settings', { siteName: 'x' }, {
      cookie,
      headers: { ...CSRF, Origin: 'http://evil.example' },
    })).status,
    403,
    '跨站来源拒绝',
  );
  t.eq((await post(env, '/api/account/settings', { siteName: 'x' })).status, 401, '未登录拒绝');

  const saved = await post(env, '/api/account/settings', {
    siteName: '<New>',
    backupAuto: true,
    backupKeep: 2,
    backupIntervalHours: 6,
  }, { cookie, headers: CSRF });
  t.eq(saved.status, 200, '保存站点设置');
  const after = await (await call(env, '/api/account', { cookie })).json();
  t.eq(after.config.siteName, '<New>', '站点名已更新');
  t.eq(after.config.backupAuto, true, '自动备份开关已更新');
  t.eq(after.config.backupKeep, 2, '保留份数已更新');
  t.eq(after.config.backupIntervalHours, 6, '备份间隔已更新');

  t.eq((await post(env, '/api/account/settings', { backupKeep: 0 }, { cookie, headers: CSRF })).status, 400, '非法保留份数拒绝');

  const html = await (await call(env, '/', { cookie })).text();
  t.ok(html.includes('&lt;New&gt;') || html.includes('<New>'), '首页用新站点名');

  const off = await post(env, '/api/account/settings', { publicRead: false }, { cookie, headers: CSRF });
  t.eq(off.status, 200, '关闭公开只读');
  t.eq((await call(env, '/api/list')).status, 401, '关闭后匿名接口 401');
}

// ---- 修改密码 ----
{
  const wrong = await post(env, '/api/account/password', { current: 'bad', next: 'newpass456' }, { cookie, headers: CSRF });
  t.eq(wrong.status, 400, '当前密码不对拒绝');

  const shortPw = await post(env, '/api/account/password', { current: PASSWORD, next: '123' }, { cookie, headers: CSRF });
  t.eq(shortPw.status, 400, '新密码太短拒绝');

  const changed = await post(env, '/api/account/password', { current: PASSWORD, next: 'newpass456' }, { cookie, headers: CSRF });
  const newCookie = cookieOf(changed);
  t.eq(changed.status, 200, '改密码成功');
  t.ok(newCookie.startsWith('fg_session='), '改密码换发会话');
  t.eq((await call(env, '/api/account', { cookie })).status, 401, '旧会话失效');
  t.eq((await call(env, '/api/account', { cookie: newCookie })).status, 200, '新会话可用');

  t.eq((await post(env, '/api/login', { password: PASSWORD })).status, 401, '旧密码不能登录');
  t.eq((await post(env, '/api/login', { password: 'newpass456' })).status, 200, '新密码可登录');
  cookie = newCookie;
}

// ---- 中继设置 ----
{
  const bad = await post(env, '/api/account/relay', { relayUrl: 'not-a-url' }, { cookie, headers: CSRF });
  t.eq(bad.status, 400, '非法中继地址拒绝');

  const wrongKey = await post(env, '/api/account/relay', { relayUrl: RELAY_BASE, relayKey: 'wrong-key-0000000000' }, { cookie, headers: CSRF });
  t.eq(wrongKey.status, 400, '密钥不对拒绝保存');

  // 留空密钥=沿用已保存的密钥
  const ok = await post(env, '/api/account/relay', { relayUrl: RELAY_BASE }, { cookie, headers: CSRF });
  t.eq(ok.status, 200, '中继地址保存成功');
  const cfg = await (await call(env, '/api/account', { cookie })).json();
  t.eq(cfg.config.relayUrl, RELAY_BASE, '中继地址已保存');
}

// ---- 个人中心：Telegram 机器人 ----
{
  const bad = await post(env, '/api/account/telegram', { botToken: 'abc' }, { cookie, headers: CSRF });
  t.eq(bad.status, 400, '格式错误的 Bot Token 拒绝');
  t.ok((await bad.json()).errors.some((e) => e.includes('Token')), '提示 Token 格式');

  const badChat = await post(env, '/api/account/telegram', { chatId: 'not a chat' }, { cookie, headers: CSRF });
  t.eq(badChat.status, 400, '非法频道 ID 拒绝');

  const TOKEN = '987654321:BBBBBBBBBBBBBBBBBBBBBBBBBBBBBB';
  const saved = await post(env, '/api/account/telegram', {
    botToken: TOKEN,
    botOwnerId: '555666777',
    botMaxFileSizeMb: '10',
    chatId: '-1009876543210',
    publicUrl: 'https://cloud.example.com/',
    allowedUsers: '111, 222 333',
  }, { cookie, headers: CSRF });
  const savedJson = await saved.json();
  t.eq(saved.status, 200, '保存 Telegram 配置');
  t.eq(savedJson.config.chatId, '-1009876543210', '频道 ID 回显');
  t.eq(savedJson.config.botOwnerId, '555666777', 'Bot 所有者回显');
  t.eq(savedJson.config.botMaxFileSize, 10 * 1024 * 1024, '大小上限按 MB 转字节');
  t.eq(savedJson.config.publicUrl, 'https://cloud.example.com', '公网地址去掉结尾斜杠');
  t.ok(savedJson.config.hasBotToken, '标记已配置 Bot Token');
  t.eq(savedJson.config.botTokenMasked.slice(-4), TOKEN.slice(-4), 'Token 只回显后四位');
  t.ok(savedJson.config.allowedUsers.includes('111'), '允许名单回显');
  t.eq(savedJson.config.webhookUrl, 'https://cloud.example.com/webhook', '算出直连 Webhook 地址');

  const rows = await env.DB.prepare('SELECT key, value FROM settings').all();
  const map2 = Object.fromEntries(rows.results.map((r) => [r.key, r.value]));
  t.eq(map2.BOT_TOKEN, TOKEN, 'Token 入库');
  t.eq(map2.CHAT_ID, '-1009876543210', '频道 ID 入库');
  t.eq(map2.BOT_OWNER_ID, '555666777', 'Bot 所有者入库');
  t.eq(map2.BOT_MAX_FILE_SIZE, String(10 * 1024 * 1024), '大小上限以字节入库');
  t.eq(env.BOT_TOKEN, TOKEN, '内存 env 同步，无需重启');

  const badOwner = await post(env, '/api/account/telegram', { botOwnerId: 'abc' }, { cookie, headers: CSRF });
  t.eq(badOwner.status, 400, '非数字 Bot 所有者拒绝');
  const tooBig = await post(env, '/api/account/telegram', { botMaxFileSizeMb: '25' }, { cookie, headers: CSRF });
  t.eq(tooBig.status, 400, '超过 20 MB 的上限拒绝');
  const badMb = await post(env, '/api/account/telegram', { botMaxFileSizeMb: 'abc' }, { cookie, headers: CSRF });
  t.eq(badMb.status, 400, '非法大小上限拒绝');

  const tested = await post(env, '/api/account/telegram/test', {}, { cookie, headers: CSRF });
  const testJson = await tested.json();
  t.eq(tested.status, 200, '测试连接成功');
  t.eq(testJson.bot.username, 'filego_test_bot', '返回 Bot 用户名');
  t.eq(testJson.chat.id, '-1009876543210', '读到频道信息');

  tg.state.chatMissing = true;
  const missing = await post(env, '/api/account/telegram/test', {}, { cookie, headers: CSRF });
  const missingJson = await missing.json();
  t.eq(missing.status, 400, 'Bot 不在频道里时测试失败');
  t.ok(String(missingJson.error).includes('频道'), '提示把 Bot 加入频道');
  tg.state.chatMissing = false;

  const reg = await post(env, '/api/account/telegram/webhook', { action: 'register' }, { cookie, headers: CSRF });
  const regJson = await reg.json();
  t.eq(reg.status, 200, '注册 Webhook 成功');
  t.eq(tg.state.webhook.url, 'https://cloud.example.com/webhook', '直连模式直接指向公网地址');
  t.eq(regJson.mode, 'direct', '标记直连模式');

  // 页面刚填、还没点“保存”就点注册：字段也要落库，否则 Telegram 推新 secret 会被 403
  const regTyped = await post(env, '/api/account/telegram/webhook', {
    action: 'register',
    publicUrl: 'https://typed.example.com',
    secret: 'typed-secret-9',
  }, { cookie, headers: CSRF });
  const regTypedJson = await regTyped.json();
  t.eq(regTyped.status, 200, '未保存的字段也能直接注册');
  t.eq(regTypedJson.url, 'https://typed.example.com/webhook', '用刚填的公网地址');
  t.eq(regTypedJson.hasSecret, true, '带本次填的 secret');
  const secretRow = await env.DB.prepare("SELECT value FROM settings WHERE key = 'WEBHOOK_SECRET'").first();
  t.eq(secretRow.value, 'typed-secret-9', 'secret 已落库');
  const accountHtml = await (await call(env, '/account', { cookie })).text();
  t.ok(accountHtml.includes('Telegram 机器人') && accountHtml.includes('btnTgTest'), '个人中心有机器人卡片');

  const status = await post(env, '/api/account/telegram/webhook', { action: 'status' }, { cookie, headers: CSRF });
  t.eq(status.status, 200, '查询 Webhook 状态');

  const del = await post(env, '/api/account/telegram/webhook', { action: 'delete' }, { cookie, headers: CSRF });
  t.eq(del.status, 200, '解除 Webhook');
  t.eq(tg.state.webhook.url, '', 'Webhook 已清空');

  const httpUrl = await post(env, '/api/account/telegram', { publicUrl: 'http://cloud.example.com' }, { cookie, headers: CSRF });
  t.eq(httpUrl.status, 200, 'http 公网地址也允许保存');
  const regHttp = await post(env, '/api/account/telegram/webhook', { action: 'register' }, { cookie, headers: CSRF });
  t.eq(regHttp.status, 400, 'http 地址不能注册 Webhook');
  t.ok(String((await regHttp.json()).error).includes('https'), '提示必须是 https');

  const cleared = await post(env, '/api/account/telegram', { clearBotToken: true }, { cookie, headers: CSRF });
  t.eq(cleared.status, 200, '可以清空 Bot Token');
  t.eq((await cleared.json()).config.hasBotToken, false, '清空后标记未配置');
  t.eq(env.BOT_TOKEN || '', '', '内存 env 同步清空');

  const restored = await post(env, '/api/account/telegram', { botToken: TOKEN }, { cookie, headers: CSRF });
  t.eq(restored.status, 200, '可以重新填回 Token');
  t.eq((await restored.json()).config.hasBotToken, true, '重新配置后可用');
  t.eq(env.BOT_TOKEN, TOKEN, '内存 env 恢复');
}

// ---- 备份到 Telegram ----
{
  const created = await post(env, '/api/backup', undefined, { cookie, headers: CSRF });
  const createdJson = await created.json();
  t.eq(created.status, 200, '手动备份成功');
  const item = createdJson.backup;
  t.ok(/^file-go-backup-.*\.sqlite\.gz$/.test(item.name), '备份文件名带时间戳');
  t.ok(item.size > 0 && statSync(join(root, 'backups')).isDirectory(), '备份快照已生成');
  t.ok(/^[0-9a-f]{64}$/.test(item.sha256), '备份记录有 sha256');
  t.ok(item.fileId, '备份已上传成 Telegram 文档');

  const upBytes = tg.state.files.get(item.fileId);
  t.ok(upBytes && upBytes.length === item.size, '上传内容长度与记录一致');
  t.eq(Buffer.from(upBytes.slice(0, 2)).toString('hex'), '1f8b', '上传的是 gzip');

  const listed = await (await call(env, '/api/backup', { cookie })).json();
  t.eq(listed.backups.length, 1, '备份列表有一条');

  const download = await call(env, '/api/backup/' + item.id + '/download', { cookie });
  const bytes = new Uint8Array(await download.arrayBuffer());
  t.eq(download.status, 200, '下载备份');
  t.eq(download.headers.get('Content-Type'), 'application/gzip', '下载类型是 gzip');
  t.eq(bytes.length, item.size, '下载长度一致');
  t.eq(sha256(bytes), item.sha256, '下载内容与记录哈希一致');

  const restore = await post(env, '/api/backup/' + item.id + '/restore', undefined, { cookie, headers: CSRF });
  const restoreJson = await restore.json();
  t.eq(restore.status, 200, '恢复准备成功');
  t.eq(restoreJson.restartRequired, true, '提示需要重启');
  const staged = dbFile + '.restore';
  t.ok(existsSync(staged), '解压后的数据库已暂存');
  t.ok(hasSqliteMagic(staged), '暂存文件是合法 SQLite');
  t.ok(readFileSync(staged).length > 0, '暂存文件非空');

  const removed = await call(env, '/api/backup?id=' + item.id, { method: 'DELETE', cookie, headers: CSRF });
  t.eq(removed.status, 200, '删除备份');
  const empty = await (await call(env, '/api/backup', { cookie })).json();
  t.eq(empty.backups.length, 0, '删除后列表为空');
}

// ---- 保留份数 ----
{
  for (let i = 0; i < 3; i++) {
    const res = await post(env, '/api/backup', undefined, { cookie, headers: CSRF });
    t.eq(res.status, 200, '连续备份 #' + (i + 1));
  }
  const listed = await (await call(env, '/api/backup', { cookie })).json();
  t.eq(listed.backups.length, 2, 'BACKUP_KEEP=2 只留两份');
}

// ---- 自动备份 ----
{
  t.eq(await maybeAutoBackup(env), null, '关闭自动备份时不执行');

  const rows = await env.DB.prepare('SELECT * FROM backups ORDER BY created_at DESC').all();
  t.ok(rows.results.length > 0, '自动备份前已有记录');
  env.BACKUP_AUTO = '1';
  env.BACKUP_INTERVAL_HOURS = '24';
  t.eq(await maybeAutoBackup(env), null, '最近有备份时不重复备份');

  const old = Date.now() - 25 * 3600 * 1000;
  await env.DB.prepare('UPDATE backups SET created_at = ?').bind(old).run();
  const auto = await maybeAutoBackup(env);
  t.ok(auto && auto.kind === 'auto', '超过间隔后自动备份');
  env.BACKUP_AUTO = '0';
}

// ---- 重启接口（测试里不真的退出进程） ----
{
  env.FILE_GO_NO_EXIT = '1';
  const restart = await post(env, '/api/restart', undefined, { cookie, headers: CSRF });
  t.eq(restart.status, 200, '重启接口返回成功');
  t.eq((await restart.json()).restarting, false, 'FILE_GO_NO_EXIT 时不退出');
}

if (open) {
  try { open.db.close(); } catch { /* 忽略 */ }
}
try { rmSync(root, { recursive: true, force: true }); } catch { /* 忽略 */ }

t.done();
