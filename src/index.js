import { renderPage } from './page/index.js';
import { json } from './utils.js';
import { initSchema } from './db/schema.js';
import { handleWebhook } from './routes/webhook.js';
import { DAV_PREFIX, handleDav } from './webdav.js';
import { handleFile, handleManifest } from './routes/file.js';
import {
  handleShare,
  handleShareCreate,
  handleShareDelete,
  handleShareStatus,
} from './routes/share.js';
import { handleList, handleTree } from './routes/list.js';
import {
  handleCopy,
  handleDelete,
  handleMkdir,
  handleMove,
  handleRename,
  handleRestore,
} from './routes/items.js';
import { handleBatch } from './routes/batch.js';
import { handleTrash } from './routes/trash.js';
import {
  authEnabled,
  checkCsrf,
  currentSession,
  isWriteMethod,
  readLocked,
  safeNext,
  timingSafeEqualString,
} from './auth.js';
import {
  csrfRejected,
  handleLogin,
  handleLoginPage,
  handleLogout,
  handleMe,
  unauthorized,
} from './routes/auth.js';
import {
  handleAbort,
  handleComplete,
  handleInit,
  handlePart,
  handleStatus,
} from './routes/upload.js';

// ID 是 16 位 base62；旧的 10 位 ID 也继续接受
const ID = '([A-Za-z0-9]{6,32})';
const RE_UPLOAD = new RegExp(`^/api/upload/${ID}$`);
const RE_UPLOAD_PART = new RegExp(`^/api/upload/${ID}/part/(\\d+)$`);
const RE_UPLOAD_COMPLETE = new RegExp(`^/api/upload/${ID}/complete$`);
const RE_UPLOAD_ABORT = new RegExp(`^/api/upload/${ID}/abort$`);
const RE_MANIFEST = new RegExp(`^/api/files/${ID}/manifest$`);
const RE_FILE = new RegExp(`^/file/${ID}$`);
const RE_SHARE = new RegExp(`^/i/${ID}$`);

const API_POST = {
  '/api/mkdir': handleMkdir,
  '/api/rename': handleRename,
  '/api/move': handleMove,
  '/api/copy': handleCopy,
  '/api/delete': handleDelete,
  '/api/restore': handleRestore,
  '/api/batch': handleBatch,
  '/api/upload/init': handleInit,
  '/api/share': handleShareCreate,
};

// Webhook 只接受中继转发：Telegram 的 secret_token 已在中继校验过。
// 没配置 RELAY_KEY 时关闭入口，避免 NAS 裸奔时任何人伪造 Telegram 更新。
function webhookAllowed(env, request) {
  if (!env.RELAY_KEY) return false;
  return timingSafeEqualString(request.headers.get('X-Relay-Key') || '', env.RELAY_KEY);
}

// 未登录也能看的路径：登录页本身、公开分享、favicon
function isPublicReadPath(pathname) {
  return pathname === '/favicon.ico' || pathname.startsWith('/i/');
}

function loginRedirect(url) {
  const next = safeNext(url.pathname + url.search);
  return new Response(null, {
    status: 302,
    headers: { Location: '/login?next=' + encodeURIComponent(next), 'Cache-Control': 'no-store' },
  });
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const { pathname } = url;
    const method = request.method;

    try {
      await initSchema(env);

      // --- 健康检查：不要求登录，供 Docker healthcheck / 反代探活 ---
      if (pathname === '/healthz' && method === 'GET') {
        try {
          await env.DB.prepare('SELECT 1 AS ok').first();
          return json({ ok: true }, 200, { 'Cache-Control': 'no-store' });
        } catch (err) {
          return json({ ok: false, error: '数据库不可用' }, 503, { 'Cache-Control': 'no-store' });
        }
      }

      // --- WebDAV：自带 Basic 认证，放在 OPTIONS 快捷返回之前 ---
      if (pathname === DAV_PREFIX || pathname.startsWith(DAV_PREFIX + '/')) {
        return handleDav(env, request, url);
      }

      if (method === 'OPTIONS') return new Response(null, { status: 204 });

      // --- 登录：页面与三个接口都不需要已有会话 ---
      if (pathname === '/login' && (method === 'GET' || method === 'HEAD')) {
        return handleLoginPage(env, request, url);
      }
      if (pathname === '/api/login' && method === 'POST') return handleLogin(env, request);
      if (pathname === '/api/logout' && (method === 'POST' || method === 'GET')) {
        return handleLogout(env, request);
      }
      if (pathname === '/api/me' && method === 'GET') return handleMe(env, request);

      // --- 公开分享：不需要登录，也不受读锁定影响 ---
      let sm;
      if ((sm = pathname.match(RE_SHARE)) && (method === 'GET' || method === 'HEAD')) {
        return handleShare(env, sm[1], request, url);
      }

      // --- Telegram webhook ---
      if (pathname === '/webhook') {
        if (method === 'GET') return json({ ok: true });
        if (method !== 'POST') return json({ error: '方法不允许' }, 405);
        if (!webhookAllowed(env, request)) {
          console.error(
            '[webhook] 拒绝（403）：' +
              (env.RELAY_KEY
                ? 'X-Relay-Key 与 NAS 的 RELAY_KEY 不一致'
                : 'NAS 未配置 RELAY_KEY（.env 里必须设置，且与 Worker secret 相同）'),
          );
          return json({ error: 'forbidden' }, 403);
        }
        return handleWebhook(env, request);
      }

      // --- 鉴权门：只在配置了 PASSWORD_HASH 时生效 ---
      // 默认是“私有站点”：首页、列表、目录树、文件预览都要登录；
      // 设 PUBLIC_READ=1 才回到“读公开、只保护写”的模式。
      if (authEnabled(env)) {
        const session = await currentSession(env, request);
        const write = isWriteMethod(method);
        if (write && !session.ok) return unauthorized();
        if (write && !checkCsrf(request, url)) return csrfRejected();
        // 回收站属于登录用户的私有内容，无论是否开放读都要求会话
        if (!session.ok && pathname === '/api/trash') return unauthorized();
        if (!session.ok && readLocked(env) && !isPublicReadPath(pathname)) {
          if (pathname.startsWith('/api/')) return unauthorized();
          return loginRedirect(url);
        }
      }

      // --- 分片上传 ---
      let m;
      if ((m = pathname.match(RE_UPLOAD_PART)) && method === 'PUT') {
        return handlePart(env, request, m[1], m[2]);
      }
      if ((m = pathname.match(RE_UPLOAD_COMPLETE)) && method === 'POST') {
        return handleComplete(env, request, m[1]);
      }
      if ((m = pathname.match(RE_UPLOAD_ABORT)) && method === 'POST') {
        return handleAbort(env, request, m[1]);
      }
      if ((m = pathname.match(RE_UPLOAD)) && method === 'GET') {
        return handleStatus(env, m[1]);
      }

      // --- 清单与下载 ---
      if ((m = pathname.match(RE_MANIFEST)) && method === 'GET') {
        return handleManifest(env, m[1]);
      }
      if ((m = pathname.match(RE_FILE)) && (method === 'GET' || method === 'HEAD')) {
        return handleFile(env, m[1], request, url);
      }

      // --- 元数据接口 ---
      if (method === 'GET') {
        if (pathname === '/api/list') return handleList(env, url);
        if (pathname === '/api/tree') return handleTree(env);
        if (pathname === '/api/trash') return handleTrash(env);
        if (pathname === '/api/share') return handleShareStatus(env, url);
      }
      if (method === 'POST' && API_POST[pathname]) {
        return API_POST[pathname](env, request);
      }
      if (method === 'DELETE' && pathname === '/api/share') {
        return handleShareDelete(env, request);
      }

      if (pathname.startsWith('/api/')) return json({ error: '接口不存在' }, 404);
      if (pathname === '/favicon.ico') return new Response(null, { status: 204 });

      // --- 页面：其余 GET 一律回单页应用，路径由前端从地址栏解析 ---
      if (method === 'GET') {
        return new Response(renderPage(), {
          headers: { 'Content-Type': 'text/html; charset=utf-8' },
        });
      }
      return new Response('Not Found', { status: 404 });
    } catch (err) {
      console.error('未捕获的错误:', err);
      // 不向客户端暴露内部错误详情；调试请查服务端日志
      return json({ error: '服务器内部错误' }, 500);
    }
  },
};
