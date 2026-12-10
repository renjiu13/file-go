// NAS 上的正式入口：把 src/ 里的整个应用跑在 Node 上，本地 SQLite 文件替代 D1。
// 监听地址默认只回环，适合放在 Cloudflare Tunnel / Nginx 后面；容器里用 HOST=0.0.0.0。
import http from 'node:http';
import { Readable } from 'node:stream';
import { mkdirSync, existsSync, renameSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import worker from './src/index.js';
import { DAV_PREFIX } from './src/webdav.js';
import { openSqliteD1 } from './src/db/driver.js';
import { initSchema } from './src/db/schema.js';
import { runCleanup } from './src/cron.js';
import { applySettings, isInstalled } from './src/settings.js';
import { hasSqliteMagic, maybeAutoBackup } from './src/backup.js';
import { authEnabled, readLocked } from './src/auth.js';
import { MAX_REQUEST_BYTES, normalizeBaseUrl, readServerSettings, validateEnv } from './src/config.js';

try {
  process.loadEnvFile(process.env.ENV_FILE || '.env');
} catch {
  /* 没有 .env 文件就用现有环境变量 */
}

const settings = readServerSettings(process.env);
if (settings.port === null) {
  console.error('PORT 必须是 1-65535 的整数：' + process.env.PORT);
  process.exit(1);
}
const { errors, warnings } = validateEnv(process.env);
// 配置校验只提示、不拦截：首次部署还没安装，页面会引导到 /setup。
// 真正的“缺配置”判断由安装状态决定（见 src/settings.js 的 isInstalled）。
for (const message of errors) console.warn(message);
for (const message of warnings) console.warn(message);

const HOST = settings.host;
const PORT = settings.port;
const DB_PATH = resolve(settings.dbPath);
const TRUST_PROXY = settings.trustProxy;

mkdirSync(dirname(DB_PATH), { recursive: true });

// 恢复备份：个人中心把下载到的 .sqlite 暂存为 <DB_PATH>.restore，
// 进程启动时换入（运行中替换文件会被 WAL 和打开的句柄写坏）。
function swapRestoreFile() {
  const staged = DB_PATH + '.restore';
  if (!existsSync(staged)) return false;
  if (!hasSqliteMagic(staged)) {
    console.error('发现备份暂存文件但不是有效的 SQLite，已忽略：' + staged);
    return false;
  }
  const backup = DB_PATH + '.before-restore';
  try {
    if (existsSync(DB_PATH)) {
      for (const suffix of ['', '-wal', '-shm']) {
        try { if (existsSync(DB_PATH + suffix)) renameSync(DB_PATH + suffix, backup + suffix); } catch { /* 忽略 */ }
      }
    }
    renameSync(staged, DB_PATH);
    console.log('已从备份恢复数据库，旧库备份为：' + backup);
    return true;
  } catch (err) {
    console.error('恢复数据库失败：', err.message);
    return false;
  }
}

swapRestoreFile();

const { DB, db } = openSqliteD1(DB_PATH);
const env = { ...process.env, DB, DB_PATH };
await initSchema(env);
// settings 表里的配置覆盖 .env（安装向导之后以数据库为准）
await applySettings(env);

// 取请求头的第一个值（逗号分隔的多值场景，比如 X-Forwarded-*）
const firstHeaderValue = (v) => String(v || '').split(',')[0].trim();

// 隧道/反代会带上原始协议，URL 的协议决定 Secure Cookie 和跳转地址。
// 不信任代理时直接用本地 http，防止伪造 X-Forwarded-Proto。
function baseUrl(req) {
  const proto = TRUST_PROXY
    ? firstHeaderValue(req.headers['x-forwarded-proto']) || 'http'
    : 'http';
  const host = TRUST_PROXY
    ? firstHeaderValue(req.headers['x-forwarded-host']) || firstHeaderValue(req.headers.host)
    : firstHeaderValue(req.headers.host);
  return proto + '://' + (host || 'localhost');
}

// 真实客户端 IP：不信任代理时用 socket 直连地址，防止伪造 X-Forwarded-For 绕过登录限速。
// 结果塞进 CF-Connecting-IP 头，与 Worker 侧的 clientKey 逻辑统一。
function realClientIp(req) {
  if (TRUST_PROXY) {
    const forwarded = firstHeaderValue(req.headers['x-forwarded-for']);
    if (forwarded) return forwarded;
  }
  const sock = req.socket;
  return (sock && sock.remoteAddress) || 'unknown';
}

// 逐跳头不能转进 Web Request：长度由缓冲后的 body 决定
const HOP_HEADERS = new Set([
  'connection', 'keep-alive', 'transfer-encoding', 'upgrade',
  'proxy-authorization', 'proxy-authenticate', 'te', 'trailer', 'expect',
]);

function tooLarge(res, req) {
  res.statusCode = 413;
  res.setHeader('Content-Type', 'text/plain; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  res.end('请求体过大');
  req.resume();
}

// WebDAV PUT 可能是几百 MB：请求体不在这里缓冲，交给 webdav.js 边收边分片。
function isDavPut(req) {
  if (req.method !== 'PUT') return false;
  const path = String(req.url || '').split('?')[0];
  return path === DAV_PREFIX || path.startsWith(DAV_PREFIX + '/');
}

const server = http.createServer(async (req, res) => {
  try {
    const streamed = isDavPut(req);
    const headers = {};
    for (const [k, v] of Object.entries(req.headers)) {
      if (!HOP_HEADERS.has(k)) headers[k] = v;
    }
    // 覆盖为真实客户端 IP，供限速、日志等使用
    headers['cf-connecting-ip'] = realClientIp(req);
    // 不信任代理时移除伪造风险的头
    if (!TRUST_PROXY) {
      delete headers['x-forwarded-for'];
      delete headers['x-forwarded-proto'];
      delete headers['x-forwarded-host'];
    }

    let request;
    if (streamed) {
      request = new Request(baseUrl(req) + req.url, {
        method: req.method,
        headers,
        body: Readable.toWeb(req),
        duplex: 'half',
      });
    } else {
      const declared = Number(req.headers['content-length']);
      if (Number.isFinite(declared) && declared > MAX_REQUEST_BYTES) {
        tooLarge(res, req);
        return;
      }
      const chunks = [];
      let received = 0;
      for await (const chunk of req) {
        received += chunk.length;
        if (received > MAX_REQUEST_BYTES) {
          tooLarge(res, req);
          return;
        }
        chunks.push(chunk);
      }
      request = new Request(baseUrl(req) + req.url, {
        method: req.method,
        headers,
        body: chunks.length ? Buffer.concat(chunks) : undefined,
      });
    }

    const response = await worker.fetch(request, env);
    res.statusCode = response.status;
    for (const [k, v] of response.headers) {
      if (k.toLowerCase() !== 'set-cookie') res.setHeader(k, v);
    }
    const cookies = response.headers.getSetCookie ? response.headers.getSetCookie() : [];
    if (cookies.length) res.setHeader('set-cookie', cookies);
    if (response.body) Readable.fromWeb(response.body).pipe(res);
    else res.end();
    // 应用提前拒绝（409/413 等）时请求体可能还没读完，排空避免连接挂住
    if (streamed && !req.readableEnded) req.resume();
  } catch (err) {
    console.error(err);
    if (res.headersSent) {
      res.destroy();
      return;
    }
    res.statusCode = 500;
    res.end('服务器内部错误');
  }
});

// 大文件 PUT 在慢速隧道上可能超过 Node 默认的 5 分钟请求超时
server.requestTimeout = 2 * 60 * 60 * 1000;

// 原来 Worker 的 cron 触发器改成进程内定时器，周期保持一致
const CLEAN_INTERVAL = 5 * 60 * 1000;
const timer = setInterval(() => {
  runCleanup(env).catch((err) => console.error('清理任务失败:', err));
  // 自动备份：到点才真正执行（间隔由 BACKUP_INTERVAL_HOURS 控制）
  maybeAutoBackup(env).catch((err) => console.error('自动备份失败:', err));
}, CLEAN_INTERVAL);
timer.unref();

function shutdown(sig) {
  console.log('收到 ' + sig + '，正在关闭…');
  clearInterval(timer);
  server.close(() => {
    try { db.close(); } catch { /* 已关闭 */ }
    process.exit(0);
  });
  setTimeout(() => process.exit(0), 3000).unref();
}
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));

const mode = !authEnabled(env)
  ? '公开模式（未配置 PASSWORD_HASH / SESSION_SECRET）'
  : readLocked(env)
    ? '私有站点（需登录浏览）'
    : '登录已启用（读公开，写需登录）';

// 启动自检只提示、不退出：中继暂时不可达时仍可浏览本地元数据
async function probeRelay() {
  const base = normalizeBaseUrl(env.RELAY_URL);
  if (!base) return; // 还没安装，中继地址留空
  try {
    const res = await fetch(base + '/relay/ping', {
      headers: { 'X-Relay-Key': String(env.RELAY_KEY || '') },
      signal: AbortSignal.timeout(8000),
    });
    if (res.ok) {
      console.log('中继连通：' + base);
    } else if (res.status === 401 || res.status === 403) {
      console.error('中继鉴权失败（HTTP ' + res.status + '）：RELAY_KEY 与 Worker secret 不一致');
    } else {
      console.error('中继返回 HTTP ' + res.status + '：检查 RELAY_URL 与 Worker 日志');
    }
  } catch (err) {
    const cause = err && err.cause;
    const why = (cause && (cause.code || cause.message)) || err.name || err.message;
    console.error('中继不可达（' + base + '，' + why + '）：服务继续启动，请求时会重试');
  }
}

server.listen(PORT, HOST, () => {
  console.log('File-Go 运行在 http://' + HOST + ':' + PORT + '  ' + mode);
  console.log('数据库：' + DB_PATH);
  console.log('中继：' + (normalizeBaseUrl(env.RELAY_URL) || '未配置'));
  void isInstalled(env).then((installed) => {
    if (!installed) {
      console.log('尚未安装：浏览器打开 http://' + HOST + ':' + PORT + '/setup 完成初始化');
    }
  });
  void probeRelay();
});
