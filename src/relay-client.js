// NAS 侧的中继客户端：所有 Telegram 动作都委托给 Worker 执行。
// NAS 不需要 BOT_TOKEN，也从不直接访问 api.telegram.org。
import { normalizeBaseUrl } from './config.js';

function base(env) {
  const b = normalizeBaseUrl(env.RELAY_URL);
  if (!b) throw new Error('未配置 RELAY_URL');
  return b;
}

function keyHeaders(env, extra) {
  return Object.assign({ 'X-Relay-Key': String(env.RELAY_KEY || '') }, extra || {});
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

export async function downloadPart(env, fileId, from, to) {
  return fetch(base(env) + '/relay/file/' + encodeURIComponent(fileId), {
    headers: keyHeaders(env, { Range: 'bytes=' + from + '-' + to }),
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
