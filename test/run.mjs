// 测试入口：自动发现 test/*.test.mjs，每个文件在独立进程里运行。
// 断言脚本用 process.exit 结束，所以不能在同一次 Node 调用里 import 多个。
import { spawn } from 'node:child_process';
import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const dir = fileURLToPath(new URL('.', import.meta.url));
const files = readdirSync(dir)
  .filter((name) => name.endsWith('.test.mjs'))
  .sort();

if (!files.length) {
  console.error('test/ 下没有找到 *.test.mjs');
  process.exit(1);
}

// 单个测试文件超时时间，防止意外挂死
const TEST_TIMEOUT_MS = 60_000;

function runTest(file) {
  return new Promise((resolve) => {
    const child = spawn(
      process.execPath,
      ['--disable-warning=ExperimentalWarning', join(dir, file)],
      { stdio: 'inherit' },
    );
    const timer = setTimeout(() => {
      console.error('\n[超时] ' + file + ' 超过 ' + (TEST_TIMEOUT_MS / 1000) + ' 秒，强制终止');
      child.kill('SIGTERM');
      // 2 秒后还没退出就强杀
      setTimeout(() => {
        if (!child.killed) child.kill('SIGKILL');
      }, 2000);
    }, TEST_TIMEOUT_MS);

    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ file, code });
    });
    child.on('error', (err) => {
      clearTimeout(timer);
      console.error('[启动失败] ' + file + ': ' + err.message);
      resolve({ file, code: -1 });
    });
  });
}

const failed = [];
for (const file of files) {
  console.log('\n== ' + file + ' ==');
  const { code } = await runTest(file);
  if (code !== 0) failed.push(file);
}

console.log('\n' + (files.length - failed.length) + '/' + files.length + ' 个测试文件通过');
if (failed.length) {
  console.error('失败：' + failed.join('、'));
  process.exit(1);
}
