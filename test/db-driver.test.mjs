// NAS 驱动：文件库持久化、外键级联、batch 事务这三件在原 D1 上由平台保证的事。
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openSqliteD1 } from '../src/db/driver.js';
import { __resetSchemaCache } from '../src/db/schema.js';
import { createAssert } from './helpers/assert.mjs';

const t = createAssert();
const dir = mkdtempSync(join(tmpdir(), 'filego-driver-'));
const file = join(dir, 'test.sqlite');

// ---- 文件库跨连接持久化 ----
{
  const a = openSqliteD1(file);
  await a.DB.prepare('CREATE TABLE kv (k TEXT PRIMARY KEY, v TEXT)').run();
  await a.DB.prepare('INSERT INTO kv (k, v) VALUES (?, ?)').bind('a', '1').run();
  a.db.close();

  const b = openSqliteD1(file);
  const row = await b.DB.prepare('SELECT v FROM kv WHERE k = ?').bind('a').first();
  t.eq(row.v, '1', 'row survives reopen');
  const mode = b.db.prepare('PRAGMA journal_mode').get().journal_mode;
  t.eq(String(mode).toLowerCase(), 'wal', 'file db uses WAL');
  b.db.close();
}

// ---- 外键级联与约束 ----
{
  __resetSchemaCache();
  const { DB, db } = openSqliteD1(join(dir, 'fk.sqlite'));
  await DB.prepare('CREATE TABLE parent (id TEXT PRIMARY KEY)').run();
  await DB.prepare('CREATE TABLE child (id TEXT PRIMARY KEY, pid TEXT NOT NULL REFERENCES parent(id) ON DELETE CASCADE)').run();
  await DB.prepare('INSERT INTO parent (id) VALUES (?)').bind('p1').run();
  await DB.prepare('INSERT INTO child (id, pid) VALUES (?, ?)').bind('c1', 'p1').run();

  let orphanRejected = false;
  try {
    await DB.prepare('INSERT INTO child (id, pid) VALUES (?, ?)').bind('c2', 'nope').run();
  } catch {
    orphanRejected = true;
  }
  t.eq(orphanRejected, true, 'foreign key rejects orphan');

  await DB.prepare('DELETE FROM parent WHERE id = ?').bind('p1').run();
  t.eq(db.prepare('SELECT COUNT(*) AS n FROM child').get().n, 0, 'cascade deletes child');
  db.close();
}

// ---- batch 原子性：一条失败整体回滚 ----
{
  const { DB, db } = openSqliteD1(join(dir, 'batch.sqlite'));
  await DB.prepare('CREATE TABLE k (id INTEGER PRIMARY KEY, v TEXT NOT NULL UNIQUE)').run();
  await DB.prepare('INSERT INTO k (v) VALUES (?)').bind('dup').run();

  let failed = false;
  try {
    await DB.batch([
      DB.prepare('INSERT INTO k (v) VALUES (?)').bind('one'),
      DB.prepare('INSERT INTO k (v) VALUES (?)').bind('dup'),
    ]);
  } catch {
    failed = true;
  }
  t.eq(failed, true, 'batch fails on unique violation');
  t.eq(db.prepare('SELECT COUNT(*) AS n FROM k').get().n, 1, 'batch rolled back earlier insert');

  const ok = await DB.batch([
    DB.prepare('INSERT INTO k (v) VALUES (?)').bind('two'),
    DB.prepare('SELECT COUNT(*) AS n FROM k'),
  ]);
  t.eq(ok[0].meta.changes, 1, 'batch run returns meta.changes');
  t.eq(ok[1].results[0].n, 2, 'batch select returns rows');
  db.close();
}

rmSync(dir, { recursive: true, force: true });
t.done();
