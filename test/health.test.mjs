// /healthz：不需要登录，供 Docker healthcheck 与反代探活。
import worker from '../src/index.js';
import { fakeEnv } from './helpers/fake-d1.mjs';
import { createAssert } from './helpers/assert.mjs';

const t = createAssert();

{
  const { env } = fakeEnv({
    BOT_TOKEN: 'tok', CHAT_ID: '-100',
    PASSWORD_HASH: 'pbkdf2-sha256$100000$c2FsdA$aGFzaA',
    SESSION_SECRET: 'sec',
  });
  const res = await worker.fetch(new Request('http://local/healthz'), env);
  t.eq(res.status, 200, 'health is public');
  t.eq((await res.json()).ok, true, 'health ok');
  t.eq(res.headers.get('Cache-Control'), 'no-store', 'health not cached');
}

t.done();
