// settings 表：站点配置存库，.env 只作为迁移期的兜底。
//
// 值的键名与原来的环境变量同名（RELAY_URL / RELAY_KEY / PASSWORD_HASH …），
// 这样现有读 env 的代码一行都不用改：启动时把库里的值写回 env 即可。
// 空字符串表示“未设置”，应用时会从 env 上删掉该键（用于停用 WebDAV 之类）。

export async function readSettings(env) {
  const rows = await env.DB.prepare('SELECT key, value FROM settings').all();
  const out = {};
  for (const row of rows.results || []) out[row.key] = row.value;
  return out;
}

export async function getSetting(env, key) {
  const row = await env.DB.prepare('SELECT value FROM settings WHERE key = ?').bind(key).first();
  return row ? row.value : null;
}

export async function putSettings(env, patch) {
  const now = Date.now();
  const stmts = Object.entries(patch).map(([key, value]) =>
    env.DB.prepare(
      `INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`
    ).bind(key, String(value == null ? '' : value), now)
  );
  if (stmts.length) await env.DB.batch(stmts);
}

export async function getMeta(env, key) {
  const row = await env.DB.prepare('SELECT v FROM meta WHERE k = ?').bind(key).first();
  return row ? row.v : null;
}

export async function setMeta(env, key, value) {
  await env.DB.prepare(
    `INSERT INTO meta (k, v) VALUES (?, ?)
     ON CONFLICT(k) DO UPDATE SET v = excluded.v`
  ).bind(key, String(value)).run();
}
