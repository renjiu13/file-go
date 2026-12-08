// 安装向导接口：只在“未安装”时开放。
// 安装完成后写 meta.installed=1，之后 /setup 会跳回首页，配置改到个人中心。

import { json } from '../utils.js';
import { isValidRelayUrl, normalizeBaseUrl } from '../config.js';
import { issueSession, isSecureRequest, sessionCookie } from '../auth.js';
import { isInstalled, makeCredentials, markInstalled, saveSettings } from '../settings.js';
import { renderSetup } from '../page/setup.js';

const NO_STORE = { 'Cache-Control': 'no-store' };

function html(body) {
  return new Response(body, {
    status: 200,
    headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' },
  });
}

export function handleSetupPage() {
  return html(renderSetup());
}

// 同源校验：安装接口没有 CSRF token 可依托，用 Origin 兜底
function sameOrigin(request) {
  const origin = request.headers.get('Origin');
  if (!origin) return true;
  try {
    return origin === new URL(request.url).origin;
  } catch {
    return false;
  }
}

export async function pingRelay(relayUrl, relayKey) {
  const base = normalizeBaseUrl(relayUrl);
  if (!isValidRelayUrl(base)) return { ok: false, error: '中继地址不是合法的 http(s) 地址' };
  if (!relayKey || String(relayKey).length < 16) return { ok: false, error: '中继密钥至少 16 个字符' };
  const started = Date.now();
  try {
    const res = await fetch(base + '/relay/ping', {
      headers: { 'X-Relay-Key': String(relayKey) },
      signal: AbortSignal.timeout(8000),
    });
    if (res.ok) return { ok: true, latency: Date.now() - started };
    if (res.status === 401 || res.status === 403) {
      return { ok: false, error: '中继拒绝（HTTP ' + res.status + '）：密钥与 Worker 的 RELAY_KEY 不一致' };
    }
    if (res.status === 404) {
      return { ok: false, error: '中继返回 404：这个地址不是 File-Go 中继，或 Worker 还是旧版本' };
    }
    return { ok: false, error: '中继返回 HTTP ' + res.status };
  } catch (err) {
    const cause = err && err.cause;
    const why = (cause && (cause.code || cause.message)) || err.name || err.message;
    return { ok: false, error: '无法连接中继：' + why };
  }
}

export async function handleSetupTest(env, request) {
  if (await isInstalled(env)) return json({ ok: false, error: '已经安装过了' }, 409, NO_STORE);
  if (!sameOrigin(request)) return json({ ok: false, error: '来源不合法' }, 403, NO_STORE);
  let body;
  try {
    body = await request.json();
  } catch {
    return json({ ok: false, error: '请求格式错误' }, 400, NO_STORE);
  }
  const result = await pingRelay(body && body.relayUrl, body && body.relayKey);
  return json(result, result.ok ? 200 : 400, NO_STORE);
}

export async function handleSetupSubmit(env, request) {
  if (await isInstalled(env)) return json({ ok: false, error: '已经安装过了' }, 409, NO_STORE);
  if (!sameOrigin(request)) return json({ ok: false, error: '来源不合法' }, 403, NO_STORE);

  let body;
  try {
    body = await request.json();
  } catch {
    return json({ ok: false, error: '请求格式错误' }, 400, NO_STORE);
  }
  const relayUrl = normalizeBaseUrl(body && body.relayUrl);
  const relayKey = String((body && body.relayKey) || '').trim();
  const password = String((body && body.password) || '');

  if (!isValidRelayUrl(relayUrl)) return json({ ok: false, errors: ['请填写合法的中继地址'] }, 400, NO_STORE);
  if (relayKey.length < 16) return json({ ok: false, errors: ['中继密钥至少 16 个字符'] }, 400, NO_STORE);
  if (password.length < 6) return json({ ok: false, errors: ['管理员密码至少 6 位'] }, 400, NO_STORE);

  const saved = await saveSettings(env, {
    RELAY_URL: relayUrl,
    RELAY_KEY: relayKey,
    SITE_NAME: String((body && body.siteName) || '').trim().slice(0, 40) || 'File-Go!',
    PUBLIC_READ: body && body.publicRead ? '1' : '0',
  });
  if (!saved.ok) return json(saved, 400, NO_STORE);

  const creds = await makeCredentials(password);
  await saveSettings(env, creds);
  await markInstalled(env);

  // 安装完直接给一个会话，省一次登录
  const token = await issueSession(env);
  const cookie = sessionCookie(env, token, isSecureRequest(request));
  return json({ ok: true }, 200, { ...NO_STORE, 'Set-Cookie': cookie });
}
