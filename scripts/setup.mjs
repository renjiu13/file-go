// 可选的命令行向导：生成 NAS 的 .env（中继地址/密钥、登录密码和公开读选项）。
// 推荐改用网页安装页（启动后打开 /setup），配置会写进数据库，换机器更方便；
// 这个脚本适合自动化部署，或想完全跳过网页向导的场合。
// 只依赖 Node 内置模块，npm install 之前也能运行。
//
//   npm run setup
//   node scripts/setup.mjs --force   # 覆盖已有 .env（自动备份）
import { createInterface } from 'node:readline/promises';
import { copyFileSync, existsSync, writeFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { resolve } from 'node:path';
import { hashPassword, toBase64Url } from '../src/auth.js';
import { isValidRelayUrl, normalizeBaseUrl } from '../src/config.js';

const argv = process.argv.slice(2);
if (argv.includes('-h') || argv.includes('--help')) {
  console.log('用法: node scripts/setup.mjs [选项]');
  console.log('');
  console.log('  --force              覆盖已有 .env（先备份为 .env.bak-时间戳）');
  console.log('  --relay-url <url>    Worker 中继地址（非交互模式必填）');
  console.log('  --relay-key <key>    中继密钥；留空自动生成');
  console.log('  --password <密码>    登录密码（建议交互输入，避免留在 shell 历史）');
  console.log('  --no-password        不启用登录（公网部署不推荐）');
  console.log('  --public-read        启用登录后允许访客浏览和下载');
  process.exit(0);
}

function option(name) {
  const i = argv.indexOf('--' + name);
  if (i < 0) return null;
  const value = argv[i + 1];
  return value === undefined || value.startsWith('--') ? '' : value;
}

const opts = {
  relayUrl: option('relay-url'),
  relayKey: option('relay-key'),
  password: option('password'),
  noPassword: argv.includes('--no-password'),
  publicRead: argv.includes('--public-read'),
};
if (opts.password !== null && opts.noPassword) {
  console.error('--password 与 --no-password 不能同时使用。');
  process.exit(1);
}

const force = argv.includes('--force');
const interactive = !!process.stdin.isTTY && !!process.stdout.isTTY;
const rl = createInterface({ input: process.stdin, output: process.stdout });

// stdin 关闭（Ctrl+D / 管道读完）时 readline 的 question 可能永远不 resolve，
// 这里统一转成可捕获的错误，避免进程停在 unsettled top-level await。
function askLine(question) {
  return new Promise((resolveValue, reject) => {
    let settled = false;
    const onClose = () => {
      if (settled) return;
      settled = true;
      reject(new Error('输入已结束'));
    };
    rl.once('close', onClose);
    rl.question(question).then(
      (answer) => {
        if (settled) return;
        settled = true;
        rl.off('close', onClose);
        resolveValue(answer);
      },
      (err) => {
        if (settled) return;
        settled = true;
        rl.off('close', onClose);
        reject(err);
      },
    );
  });
}

function ask(question, fallback = '') {
  return askLine(question).then((answer) => {
    const value = String(answer || '').trim();
    return value || fallback;
  });
}

// TTY 下不回显密码；管道输入（自动化）时退回普通读取。
function askSecret(question) {
  if (!process.stdin.isTTY || !process.stdout.isTTY) return askLine(question);

  rl.pause();
  return new Promise((resolveValue) => {
    const stdin = process.stdin;
    const wasRaw = stdin.isRaw;
    let value = '';
    process.stdout.write(question);

    const finish = (result) => {
      stdin.removeListener('data', onData);
      stdin.setRawMode(wasRaw);
      stdin.pause();
      rl.resume();
      process.stdout.write('\n');
      resolveValue(result);
    };
    const onData = (chunk) => {
      for (const ch of String(chunk)) {
        if (ch === '\r' || ch === '\n') return finish(value);
        if (ch === '\u0003') {
          finish('');
          rl.close();
          process.exit(130);
        }
        if (ch === '\u007f' || ch === '\b') {
          if (value) {
            value = value.slice(0, -1);
            process.stdout.write('\b \b');
          }
          continue;
        }
        value += ch;
        process.stdout.write('*');
      }
    };

    stdin.setRawMode(true);
    stdin.resume();
    stdin.setEncoding('utf8');
    stdin.on('data', onData);
  });
}

async function confirm(question, defaultYes) {
  const hint = defaultYes ? '[Y/n]' : '[y/N]';
  const answer = String(await askLine(`${question} ${hint} `)).trim().toLowerCase();
  if (!answer) return defaultYes;
  return answer === 'y' || answer === 'yes' || answer === '是';
}

function envQuote(name, value) {
  const text = String(value);
  if (!text || /[\r\n]/.test(text) || text.includes("'")) {
    throw new Error(name + ' 不能为空、不能包含换行或单引号');
  }
  return "'" + text + "'";
}

function backupEnv(path) {
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const backup = path + '.bak-' + stamp;
  copyFileSync(path, backup);
  return backup;
}

async function pingRelay(base, key) {
  process.stdout.write('检查中继连通性…');
  try {
    const res = await fetch(base + '/relay/ping', {
      headers: { 'X-Relay-Key': key },
      signal: AbortSignal.timeout(8000),
    });
    if (res.ok) {
      console.log(' 通过');
      return true;
    }
    const hint = res.status === 401 || res.status === 403 ? '（RELAY_KEY 与 Worker 不一致）' : '';
    console.log(' HTTP ' + res.status + hint);
  } catch (err) {
    const cause = err && err.cause;
    const why = (cause && (cause.code || cause.message)) || err.name || err.message;
    console.log(' 不可达（' + why + '）');
  }
  return false;
}

async function main() {
  console.log('File-Go 配置向导\n');

  const envPath = resolve(process.cwd(), '.env');
  if (existsSync(envPath)) {
    if (!force && !interactive) {
      throw new Error('已有 .env；非交互模式请加 --force 覆盖');
    }
    const overwrite = force || (await confirm('发现已有 .env，覆盖并备份？', false));
    if (!overwrite) {
      console.log('已取消，现有 .env 未改动。');
      return 1;
    }
    console.log('已备份：' + backupEnv(envPath));
  }

  if (!interactive && (opts.relayUrl === null || (!opts.password && !opts.noPassword))) {
    throw new Error('非交互模式需要 --relay-url，以及 --password 或 --no-password');
  }

  let relayUrl = opts.relayUrl === null ? '' : opts.relayUrl;
  while (!isValidRelayUrl(relayUrl)) {
    relayUrl = await ask('Worker 中继地址（例如 https://file-go.example.workers.dev）：');
    if (!isValidRelayUrl(relayUrl)) console.log('地址无效，请填写完整的 http(s) URL。');
  }
  relayUrl = normalizeBaseUrl(relayUrl);
  if (!relayUrl.startsWith('https://')) {
    console.log('提示：正式使用建议用 HTTPS；HTTP 仅适合本机或内网测试。');
  }

  let relayKey = opts.relayKey !== null
    ? opts.relayKey
    : interactive
      ? await ask('RELAY_KEY（留空自动生成）：')
      : '';
  const generatedKey = !relayKey;
  if (generatedKey) relayKey = randomBytes(32).toString('hex');
  envQuote('RELAY_KEY', relayKey);

  const relayOk = await pingRelay(relayUrl, relayKey);

  const useLogin = opts.noPassword ? false : opts.password !== null || (await confirm('设置网页登录密码？', true));
  let passwordHash = '';
  let sessionSecret = '';
  let publicRead = false;

  if (useLogin) {
    let password = opts.password || '';
    if (password) {
      if (password.length < 8) throw new Error('登录密码至少 8 位');
    } else {
      for (;;) {
        password = await askSecret('登录密码（至少 8 位）：');
        if (password.length < 8) {
          console.log('密码太短，至少 8 位。');
          continue;
        }
        const again = await askSecret('再输入一次：');
        if (again !== password) {
          console.log('两次输入不一致，请重试。');
          continue;
        }
        break;
      }
    }
    passwordHash = await hashPassword(password);
    sessionSecret = toBase64Url(randomBytes(32));
    publicRead = opts.publicRead || (interactive && (await confirm('允许未登录访客浏览和下载？', false)));
  } else {
    console.log('提示：未启用登录时，任何能访问本站的人都可以上传和删除文件。');
  }

  const lines = [
    '# File-Go 配置（由 npm run setup 生成）',
    '# 修改后重启：npm start 或 docker compose restart file-go',
    '',
    '# NAS 通过中继访问 Telegram，BOT_TOKEN 只放在 Worker',
    'RELAY_URL=' + envQuote('RELAY_URL', relayUrl),
    'RELAY_KEY=' + envQuote('RELAY_KEY', relayKey),
    '',
  ];

  if (passwordHash) {
    lines.push(
      '# 网页登录（两项必须同时存在）',
      'PASSWORD_HASH=' + envQuote('PASSWORD_HASH', passwordHash),
      'SESSION_SECRET=' + envQuote('SESSION_SECRET', sessionSecret),
      '',
      publicRead
        ? 'PUBLIC_READ=1'
        : '# 默认私有站点：浏览、下载、上传都需要登录\n# PUBLIC_READ=1',
    );
  } else {
    lines.push('# 未启用登录：公网部署前请重新运行 npm run setup 设置密码');
  }

  lines.push(
    '',
    '# WebDAV（可选；两项都设置才启用，Windows 挂载需要 HTTPS）',
    '# WEBDAV_USER=filego',
    '# WEBDAV_PASS=换成你自己的强口令',
    '',
    '# 运行参数',
    '# HOST=127.0.0.1',
    '# PORT=8080',
    '# DB_PATH=data/filego.sqlite',
    '',
  );

  writeFileSync(envPath, lines.join('\n'), { mode: 0o600 });

  console.log('\n已写入 ' + envPath);
  console.log('登录：' + (passwordHash ? (publicRead ? '已启用（访客可浏览）' : '已启用（私有站点）') : '未启用'));
  if (generatedKey) {
    console.log('RELAY_KEY 已自动生成并写入 .env，请把同一个值配置到 Worker。');
  }
  if (!relayOk) {
    console.log('中继当前未通过检查：如果 Worker 还没部署或还没设置 RELAY_KEY，可稍后再试。');
  }

  console.log('\n下一步：');
  console.log('  1. Worker 上设置同一个 RELAY_KEY：npx wrangler secret put RELAY_KEY');
  console.log('  2. 启动 NAS：npm start   或   docker compose up -d --build');
  console.log('  3. 浏览器打开 http://127.0.0.1:8080（容器映射到宿主机 8089）');
  return 0;
}

try {
  process.exitCode = await main();
} catch (err) {
  console.error('配置失败：' + (err && err.message ? err.message : err));
  process.exitCode = 1;
} finally {
  rl.close();
}
