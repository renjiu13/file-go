// NAS 上的正式入口：把 src/ 里的整个应用跑在 Node 上，本地 SQLite 文件替代 D1。
// 监听地址默认只回环，适合放在 Cloudflare Tunnel / Nginx 后面；容器里用 HOST=0.0.0.0。
import http from 'node:http';
import { Readable } from 'node:stream';
import { mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import worker from './src/index.js';
import { openSqliteD1 } from './src/db/driver.js';
import { initSchema } from './src/db/schema.js';
import { runCleanup } from './src/cron.js';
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
if (errors.length) {
  for (const message of errors) console.error(message);
  process.exit(1);
}
for (const message of warnings) console.warn(message);

const HOST = settings.host;
const PORT = settings.port;
const DB_PATH = resolve(settings.dbPath);
const TRUST_PROXY = settings.trustProxy;

mkdirSync(dirname(DB_PATH), { recursive: true });
const { DB, db } = openSqliteD1(DB_PATH);
const env = { ...process.env, DB };
await initSchema(env);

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

const server = http.createServer(async (req, res) => {
  try {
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
    const request = new Request(baseUrl(req) + req.url, {
      method: req.method,
      headers,
      body: chunks.length ? Buffer.concat(chunks) : undefined,
    });
    const response = await worker.fetch(request, env);
    res.statusCode = response.status;
    for (const [k, v] of response.headers) {
      if (k.toLowerCase() !== 'set-cookie') res.setHeader(k, v);
    }
    const cookies = response.headers.getSetCookie ? response.headers.getSetCookie() : [];
    if (cookies.length) res.setHeader('set-cookie', cookies);
    if (response.body) Readable.fromWeb(response.body).pipe(res);
    else res.end();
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

// 原来 Worker 的 cron 触发器改成进程内定时器，周期保持一致
const CLEAN_INTERVAL = 5 * 60 * 1000;
const timer = setInterval(() => {
  runCleanup(env).catch((err) => console.error('清理任务失败:', err));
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
  console.log('中继：' + normalizeBaseUrl(env.RELAY_URL));
  void probeRelay();
});
