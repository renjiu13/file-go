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

try {
  process.loadEnvFile(process.env.ENV_FILE || '.env');
} catch {
  /* 没有 .env 文件就用现有环境变量 */
}

const HOST = process.env.HOST || '127.0.0.1';
const PORT = Number(process.env.PORT || 8080);
const DB_PATH = resolve(process.env.DB_PATH || 'data/filego.sqlite');

if (!process.env.RELAY_URL || !process.env.RELAY_KEY) {
  console.error('缺少 RELAY_URL 或 RELAY_KEY：NAS 需要指向 Worker 中继（见 .env.example）');
  process.exit(1);
}

mkdirSync(dirname(DB_PATH), { recursive: true });
const { DB, db } = openSqliteD1(DB_PATH);
const env = { ...process.env, DB };
await initSchema(env);

// 隧道/反代会带上原始协议，URL 的协议决定 Secure Cookie 和跳转地址
function baseUrl(req) {
  const first = (v) => String(v || '').split(',')[0].trim();
  const proto = first(req.headers['x-forwarded-proto']) || 'http';
  const host = first(req.headers['x-forwarded-host']) || first(req.headers.host);
  return proto + '://' + (host || 'localhost');
}

const pending = new Set();
const ctx = {
  waitUntil(p) {
    const t = Promise.resolve(p).catch((err) => console.error('后台任务失败:', err));
    pending.add(t);
    t.finally(() => pending.delete(t));
  },
};

// 逐跳头不能转进 Web Request：长度由缓冲后的 body 决定
const HOP_HEADERS = new Set([
  'connection', 'keep-alive', 'transfer-encoding', 'upgrade',
  'proxy-authorization', 'proxy-authenticate', 'te', 'trailer', 'expect',
]);

const server = http.createServer(async (req, res) => {
  try {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const headers = {};
    for (const [k, v] of Object.entries(req.headers)) {
      if (!HOP_HEADERS.has(k)) headers[k] = v;
    }
    const request = new Request(baseUrl(req) + req.url, {
      method: req.method,
      headers,
      body: chunks.length ? Buffer.concat(chunks) : undefined,
    });
    const response = await worker.fetch(request, env, ctx);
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
server.listen(PORT, HOST, () => {
  console.log('File-Go 运行在 http://' + HOST + ':' + PORT + '  ' + mode);
  console.log('数据库：' + DB_PATH);
  console.log('中继：' + String(env.RELAY_URL || '').replace(/\/+$/, ''));
});
