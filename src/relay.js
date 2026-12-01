// Worker 中继：全项目唯一接触 Telegram 的进程。NAS 用 X-Relay-Key 调用。
// 无状态：不碰数据库；file_path 缓存只是尽力而为的内存 + Cache API。
// 上传/下载一次只处理一个分片，天然落在 Worker 的子请求预算内。
import {
  deleteChannelMessage,
  fileDownloadUrl,
  multipartLength,
  sendText,
  uploadPartToChannel,
} from './telegram.js';
import { getCachedFilePath, invalidateCachedFilePath } from './path-cache.js';

const RE_FILE = /^\/relay\/file\/([^/]+)$/;
const PASS_HEADERS = ['content-type', 'content-length', 'content-range', 'accept-ranges', 'last-modified', 'etag'];
// Telegram 缓存路径失效时这些状态码值得清缓存重试一次
const STALE_STATUS = [400, 403, 404, 410];

function json(data, status = 200, headers = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: Object.assign({ 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }, headers),
  });
}

// 没配置 RELAY_KEY 时一律拒绝，避免裸奔
function authOk(env, request) {
  if (!env.RELAY_KEY) return false;
  return request.headers.get('X-Relay-Key') === env.RELAY_KEY;
}

async function readJson(request) {
  try {
    return await request.json();
  } catch {
    return null;
  }
}

async function handleUpload(env, request, url) {
  const size = Number(request.headers.get('Content-Length') || 0);
  if (!Number.isSafeInteger(size) || size <= 0) return json({ error: '缺少 Content-Length' }, 411);
  if (!request.body) return json({ error: '缺少请求体' }, 400);

  const name = String(url.searchParams.get('name') || 'part.bin').slice(0, 200);
  const boundary = '----tgpart' + crypto.randomUUID().replace(/-/g, '');
  const total = multipartLength(env, size, name, boundary);
  try {
    const out = await uploadPartToChannel(env, request.body, total, name, boundary);
    return json({ ok: true, fileId: out.fileId, messageId: out.messageId });
  } catch (err) {
    if (err.telegramStatus === 429) {
      return json({ error: 'Telegram 限流，请稍后重试' }, 429, { 'Retry-After': String(err.retryAfter || 5) });
    }
    console.error('中继上传失败:', err.telegramStatus || err.message || err);
    return json({ error: err.message || 'Telegram 上传失败' }, 502);
  }
}

async function fetchFile(env, fileId, range) {
  const path = await getCachedFilePath(env, fileId);
  const init = range ? { headers: { Range: range } } : undefined;
  return fetch(fileDownloadUrl(env, path), init);
}

async function handleDownload(env, request, fileId) {
  const range = request.headers.get('Range');
  let res;
  try {
    res = await fetchFile(env, fileId, range);
    if (STALE_STATUS.includes(res.status)) {
      await invalidateCachedFilePath(env, fileId);
      res = await fetchFile(env, fileId, range);
    }
  } catch (err) {
    console.error('中继下载失败:', err.message || err);
    return json({ error: 'Telegram 下载失败: ' + (err.message || err) }, 502);
  }
  if (res.status !== 200 && res.status !== 206) {
    console.error('中继下载失败: Telegram HTTP ' + res.status, 'file=' + fileId);
    return json({ error: 'Telegram 下载失败: ' + res.status }, 502);
  }

  const headers = new Headers();
  for (const k of PASS_HEADERS) {
    const v = res.headers.get(k);
    if (v) headers.set(k, v);
  }
  if (request.method === 'HEAD') {
    try { await res.body.cancel(); } catch { /* ignore */ }
    return new Response(null, { status: res.status, headers });
  }
  return new Response(res.body, { status: res.status, headers });
}

async function handleDelete(env, request) {
  const body = await readJson(request);
  const ids = Array.isArray(body && body.ids) ? body.ids.slice(0, 100) : [];
  let deleted = 0;
  for (const messageId of ids) {
    if (await deleteChannelMessage(env, messageId)) deleted += 1;
  }
  return json({ ok: true, deleted });
}

async function handleText(env, request) {
  const body = await readJson(request);
  const text = body && typeof body.text === 'string' ? body.text.slice(0, 4000) : '';
  if (!text) return json({ error: '缺少 text' }, 400);
  const chatId = body && body.chatId ? String(body.chatId) : String(env.CHAT_ID);
  try {
    await sendText(env, text, { chat_id: chatId });
  } catch (err) {
    return json({ error: err.message || '发送失败' }, 502);
  }
  return json({ ok: true });
}

function webhookSecretOk(env, request) {
  if (!env.WEBHOOK_SECRET) return true;
  return request.headers.get('X-Telegram-Bot-Api-Secret-Token') === env.WEBHOOK_SECRET;
}

// Telegram → 中继 → NAS /webhook。NAS 侧的入库、去重、回复都在 NAS 上完成。
async function handleWebhook(env, request) {
  if (!webhookSecretOk(env, request)) return json({ error: 'forbidden' }, 403);
  const nas = String(env.NAS_URL || '').replace(/\/+$/, '');
  if (!nas) return json({ error: '未配置 NAS_URL' }, 503);

  const body = await request.text();
  try {
    const res = await fetch(nas + '/webhook', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Relay-Key': String(env.RELAY_KEY || '') },
      body,
    });
    if (!res.ok) console.error('转发到 NAS 失败: HTTP ' + res.status + ' ' + nas);
    return new Response(res.body, {
      status: res.status,
      headers: {
        'Content-Type': res.headers.get('Content-Type') || 'application/json; charset=utf-8',
        'Cache-Control': 'no-store',
      },
    });
  } catch (err) {
    // 返回非 2xx 让 Telegram 稍后重试
    console.error('转发到 NAS 失败: ' + (err.message || err) + ' ' + nas);
    return json({ error: '转发到 NAS 失败: ' + (err.message || err) }, 502);
  }
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const { pathname } = url;
    const method = request.method;

    try {
      if (method === 'GET' && pathname === '/') {
        return new Response('file-go relay\n', { headers: { 'Content-Type': 'text/plain; charset=utf-8' } });
      }
      if (pathname === '/webhook') {
        if (method === 'GET') return json({ ok: true });
        if (method !== 'POST') return json({ error: '方法不允许' }, 405);
        return handleWebhook(env, request);
      }

      if (!authOk(env, request)) return json({ error: 'unauthorized' }, 401);

      if (method === 'GET' && pathname === '/relay/ping') return json({ ok: true });

      const m = pathname.match(RE_FILE);
      if (m && (method === 'GET' || method === 'HEAD')) {
        return handleDownload(env, request, decodeURIComponent(m[1]));
      }
      if (method === 'POST' && pathname === '/relay/upload') return handleUpload(env, request, url);
      if (method === 'POST' && pathname === '/relay/delete') return handleDelete(env, request);
      if (method === 'POST' && pathname === '/relay/text') return handleText(env, request);

      return json({ error: '接口不存在' }, 404);
    } catch (err) {
      console.error('中继未捕获错误:', err);
      return json({ error: '服务器内部错误', detail: err && err.message }, 500);
    }
  },
};
