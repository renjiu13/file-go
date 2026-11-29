// 测试入口：自动发现 test/*.test.mjs，每个文件在独立进程里运行。
// 断言脚本用 process.exit 结束，所以不能在同一次 Node 调用里 import 多个。
import { spawnSync } from 'node:child_process';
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

const failed = [];
for (const file of files) {
  console.log('\n== ' + file + ' ==');
  const result = spawnSync(
    process.execPath,
    ['--disable-warning=ExperimentalWarning', join(dir, file)],
    { stdio: 'inherit' },
  );
  if (result.status !== 0) failed.push(file);
}

console.log('\n' + (files.length - failed.length) + '/' + files.length + ' 个测试文件通过');
if (failed.length) {
  console.error('失败：' + failed.join('、'));
  process.exit(1);
}
