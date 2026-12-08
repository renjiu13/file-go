// Bot 入口：私聊文件只写元数据，校验所有者/日期归档/命名/去重/上限/幂等/防盗链。
import worker from '../src/index.js';
import { fakeEnv } from './helpers/fake-d1.mjs';
import * as kv from './helpers/db.mjs';
import { installTelegram } from './helpers/telegram-stub.mjs';
import { createAssert } from './helpers/assert.mjs';

const t = createAssert();
const tg = installTelegram();

async function envFor(extra = {}) {
  const { env, db } = fakeEnv({ BOT_TOKEN: 'tok', CHAT_ID: '-100', BOT_OWNER_ID: '12345', ...extra });
  await kv.initSchema(env);
  return { env, db };
}

let updateId = 100;
function post(env, update, headers = {}) {
  return worker.fetch(new Request('http://local/webhook', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Relay-Key': 'test-relay-key', ...headers },
    body: JSON.stringify(update),
  }), env);
}

function baseMsg(fields = {}) {
  return {
    message_id: fields.messageId ?? 7,
    date: fields.date ?? 1796169600, // 2026-12-02 08:00:00 Asia/Shanghai
    from: fields.from ?? { id: 12345 },
    chat: fields.chat ?? { id: 12345, type: 'private' },
    ...(fields.caption != null ? { caption: fields.caption } : {}),
    ...(fields.mediaGroupId ? { media_group_id: fields.mediaGroupId } : {}),
  };
}

function docMsg(fields = {}) {
  const fileId = fields.fileId || 'file_doc_1';
  return {
    update_id: fields.updateId ?? updateId++,
    message: {
      ...baseMsg(fields),
      document: {
        file_id: fileId,
        file_unique_id: fields.uniqueId || ('u_' + fileId),
        file_name: fields.name === undefined ? 'doc.pdf' : fields.name,
        mime_type: fields.mime || 'application/pdf',
        file_size: fields.size ?? 1234,
      },
    },
  };
}

function lastReply() {
  return tg.state.messages[tg.state.messages.length - 1] || '';
}

// ---- 文档入库：caption 优先、私聊寻址、日期归档、成功回复 ----
{
  const { env } = await envFor();
  const res = await post(env, docMsg({ caption: '报表', name: 'orig.pdf', size: 1234 }));
  const body = await res.json();
  t.eq(res.status, 200, 'webhook 200');
  t.eq(body.ok, true, 'webhook ok');
  t.eq(body.name, '报表.pdf', 'caption used as filename, type extension appended');
  t.eq(body.path, '/Telegram/2026-12-02/报表.pdf', 'stored under beijing-day Telegram path');

  const node = await kv.getNode(env, body.id);
  t.eq(node.kind, 'file', 'node is file');
  t.eq(node.status, 'ready', 'node ready');
  t.eq(node.size, 1234, 'node size');
  t.eq(node.chunkCount, 1, 'single chunk');
  t.eq(node.chunkSize, 1234, 'chunk size = size');
  t.eq(node.mime, 'application/pdf', 'mime');
  t.eq(node.source, 'bot', 'source = bot');
  t.eq(node.fileUniqueId, 'u_file_doc_1', 'file_unique_id stored');
  t.eq(node.createdAt, 1796169600000, 'message date stored as created_at');
  const dirs = await kv.resolvePath(env, 'Telegram/2026-12-02');
  t.ok(dirs && dirs.crumbs.length === 2, 'nested dirs created');
  t.eq(node.parentId, dirs.id, 'node parent is day dir');

  const parts = await kv.getParts(env, body.id);
  t.eq(parts.length, 1, 'one part');
  t.eq(parts[0].fileId, 'file_doc_1', 'part file id');
  t.eq(parts[0].messageId, 7, 'part message id from private chat');
  t.eq(parts[0].chatId, '12345', 'part chat id is private chat');
  t.eq(parts[0].sha256, null, 'part sha null');

  const reply = lastReply();
  t.ok(reply.includes('✅ 已入库'), 'reply has success header');
  t.ok(reply.includes('📁 路径：/Telegram/2026-12-02/报表.pdf'), 'reply has full path');
  t.ok(reply.includes('📦 1.2 KB'), 'reply has human size');
  t.ok(reply.includes('🆔 ' + body.id), 'reply has id');
  t.ok(!reply.includes('http') && !reply.includes('/file/'), 'reply has no public link');
  t.eq(tg.state.lastChatId, '12345', 'bot replies to sender chat');
}

// ---- caption 不像文件名时退回原文件名 ----
{
  const { env } = await envFor();
  const body = await (await post(env, docMsg({ caption: '看这个 视频', name: 'real.mov', mime: 'video/quicktime' }))).json();
  t.eq(body.name, 'real.mov', 'caption with spaces is not a filename');
}

// ---- 自动命名：photo 取最大档，video_note 兜底 ----
{
  const { env } = await envFor();
  const p = await (await post(env, {
    update_id: updateId++,
    message: {
      ...baseMsg(),
      photo: [
        { file_id: 'small', file_unique_id: 'us', file_size: 100 },
        { file_id: 'big', file_unique_id: 'uf1', file_size: 300 },
      ],
    },
  })).json();
  t.eq(p.name, 'photo_080000.jpg', 'photo auto name uses beijing clock');
  const pn = await kv.getNode(env, p.id);
  t.eq(pn.mime, 'image/jpeg', 'photo mime');
  t.eq(pn.size, 300, 'photo largest size');
  t.eq((await kv.getParts(env, p.id))[0].fileId, 'big', 'photo uses largest variant');

  const v = await (await post(env, {
    update_id: updateId++,
    message: {
      ...baseMsg({ messageId: 8 }),
      video_note: { file_id: 'vn', file_unique_id: 'uvn', file_size: 900 },
    },
  })).json();
  t.eq(v.name, 'video_note_080000.mp4', 'video_note auto name');
  t.eq((await kv.getNode(env, v.id)).mime, 'video/mp4', 'video_note mime');
}

// ---- 相册不做子目录，全部进当天目录 ----
{
  const { env } = await envFor();
  const one = await (await post(env, docMsg({ fileId: 'album1', name: 'one.jpg', mediaGroupId: 'grp_ABC-123' }))).json();
  const two = await (await post(env, docMsg({ fileId: 'album2', name: 'two.jpg', mediaGroupId: 'grp_ABC-123' }))).json();
  t.eq(one.path, '/Telegram/2026-12-02/one.jpg', 'album item 1 in day dir');
  t.eq(two.path, '/Telegram/2026-12-02/two.jpg', 'album item 2 in day dir');
  t.eq((await kv.getNode(env, one.id)).parentId, (await kv.getNode(env, two.id)).parentId, 'album items share day dir');
}

// ---- 所有者鉴权：owner 优先；旧白名单仅在未设置 owner 时回退；都为空则拒绝 ----
{
  const { env } = await envFor();
  const blocked = await (await post(env, docMsg({ from: { id: 3003 } }))).json();
  t.eq(blocked.ignored, 'sender not allowed', 'non-owner ignored');
  t.eq(lastReply(), '未授权', 'non-owner gets unauthorized reply');
  t.eq((await env.DB.prepare('SELECT COUNT(*) AS n FROM nodes').first()).n, 0, 'denied sender writes no nodes');

  const legacyEnv = await envFor({ BOT_OWNER_ID: undefined, TELEGRAM_ALLOWED_USERS: '1001, 2002' });
  const allowed = await (await post(legacyEnv.env, docMsg({ from: { id: 2002 } }))).json();
  t.ok(allowed.id, 'legacy allowlist accepted when owner unset');
  const legacyBlocked = await (await post(legacyEnv.env, docMsg({ from: { id: 3003 } }))).json();
  t.eq(legacyBlocked.ignored, 'sender not allowed', 'legacy allowlist denies others');
  t.eq(lastReply(), '未授权', 'legacy denied reply');

  const emptyEnv = await envFor({ BOT_OWNER_ID: undefined });
  const noConfig = await (await post(emptyEnv.env, docMsg({ from: { id: 12345 } }))).json();
  t.eq(noConfig.ignored, 'sender not allowed', 'no owner/no allowlist denies everyone');
}

// ---- 只处理私聊新消息：频道帖、编辑消息、群聊消息忽略 ----
{
  const { env } = await envFor();
  const channelDoc = docMsg({ fileId: 'chan1' });
  const channel = await (await post(env, { update_id: updateId++, channel_post: channelDoc.message })).json();
  t.eq(channel.ignored, true, 'channel_post ignored');

  const edited = await (await post(env, { update_id: updateId++, edited_message: docMsg({ fileId: 'edit1' }).message })).json();
  t.eq(edited.ignored, true, 'edited_message ignored');

  const group = await (await post(env, docMsg({ fileId: 'grp1', chat: { id: -1001, type: 'group' } }))).json();
  t.eq(group.ignored, true, 'group chat ignored');
  t.eq((await env.DB.prepare('SELECT COUNT(*) AS n FROM nodes').first()).n, 0, 'ignored updates write nothing');
}

// ---- 无文件回复使用说明；不支持的类型单独提示 ----
{
  const { env } = await envFor();
  const text = await (await post(env, { update_id: updateId++, message: { ...baseMsg(), text: 'hi' } })).json();
  t.eq(text.help, true, 'plain text gets help');
  t.ok(lastReply().includes('把文件发给我或转发给我'), 'help intro');
  t.ok(lastReply().includes('按发送日期归档到 /Telegram/YYYY-MM-DD/'), 'help archive path');
  t.ok(lastReply().includes('重复自动跳过'), 'help dedup hint');

  const start = await (await post(env, { update_id: updateId++, message: { ...baseMsg(), text: '/start' } })).json();
  t.eq(start.help, true, '/start gets help');

  const sticker = await (await post(env, {
    update_id: updateId++,
    message: { ...baseMsg(), sticker: { file_id: 'stk', file_unique_id: 'ustk' } },
  })).json();
  t.eq(sticker.ignored, 'unsupported', 'sticker unsupported');
  t.eq(lastReply(), '不支持该类型', 'unsupported reply');
  t.eq((await env.DB.prepare('SELECT COUNT(*) AS n FROM nodes').first()).n, 0, 'help/unsupported write nothing');
}

// ---- 大小上限：默认 20 MB，可配置 ----
{
  const { env } = await envFor();
  const big = await (await post(env, docMsg({ fileId: 'bigfile', name: 'big.bin', size: 21 * 1024 * 1024 }))).json();
  t.eq(big.rejected, 'too large', 'oversize rejected');
  t.ok(lastReply().includes('20 MB') && lastReply().includes('网页端'), 'oversize guidance');
  t.eq((await env.DB.prepare("SELECT id FROM nodes WHERE name = 'big.bin'").all()).results.length, 0, 'oversize not stored');

  const smallEnv = await envFor({ BOT_MAX_FILE_SIZE: String(1024 * 1024) });
  const twoMb = await (await post(smallEnv.env, docMsg({ fileId: 'two', name: 'two.bin', size: 2 * 1024 * 1024 }))).json();
  t.eq(twoMb.rejected, 'too large', 'custom limit enforced');
  t.ok(lastReply().includes('1 MB'), 'custom limit in reply');
  const under = await (await post(smallEnv.env, docMsg({ fileId: 'under', name: 'under.bin', size: 512 * 1024 }))).json();
  t.ok(under.id, 'file under custom limit accepted');
}

// ---- 去重：file_unique_id 活跃即已存在；删除后再发视为新文件 ----
{
  const { env } = await envFor();
  const first = await (await post(env, docMsg({ fileId: 'dupfile', uniqueId: 'same-uf', name: 'report.pdf', messageId: 7 }))).json();
  const second = await (await post(env, docMsg({ fileId: 'dupfile2', uniqueId: 'same-uf', name: 'report.pdf', messageId: 8 }))).json();
  t.eq(second.duplicate, 'file', 'duplicate file recognized');
  t.eq(second.id, first.id, 'duplicate points at existing node');
  t.ok(lastReply().includes('已存在：/Telegram/2026-12-02/report.pdf'), 'duplicate reply shows path');
  t.eq((await env.DB.prepare("SELECT COUNT(*) AS n FROM nodes WHERE kind='file'").first()).n, 1, 'duplicate not inserted');

  await kv.softDelete(env, first.id);
  const third = await (await post(env, docMsg({ fileId: 'dupfile3', uniqueId: 'same-uf', name: 'report.pdf', messageId: 9 }))).json();
  t.ok(third.ok && third.id && third.id !== first.id, 'deleted file can be ingested again');
  const live = (await env.DB.prepare("SELECT COUNT(*) AS n FROM nodes WHERE kind='file' AND deleted_at IS NULL").first()).n;
  t.eq(live, 1, 'one live node after re-ingest');
}

// ---- update_id 幂等 ----
{
  const { env } = await envFor();
  const update = docMsg({ fileId: 'file_once', uniqueId: 'once' });
  const first = await (await post(env, update)).json();
  const again = await (await post(env, update)).json();
  t.eq(again.duplicate, true, 'duplicate update ignored');
  const rows = (await env.DB.prepare("SELECT id FROM nodes WHERE kind='file'").all()).results;
  t.eq(rows.length, 1, 'single node after duplicate');
  t.ok(first.id, 'first id');
}

// ---- 同名用「保留两者」 ----
{
  const { env } = await envFor();
  const a = await (await post(env, docMsg({ fileId: 'dup1', uniqueId: 'n1', name: 'same.txt', size: 10 }))).json();
  const b = await (await post(env, docMsg({ fileId: 'dup2', uniqueId: 'n2', name: 'same.txt', size: 20 }))).json();
  t.eq(a.name, 'same.txt', 'first keeps name');
  t.eq(b.name, 'same (1).txt', 'clash keeps both');
}

// ---- 中继密钥校验：只有 Worker 中继能调 /webhook ----
{
  const { env } = await envFor();
  const denied = await worker.fetch(new Request('http://local/webhook', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(docMsg({ fileId: 'sec1' })),
  }), env);
  t.eq(denied.status, 403, 'missing relay key 403');
  const wrong = await post(env, docMsg({ fileId: 'sec2' }), { 'X-Relay-Key': 'nope' });
  t.eq(wrong.status, 403, 'wrong relay key 403');
  const ok = await post(env, docMsg({ fileId: 'sec3' }));
  t.eq(ok.status, 200, 'correct relay key 200');

  // NAS 没配置 RELAY_KEY 时也不该敞开 webhook（fail-closed）
  const { env: noKeyEnv } = await envFor({ RELAY_KEY: undefined });
  const noKey = await post(noKeyEnv, docMsg({ fileId: 'sec4' }));
  t.eq(noKey.status, 403, 'unconfigured relay key still 403');
}

{
  // 直连模式：只带 secret_token、不带中继密钥也能进来
  const { env } = await envFor({ RELAY_KEY: 'test-relay-key', WEBHOOK_SECRET: 'direct-secret-1' });
  const noSecret = await post(env, docMsg({ fileId: 'direct1' }), { 'X-Relay-Key': '' });
  t.eq(noSecret.status, 403, '直连模式缺 secret 403');
  const wrongSecret = await post(env, docMsg({ fileId: 'direct2' }), {
    'X-Relay-Key': '',
    'X-Telegram-Bot-Api-Secret-Token': 'bad',
  });
  t.eq(wrongSecret.status, 403, '直连模式错 secret 403');
  const ok = await post(env, docMsg({ fileId: 'direct3' }), {
    'X-Relay-Key': '',
    'X-Telegram-Bot-Api-Secret-Token': 'direct-secret-1',
  });
  t.eq(ok.status, 200, '直连模式正确 secret 200');
  t.eq((await ok.json()).ok, true, '直连模式完成入库');
}

t.done();
