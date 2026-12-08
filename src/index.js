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
import { handleSetupPage, handleSetupSubmit, handleSetupTest } from './routes/setup.js';
import {
  handleAccountInfo,
  handleAccountPage,
  handleAccountPassword,
  handleAccountRelay,
  handleAccountSettings,
  handleAccountTelegram,
  handleAccountTelegramTest,
  handleAccountTelegramWebhook,
  handleBackupCreate,
  handleBackupDelete,
  handleBackupDownload,
  handleBackupList,
  handleBackupRestore,
  handleRestart,
} from './routes/account.js';
import { ensureSettings, isInstalled } from './settings.js';

// ID 是 16 位 base62；旧的 10 位 ID 也继续接受
const ID = '([A-Za-z0-9]{6,32})';
const RE_UPLOAD = new RegExp(`^/api/upload/${ID}$`);
const RE_UPLOAD_PART = new RegExp(`^/api/upload/${ID}/part/(\\d+)$`);
const RE_UPLOAD_COMPLETE = new RegExp(`^/api/upload/${ID}/complete$`);
const RE_UPLOAD_ABORT = new RegExp(`^/api/upload/${ID}/abort$`);
const RE_MANIFEST = new RegExp(`^/api/files/${ID}/manifest$`);
const RE_FILE = new RegExp(`^/file/${ID}$`);
const RE_SHARE = new RegExp(`^/i/${ID}$`);
const RE_BACKUP_DOWNLOAD = new RegExp(`^/api/backup/${ID}/download$`);
const RE_BACKUP_RESTORE = new RegExp(`^/api/backup/${ID}/restore$`);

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

// Webhook 入口允许两种来源：
// 1) 中继转发（X-Relay-Key 与 NAS 的 RELAY_KEY 相同，secret 已在中继校验过）
// 2) Telegram 直连 NAS（个人中心注册的 Webhook 指向本站公网地址，校验 secret_token）
// 两者都没配置时关闭入口，避免任何人伪造 Telegram 更新。
function webhookAllowed(env, request) {
  const relayKey = request.headers.get('X-Relay-Key') || '';
  if (env.RELAY_KEY && timingSafeEqualString(relayKey, env.RELAY_KEY)) return true;
  const secret = request.headers.get('X-Telegram-Bot-Api-Secret-Token') || '';
  if (env.WEBHOOK_SECRET && timingSafeEqualString(secret, env.WEBHOOK_SECRET)) return true;
  return false;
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

      // --- 站点配置：库里的值覆盖环境变量（安装向导写库后立即生效） ---
      await ensureSettings(env);

      // --- 未安装：只开放安装向导，其余路径（含 API）一律引导过去 ---
      if (!(await isInstalled(env))) {
        if (pathname === '/setup' && (method === 'GET' || method === 'HEAD')) {
          return handleSetupPage();
        }
        if (pathname === '/api/setup' && method === 'POST') return handleSetupSubmit(env, request);
        if (pathname === '/api/setup/test' && method === 'POST') return handleSetupTest(env, request);
        if (pathname.startsWith('/api/') || pathname === '/webhook') {
          return json({ error: '尚未安装', setup: '/setup' }, 403, { 'Cache-Control': 'no-store' });
        }
        return new Response(null, {
          status: 302,
          headers: { Location: '/setup', 'Cache-Control': 'no-store' },
        });
      }

      // 已安装还访问 /setup：有会话回首页，没会话去登录
      if (pathname === '/setup' && (method === 'GET' || method === 'HEAD')) {
        const session = await currentSession(env, request);
        return new Response(null, {
          status: 302,
          headers: { Location: session.ok ? '/' : '/login', 'Cache-Control': 'no-store' },
        });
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
            '[webhook] 拒绝（403）：X-Relay-Key 与 RELAY_KEY 不一致，且 X-Telegram-Bot-Api-Secret-Token 与 WEBHOOK_SECRET 不一致' +
              (env.RELAY_KEY || env.WEBHOOK_SECRET ? '' : '（两者都没配置）'),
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
        // 回收站与个人中心属于登录用户的私有内容，无论是否开放读都要求会话
        if (!session.ok && (pathname === '/api/trash' || pathname === '/api/account' || pathname.startsWith('/api/backup'))) {
          return unauthorized();
        }
        if (!session.ok && readLocked(env) && !isPublicReadPath(pathname)) {
          if (pathname.startsWith('/api/')) return unauthorized();
          return loginRedirect(url);
        }
      }

      // --- 个人中心：页面、账号设置与数据库备份 ---
      if (pathname === '/account' && (method === 'GET' || method === 'HEAD')) {
        return handleAccountPage(env, request);
      }
      if (pathname === '/api/account' && method === 'GET') return handleAccountInfo(env);
      if (method === 'POST' && pathname === '/api/account/settings') {
        return handleAccountSettings(env, request);
      }
      if (method === 'POST' && pathname === '/api/account/relay') {
        return handleAccountRelay(env, request);
      }
      if (method === 'POST' && pathname === '/api/account/telegram') {
        return handleAccountTelegram(env, request);
      }
      if (method === 'POST' && pathname === '/api/account/telegram/test') {
        return handleAccountTelegramTest(env, request);
      }
      if (method === 'POST' && pathname === '/api/account/telegram/webhook') {
        return handleAccountTelegramWebhook(env, request);
      }
      if (method === 'POST' && pathname === '/api/account/password') {
        return handleAccountPassword(env, request);
      }
      if (pathname === '/api/backup') {
        if (method === 'GET') return handleBackupList(env);
        if (method === 'POST') return handleBackupCreate(env);
        if (method === 'DELETE') return handleBackupDelete(env, url);
      }
      let bm;
      if ((bm = pathname.match(RE_BACKUP_DOWNLOAD)) && method === 'GET') {
        return handleBackupDownload(env, bm[1]);
      }
      if ((bm = pathname.match(RE_BACKUP_RESTORE)) && method === 'POST') {
        return handleBackupRestore(env, bm[1]);
      }
      if (pathname === '/api/restart' && method === 'POST') return handleRestart(env);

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
        return new Response(renderPage({ siteName: env.SITE_NAME, account: authEnabled(env) }), {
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
