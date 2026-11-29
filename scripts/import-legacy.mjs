// 导入旧 D1 导出的 SQL 到 NAS 的 SQLite 文件。
//
// 用法（先停掉 file-go 服务）：
//   node scripts/import-legacy.mjs legacy.sql
//   DB_PATH=/data/filego.sqlite node scripts/import-legacy.mjs legacy.sql
//
// 目标库必须不存在：避免覆盖正在使用的数据。导入成功后会再跑一次
// initSchema，把缺的列/索引补齐；导出里若只有旧 files/dirs 表，
// 也会在这次初始化里迁移成 nodes/file_parts。
import { existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { openSqliteD1 } from '../src/db/driver.js';
import { initSchema } from '../src/db/schema.js';

const sqlPath = resolve(process.argv[2] || 'legacy.sql');
const dbPath = resolve(process.env.DB_PATH || 'data/filego.sqlite');

if (!existsSync(sqlPath)) {
  console.error('找不到 SQL 文件：' + sqlPath);
  console.error('用法：node scripts/import-legacy.mjs <legacy.sql>');
  process.exit(1);
}
if (existsSync(dbPath)) {
  console.error('目标库已存在：' + dbPath);
  console.error('请先停掉服务并备份/移走旧库，或换一个 DB_PATH 再导入。');
  process.exit(1);
}

mkdirSync(dirname(dbPath), { recursive: true });
const { DB, db } = openSqliteD1(dbPath);

function cleanup() {
  try { db.close(); } catch { /* 已关闭 */ }
  for (const suffix of ['', '-wal', '-shm']) rmSync(dbPath + suffix, { force: true });
}

try {
  db.exec(readFileSync(sqlPath, 'utf8'));
  await initSchema({ DB });

  const count = async (sql, ...args) =>
    Number((await DB.prepare(sql).bind(...args).first())?.n || 0);

  const dirs = await count("SELECT COUNT(*) AS n FROM nodes WHERE kind = 'dir' AND deleted_at IS NULL");
  const files = await count("SELECT COUNT(*) AS n FROM nodes WHERE kind = 'file' AND deleted_at IS NULL");
  let trashed = 0;
  try {
    trashed = await count('SELECT COUNT(*) AS n FROM files WHERE is_deleted = 1');
  } catch {
    /* 导出里没有旧 files 表时忽略 */
  }

  db.close();
  console.log('导入完成：目录 ' + dirs + ' 个，文件 ' + files + ' 个。');
  if (trashed) console.log('旧回收站 ' + trashed + ' 条按设计不迁移（网页里看不到）。');
  console.log('');
  console.log('请删除 ' + sqlPath + '（含完整目录元数据），并检查是否残留 *.empty 临时文件。');
} catch (err) {
  console.error('导入失败：' + (err.message || err));
  cleanup();
  process.exit(1);
}
