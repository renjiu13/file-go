// 运行时配置层：把 settings 表里的值映射到 env 上。
//
// 顺序：进程环境变量（.env / docker）打底，数据库里的值覆盖。
// 安装向导写库后不需要重启：saveSettings() 会立刻改内存里的同一个 env 对象。
// HOST / PORT / DB_PATH 例外——它们在打开数据库之前就要用到，仍从环境变量读。

import { hashPassword, parsePasswordHash, toBase64Url } from './auth.js';
import { isValidRelayUrl, normalizeBaseUrl } from './config.js';
import { getMeta, putSettings, readSettings, setMeta } from './db/settings.js';

// 可以存进数据库的配置键（其余键如 HOST/PORT/DB_PATH 仍只认环境变量）
export const CONFIG_KEYS = [
  'RELAY_URL',
  'RELAY_KEY',
  'PASSWORD_HASH',
  'SESSION_SECRET',
  'BOT_TOKEN',
  'BOT_OWNER_ID',
  'BOT_MAX_FILE_SIZE',
  'CHAT_ID',
  'PUBLIC_URL',
  'WEBHOOK_SECRET',
  'TELEGRAM_ALLOWED_USERS',
  'WEBDAV_USER',
  'WEBDAV_PASS',
  'PUBLIC_READ',
  'SESSION_TTL_HOURS',
  'SITE_NAME',
  'BACKUP_AUTO',
  'BACKUP_KEEP',
  'BACKUP_INTERVAL_HOURS',
];

export const DEFAULTS = {
  SITE_NAME: 'File-Go!',
  BACKUP_AUTO: '0',
  BACKUP_KEEP: '7',
  BACKUP_INTERVAL_HOURS: '24',
};

function applyValue(env, key, value) {
  if (value === undefined || value === null || String(value) === '') delete env[key];
  else env[key] = String(value);
}

// 把库里的值覆盖到 env 上；返回读到的设置。
export async function applySettings(env) {
  const rows = await readSettings(env);
  for (const key of CONFIG_KEYS) {
    if (key in rows) applyValue(env, key, rows[key]);
  }
  for (const [key, value] of Object.entries(DEFAULTS)) {
    if (!env[key]) env[key] = value;
  }
  env.__settingsApplied = true;
  return rows;
}

// 每个 env 对象只应用一次；saveSettings 之后会置位，避免重复查询。
export async function ensureSettings(env) {
  if (env.__settingsApplied) return;
  await applySettings(env);
}

// 是否已完成安装：meta.installed=1，或旧部署在环境变量里已有中继配置。
// 旧部署保持可用，不需要重新走安装向导。
export async function isInstalled(env) {
  if (env.__installed) return true;
  if ((await getMeta(env, 'installed')) === '1') {
    env.__installed = true;
    return true;
  }
  if (env.RELAY_URL && env.RELAY_KEY) {
    await setMeta(env, 'installed', '1');
    env.__installed = true;
    return true;
  }
  return false;
}

export async function markInstalled(env) {
  await setMeta(env, 'installed', '1');
  env.__installed = true;
}

// 校验并保存一批配置；返回值 { ok, errors, saved }。
// 只接受 CONFIG_KEYS 里的键，其它键静默忽略，避免写进垃圾数据。
export async function saveSettings(env, patch, opts = {}) {
  const errors = [];
  const clean = {};

  for (const [key, raw] of Object.entries(patch || {})) {
    if (!CONFIG_KEYS.includes(key)) continue;
    let value = raw == null ? '' : String(raw).trim();

    if (key === 'RELAY_URL') {
      value = normalizeBaseUrl(value);
      if (value && !isValidRelayUrl(value)) errors.push('中继地址不是合法的 http(s) 地址');
    } else if (key === 'RELAY_KEY') {
      if (value && value.length < 16) errors.push('中继密钥至少 16 个字符');
    } else if (key === 'PASSWORD_HASH') {
      if (value && !parsePasswordHash(value)) errors.push('口令哈希格式不合法');
    } else if (key === 'PUBLIC_READ' || key === 'BACKUP_AUTO') {
      value = value === '1' || value === 'true' || value === 'on' ? '1' : '0';
    } else if (key === 'BOT_TOKEN') {
      if (value && !/^\d{5,}:[A-Za-z0-9_-]{20,}$/.test(value)) {
        errors.push('Bot Token 格式不对，应形如 123456789:AAExxxxxxxxxxxxxxxxxxxxxxxxxxx');
      }
    } else if (key === 'BOT_OWNER_ID') {
      if (value && !/^\d{5,20}$/.test(value)) {
        errors.push('Bot 所有者 ID 应为数字 Telegram 用户 ID（如 123456789）');
      }
    } else if (key === 'BOT_MAX_FILE_SIZE') {
      const n = Number(value);
      if (value && (!Number.isInteger(n) || n <= 0 || n > 20 * 1024 * 1024)) {
        errors.push('Bot 文件大小上限必须在 1 到 20 MB 之间');
      }
    } else if (key === 'CHAT_ID') {
      if (value && !/^(-?\d+|@[A-Za-z][A-Za-z0-9_]{3,})$/.test(value)) {
        errors.push('Chat ID 应为数字（如 -1001234567890）或 @频道用户名');
      }
    } else if (key === 'PUBLIC_URL') {
      value = normalizeBaseUrl(value);
      if (value && !isValidRelayUrl(value)) errors.push('公网地址不是合法的 http(s) 地址');
    } else if (key === 'WEBHOOK_SECRET') {
      if (value && !/^[A-Za-z0-9_-]{1,256}$/.test(value)) {
        errors.push('Webhook Secret 只能包含字母、数字、下划线和连字符，长度 1–256');
      }
    } else if (key === 'TELEGRAM_ALLOWED_USERS') {
      value = value.replace(/[^0-9,\s]/g, '').replace(/\s+/g, ' ').trim();
    } else if (key === 'BACKUP_KEEP' || key === 'BACKUP_INTERVAL_HOURS' || key === 'SESSION_TTL_HOURS') {
      const n = Number(value);
      if (!Number.isInteger(n) || n <= 0) errors.push(`${key} 必须是正整数`);
    } else if (key === 'SITE_NAME') {
      value = value.slice(0, 40);
    }

    clean[key] = value;
  }

  if (errors.length) return { ok: false, errors };
  if (!Object.keys(clean).length) return { ok: true, saved: 0 };

  await putSettings(env, clean);
  for (const [key, value] of Object.entries(clean)) applyValue(env, key, value);
  env.__settingsApplied = true;
  return { ok: true, saved: Object.keys(clean).length, values: clean };
}

// 生成一组全新的登录口令与会话密钥
export async function makeCredentials(password) {
  const hash = await hashPassword(String(password));
  const secret = toBase64Url(crypto.getRandomValues(new Uint8Array(32)));
  return { PASSWORD_HASH: hash, SESSION_SECRET: secret };
}

// 给页面用的脱敏配置
function mask(value) {
  const s = String(value || '');
  return s ? '••••••' + s.slice(-4) : '';
}

// 注册 Webhook 的默认地址：优先本站公网地址（Telegram 直连），否则走中继转发
export function webhookUrlFor(env) {
  const base = String(env.PUBLIC_URL || env.RELAY_URL || '').replace(/\/+$/, '');
  return base ? base + '/webhook' : '';
}

export function publicConfig(env) {
  const key = String(env.RELAY_KEY || '');
  return {
    siteName: env.SITE_NAME || DEFAULTS.SITE_NAME,
    relayUrl: env.RELAY_URL || '',
    relayKeyMasked: key ? '••••••••' + key.slice(-4) : '',
    hasRelayKey: !!key,
    loginEnabled: !!(env.PASSWORD_HASH && env.SESSION_SECRET),
    publicRead: String(env.PUBLIC_READ || '0') === '1',
    webdavEnabled: !!(env.WEBDAV_USER && env.WEBDAV_PASS),
    backupAuto: String(env.BACKUP_AUTO || '0') === '1',
    backupKeep: Number(env.BACKUP_KEEP || DEFAULTS.BACKUP_KEEP),
    backupIntervalHours: Number(env.BACKUP_INTERVAL_HOURS || DEFAULTS.BACKUP_INTERVAL_HOURS),
    // Telegram 机器人
    botTokenMasked: mask(env.BOT_TOKEN),
    hasBotToken: !!env.BOT_TOKEN,
    botOwnerId: env.BOT_OWNER_ID || '',
    botMaxFileSize: Number(env.BOT_MAX_FILE_SIZE) > 0 ? Number(env.BOT_MAX_FILE_SIZE) : 20 * 1024 * 1024,
    chatId: env.CHAT_ID || '',
    publicUrl: env.PUBLIC_URL || '',
    webhookSecretMasked: mask(env.WEBHOOK_SECRET),
    hasWebhookSecret: !!env.WEBHOOK_SECRET,
    allowedUsers: env.TELEGRAM_ALLOWED_USERS || '',
    webhookUrl: webhookUrlFor(env),
    telegramReady: !!(env.BOT_TOKEN && env.CHAT_ID && env.RELAY_URL && env.RELAY_KEY),
    telegramMode: env.PUBLIC_URL ? 'direct' : 'relay',
  };
}
