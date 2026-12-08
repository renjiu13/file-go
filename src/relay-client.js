// NAS 侧的中继客户端：所有 Telegram 动作都委托给 Worker 执行。
// NAS 不需要 BOT_TOKEN，也从不直接访问 api.telegram.org。
import { normalizeBaseUrl } from './config.js';

function base(env) {
  const b = normalizeBaseUrl(env.RELAY_URL);
  if (!b) throw new Error('未配置 RELAY_URL');
  return b;
}

function keyHeaders(env, extra) {
  const headers = { 'X-Relay-Key': String(env.RELAY_KEY || '') };
  // Bot Token / Chat ID 存在 NAS 的 settings 表里，随请求交给中继
  if (env.BOT_TOKEN) headers['X-Bot-Token'] = String(env.BOT_TOKEN);
  if (env.CHAT_ID) headers['X-Chat-Id'] = String(env.CHAT_ID);
  return Object.assign(headers, extra || {});
}

// 调中继的 JSON 接口；失败时抛出带 status 的 Error
async function relayJson(env, path, opts = {}) {
  const init = { method: opts.method || 'GET', headers: keyHeaders(env, opts.headers) };
  if (opts.body !== undefined) {
    init.headers['Content-Type'] = 'application/json';
    init.body = JSON.stringify(opts.body);
  }
  if (opts.timeoutMs) init.signal = AbortSignal.timeout(opts.timeoutMs);
  let res;
  try {
    res = await fetch(base(env) + path, init);
  } catch (err) {
    const cause = err && (err.cause && (err.cause.code || err.cause.message));
    throw new Error('无法连接中继（' + (cause || err.message) + '）');
  }
  const data = await res.json().catch(() => null);
  if (!res.ok || !data || data.ok === false) {
    const err = new Error((data && data.error) || ('中继请求失败: ' + res.status));
    err.status = res.status;
    throw err;
  }
  return data;
}

export async function botMe(env) {
  const data = await relayJson(env, '/relay/bot/me', { timeoutMs: 10000 });
  return data.bot;
}

export async function botChat(env, chatId) {
  const data = await relayJson(env, '/relay/bot/chat', {
    method: 'POST',
    body: { chatId: chatId == null ? undefined : String(chatId) },
    timeoutMs: 10000,
  });
  return data.chat;
}

export async function setBotWebhook(env, url, secret) {
  return relayJson(env, '/relay/bot/webhook', {
    method: 'POST',
    body: { url, secret: secret || undefined },
    timeoutMs: 15000,
  });
}

export async function deleteBotWebhook(env) {
  return relayJson(env, '/relay/bot/webhook', { method: 'POST', body: { delete: true }, timeoutMs: 15000 });
}

export async function botWebhookInfo(env) {
  const data = await relayJson(env, '/relay/bot/webhook', { timeoutMs: 10000 });
  return data.webhook;
}

// Node 的 fetch 用流式请求体时必须声明 duplex；Workers 会忽略
function nodeDuplex(init) {
  if (typeof process !== 'undefined' && process.versions && process.versions.node) init.duplex = 'half';
  return init;
}

export async function uploadPart(env, stream, size, filename) {
  const res = await fetch(base(env) + '/relay/upload?name=' + encodeURIComponent(filename), nodeDuplex({
    method: 'POST',
    headers: keyHeaders(env, { 'Content-Type': 'application/octet-stream', 'Content-Length': String(size) }),
    body: stream,
  }));
  const data = await res.json().catch(() => null);
  if (!res.ok || !data || !data.fileId) {
    const err = new Error((data && data.error) || ('中继上传失败: ' + res.status));
    err.telegramStatus = res.status;
    if (res.status === 429) err.retryAfter = Number(res.headers.get('Retry-After')) || 5;
    throw err;
  }
  return { fileId: data.fileId, messageId: data.messageId };
}

export async function downloadPart(env, fileId, from, to, chatId = null) {
  const headers = { Range: 'bytes=' + from + '-' + to };
  // 私聊/频道来源不同：优先用分片记录的 chat_id，否则沿用 env.CHAT_ID
  headers['X-Chat-Id'] = String(chatId || env.CHAT_ID || '');
  return fetch(base(env) + '/relay/file/' + encodeURIComponent(fileId), {
    headers: keyHeaders(env, headers),
  });
}

export async function deleteMessages(env, ids) {
  if (!ids || !ids.length) return 0;
  const res = await fetch(base(env) + '/relay/delete', {
    method: 'POST',
    headers: keyHeaders(env, { 'Content-Type': 'application/json' }),
    body: JSON.stringify({ ids }),
  });
  const data = await res.json().catch(() => null);
  if (!res.ok) throw new Error((data && data.error) || ('中继删除失败: ' + res.status));
  return (data && data.deleted) || 0;
}

export async function sendText(env, text, chatId) {
  const payload = { text };
  if (chatId != null) payload.chatId = String(chatId);
  const res = await fetch(base(env) + '/relay/text', {
    method: 'POST',
    headers: keyHeaders(env, { 'Content-Type': 'application/json' }),
    body: JSON.stringify(payload),
  });
  if (!res.ok) {
    const data = await res.json().catch(() => null);
    throw new Error((data && data.error) || ('中继发消息失败: ' + res.status));
  }
}
