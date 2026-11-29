// 配置校验：中继必填、登录两项成对、端口范围与默认值。
import { hashPassword } from '../src/auth.js';
import {
  normalizeBaseUrl,
  parsePort,
  readServerSettings,
  validateEnv,
} from '../src/config.js';
import { createAssert } from './helpers/assert.mjs';

const t = createAssert();
const goodHash = await hashPassword('setup-test', 1000);

const missing = validateEnv({});
t.eq(missing.errors.length, 1, 'missing relay reports one error');
t.ok(missing.errors[0].includes('RELAY_URL') && missing.errors[0].includes('RELAY_KEY'), 'missing relay names both vars');

const badUrl = validateEnv({ RELAY_URL: 'ftp://relay', RELAY_KEY: 'k' });
t.eq(badUrl.errors.length, 1, 'non-http relay rejected');
t.ok(badUrl.errors[0].includes('RELAY_URL'), 'bad url names RELAY_URL');

const relayOnly = validateEnv({ RELAY_URL: 'https://relay.test/', RELAY_KEY: 'k' });
t.eq(relayOnly.errors, [], 'relay-only config is valid');
t.eq(relayOnly.warnings, [], 'relay-only has no warnings');

const halfLogin = validateEnv({ RELAY_URL: 'https://relay.test', RELAY_KEY: 'k', PASSWORD_HASH: goodHash });
t.eq(halfLogin.errors.length, 1, 'hash without secret rejected');
t.ok(halfLogin.errors[0].includes('SESSION_SECRET'), 'half login names SESSION_SECRET');

const badHash = validateEnv({ RELAY_URL: 'https://relay.test', RELAY_KEY: 'k', PASSWORD_HASH: 'nope', SESSION_SECRET: 's' });
t.eq(badHash.errors.length, 1, 'malformed hash rejected');

const loginOk = validateEnv({
  RELAY_URL: 'https://relay.test',
  RELAY_KEY: 'k',
  PASSWORD_HASH: goodHash,
  SESSION_SECRET: 's',
});
t.eq(loginOk.errors, [], 'complete login config is valid');

const halfDav = validateEnv({ RELAY_URL: 'https://relay.test', RELAY_KEY: 'k', WEBDAV_USER: 'u' });
t.eq(halfDav.errors, [], 'half webdav is not fatal');
t.eq(halfDav.warnings.length, 1, 'half webdav warns');

t.eq(normalizeBaseUrl('  https://relay.test///  '), 'https://relay.test', 'trailing slashes removed');
t.eq(parsePort(''), 8080, 'empty port uses default');
t.eq(parsePort('0'), null, 'port 0 rejected');
t.eq(parsePort('70000'), null, 'port above range rejected');
t.eq(parsePort('9000'), 9000, 'valid port parsed');

const defaults = readServerSettings({});
t.eq([defaults.host, defaults.port, defaults.dbPath], ['127.0.0.1', 8080, 'data/filego.sqlite'], 'server defaults');
const custom = readServerSettings({ HOST: '0.0.0.0', PORT: '9000', DB_PATH: '/data/x.sqlite' });
t.eq([custom.host, custom.port, custom.dbPath], ['0.0.0.0', 9000, '/data/x.sqlite'], 'server overrides');

t.done();
