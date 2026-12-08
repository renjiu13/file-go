// 上传：切片、SHA-256、全局动态并发、重试、断点续传与完成确认。
// 分片大小完全以服务端返回的 chunkSize 为准，浏览器不假设固定值。
//
// 并发模型：
//   全局共享一个动态信号量（初始 3 路，上限 6 路）。
//   所有文件的所有分片共用，总并发不超过上限。
//   成功累计 → 逐步升档；遇到 429 → 立即减半（带冷却防抖）。
//
// 取消隔离：
//   每个文件有独立的取消控制器，取消 A 不会影响 B 的上传。
//   信号量的等待者可被单独移除，不会占用槽位。
//
// 失败即停：
//   任一分片最终失败，中止同一文件的其余 worker。
//   不调用服务端 abort，保留已上传分片以便续传。
export function uploadModule(FG) {
  const IDB_NAME = 'filego';
  const IDB_STORE = 'uploads';
  const { sleep, sha256Hex } = FG.util;

  // ===== 全局动态信号量 =====
  // 所有上传任务共享，确保总并发不超过上限。
  // acquire 返回 { promise, cancel }：cancel 可从等待队列中移除自己。
  const GLOBAL_SEM = {
    min: 1,
    max: 6,
    current: 3, // 当前允许的并发数
    active: 0, // 正在执行的任务数
    waiters: [], // [{ id, resolve }]
    successStreak: 0,
    RAMP_STEP: 5, // 连续成功 N 片 +1
    THROTTLE_COOLDOWN_MS: 3000, // 429 降档冷却时间
    lastThrottleAt: 0,
    _nextId: 0,

    // 申请一个槽位。返回 { promise, cancel }。
    // promise 解析为 true 表示获得槽位，false 表示已被取消。
    acquire() {
      const id = ++this._nextId;
      let resolveFn;
      const promise = new Promise((resolve) => {
        resolveFn = resolve;
        if (this.active < this.current) {
          this.active++;
          resolve(true);
          return;
        }
        this.waiters.push({ id, resolve: resolveFn });
      });
      const cancel = () => {
        const idx = this.waiters.findIndex((w) => w.id === id);
        if (idx >= 0) {
          this.waiters.splice(idx, 1);
          resolveFn(false);
        }
      };
      return { promise, cancel };
    },

    // 释放一个槽位，并尽量填满到 current
    release() {
      this.active = Math.max(0, this.active - 1);
      this._fill();
    },

    _fill() {
      while (this.waiters.length > 0 && this.active < this.current) {
        const w = this.waiters.shift();
        this.active++;
        w.resolve(true);
      }
    },

    // 上传成功：尝试升档
    onSuccess() {
      this.successStreak++;
      if (this.successStreak >= this.RAMP_STEP && this.current < this.max) {
        this.current++;
        this.successStreak = 0;
        this._fill();
      }
    },

    // 遇到 429：降档（带冷却，短时间内重复 429 只降一次）
    onThrottle() {
      const now = Date.now();
      if (now - this.lastThrottleAt < this.THROTTLE_COOLDOWN_MS) return;
      this.lastThrottleAt = now;
      this.current = Math.max(this.min, Math.floor(this.current / 2));
      this.successStreak = 0;
    },
  };

  // ===== IndexedDB：断点续传 =====
  function idbOpen() {
    return new Promise((resolve, reject) => {
      if (!window.indexedDB) {
        reject(new Error('浏览器不支持 IndexedDB'));
        return;
      }
      const req = indexedDB.open(IDB_NAME, 1);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(IDB_STORE)) db.createObjectStore(IDB_STORE, { keyPath: 'key' });
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error || new Error('IndexedDB 打开失败'));
    });
  }

  async function idbGet(key) {
    let db;
    try {
      db = await idbOpen();
      return await new Promise((resolve) => {
        const tx = db.transaction(IDB_STORE, 'readonly');
        const rq = tx.objectStore(IDB_STORE).get(key);
        rq.onsuccess = () => resolve(rq.result || null);
        rq.onerror = () => resolve(null);
        tx.oncomplete = () => db.close();
      });
    } catch (e) {
      try {
        if (db) db.close();
      } catch (_) {}
      return null;
    }
  }

  async function idbPut(rec) {
    let db;
    try {
      db = await idbOpen();
      await new Promise((resolve, reject) => {
        const tx = db.transaction(IDB_STORE, 'readwrite');
        tx.objectStore(IDB_STORE).put(rec);
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error);
      });
    } catch (e) {
      // 断点信息是尽力而为，失败不影响上传
    } finally {
      try {
        if (db) db.close();
      } catch (_) {}
    }
  }

  async function idbDel(key) {
    let db;
    try {
      db = await idbOpen();
      await new Promise((resolve) => {
        const tx = db.transaction(IDB_STORE, 'readwrite');
        tx.objectStore(IDB_STORE).delete(key);
        tx.oncomplete = () => resolve();
        tx.onerror = () => resolve();
      });
    } catch (e) {
      // ignore
    } finally {
      try {
        if (db) db.close();
      } catch (_) {}
    }
  }

  // ===== 工具函数 =====

  // 解析 Retry-After 头：支持秒数和 HTTP-date 两种格式。
  // 解析失败时回退到默认值，避免 sleep(NaN) 导致立即重试。
  function parseRetryAfter(headerVal) {
    if (!headerVal) return 5;
    const n = Number(headerVal);
    if (!isNaN(n) && isFinite(n) && n >= 0) return Math.max(1, Math.floor(n));
    const d = new Date(headerVal);
    if (!isNaN(d.getTime())) {
      const diff = Math.ceil((d.getTime() - Date.now()) / 1000);
      return Math.max(1, diff);
    }
    return 5;
  }

  // 上传单个分片。body 用 ArrayBuffer（哈希时已读入内存，避免二次读盘）。
  // 使用 AbortSignal 支持中途取消。
  // 返回 { throttled: boolean }。
  async function putPart(node, idx, buf, sha, signal) {
    let lastErr = null;
    let throttled = false;
    for (let attempt = 0; attempt < 5; attempt++) {
      if (signal && signal.aborted) throw new Error('已取消上传');
      let res;
      try {
        res = await fetch(
          '/api/upload/' + encodeURIComponent(node.id) + '/part/' + idx,
          {
            method: 'PUT',
            headers: {
              'X-Part-SHA256': sha,
              'X-File-Go-Csrf': '1',
              'Content-Type': 'application/octet-stream',
            },
            body: buf,
            signal: signal || null,
          }
        );
      } catch (err) {
        if (signal && signal.aborted) throw new Error('已取消上传');
        lastErr = err;
        await sleep(400 * Math.pow(2, attempt));
        continue;
      }
      if (res.status === 200) return { throttled };
      if (res.status === 429) {
        throttled = true;
        // 429 立即触发降档（带冷却防抖）
        GLOBAL_SEM.onThrottle();
        const ra = parseRetryAfter(res.headers.get('Retry-After'));
        await sleep(ra * 1000);
        continue;
      }
      if (res.status >= 500) {
        lastErr = new Error('服务器错误（' + res.status + '）');
        await sleep(400 * Math.pow(2, attempt));
        continue;
      }
      let msg = '分片上传失败（' + res.status + '）';
      try {
        const data = await res.json();
        if (data && data.error) msg = data.error;
      } catch (_) {}
      throw new Error(msg);
    }
    throw lastErr || new Error('分片上传失败');
  }

  async function initUpload(file, parentId, modeState, resolveConflict, displayName) {
    const base = {
      parentId: parentId || null,
      name: file.name,
      size: file.size,
      mime: file.type || 'application/octet-stream',
    };
    async function send(mode) {
      const body = Object.assign({}, base);
      if (mode) body.onConflict = mode;
      return FG.api('/api/upload/init', { method: 'POST', body });
    }
    let res = await send(null);
    if (res.status === 409) {
      let mode = modeState.mode;
      if (!mode) {
        const chosen = resolveConflict
          ? await resolveConflict(displayName || file.name)
          : await FG.ui.conflict(displayName || file.name).then((p) => p && p.mode);
        if (!chosen) return { skipped: true };
        mode = chosen;
      }
      res = await send(mode);
      if (res.data && res.data.clashKind === 'dir' && (mode === 'replace' || mode === 'overwrite')) {
        FG.ui.toast('文件夹同名冲突不支持替换，已改为保留两者', true);
        res = await send('keep-both');
      }
    }
    if (res.status === 200 && res.data && res.data.skipped) return { skipped: true };
    if (!res.ok) throw new Error((res.data && res.data.error) || '初始化上传失败');
    return { node: res.data };
  }

  // ===== 单文件上传 =====
  async function uploadOne(file, parentId, modeState, task, resolveConflict, displayName) {
    if (!file.size) throw new Error('空文件不支持上传');
    // 断点键带上目标目录：同一文件在不同目录上传时不互相续传
    const key = (parentId || '') + '|' + file.name + '|' + file.size + '|' + file.lastModified;

    // 每文件独立的取消控制器
    const ac = new AbortController();
    let cancelled = false;
    let nextIdx = 0;
    let doneParts = 0;
    let firstError = null;
    const pendingAcquires = []; // 本文件正在信号量队列中等待的 cancel 函数

    function stopAll(reason) {
      if (firstError) return; // 已经停止过了
      firstError = reason;
      ac.abort();
      // 取消所有正在等待信号量的本文件 worker
      for (const cancel of pendingAcquires) {
        try { cancel(); } catch (_) {}
      }
      pendingAcquires.length = 0;
    }

    let node = null;
    let haveParts = [];
    const rec = await idbGet(key);
    if (rec && rec.nodeId) {
      const r = await FG.api('/api/upload/' + encodeURIComponent(rec.nodeId));
      if (
        r.ok &&
        r.data &&
        r.data.node &&
        r.data.node.status === 'uploading' &&
        r.data.node.size === file.size
      ) {
        node = r.data.node;
        haveParts = r.data.parts || [];
      }
    }
    if (!node) {
      const init = await initUpload(file, parentId, modeState, resolveConflict, displayName);
      if (init.skipped) return { skipped: true };
      node = init.node;
    }

    const total = node.chunkCount;
    const existing = new Map();
    for (const p of haveParts) existing.set(p.idx, p);

    // 分片网格：一格代表 1..N 个分片，直观显示“切到第几片了”
    if (task.setParts) task.setParts(node.chunkCount, node.chunkSize, node.size);
    // 续传时先把已存在的分片标成完成（这些分片之后不再重复计数）
    const presetDone = new Set();
    if (task.partState) {
      for (const p of haveParts) {
        const start = p.idx * node.chunkSize;
        const end = Math.min(node.size, start + node.chunkSize);
        if (p.size === end - start) {
          presetDone.add(p.idx);
          task.partState(p.idx, 'done');
        }
      }
    }
    // 续传时把已有分片计入已完成，进度条不会从 0 重新爬
    doneParts = presetDone.size;
    task.update(total ? doneParts / total : 0);
    task.setCancel(() => {
      cancelled = true;
      stopAll(new Error('已取消上传'));
      // 不调用服务端 abort，保留已上传分片以便续传
      idbDel(key).catch(() => {});
    });

    // 单个 worker：先拿槽位 → 取分片 → 读盘 → 哈希 → 上传 → 释放
    const worker = async () => {
      while (!firstError) {
        const idx = nextIdx++;
        if (idx >= total) return;

        // 先申请信号量槽位
        const { promise: semPromise, cancel: semCancel } = GLOBAL_SEM.acquire();
        pendingAcquires.push(semCancel);
        const got = await semPromise;
        // 从等待列表中移除自己（如果还在的话）
        const pi = pendingAcquires.indexOf(semCancel);
        if (pi >= 0) pendingAcquires.splice(pi, 1);

        if (!got) {
          // 被取消了
          if (firstError) throw firstError;
          return;
        }

        // 进入上传阶段：先在网格上标成“上传中”
        if (task.partState) task.partState(idx, 'active');

        try {
          // 读盘 + 哈希（一次读取同时用于哈希和上传 body）
          const start = idx * node.chunkSize;
          const end = Math.min(node.size, start + node.chunkSize);
          const partSize = end - start;
          const buf = await file.slice(start, end).arrayBuffer();
          if (firstError) return;

          const sha = await sha256Hex(buf);
          if (firstError) return;

          // 断点续传：已存在且哈希一致则跳过（跳过也要经过槽位，但占用时间很短）
          const old = existing.get(idx);
          const samePart = !!(old && old.size === partSize && old.sha256 === sha);
          // 续传预标的完成片若哈希不符，要退回重传：先扣掉预标计数，避免最终多算
          if (!samePart && presetDone.has(idx)) {
            presetDone.delete(idx);
            doneParts = Math.max(0, doneParts - 1);
            if (task.partState) task.partState(idx, 'undone');
          }
          if (samePart) {
            if (!presetDone.has(idx)) {
              doneParts += 1;
              if (task.partState) task.partState(idx, 'done');
            }
            task.update(doneParts / total, Math.round((doneParts / total) * 100) + '%');
            continue;
          }

          // 上传
          const result = await putPart(node, idx, buf, sha, ac.signal);
          if (firstError) return;

          // 成功 → 尝试升档（429 的降档已在 putPart 内处理）
          if (!result.throttled) GLOBAL_SEM.onSuccess();

          doneParts += 1;
          if (task.partState) task.partState(idx, 'done');
          task.update(doneParts / total, Math.round((doneParts / total) * 100) + '%');
          // 断点信息尽力保存，失败不影响上传
          idbPut({ key, nodeId: node.id, name: node.name, size: node.size, updatedAt: Date.now() });
        } catch (err) {
          if (task.partState) task.partState(idx, 'failed');
          if (cancelled || (err && err.message === '已取消上传')) {
            stopAll(new Error('已取消上传'));
            throw firstError;
          }
          stopAll(err);
          throw err;
        } finally {
          GLOBAL_SEM.release();
        }
      }
      if (firstError) throw firstError;
    };

    // 启动足够多的 worker（等于信号量上限，多余的会在队列里等待）
    const workerCount = GLOBAL_SEM.max;
    const promises = [];
    for (let i = 0; i < workerCount; i++) promises.push(worker());
    await Promise.all(promises);

    // 取消的情况
    if (cancelled) throw new Error('已取消上传');
    // 失败的情况
    if (firstError) throw firstError;

    // 完整性校验：确保所有分片都传完了再提交
    if (doneParts !== total) {
      throw new Error('分片不完整（' + doneParts + '/' + total + '），请重新上传');
    }

    task.update(0.99, '校验中');
    const comp = await FG.api('/api/upload/' + encodeURIComponent(node.id) + '/complete', {
      method: 'POST',
      body: {},
    });
    if (!comp.ok) throw new Error((comp.data && comp.data.error) || '完成上传失败');
    await idbDel(key);
    return { name: (comp.data && comp.data.name) || node.name };
  }

  // ===== 多文件上传入口 =====
  // items 可以是 File，也可以是 { file, parentId, label }：
  // 拖拽文件夹上传时每个文件带自己的目标目录，label 用于进度条和冲突提示显示相对路径。
  async function run(items) {
    const list = Array.from(items || [])
      .map((it) => (it && it.file ? it : { file: it, parentId: FG.state.dirId || null }))
      .filter((it) => it.file && it.file.size > 0);
    if (!list.length) {
      FG.ui.toast('没有可上传的文件（空文件不支持）');
      return;
    }

    // 多文件并行上传：同时传 2 个文件，带宽利用更充分。
    // 所有文件共享同一个全局信号量，总并发不会超过上限。
    const MAX_PARALLEL_FILES = 2;
    const modeState = { mode: null };

    // 冲突对话框串行化：并行时多个文件同时遇到冲突，只弹第一个对话框，
    // 用户选"应用到全部"后其余文件自动沿用。
    let conflictLock = null;

    async function resolveConflict(name) {
      if (modeState.mode) return modeState.mode;
      if (conflictLock) return conflictLock;
      conflictLock = (async () => {
        const pick = await FG.ui.conflict(name);
        if (pick && pick.applyAll) modeState.mode = pick.mode;
        const result = pick ? pick.mode : null;
        conflictLock = null;
        return result;
      })();
      return conflictLock;
    }

    let nextIdx = 0;
    const fileWorker = async () => {
      while (nextIdx < list.length) {
        const idx = nextIdx++;
        const item = list[idx];
        const display = item.label || item.file.name;
        const task = FG.ui.progress.create(display);
        try {
          const r = await uploadOne(item.file, item.parentId, modeState, task, resolveConflict, display);
          if (r && r.skipped) {
            task.remove();
            FG.ui.toast('已跳过：' + display);
          } else {
            task.done();
          }
        } catch (err) {
          const msg = err && err.message ? err.message : '上传失败';
          if (msg === '已取消上传') {
            task.remove();
            FG.ui.toast('已取消：' + display);
          } else {
            task.fail(msg.length > 24 ? '失败' : msg);
            FG.ui.toast(msg + '：' + display, true);
          }
        }
      }
    };

    const workers = [];
    const count = Math.min(MAX_PARALLEL_FILES, list.length);
    for (let i = 0; i < count; i++) workers.push(fileWorker());
    await Promise.all(workers);

    await FG.app.refresh();
  }

  FG.upload = { run };
}
