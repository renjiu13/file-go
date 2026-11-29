// 把 node:sqlite 包装成 D1 风格的 prepare/bind/run/first/all/batch 接口，
// 让数据层不直接依赖 Node 的 sqlite 句柄，也让旧的 D1 语句可以原样运行。
import { DatabaseSync } from 'node:sqlite';

export function openSqliteD1(path) {
  const db = new DatabaseSync(path);
  // Workers D1 默认开启外键约束；node:sqlite 默认关闭，不开会让 ON DELETE CASCADE 静默失效
  db.exec('PRAGMA foreign_keys = ON');
  db.exec('PRAGMA busy_timeout = 5000');
  // 文件库开 WAL，读写不互斥；内存库设 WAL 只会返回 memory，无副作用
  db.exec('PRAGMA journal_mode = WAL');

  const DB = {
    prepare(sql) {
      let args = [];
      return {
        bind(...a) { args = a; return this; },
        async run() {
          const r = db.prepare(sql).run(...args);
          return { meta: { changes: Number(r.changes) } };
        },
        async first() { return db.prepare(sql).get(...args) ?? null; },
        async all() { return { results: db.prepare(sql).all(...args) }; },
        async _auto() { return /^\s*(SELECT|WITH)/i.test(sql) ? this.all() : this.run(); },
      };
    },
    // 与 D1 的 batch 语义保持一致：中途失败整体回滚
    async batch(stmts) {
      db.exec('BEGIN');
      try {
        const out = [];
        for (const s of stmts) out.push(await s._auto());
        db.exec('COMMIT');
        return out;
      } catch (err) {
        try { db.exec('ROLLBACK'); } catch { /* 事务可能已自动结束 */ }
        throw err;
      }
    },
  };
  return { DB, db };
}
