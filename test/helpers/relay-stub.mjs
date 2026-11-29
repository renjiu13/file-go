// 测试里的中继：拦截 RELAY_URL 的 fetch，直接调用真实的 src/relay.js。
// 底层仍走 installTelegram 装的假 Telegram，所以整条链路（NAS → 中继 → TG）都是真代码。
import relay from '../../src/relay.js';

const RELAY_BASE = 'http://relay.test';
let installed = false;
let currentEnv = null;

export function installRelay(env) {
  currentEnv = env;
  if (installed) return;
  installed = true;
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => {
    if (!String(url).startsWith(RELAY_BASE + '/')) return realFetch(url, init);
    const request = new Request(url, init);
    return relay.fetch(request, currentEnv, { waitUntil() {} });
  };
}

export { RELAY_BASE };
