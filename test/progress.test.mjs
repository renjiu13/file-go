// 分片进度条：格子折叠、状态着色和字节估算。
// 进度条逻辑抽成了无 DOM 的纯状态机（FG.ui.segState），这里直接测它。
import { uiModule } from '../src/page/ui.js';
import { utilModule } from '../src/page/util.js';
import { renderPage } from '../src/page/index.js';
import { createAssert } from './helpers/assert.mjs';

const t = createAssert();
const FG = {};
utilModule(FG);
uiModule(FG);

const seg = FG.ui.segState;

// ===== 格子折叠 =====
{
  const s = seg(4, 120);
  t.eq(s.total, 4, '4 片全展开');
  t.eq(s.cells, 4, '4 片 → 4 格');
  t.eq(s.perCell, 1, '每格 1 片');
}

{
  // 1 TiB / 16 MiB = 65536 片，必须折叠
  const s = seg(65536, 120);
  t.eq(s.cells, 120, '大文件折叠到 120 格');
  t.eq(s.perCell, Math.ceil(65536 / 120), 'perCell 向上取整');
  t.eq(s.classFor(0), 'upload-seg', '初始未上传是灰色');
}

{
  const s = seg(10, 3);
  t.eq(s.cells, 3, '10 片 → 3 格');
  t.eq(s.cellCount(0), 4, '第 0 格覆盖 4 片');
  t.eq(s.cellCount(1), 4, '第 1 格覆盖 4 片');
  t.eq(s.cellCount(2), 2, '最后一格只覆盖剩余 2 片');
  t.eq(s.cellOf(0), 0, '片 0 在第 0 格');
  t.eq(s.cellOf(3), 0, '片 3 还在第 0 格');
  t.eq(s.cellOf(4), 1, '片 4 进第 1 格');
  t.eq(s.cellOf(9), 2, '片 9 在最后一格');
}

{
  // 空/非法输入不能炸
  const s = seg(0, 120);
  t.eq(s.total, 1, '总数 0 兜底为 1');
  t.eq(s.cells, 1, '兜底 1 格');
  t.eq(seg(undefined, 120).total, 1, 'undefined 兜底');
  t.eq(seg(-5, 120).total, 1, '负数兜底');
  t.eq(seg(5, 0).cells, 5, 'maxCells 为 0 时用默认上限');
}

// ===== 状态着色 =====
{
  const s = seg(4, 120);
  s.mark(0, 'active');
  t.eq(s.classFor(0), 'upload-seg active', '上传中 → active');
  t.eq(s.classFor(1), 'upload-seg', '其余仍等待');

  s.mark(0, 'done');
  t.eq(s.classFor(0), 'upload-seg done', '完成 → done');
  t.eq(s.active[0], 0, '完成后不再算上传中');
  t.eq(s.done[0], 1, '完成计数 +1');
  t.eq(s.doneParts, 1, 'doneParts 累计');
}

{
  // 半格完成：合并格子时只完成一部分应显示 partial
  const s = seg(10, 3);
  s.mark(0, 'done');
  s.mark(1, 'done');
  t.eq(s.classFor(0), 'upload-seg partial', '一格内部分完成 → partial');
  s.mark(2, 'done');
  s.mark(3, 'done');
  t.eq(s.classFor(0), 'upload-seg done', '一格集齐 → done');
}

{
  const s = seg(4, 120);
  s.mark(1, 'active');
  s.mark(1, 'failed');
  t.eq(s.classFor(1), 'upload-seg failed', '失败 → failed');
  t.eq(s.active[1], 0, '失败后清掉上传中');
  t.eq(s.failed[1], 1, '失败计数 +1');
  t.eq(s.doneParts, 0, '失败不计入完成');
}

{
  // failed 优先级最高：同一格既有完成又有失败，必须显示失败
  const s = seg(10, 3);
  s.mark(0, 'done');
  s.mark(0, 'active');
  s.mark(0, 'failed');
  t.eq(s.classFor(0), 'upload-seg failed', '失败优先于完成');
}

{
  // idle：取消时释放“上传中”，不留蓝色
  const s = seg(4, 120);
  s.mark(2, 'active');
  s.mark(2, 'idle');
  t.eq(s.classFor(2), 'upload-seg', 'idle → 回到等待');
  t.eq(s.active[2], 0, 'idle 清掉上传中');
}

{
  // undone：续传预标的完成片哈希不符，要退回重传
  const s = seg(4, 120);
  s.mark(1, 'done');
  t.eq(s.doneParts, 1, '预标完成');
  s.mark(1, 'undone');
  t.eq(s.classFor(1), 'upload-seg', 'undone → 回到等待');
  t.eq(s.doneParts, 0, 'undone 扣掉完成计数');
  s.mark(1, 'undone');
  t.eq(s.doneParts, 0, 'undone 不会变成负数');
}

// ===== 重复标记不越界 =====
{
  const s = seg(4, 120);
  s.mark(0, 'done');
  s.mark(0, 'done');
  t.eq(s.done[0], 2, '重复完成按实际次数计（调用方负责不重复）');
  s.mark(0, 'active');
  s.mark(0, 'active');
  s.mark(0, 'idle');
  t.eq(s.active[0], 1, 'active 减到 0 就不再减');
  s.mark(0, 'idle');
  t.eq(s.active[0], 0, '不会变成负数');
  s.mark(0, 'failed');
  t.eq(s.active[0], 0, '失败时 active 也不为负');
}

// ===== 失败收尾 =====
{
  const s = seg(6, 2);
  s.mark(0, 'done');
  s.mark(1, 'done');
  s.mark(2, 'done');
  s.mark(3, 'active');
  s.mark(4, 'active');
  t.eq(s.cellOf(4), 1, '片 4 落在第 1 格（6 片 2 格，每格 3 片）');
  s.fillFailed();
  t.eq(s.classFor(0), 'upload-seg done', '失败收尾不动已完成的格子');
  t.eq(s.classFor(1), 'upload-seg failed', '失败收尾：上传中的格子标红');
  t.eq(s.active[1], 0, '失败收尾后没有上传中');
}

// ===== 全部完成 =====
{
  const s = seg(10, 3);
  s.mark(0, 'active');
  s.complete();
  t.eq(s.classFor(0), 'upload-seg done', 'complete → 所有格 done');
  t.eq(s.classFor(2), 'upload-seg done', '最后一格（不足 perCell）也 done');
  t.eq(s.doneParts, 10, 'complete 后 doneParts = total');
  t.eq(s.failed[0], 0, 'complete 清掉失败');
}

// ===== 字节估算 =====
{
  const s = seg(4, 120);
  const chunk = 4;
  s.mark(0, 'done');
  s.mark(1, 'done');
  t.eq(s.bytesDone(chunk, 16), 8, '两片 × 4 字节');
  s.mark(2, 'done');
  s.mark(3, 'done');
  t.eq(s.bytesDone(chunk, 16), 16, '全部完成等于总大小');
}

{
  // 最后一片更小：估算不能超过总大小
  const s = seg(3, 120);
  const chunk = 16;
  s.mark(0, 'done');
  s.mark(1, 'done');
  s.mark(2, 'done');
  t.eq(s.bytesDone(chunk, 40), 40, '末片更小时按总大小截断');
  t.eq(seg(3, 120).bytesDone(chunk, 40), 0, '未开始是 0');
}

// ===== 页面集成 =====
const page = renderPage();
t.ok(page.includes('upload-seg-wrap'), '页面包含分片进度条容器');
t.ok(page.includes('.upload-seg'), '页面样式包含分片格');
t.ok(page.includes('segPulse'), '页面样式包含上传中动画');
t.ok(page.includes('setParts'), '上传模块调用 setParts');
t.ok(page.includes('partState'), '上传模块标记分片状态');
t.ok(page.includes('片 · '), '详情行按“片”显示进度');

t.done();
