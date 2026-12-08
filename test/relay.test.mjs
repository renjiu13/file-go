// Worker 中继：密钥鉴权、上传、按 file_id 下载（Range）、删消息、发文本、Webhook 转发。
import relay from '../src/relay.js';
import { fakeEnv } from './helpers/fake-d1.mjs';
import { installTelegram } from './helpers/telegram-stub.mjs';
import { createAssert } from './helpers/assert.mjs';

const t = createAssert();
const tg = installTelegram();

const KEY = 'relay-key';
const envFor = (extra = {}) => fakeEnv({ BOT_TOKEN: 'tok', CHAT_ID: '-100', RELAY_KEY: KEY, ...extra }).env;
const call = (env, path, opts = {}) => relay.fetch(new Request('http://relay.test' + path, opts), env);
const keyed = (extra) => Object.assign({ 'X-Relay-Key': KEY }, extra || {});

// ---- 鉴权 ----
{
  const closed = envFor({ RELAY_KEY: '' });
  const res = await call(closed, '/relay/text', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{"text":"x"}',
  });
  t.eq(res.status, 401, 'no configured key → closed');

  const env = envFor();
  const wrong = await call(env, '/relay/delete', {
    method: 'POST', headers: { 'X-Relay-Key': 'nope', 'Content-Type': 'application/json' }, body: '{"ids":[]}',
  });
  t.eq(wrong.status, 401, 'wrong key rejected');

  t.eq((await call(env, '/')).status, 200, 'health page is open');

  const ping = await call(env, '/relay/ping', { headers: keyed() });
  t.eq(ping.status, 200, 'ping with key');
  t.eq((await ping.json()).ok, true, 'ping payload');
  t.eq((await call(env, '/relay/ping', { headers: { 'X-Relay-Key': 'nope' } })).status, 401, 'ping needs key');
}

// ---- 上传 ----
{
  const env = envFor();
  const bytes = new Uint8Array([1, 2, 3, 4, 5]);
  const res = await call(env, '/relay/upload?name=a.bin', {
    method: 'POST',
    headers: keyed({ 'Content-Length': '5', 'Content-Type': 'application/octet-stream' }),
    body: bytes,
  });
  const data = await res.json();
  t.eq(res.status, 200, 'upload ok');
  t.ok(data.fileId && data.messageId, 'returns tg ids');
  t.eq(Buffer.from(tg.state.files.get(data.fileId)).equals(Buffer.from(bytes)), true, 'bytes reached telegram');
  t.ok(tg.state.contentLengthMismatch === false, 'multipart length matches');

  const missing = await call(env, '/relay/upload', { method: 'POST', headers: keyed(), body: bytes });
  t.eq(missing.status, 411, 'missing content-length 411');
}

// ---- 按 file_id 下载：Range、缓存失效重试、坏 id ----
{
  const env = envFor();
  const bytes = Uint8Array.from({ length: 10 }, (_, i) => i + 1);
  tg.addFile('relay_file_1', bytes);

  const full = await call(env, '/relay/file/relay_file_1', { headers: keyed() });
  t.eq(full.status, 200, 'full download ok');
  t.eq(Buffer.from(await full.arrayBuffer()).equals(Buffer.from(bytes)), true, 'full bytes');

  const ranged = await call(env, '/relay/file/relay_file_1', { headers: keyed({ Range: 'bytes=2-4' }) });
  t.eq(ranged.status, 206, 'range ok');
  t.eq(ranged.headers.get('Content-Range'), 'bytes 2-4/10', 'content-range passed through');
  t.eq(Buffer.from(await ranged.arrayBuffer()).equals(Buffer.from([3, 4, 5])), true, 'range bytes');

  const before = tg.state.downloads;
  tg.failNext('download', 404);
  const retried = await call(env, '/relay/file/relay_file_1', { headers: keyed({ Range: 'bytes=0-1' }) });
  t.eq(retried.status, 206, 'stale path retried once');
  t.eq(tg.state.downloads - before, 2, 'one failed + one retry');

  const missing = await call(env, '/relay/file/no_such', { headers: keyed() });
  t.eq(missing.status, 502, 'unknown file 502');
}

// ---- 删消息 ----
{
  const env = envFor();
  const before = tg.state.calls.deleteMessage || 0;
  const res = await call(env, '/relay/delete', {
    method: 'POST', headers: keyed({ 'Content-Type': 'application/json' }), body: JSON.stringify({ ids: [11, 12, 13] }),
  });
  t.eq((await res.json()).deleted, 3, 'deletes all ids');
  t.eq((tg.state.calls.deleteMessage || 0) - before, 3, 'telegram delete calls');

  tg.failNext('deleteMessage', 400);
  const part = await call(env, '/relay/delete', {
    method: 'POST', headers: keyed({ 'Content-Type': 'application/json' }), body: JSON.stringify({ ids: [14, 15] }),
  });
  t.eq((await part.json()).deleted, 1, 'delete failure tolerated');
}

// ---- 发文本 ----
{
  const env = envFor();
  const res = await call(env, '/relay/text', {
    method: 'POST', headers: keyed({ 'Content-Type': 'application/json' }), body: JSON.stringify({ text: '你好', chatId: '123456' }),
  });
  t.eq(res.status, 200, 'text ok');
  t.eq(tg.state.messages[tg.state.messages.length - 1], '你好', 'text delivered');
  t.eq(tg.state.lastChatId, '123456', 'text delivered to requested chat');

  const empty = await call(env, '/relay/text', {
    method: 'POST', headers: keyed({ 'Content-Type': 'application/json' }), body: '{}',
  });
  t.eq(empty.status, 400, 'empty text rejected');
}

// ---- Webhook：校验 secret 后转发到 NAS ----
{
  const seen = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => {
    if (String(url) === 'http://nas.test/webhook') {
      seen.push({ body: await new Response(init.body).text(), key: new Headers(init.headers).get('X-Relay-Key') });
      return Response.json({ ok: true, forwarded: true });
    }
    return realFetch(url, init);
  };

  const env = envFor({ NAS_URL: 'http://nas.test/', WEBHOOK_SECRET: 'wh' });
  const update = JSON.stringify({ update_id: 1 });

  const denied = await call(env, '/webhook', { method: 'POST', body: update });
  t.eq(denied.status, 403, 'webhook secret required');
  const ok = await call(env, '/webhook', {
    method: 'POST', headers: { 'X-Telegram-Bot-Api-Secret-Token': 'wh' }, body: update,
  });
  t.eq(ok.status, 200, 'forwarded ok');
  t.eq(seen.length, 1, 'nas received once');
  t.eq(seen[0].body, update, 'body preserved');
  t.eq(seen[0].key, KEY, 'relay key attached');

  const noNas = await call(envFor(), '/webhook', { method: 'POST', body: update });
  t.eq(noNas.status, 503, 'missing NAS_URL 503');
  globalThis.fetch = realFetch;
}

// ---- Bot 管理：测试连接 / 注册 Webhook / 查状态 / 解除 ----
{
  const env = envFor();
  const me = await call(env, '/relay/bot/me', { headers: keyed() });
  t.eq(me.status, 200, 'bot me ok');
  const meJson = await me.json();
  t.eq(meJson.bot.username, 'filego_test_bot', 'bot username');

  const chat = await call(env, '/relay/bot/chat', {
    method: 'POST', headers: keyed({ 'Content-Type': 'application/json' }), body: '{"chatId":"-100123"}',
  });
  t.eq(chat.status, 200, 'bot chat ok');
  t.eq((await chat.json()).chat.title, '存储频道', 'chat title resolved');

  const noChat = await call(env, '/relay/bot/chat', {
    method: 'POST', headers: keyed({ 'Content-Type': 'application/json' }), body: '{}',
  });
  t.eq(noChat.status, 200, 'chat falls back to env CHAT_ID');

  const noChatEnv = await call(envFor({ CHAT_ID: '' }), '/relay/bot/chat', {
    method: 'POST', headers: keyed({ 'Content-Type': 'application/json' }), body: '{}',
  });
  t.eq(noChatEnv.status, 400, 'missing chatId rejected');

  const reg = await call(env, '/relay/bot/webhook', {
    method: 'POST', headers: keyed({ 'Content-Type': 'application/json' }),
    body: JSON.stringify({ url: 'https://nas.test/webhook', secret: 'wh-secret' }),
  });
  t.eq(reg.status, 200, 'webhook registered');
  t.eq(tg.state.webhook.url, 'https://nas.test/webhook', 'webhook url stored');
  t.eq(tg.state.webhook.secret, 'wh-secret', 'webhook secret stored');
  t.ok(tg.state.webhook.allowedUpdates.includes('channel_post'), 'allowed updates include channel_post');

  const info = await call(env, '/relay/bot/webhook', { headers: keyed() });
  const infoJson = await info.json();
  t.eq(infoJson.webhook.url, 'https://nas.test/webhook', 'webhook info url');

  const insecure = await call(env, '/relay/bot/webhook', {
    method: 'POST', headers: keyed({ 'Content-Type': 'application/json' }),
    body: JSON.stringify({ url: 'http://nas.test/webhook' }),
  });
  t.eq(insecure.status, 400, 'http webhook url rejected');

  const del = await call(env, '/relay/bot/webhook', {
    method: 'POST', headers: keyed({ 'Content-Type': 'application/json' }), body: '{"delete":true}',
  });
  t.eq(del.status, 200, 'webhook deleted');
  t.eq(tg.state.webhook.url, '', 'webhook cleared');

  // NAS 随请求带来的 Token/Chat 优先于 Worker env
  const override = await call(env, '/relay/text', {
    method: 'POST',
    headers: keyed({ 'Content-Type': 'application/json', 'X-Chat-Id': '999888' }),
    body: JSON.stringify({ text: '带覆盖 chat' }),
  });
  t.eq(override.status, 200, 'text with chat override ok');
  t.eq(tg.state.lastChatId, '999888', 'chat id override wins');

  // Token 无效：Telegram 401 映射成 400 并给出可读提示
  const bad = envFor({ BOT_TOKEN: 'bad' });
  tg.failNext('getMe', 401, { description: 'Unauthorized' });
  const badRes = await call(bad, '/relay/bot/me', { headers: keyed() });
  t.eq(badRes.status, 400, 'invalid token → 400');
  t.ok((await badRes.json()).error.includes('Bot Token'), 'invalid token message');
}

t.done();
