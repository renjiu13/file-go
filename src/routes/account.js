// 个人中心接口：站点设置、中继、改密码、备份与恢复、重启。
// 所有接口都在登录会话之后；写操作由 index.js 的全局鉴权门统一校验 CSRF。

import { json } from '../utils.js';
import {
  currentSession,
  hashPassword,
  isSecureRequest,
  issueSession,
  sessionCookie,
  verifyPassword,
} from '../auth.js';
import { publicConfig, saveSettings } from '../settings.js';
import { createBackup, downloadBackup, getBackup, listBackups, stageRestore } from '../backup.js';
import { deleteMessages } from '../relay-client.js';
import { renderAccount } from '../page/account.js';

const NO_STORE = { 'Cache-Control': 'no-store' };

function redirect(location) {
  return new Response(null, {
    status: 302,
    headers: { Location: location, 'Cache-Control': 'no-store' },
  });
}

export async function handleAccountPage(env, request) {
  const session = await currentSession(env, request);
  if (!session.ok) return redirect('/login?next=%2Faccount');
  return new Response(renderAccount(publicConfig(env)), {
    headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' },
  });
}

async function storageStats(env) {
  const live = await env.DB.prepare(
    `SELECT COUNT(*) AS files, COALESCE(SUM(size), 0) AS bytes
     FROM nodes WHERE kind = 'file' AND status = 'ready' AND deleted_at IS NULL`
  ).first();
  const trash = await env.DB.prepare(
    `SELECT COUNT(*) AS files FROM nodes
     WHERE kind = 'file' AND status = 'ready' AND deleted_at IS NOT NULL`
  ).first();
  const parts = await env.DB.prepare('SELECT COUNT(*) AS n FROM file_parts').first();
  return {
    files: Number((live && live.files) || 0),
    bytes: Number((live && live.bytes) || 0),
    trashed: Number((trash && trash.files) || 0),
    parts: Number((parts && parts.n) || 0),
  };
}

export async function handleAccountInfo(env) {
  return json(
    {
      ok: true,
      config: publicConfig(env),
      stats: await storageStats(env),
      backups: await listBackups(env),
    },
    200,
    NO_STORE,
  );
}

export async function handleAccountSettings(env, request) {
  let body;
  try {
    body = await request.json();
  } catch {
    return json({ ok: false, error: '请求格式错误' }, 400, NO_STORE);
  }
  const patch = {};
  const map = {
    siteName: 'SITE_NAME',
    publicRead: 'PUBLIC_READ',
    backupAuto: 'BACKUP_AUTO',
    backupKeep: 'BACKUP_KEEP',
    backupIntervalHours: 'BACKUP_INTERVAL_HOURS',
  };
  for (const [field, key] of Object.entries(map)) {
    if (body && field in body) patch[key] = body[field];
  }
  if (!Object.keys(patch).length) return json({ ok: false, error: '没有可保存的项' }, 400, NO_STORE);
  const saved = await saveSettings(env, patch);
  return json(saved, saved.ok ? 200 : 400, NO_STORE);
}

export async function handleAccountRelay(env, request) {
  let body;
  try {
    body = await request.json();
  } catch {
    return json({ ok: false, error: '请求格式错误' }, 400, NO_STORE);
  }
  const relayUrl = String((body && body.relayUrl) || '').trim();
  const relayKey = String((body && body.relayKey) || '').trim();
  const effectiveKey = relayKey || String(env.RELAY_KEY || '');

  const { pingRelay } = await import('./setup.js');
  const probe = await pingRelay(relayUrl, effectiveKey);
  if (!probe.ok) return json({ ok: false, error: probe.error }, 400, NO_STORE);

  const patch = { RELAY_URL: relayUrl };
  if (relayKey) patch.RELAY_KEY = relayKey;
  const saved = await saveSettings(env, patch);
  return json({ ok: saved.ok, errors: saved.errors, latency: probe.latency }, saved.ok ? 200 : 400, NO_STORE);
}

export async function handleAccountPassword(env, request) {
  let body;
  try {
    body = await request.json();
  } catch {
    return json({ ok: false, error: '请求格式错误' }, 400, NO_STORE);
  }
  const current = String((body && body.current) || '');
  const next = String((body && body.next) || '');
  if (!(await verifyPassword(env, current))) {
    return json({ ok: false, error: '当前密码不正确' }, 400, NO_STORE);
  }
  if (next.length < 6) return json({ ok: false, error: '新密码至少 6 位' }, 400, NO_STORE);

  const hash = await hashPassword(next);
  const saved = await saveSettings(env, { PASSWORD_HASH: hash });
  if (!saved.ok) return json({ ok: false, error: (saved.errors || []).join('；') }, 400, NO_STORE);

  // 会话签名混入了口令哈希：换发一个，让当前浏览器保持登录、其它设备失效
  const token = await issueSession(env);
  const cookie = sessionCookie(env, token, isSecureRequest(request));
  return json({ ok: true }, 200, { ...NO_STORE, 'Set-Cookie': cookie });
}

export async function handleBackupCreate(env) {
  try {
    const backup = await createBackup(env, 'manual');
    return json({ ok: true, backup }, 200, NO_STORE);
  } catch (err) {
    console.error('备份失败：', err);
    return json({ ok: false, error: err.message || '备份失败' }, 500, NO_STORE);
  }
}

export async function handleBackupList(env) {
  return json({ ok: true, backups: await listBackups(env) }, 200, NO_STORE);
}

export async function handleBackupDelete(env, url) {
  const id = url.searchParams.get('id') || '';
  const item = await getBackup(env, id);
  if (!item) return json({ ok: false, error: '备份不存在' }, 404, NO_STORE);
  try {
    if (item.messageId) await deleteMessages(env, [item.messageId]);
  } catch (err) {
    console.warn('删除备份消息失败（忽略）：', err.message);
  }
  await env.DB.prepare('DELETE FROM backups WHERE id = ?').bind(id).run();
  return json({ ok: true, deleted: id }, 200, NO_STORE);
}

export async function handleBackupDownload(env, id) {
  const item = await getBackup(env, id);
  if (!item) return json({ ok: false, error: '备份不存在' }, 404, NO_STORE);
  const res = await downloadBackup(env, id);
  if (!res || !res.ok || !res.body) return json({ ok: false, error: '从 Telegram 取回备份失败' }, 502, NO_STORE);
  return new Response(res.body, {
    status: 200,
    headers: {
      'Content-Type': 'application/gzip',
      'Content-Length': String(item.size),
      'Content-Disposition': `attachment; filename="${item.name}"`,
      'Cache-Control': 'no-store',
    },
  });
}

export async function handleBackupRestore(env, id) {
  try {
    const staged = await stageRestore(env, id);
    return json({ ok: true, staged: true, size: staged.size, name: staged.name, restartRequired: true }, 200, NO_STORE);
  } catch (err) {
    return json({ ok: false, error: err.message || '恢复失败' }, 500, NO_STORE);
  }
}

// 重启：只在真实进程里生效；测试用 FILE_GO_NO_EXIT=1 关掉
export function handleRestart(env) {
  if (String(env.FILE_GO_NO_EXIT || '') === '1' || typeof process === 'undefined') {
    return json({ ok: true, restarting: false }, 200, NO_STORE);
  }
  setTimeout(() => process.exit(0), 400);
  return json({ ok: true, restarting: true }, 200, NO_STORE);
}
