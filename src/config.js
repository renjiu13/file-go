// NAS 侧的配置入口：默认值、环境变量校验与中继地址规范化。
// server.mjs 与 setup 向导共用这里，避免两处校验规则悄悄漂移。
import { parsePasswordHash } from './auth.js';

export const DEFAULT_HOST = '127.0.0.1';
export const DEFAULT_PORT = 8080;
export const DEFAULT_DB_PATH = 'data/filego.sqlite';

// 是否信任反向代理发来的 X-Forwarded-For / X-Forwarded-Proto 头。
// 放在 Cloudflare Tunnel / Nginx / Caddy 后面时设为 1，否则限速 IP 和 Secure Cookie 判断会不准。
// 直接暴露在公网时保持 0，防止伪造 X-Forwarded-For 绕过登录限速。
export const DEFAULT_TRUST_PROXY = false;

// 网页分片固定 16 MiB，留出 JSON / 表单余量；超过这个值直接 413，避免整段读进内存。
export const MAX_REQUEST_BYTES = 20 * 1024 * 1024;

export function normalizeBaseUrl(value) {
  return String(value || '').trim().replace(/\/+$/, '');
}

export function isValidRelayUrl(value) {
  try {
    const url = new URL(String(value || '').trim());
    return url.protocol === 'https:' || url.protocol === 'http:';
  } catch {
    return false;
  }
}

export function parsePort(value) {
  if (value === undefined || value === null || String(value).trim() === '') return DEFAULT_PORT;
  const port = Number(value);
  return Number.isInteger(port) && port >= 1 && port <= 65535 ? port : null;
}

export function readServerSettings(env) {
  const trustProxyRaw = String(env.TRUST_PROXY || '').trim();
  return {
    host: String(env.HOST || '').trim() || DEFAULT_HOST,
    port: parsePort(env.PORT),
    dbPath: String(env.DB_PATH || '').trim() || DEFAULT_DB_PATH,
    trustProxy: trustProxyRaw === '1' || trustProxyRaw === 'true' || trustProxyRaw === 'yes',
  };
}

export function validateEnv(env) {
  const errors = [];
  const warnings = [];

  const relayUrl = String(env.RELAY_URL || '').trim();
  const relayKey = String(env.RELAY_KEY || '').trim();
  if (!relayUrl || !relayKey) {
    const missing = [];
    if (!relayUrl) missing.push('RELAY_URL');
    if (!relayKey) missing.push('RELAY_KEY');
    errors.push('缺少环境变量：' + missing.join('、') + '。NAS 需要指向 Worker 中继（见 .env.example）。');
  } else if (!isValidRelayUrl(relayUrl)) {
    errors.push('RELAY_URL 不是合法的 http(s) 地址：' + relayUrl);
  }

  const hash = String(env.PASSWORD_HASH || '').trim();
  const secret = String(env.SESSION_SECRET || '').trim();
  if (!!hash !== !!secret) {
    errors.push('登录配置不完整：PASSWORD_HASH 与 SESSION_SECRET 必须同时设置（或同时留空）。');
  } else if (hash && !parsePasswordHash(hash)) {
    errors.push(
      'PASSWORD_HASH 格式不合法。若通过 docker compose 传入，请用单引号包住整个值：\n' +
        "  PASSWORD_HASH='pbkdf2-sha256$...'",
    );
  }

  const davUser = String(env.WEBDAV_USER || '').trim();
  const davPass = String(env.WEBDAV_PASS || '');
  if (!!davUser !== !!davPass) {
    warnings.push('WEBDAV_USER / WEBDAV_PASS 只设置了一项，WebDAV 不会启用。');
  }

  return { errors, warnings };
}
