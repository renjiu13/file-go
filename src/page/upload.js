// 上传：切片、SHA-256、全局动态并发、重试、断点续传（IndexedDB）与完成确认。
// 分片大小完全以服务端返回的 chunkSize 为准，浏览器不假设固定值。
//
// 并发模型：
//   - 全局信号量 GLOBAL_SEM 被所有文件共享。每个分片的读盘、哈希、上传都必须先持有槽位。
//   - 初始 3 路，上限 6 路；连续成功逐步升档；遇 429 减半（带冷却，同一波限流只降一次）。
//   - 取消按任务进行（AbortController），不影响其他文件。
export function uploadModule(FG) {
  const IDB_NAME = 'filego';
  const IDB_STORE = 'uploads';
  const { sha256Hex } = FG.util;

  const MAX_ATTEMPTS = 5;
  const THROTTLE_COOLDOWN_MS = 3000;

  function abortError() {
    return new DOMException('已取消上传', 'AbortError');
  }

  function isAbortError(err) {
    return !!err && err.name === 'AbortError';
  }

  function sleepAbortable(ms, signal) {
    return new Promise((resolve, reject) => {
      if (signal && signal.aborted) {
        reject(abortError());
        return;
      }
      const timer = setTimeout(() => {
        if (signal) signal.removeEventListener('abort', onAbort);
        resolve();
      }, ms);
      function onAbort() {
        clearTimeout(timer);
        reject(abortError());
      }
      if (signal) signal.addEventListener('abort', onAbort, { once: true });
    });
  }

  // ===== 全局动态信号量 =====
  const GLOBAL_SEM = {
    min: 1,
    max: 6,
    current: 3,
    active: 0,
    waiters: [],
    successStreak: 0,
    lastCutAt: 0,
    RAMP_STEP: 5,

    // 获取槽位。signal 被取消时，从等待队列中移除自己并以 AbortError 拒绝。
    acquire(signal) {
      return new Promise((resolve, reject) => {
        if (signal && signal.aborted) {
          reject(abortError());
          return;
        }
        if (this.active < this.current) {
          this.active++;
          resolve();
          return;
        }
        const waiter = {
          grant: () => {
            if (signal) signal.removeEventListener('abort', onAbort);
            this.active++;
            resolve();
          },
        };
        const onAbort = () => {
          this.waiters = this.waiters.filter((w) => w !== waiter);
          reject(abortError());
        };
        if (signal) signal.addEventListener('abort', onAbort, { once: true });
        this.waiters.push(waiter);
      });
    },

    release() {
      this.active = Math.max(0, this.active - 1);
      this._fill();
    },

    _fill() {
      while (this.waiters.length > 0 && this.active < this.current) {
        this.waiters.shift().grant();
      }
    },

    onSuccess() {
      this.successStreak++;
      if (this.successStreak >= this.RAMP_STEP && this.current < this.max) {
        this.current++;
        this.successStreak = 0;
        this._fill();
      }
    },

    // 遇 429 降档。冷却窗口内的重复 429 不再重复减半。
    onThrottle() {
      const now = Date.now();
      if (now - this.lastCutAt < THROTTLE_COOLDOWN_MS) return;
      this.lastCutAt = now;
      this.current = Math.max(this.min, Math.floor(this.current / 2));
      this.successStreak = 0;
    },
  };

  // ===== IndexedDB（断点信息，尽力而为）=====
  function idbOpen() {
    return new Promise((resolve, reject) => {
      if (!window.indexedDB) {
        reject(new Error('浏览器不支持 IndexedDB'));
        return;
      }
      const req = indexedDB.open(IDB_NAME, 1);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(IDB_STORE)) {
          db.createObjectStore(IDB_STORE, { keyPath: 'key' });
        }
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
    } catch (_) {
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
    } catch (_) {
      // 断点信息失败不影响上传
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
    } catch (_) {
      // ignore
    } finally {
      try {
        if (db) db.close();
      } catch (_) {}
    }
  }

  // 解析 Retry-After：支持秒数和 HTTP-date，失败时回退为 5 秒。
  function parseRetryAfter(headerVal) {
    if (!headerVal) return 5;
    const n = Number(headerVal);
    if (!isNaN(n) && isFinite(n) && n >= 0) return Math.max(1, Math.floor(n));
    const d = new Date(headerVal);
    if (!isNaN(d.getTime())) {
      return Math.max(1, Math.ceil((d.getTime() - Date.now()) / 1000));
    }
    return 5;
  }

  // 上传单个分片。调用方必须已持有 GLOBAL_SEM 槽位。
  async function putPart(node, idx, buf, sha, signal) {
    let lastErr = null;
    for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
      if (signal.aborted) throw abortError();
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
            signal,
          }
        );
      } catch (err) {
        if (signal.aborted) throw abortError();
        lastErr = err;
        await sleepAbortable(400 * Math.pow(2, attempt), signal);
        continue;
      }
      if (res.status === 200) return;
      if (res.status === 429) {
        GLOBAL_SEM.onThrottle();
        await sleepAbortable(parseRetryAfter(res.headers.get('Retry-After')) * 1000, signal);
        continue;
      }
      if (res.status >= 500) {
        lastErr = new Error('服务器错误（' + res.status + '）');
        await sleepAbortable(400 * Math.pow(2, attempt), signal);
        continue;
      }
      let msg = '分片上传失败（' + res.status + '）';
      try {
        const data = await res.json();
        if (data && data.error) msg = data.error;
      } catch (_) {}
      throw new Error(msg);
    }
    throw lastErr || new Error('分片上传失败（重试次数已用尽）');
  }

  async function initUpload(file, parentId, modeState, resolveConflict) {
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
          ? await resolveConflict(file)
          : await FG.ui.conflict(file.name).then((p) => p && p.mode);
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

  async function uploadOne(file, modeState, task, resolveConflict) {
    if (!file.size) throw new Error('空文件不支持上传');
    const key = file.name + '|' + file.size + '|' + file.lastModified;
    const parentId = FG.state.dirId || null;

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
      const init = await initUpload(file, parentId, modeState, resolveConflict);
      if (init.skipped) return { skipped: true };
      node = init.node;
    }

    const total = node.chunkCount;
    const existing = new Map();
    for (const p of haveParts) existing.set(p.idx, p);

    const ctrl = new AbortController();
    const signal = ctrl.signal;
    let doneParts = 0;
    let nextIdx = 0;

    task.update(0);
    task.setCancel(async () => {
      ctrl.abort();
      try {
        await FG.api('/api/upload/' + encodeURIComponent(node.id) + '/abort', { method: 'POST', body: {} });
      } catch (_) {}
      try {
        await idbDel(key);
      } catch (_) {}
    });

    const markDone = () => {
      doneParts += 1;
      task.update(doneParts / total, Math.round((doneParts / total) * 100) + '%');
      idbPut({ key, nodeId: node.id, name: node.name, size: node.size, updatedAt: Date.now() });
    };

    // 单个分片：读盘 → 哈希 → 断点检查 → 上传。调用方已持有槽位。
    const doPart = async (idx) => {
      const start = idx * node.chunkSize;
      const end = Math.min(node.size, start + node.chunkSize);
      const len = end - start;

      const buf = await file.slice(start, end).arrayBuffer();
      if (signal.aborted) throw abortError();
      const sha = await sha256Hex(buf);
      if (signal.aborted) throw abortError();

      const old = existing.get(idx);
      if (old && old.size === len && old.sha256 === sha) {
        markDone();
        return;
      }

      await putPart(node, idx, buf, sha, signal);
      GLOBAL_SEM.onSuccess();
      markDone();
    };

    // worker：先获取槽位，再取分片。这样读盘和哈希也受并发上限约束，内存峰值 ≈ current × chunkSize。
    const worker = async () => {
      for (;;) {
        if (signal.aborted) throw abortError();
        await GLOBAL_SEM.acquire(signal);
        try {
          const idx = nextIdx++;
          if (idx >= total) return;
          await doPart(idx);
        } finally {
          GLOBAL_SEM.release();
        }
      }
    };

    try {
      const workers = [];
      for (let i = 0; i < GLOBAL_SEM.max; i++) workers.push(worker());
      await Promise.all(workers);
    } catch (err) {
      // 任一分片失败或被取消，立即停止本文件的其他 worker。
      // 服务端保留 uploading 状态，断点信息仍在 IndexedDB，之后可续传。
      ctrl.abort();
      throw err;
    }

    if (signal.aborted) throw abortError();
    if (doneParts !== total) throw new Error('分片未全部上传，请重试');

    task.update(0.99, '校验中');
    const comp = await FG.api('/api/upload/' + encodeURIComponent(node.id) + '/complete', {
      method: 'POST',
      body: {},
    });
    if (!comp.ok) throw new Error((comp.data && comp.data.error) || '完成上传失败');
    await idbDel(key);
    return { name: (comp.data && comp.data.name) || node.name };
  }

  async function run(files) {
    const list = Array.from(files || []).filter((f) => f && f.size > 0);
    if (!list.length) {
      FG.ui.toast('没有可上传的文件（空文件不支持）');
      return;
    }

    // 同时处理 2 个文件；所有文件的分片共享 GLOBAL_SEM，总并发仍受全局上限约束。
    const MAX_PARALLEL_FILES = 2;
    const modeState = { mode: null };

    // 冲突对话框串行化：并行时只弹一次，"应用到全部"后其余文件沿用。
    let conflictLock = null;

    async function resolveConflict(file) {
      if (modeState.mode) return modeState.mode;
      if (conflictLock) return conflictLock;
      conflictLock = (async () => {
        const pick = await FG.ui.conflict(file.name);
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
        const file = list[idx];
        const task = FG.ui.progress.create(file.name);
        try {
          const r = await uploadOne(file, modeState, task, resolveConflict);
          if (r && r.skipped) {
            task.remove();
            FG.ui.toast('已跳过：' + file.name);
          } else {
            task.done();
          }
        } catch (err) {
          if (isAbortError(err)) {
            task.remove();
            FG.ui.toast('已取消：' + file.name);
            continue;
          }
          const msg = err && err.message ? err.message : '上传失败';
          task.fail(msg.length > 24 ? '失败' : msg);
          FG.ui.toast(msg + '：' + file.name, true);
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
