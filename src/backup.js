// 数据库备份：VACUUM INTO 快照 → gzip → 通过中继上传成 Telegram 文档。
//
// 备份文件本身就是一个完整的 .sqlite.gz：恢复时替换数据库文件即可，
// 站点配置（settings 表）也在里面，所以换机器只要带走一份备份。
// 记录写在 backups 表里，file_id 指向频道消息；删除备份会顺带删除频道消息。

import { createHash, randomUUID } from 'node:crypto';
import {
  closeSync,
  createReadStream,
  createWriteStream,
  existsSync,
  mkdirSync,
  openSync,
  readSync,
  statSync,
  unlinkSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { createGunzip, createGzip } from 'node:zlib';
import { genShortId } from './utils.js';
import { deleteMessages, downloadPart, uploadPart } from './relay-client.js';

const SQLITE_MAGIC = 'SQLite format 3\0';
const DEFAULT_KEEP = 7;

function dbPath(env) {
  const p = String(env.DB_PATH || '').trim();
  if (!p || p === ':memory:') throw new Error('内存数据库不支持备份');
  return p;
}

export function backupDir(env) {
  return join(dirname(dbPath(env)), 'backups');
}

function stamp(date) {
  const d = date || new Date();
  const p = (n) => String(n).padStart(2, '0');
  return (
    d.getFullYear() +
    p(d.getMonth() + 1) +
    p(d.getDate()) +
    '-' +
    p(d.getHours()) +
    p(d.getMinutes()) +
    p(d.getSeconds())
  );
}

function mapBackup(row) {
  if (!row) return null;
  return {
    id: row.id,
    fileId: row.file_id,
    messageId: row.message_id,
    name: row.name,
    size: row.size,
    sha256: row.sha256,
    kind: row.kind,
    createdAt: row.created_at,
  };
}

// 只读前 16 字节判断是不是 SQLite 文件，不把整份备份读进内存
export function hasSqliteMagic(path) {
  let fd;
  try {
    fd = openSync(path, 'r');
    const buf = Buffer.alloc(16);
    const n = readSync(fd, buf, 0, 16, 0);
    return n === 16 && buf.toString('latin1') === SQLITE_MAGIC;
  } catch {
    return false;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

async function sha256File(path) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest('hex');
}

export async function listBackups(env, limit = 50) {
  const rows = await env.DB.prepare(
    'SELECT * FROM backups ORDER BY created_at DESC LIMIT ?'
  ).bind(limit).all();
  return (rows.results || []).map(mapBackup);
}

export async function getBackup(env, id) {
  const row = await env.DB.prepare('SELECT * FROM backups WHERE id = ?').bind(id).first();
  return mapBackup(row);
}

export async function latestBackup(env) {
  const row = await env.DB.prepare(
    'SELECT * FROM backups ORDER BY created_at DESC LIMIT 1'
  ).first();
  return mapBackup(row);
}

// 只保留最近 N 份（BackupKeep），多出来的连同 Telegram 消息一起清掉。
// 删消息失败不影响本地记录清理：频道里留一条孤儿文档可以接受。
async function pruneBackups(env, keep) {
  const limit = Number(keep) > 0 ? Number(keep) : DEFAULT_KEEP;
  const rows = await env.DB.prepare(
    'SELECT * FROM backups ORDER BY created_at DESC'
  ).all();
  const all = (rows.results || []).map(mapBackup);
  const extra = all.slice(limit);
  for (const item of extra) {
    try {
      if (item.messageId) await deleteMessages(env, [item.messageId]);
    } catch (err) {
      console.warn('删除旧备份消息失败（忽略）：', err.message);
    }
    await env.DB.prepare('DELETE FROM backups WHERE id = ?').bind(item.id).run();
  }
  return extra.length;
}

// 生成一份备份并上传到 Telegram；返回备份记录。
export async function createBackup(env, kind = 'manual') {
  const dir = backupDir(env);
  mkdirSync(dir, { recursive: true });

  const token = randomUUID().slice(0, 8);
  const rawPath = join(dir, `.snapshot-${token}.sqlite`);
  const gzPath = join(dir, `.snapshot-${token}.sqlite.gz`);
  const name = `file-go-backup-${stamp()}.sqlite.gz`;

  try {
    // VACUUM INTO 生成一致性快照：WAL 下的并发读也是安全的
    await env.DB.prepare(`VACUUM INTO '${rawPath.replace(/'/g, "''")}'`).run();
    await pipeline(createReadStream(rawPath), createGzip({ level: 9 }), createWriteStream(gzPath));

    const size = statSync(gzPath).size;
    const sha256 = await sha256File(gzPath);
    const uploaded = await uploadPart(env, createReadStream(gzPath), size, name);

    const id = genShortId(16);
    await env.DB.prepare(
      `INSERT INTO backups (id, file_id, message_id, name, size, sha256, kind, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
    ).bind(id, uploaded.fileId, uploaded.messageId ?? null, name, size, sha256, kind, Date.now()).run();

    await pruneBackups(env, env.BACKUP_KEEP);
    return getBackup(env, id);
  } finally {
    for (const p of [rawPath, gzPath]) {
      try { if (existsSync(p)) unlinkSync(p); } catch { /* 忽略清理失败 */ }
    }
  }
}

// 自动备份：由 5 分钟一次的清理定时器调用，只有到点才真正执行
export async function maybeAutoBackup(env, now = Date.now()) {
  if (String(env.BACKUP_AUTO || '0') !== '1') return null;
  const hours = Number(env.BACKUP_INTERVAL_HOURS) > 0 ? Number(env.BACKUP_INTERVAL_HOURS) : 24;
  const last = await latestBackup(env);
  if (last && now - last.createdAt < hours * 3600 * 1000) return null;
  try {
    return await createBackup(env, 'auto');
  } catch (err) {
    console.error('自动备份失败：', err.message);
    return null;
  }
}

// 下载备份：从频道取回整份文件（备份通常只有几 MB，一次性取完即可）
export async function downloadBackup(env, id) {
  const item = await getBackup(env, id);
  if (!item) return null;
  return downloadPart(env, item.fileId, 0, Math.max(0, item.size - 1));
}

// 恢复：把备份解压成 .sqlite 落到 <DB_PATH>.restore，重启时由 server.mjs 换入。
// 不在运行中直接替换数据库文件，避免 WAL 和打开的句柄把库写坏。
export async function stageRestore(env, id) {
  const item = await getBackup(env, id);
  if (!item) throw new Error('备份不存在');
  const target = dbPath(env) + '.restore';
  const gzPath = target + '.gz';
  const res = await downloadBackup(env, id);
  if (!res || !res.ok || !res.body) throw new Error('从 Telegram 取回备份失败');

  const { Readable } = await import('node:stream');
  try {
    await pipeline(Readable.fromWeb(res.body), createWriteStream(gzPath));
    await pipeline(createReadStream(gzPath), createGunzip(), createWriteStream(target));
  } finally {
    try { if (existsSync(gzPath)) unlinkSync(gzPath); } catch { /* 忽略 */ }
  }

  if (!hasSqliteMagic(target)) {
    try { unlinkSync(target); } catch { /* 忽略 */ }
    throw new Error('备份文件不是有效的 SQLite 数据库');
  }
  return { path: target, size: item.size, name: item.name };
}
