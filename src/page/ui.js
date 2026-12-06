// 通用交互：模态框、提示条、冲突选择、目录选择、进度面板。
// 所有函数只通过 FG 暴露，不依赖模块作用域。
export function uiModule(FG) {
  const $ = (id) => document.getElementById(id);
  const esc = FG.util.esc;
  let activeModal = null;
  let toastTimer = null;

  function toast(msg, isError) {
    const el = document.getElementById('status');
    if (!el) return;
    el.textContent = String(msg || '');
    el.classList.add('show');
    el.classList.toggle('error', !!isError);
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.classList.remove('show'), isError ? 4200 : 2400);
  }

  function modal(opts) {
    const overlay = $('modal');
    const titleEl = $('modalTitle');
    const bodyEl = $('modalBody');
    const actionsEl = $('modalActions');
    titleEl.textContent = opts.title || '';
    bodyEl.innerHTML = '';
    if (typeof opts.body === 'string') bodyEl.innerHTML = opts.body;
    else if (opts.body) bodyEl.appendChild(opts.body);
    actionsEl.innerHTML = '';
    return new Promise((resolve) => {
      const finish = (v) => {
        if (activeModal !== finish) return;
        activeModal = null;
        overlay.classList.remove('show');
        resolve(v);
      };
      activeModal = finish;
      const buttons = opts.buttons || [
        { label: '取消', value: null },
        { label: '确定', value: 'ok', primary: true },
      ];
      for (const b of buttons) {
        const btn = document.createElement('button');
        btn.className = 'btn' + (b.primary ? ' primary' : '') + (b.danger ? ' danger' : '');
        btn.textContent = b.label;
        if (b.disabled) btn.disabled = true;
        btn.addEventListener('click', () => {
          const v = typeof b.value === 'function' ? b.value() : b.value;
          finish(v);
        });
        actionsEl.appendChild(btn);
      }
      overlay.classList.add('show');
      if (typeof opts.onMount === 'function') opts.onMount(bodyEl, finish);
      setTimeout(() => {
        const input = bodyEl.querySelector('input[type=text], input[type=search], textarea');
        if (input) {
          input.focus();
          if (input.select) input.select();
        }
      }, 30);
    });
  }

  // 只在浏览器里挂全局键盘监听；Node 下（单元测试）没有 document
  if (typeof document !== 'undefined') {
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && activeModal) {
        e.preventDefault();
        activeModal(null);
      }
    });
  }

  function prompt(opts) {
    opts = opts || {};
    const wrap = document.createElement('div');
    const input = document.createElement('input');
    input.className = 'modal-input';
    input.type = 'text';
    input.value = opts.value || '';
    input.placeholder = opts.placeholder || '';
    const hint = document.createElement('div');
    hint.className = 'modal-hint';
    hint.textContent = opts.hint || '';
    wrap.appendChild(input);
    wrap.appendChild(hint);
    return modal({
      title: opts.title || '输入名称',
      body: wrap,
      buttons: [
        { label: '取消', value: null },
        { label: opts.okText || '确定', primary: true, value: () => input.value.trim() },
      ],
      onMount: (body, finish) => {
        input.addEventListener('keydown', (e) => {
          if (e.key === 'Enter') {
            e.preventDefault();
            finish(input.value.trim());
          }
        });
        input.addEventListener('input', () => {
          const err = FG.naming.nameError(input.value.trim());
          hint.textContent = err || opts.hint || '';
          hint.style.color = err ? '#d33' : '#888';
        });
      },
    });
  }

  function confirm(opts) {
    opts = opts || {};
    const body = document.createElement('div');
    body.textContent = opts.message || '';
    return modal({
      title: opts.title || '请确认',
      body,
      buttons: [
        { label: '取消', value: false },
        { label: opts.okText || '确定', primary: !opts.danger, danger: !!opts.danger, value: true },
      ],
    }).then((v) => v === true);
  }

  function conflict(name) {
    const body = document.createElement('div');
    body.innerHTML =
      '<div class="conflict-info"><div><span class="label">名称：</span>' +
      esc(name) +
      '</div><div class="conflict-sub">目标位置已存在同名项，请选择处理方式。</div></div>' +
      '<div class="conflict-options">' +
      '<label><input type="radio" name="cf" value="keep-both" checked> 保留两者（自动改名）</label>' +
      '<label><input type="radio" name="cf" value="replace"> 替换已有文件</label>' +
      '<label><input type="radio" name="cf" value="skip"> 跳过</label>' +
      '</div>' +
      '<label class="apply-all"><input type="checkbox" id="cf-all"> 对后续同名项应用相同选择</label>';
    return modal({
      title: '发现同名项',
      body,
      buttons: [
        { label: '取消', value: null },
        {
          label: '确定',
          primary: true,
          value: () => {
            const checked = body.querySelector('input[name=cf]:checked');
            const all = body.querySelector('#cf-all');
            return { mode: checked ? checked.value : 'keep-both', applyAll: !!(all && all.checked) };
          },
        },
      ],
    });
  }

  // 目录选择：返回 { dirId } 或 null；dirId 为 null 表示根目录
  async function chooseDir(opts) {
    opts = opts || {};
    const res = await FG.api('/api/tree');
    const tree = res.ok && res.data && Array.isArray(res.data.tree) ? res.data.tree : [];
    const list = document.createElement('div');
    list.className = 'tree-box';
    let selected = opts.currentId == null ? null : opts.currentId;
    const entries = [{ id: null, path: '全部文件' }].concat(tree);
    for (const d of entries) {
      const row = document.createElement('div');
      row.className = 'tree-item' + (String(d.id) === String(selected) ? ' selected' : '');
      row.innerHTML = '<span class="ico">' + FG.icons.folder + '</span>' +
        '<span class="tree-label">' + esc(d.path || '全部文件') + '</span>';
      row.addEventListener('click', () => {
        list.querySelectorAll('.tree-item').forEach((x) => x.classList.remove('selected'));
        row.classList.add('selected');
        selected = d.id;
      });
      list.appendChild(row);
    }
    return modal({
      title: opts.title || '选择目录',
      body: list,
      buttons: [
        { label: '取消', value: null },
        { label: opts.okText || '确定', primary: true, value: () => ({ dirId: selected }) },
      ],
    });
  }

  let panel = null;
  function progressPanel() {
    if (!panel) panel = document.getElementById('uploads');
    if (!panel) {
      panel = document.createElement('div');
      panel.id = 'uploads';
      document.body.appendChild(panel);
    }
    return panel;
  }

  // 分片进度条最多画多少格：1 TiB / 16 MiB = 65536 片，不能一片一个 DOM 节点。
  const SEG_MAX = 120;

  function fmtBytes(n) {
    if (!n) return '0 B';
    const units = ['B', 'KB', 'MB', 'GB', 'TB'];
    let v = Number(n);
    let i = 0;
    while (v >= 1024 && i < units.length - 1) {
      v /= 1024;
      i += 1;
    }
    return (i === 0 ? String(Math.round(v)) : v.toFixed(v < 10 ? 2 : 1)) + ' ' + units[i];
  }

  // 分片进度条的纯状态：把 total 个分片折叠到最多 maxCells 个格子。
  // 每格记录 done / active / failed 计数，classFor(i) 给出该上的 CSS 类。
  // 单独抽出来是因为这是进度条的全部逻辑，不需要 DOM 就能测。
  function newSegState(total, maxCells) {
    const t = Math.max(1, Number(total) || 1);
    const cells = Math.min(t, Number(maxCells) || SEG_MAX);
    const s = {
      total: t,
      cells: cells,
      perCell: Math.ceil(t / cells),
      done: new Array(cells).fill(0),
      active: new Array(cells).fill(0),
      failed: new Array(cells).fill(0),
      doneParts: 0,
      // 第 i 格覆盖多少个分片（最后一格可能不足 perCell）
      cellCount(i) {
        const from = i * this.perCell;
        return Math.max(0, Math.min(this.total, from + this.perCell) - from);
      },
      // 分片 idx 落在第几格
      cellOf(idx) {
        return Math.min(this.cells - 1, Math.floor((idx * this.cells) / this.total));
      },
      // 标记单个分片状态，返回它所在格
      mark(idx, state) {
        const i = this.cellOf(idx);
        if (state === 'active') {
          this.active[i] += 1;
        } else if (state === 'done') {
          this.active[i] = Math.max(0, this.active[i] - 1);
          this.done[i] += 1;
          this.doneParts += 1;
        } else if (state === 'failed') {
          this.active[i] = Math.max(0, this.active[i] - 1);
          this.failed[i] += 1;
        } else if (state === 'undone') {
          // 续传预标的“已完成”被哈希校验推翻，退回未完成
          this.done[i] = Math.max(0, this.done[i] - 1);
          this.doneParts = Math.max(0, this.doneParts - 1);
        } else if (state === 'idle') {
          this.active[i] = Math.max(0, this.active[i] - 1);
        }
        return i;
      },
      classFor(i) {
        if (this.failed[i] > 0) return 'upload-seg failed';
        if (this.done[i] >= this.cellCount(i)) return 'upload-seg done';
        if (this.active[i] > 0) return 'upload-seg active';
        if (this.done[i] > 0) return 'upload-seg partial';
        return 'upload-seg';
      },
      // 已传字节数（按分片大小估算，最后一片可能更小）
      bytesDone(chunkSize, size) {
        const full = Math.min(this.doneParts, this.total) * (Number(chunkSize) || 0);
        return Math.min(Number(size) || 0, full);
      },
      // 失败收尾：把仍在上传中的格子标红
      fillFailed() {
        for (let i = 0; i < this.cells; i++) {
          if (this.active[i] > 0) {
            this.failed[i] += this.active[i];
            this.active[i] = 0;
          }
        }
      },
      complete() {
        for (let i = 0; i < this.cells; i++) {
          this.failed[i] = 0;
          this.active[i] = 0;
          this.done[i] = this.cellCount(i);
        }
        this.doneParts = this.total;
      },
    };
    return s;
  }

  function createProgress(name) {
    const host = progressPanel();
    const row = document.createElement('div');
    row.className = 'upload-row';
    row.innerHTML =
      '<div class="upload-top"><span class="upload-name">' + esc(name) + '</span><span class="upload-pct">0%</span></div>' +
      '<div class="upload-bar-wrap"><div class="upload-bar"></div></div>' +
      '<div class="upload-seg-wrap" hidden></div>' +
      '<div class="upload-detail"></div>';
    const pct = row.querySelector('.upload-pct');
    const bar = row.querySelector('.upload-bar');
    const segWrap = row.querySelector('.upload-seg-wrap');
    const detail = row.querySelector('.upload-detail');
    const btn = document.createElement('button');
    btn.className = 'upload-cancel';
    btn.textContent = '取消';
    row.appendChild(btn);
    host.appendChild(row);
    let onCancel = null;
    btn.addEventListener('click', () => {
      btn.disabled = true;
      if (onCancel) onCancel();
    });

    let seg = null;
    let cells = []; // 格子 DOM 节点
    let chunkSize = 0;
    let size = 0;

    function paintCell(i) {
      const node = cells[i];
      if (node && seg) node.className = seg.classFor(i);
    }

    function paintAll() {
      if (!seg) return;
      for (let i = 0; i < seg.cells; i++) paintCell(i);
    }

    // 初始化分片网格：上传开始前调用一次
    function setParts(total, cs, sz) {
      chunkSize = Number(cs) || 0;
      size = Number(sz) || 0;
      seg = newSegState(total, SEG_MAX);
      cells = [];
      segWrap.textContent = '';
      for (let i = 0; i < seg.cells; i++) {
        const cell = document.createElement('span');
        cell.className = 'upload-seg';
        const from = i * seg.perCell;
        const to = from + seg.cellCount(i) - 1;
        cell.title = from === to ? '分片 ' + from : '分片 ' + from + '-' + to;
        segWrap.appendChild(cell);
        cells.push(cell);
      }
      segWrap.hidden = false;
      paintAll();
      paintDetail();
    }

    // 标记单个分片：'active' | 'done' | 'failed' | 'idle'
    function partState(idx, state) {
      if (!seg) return;
      paintCell(seg.mark(idx, state));
      paintDetail();
    }

    // 速度统计（0.7 平滑，避免数字乱跳）
    let speedBytes = 0;
    let lastAt = 0;
    let lastBytes = 0;

    function paintDetail() {
      if (!seg) {
        detail.textContent = '';
        return;
      }
      const now = Date.now();
      const done = seg.bytesDone(chunkSize, size);
      if (lastAt && now > lastAt && done > lastBytes) {
        const inst = ((done - lastBytes) * 1000) / (now - lastAt);
        speedBytes = speedBytes ? speedBytes * 0.7 + inst * 0.3 : inst;
      }
      if (now - lastAt > 500) {
        lastAt = now;
        lastBytes = done;
      }
      let text = seg.doneParts + '/' + seg.total + ' 片 · ' + fmtBytes(done) + ' / ' + fmtBytes(size);
      if (speedBytes > 0 && seg.doneParts < seg.total) text += ' · ' + fmtBytes(speedBytes) + '/s';
      detail.textContent = text;
    }

    return {
      setCancel(fn) {
        onCancel = fn;
      },
      setParts,
      partState,
      update(ratio, label) {
        const p = Math.max(0, Math.min(100, Math.round(ratio * 100)));
        bar.style.width = p + '%';
        pct.textContent = label || p + '%';
        if (!label) paintDetail();
      },
      done() {
        row.classList.add('done');
        pct.textContent = '完成';
        bar.style.width = '100%';
        if (seg) {
          seg.complete();
          paintAll();
          paintDetail();
        }
        btn.remove();
        setTimeout(() => row.remove(), 4000);
      },
      fail(msg) {
        row.classList.add('failed');
        pct.textContent = msg || '失败';
        if (seg) {
          seg.fillFailed();
          paintAll();
        }
        btn.remove();
        setTimeout(() => row.remove(), 8000);
      },
      remove() {
        row.remove();
      },
    };
  }

  FG.ui = {
    esc,
    toast,
    modal,
    prompt,
    confirm,
    conflict,
    chooseDir,
    progress: { create: createProgress },
    // 测试用：进度条的纯状态机（无 DOM）
    segState: newSegState,
  };
}
