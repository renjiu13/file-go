import { openSqliteD1 } from '../../src/db/driver.js';
import { __resetSchemaCache } from '../../src/db/schema.js';
import { installRelay, RELAY_BASE } from './relay-stub.mjs';

// 测试用的 D1：直接复用 NAS 的 node:sqlite 驱动，只是换成内存库。
// db 是原生句柄，测试需要绕过 shim 直接查表时用它。
export function fakeD1() {
  return openSqliteD1(':memory:');
}

// 每次调用给一个全新的内存库，用例之间互不污染；db 供需要直接查表的断言使用。
// schema.js 的建表标记是模块级缓存，必须随新库一起重置。
// env 默认带 RELAY_URL/RELAY_KEY：NAS 的所有 Telegram 动作都走事务里的中继。
export function fakeEnv(extra = {}) {
  __resetSchemaCache();
  const { DB, db } = fakeD1();
  const env = Object.assign({ DB, RELAY_URL: RELAY_BASE, RELAY_KEY: 'test-relay-key' }, extra);
  installRelay(env);
  return { env, db };
}
