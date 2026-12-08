// 应用入口：状态、API、路由与所有会改动数据的操作编排。
// 页面把各模块函数内联后按顺序执行，最后执行本模块并启动。
export function appModule(FG) {
  const state = {
    path: '',
    dirId: null,
    crumbs: [],
    dirs: [],
    files: [],
    trashMode: false,
    trashGroups: [],
    selected: new Set(),
    anchorIdx: -1,
    focusIdx: -1,
    sort: 'name',
    loading: true,
    // anonymous=true 表示已确认“启用了登录但当前未登录”的访客，
    // 这类访客操作失败时只提示，不强制跳登录页
    anonymous: false,
  };
  FG.state = state;

  FG.api = async function (path, opts) {
    opts = opts || {};
    // CSRF 头始终带上：未启用登录时服务端忽略，启用后写操作必需
    const init = { method: opts.method || 'GET', headers: { 'X-File-Go-Csrf': '1' } };
    if (opts.body !== undefined) {
      init.method = opts.method || 'POST';
      init.headers['Content-Type'] = 'application/json';
      init.body = JSON.stringify(opts.body);
    }
    if (opts.headers) Object.assign(init.headers, opts.headers);
    try {
      const res = await fetch(path, init);
      if (res.status === 401) {
        // 未登录的访客：只提示，不跳转；会话过期则仍引导去登录页
        if (state.anonymous) {
          toast('请先登录后再操作', true);
        } else {
          location.href = '/login?next=' + encodeURIComponent(nextLocation());
        }
        return { status: 401, ok: false, data: null };
      }
      const type = res.headers.get('content-type') || '';
      const data = type.indexOf('json') >= 0 ? await res.json() : await res.text();
      return { status: res.status, ok: res.ok, data };
    } catch (err) {
      return { status: 0, ok: false, data: null, error: err };
    }
  };

  function apiPost(path, body) {
    return FG.api(path, { method: 'POST', body: body || {} });
  }

  function toast(msg, isError) {
    FG.ui.toast(msg, isError);
  }

  function pathFromHash() {
    let h = location.hash || '';
    if (h.charAt(0) === '#') h = h.slice(1);
    if (h.charAt(0) === '/') h = h.slice(1);
    if (!h) return '';
    return h
      .split('/')
      .map((s) => {
        try {
          return decodeURIComponent(s);
        } catch (e) {
          return s;
        }
      })
      .join('/');
  }

  function writeHash(replace) {
    const enc = state.path ? '#/' + state.path.split('/').map(encodeURIComponent).join('/') : '#/';
    if (location.hash === enc) return;
    try {
      if (replace) history.replaceState(null, '', enc);
      else history.pushState(null, '', enc);
    } catch (e) {
      location.hash = enc;
    }
  }

  // 当前目录记在 hash 里，回跳地址不带 hash 就会把人送回根目录
  function nextLocation() {
    return location.pathname + location.search + (location.hash || '');
  }

  function knownNames() {
    return state.dirs.concat(state.files).map((x) => x.name);
  }

  async function load() {
    state.loading = true;
    state.selected = new Set();
    state.focusIdx = -1;
    state.anchorIdx = -1;
    FG.listing.render();
    const q = state.path ? '?path=' + encodeURIComponent(state.path) : '';
    const res = await FG.api('/api/list' + q);
    state.loading = false;
    if (res.status === 404) {
      toast('目录不存在，已返回根目录', true);
      state.path = '';
      state.dirId = null;
      state.crumbs = [];
      state.dirs = [];
      state.files = [];
      writeHash(true);
      FG.listing.render();
      return;
    }
    if (!res.ok) {
      toast((res.data && res.data.error) || '加载失败', true);
      FG.listing.render();
      return;
    }
    const d = res.data || {};
    state.path = d.path || '';
    state.dirId = d.dirId || null;
    state.crumbs = d.crumbs || [];
    state.dirs = d.dirs || [];
    state.files = d.files || [];
    FG.listing.render();
  }

  async function loadTrash() {
    state.loading = true;
    state.selected = new Set();
    state.focusIdx = -1;
    state.anchorIdx = -1;
    FG.listing.render();
    const res = await FG.api('/api/trash');
    state.loading = false;
    if (!res.ok) {
      toast((res.data && res.data.error) || '回收站加载失败', true);
      FG.listing.render();
      return;
    }
    state.trashGroups = (res.data && res.data.groups) || [];
    FG.listing.render();
  }

  function refresh() {
    return state.trashMode ? loadTrash() : load();
  }

  function navigate(path) {
    const clean = String(path || '')
      .replace(/^\/+/, '')
      .replace(/\/+$/, '');
    if (clean === state.path) return;
    state.path = clean;
    writeHash(false);
    load();
  }

  function openItem(item) {
    if (!item) return;
    if (item.kind === 'dir') {
      navigate(state.path ? state.path + '/' + item.name : item.name);
      return;
    }
    const inline = /^(image\/|video\/|audio\/|text\/|application\/pdf|application\/json)/.test(item.mime || '');
    if (inline) window.open('/file/' + encodeURIComponent(item.id), '_blank', 'noopener');
    else downloadItem(item);
  }

  function downloadItem(item) {
    if (!item || item.kind !== 'file') return;
    FG.download.run(item);
  }

  function copyLink(item) {
    const url = location.origin + '/file/' + encodeURIComponent(item.id);
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(url).then(
        () => toast('链接已复制'),
        () => toast(url)
      );
    } else {
      toast(url);
    }
  }

  function copyText(url, okMsg) {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(url).then(
        () => toast(okMsg),
        () => toast(url)
      );
    } else {
      toast(url);
    }
  }

  function shareUrl(item) {
    return location.origin + '/i/' + encodeURIComponent(item.shareToken);
  }

  function copyShareLink(item) {
    if (!item || !item.shareToken) return;
    copyText(shareUrl(item), '公开链接已复制');
  }

  async function shareItem(item) {
    if (!item || item.kind !== 'file') return;
    const res = await FG.api('/api/share', { method: 'POST', body: { id: item.id } });
    if (!res.ok) {
      toast((res.data && res.data.error) || '创建分享链接失败', true);
      return;
    }
    item.shareToken = res.data.shareToken;
    copyText(location.origin + res.data.url, '公开链接已复制');
    FG.listing.render();
  }

  async function unshareItem(item) {
    if (!item || !item.shareToken) return;
    const res = await FG.api('/api/share', { method: 'DELETE', body: { id: item.id } });
    if (!res.ok) {
      toast((res.data && res.data.error) || '取消分享失败', true);
      return;
    }
    item.shareToken = null;
    toast('已取消公开链接');
    FG.listing.render();
  }

  async function mkdir() {
    const name = await FG.ui.prompt({ title: '新建文件夹', placeholder: '文件夹名称' });
    if (name == null) return;
    const err = FG.naming.nameError(name);
    if (err) {
      toast(err, true);
      return;
    }
    let res = await apiPost('/api/mkdir', { parentId: state.dirId, name });
    if (res.status === 409 || (res.data && res.data.conflict)) {
      const candidate = FG.naming.uniqueLocal(name, knownNames());
      const ok = await FG.ui.confirm({
        title: '名称冲突',
        message: '该位置已存在同名项。是否改为“' + candidate + '”？',
        okText: '保留两者',
      });
      if (!ok) return;
      res = await apiPost('/api/mkdir', { parentId: state.dirId, name: candidate });
    }
    if (!res.ok) {
      toast((res.data && res.data.error) || '新建文件夹失败', true);
      return;
    }
    toast('已创建文件夹');
    await refresh();
  }

  async function renameItem(item) {
    if (!item) return;
    const name = await FG.ui.prompt({ title: '重命名', value: item.name });
    if (name == null || name === item.name) return;
    const err = FG.naming.nameError(name);
    if (err) {
      toast(err, true);
      return;
    }
    let res = await apiPost('/api/rename', { id: item.id, name });
    if (res.status === 409 || (res.data && res.data.conflict)) {
      const candidate = FG.naming.uniqueLocal(name, knownNames());
      const ok = await FG.ui.confirm({
        title: '名称冲突',
        message: '该位置已存在同名项。是否改为“' + candidate + '”？',
        okText: '保留两者',
      });
      if (!ok) return;
      res = await apiPost('/api/rename', { id: item.id, name: candidate, onConflict: 'keep-both' });
    }
    if (!res.ok) {
      toast((res.data && res.data.error) || '重命名失败', true);
      return;
    }
    toast('已重命名');
    await refresh();
  }

  async function batch(action, ids, targetId) {
    const out = { success: 0, skipped: 0, failed: 0, results: [], denied: false };
    for (let i = 0; i < ids.length; i += 8) {
      const slice = ids.slice(i, i + 8);
      const body = { action, items: slice.map((id) => ({ id })) };
      if (targetId !== undefined) body.targetId = targetId;
      const res = await apiPost('/api/batch', body);
      if (res.ok && res.data) {
        out.success += res.data.success || 0;
        out.skipped += res.data.skipped || 0;
        out.failed += res.data.failed || 0;
        out.results = out.results.concat(res.data.results || []);
      } else {
        out.failed += slice.length;
        // 未登录的 401 由 FG.api 提示过一次「请先登录后再操作」，别再拿「失败 N 项」盖掉它
        if (res.status === 401) out.denied = true;
      }
    }
    return out;
  }

  async function deleteItems(items) {
    if (!items || !items.length) return;
    const label = items.length === 1 ? '“' + items[0].name + '”' : items.length + ' 项';
    const ok = await FG.ui.confirm({
      title: '移到回收站',
      message: '确定把 ' + label + ' 移到回收站？',
      okText: '移到回收站',
      danger: true,
    });
    if (!ok) return;
    const r = await batch('trash', items.map((x) => x.id));
    if (r.denied) return;
    toast(r.failed ? '已删除 ' + r.success + ' 项，失败 ' + r.failed + ' 项' : '已移到回收站：' + r.success + ' 项', r.failed > 0);
    await refresh();
  }

  async function moveItems(items) {
    if (!items || !items.length) return;
    const pick = await FG.ui.chooseDir({ title: '移动到…', currentId: state.dirId });
    if (!pick) return;
    const r = await batch('move', items.map((x) => x.id), pick.dirId);
    if (r.denied) return;
    if (r.failed) {
      const first = (r.results.find((x) => x && !x.ok) || {}).error || '目标位置存在同名项';
      toast('已移动 ' + r.success + ' 项，失败 ' + r.failed + ' 项：' + first, true);
    } else {
      toast('已移动 ' + r.success + ' 项');
    }
    await refresh();
  }

  async function copyItems(items) {
    if (!items || !items.length) return;
    const pick = await FG.ui.chooseDir({ title: '复制到…', currentId: state.dirId });
    if (!pick) return;
    const r = await batch('copy', items.map((x) => x.id), pick.dirId);
    if (r.denied) return;
    if (r.failed) {
      const first = (r.results.find((x) => x && !x.ok) || {}).error || '目标位置存在同名项';
      toast('已复制 ' + r.success + ' 项，失败 ' + r.failed + ' 项：' + first, true);
    } else {
      toast('已复制 ' + r.success + ' 项');
    }
    await refresh();
  }

  async function restoreItems(ids) {
    if (!ids || !ids.length) return;
    const r = await batch('restore', ids);
    if (r.denied) return;
    toast('已恢复 ' + r.success + ' 项' + (r.failed ? '，失败 ' + r.failed + ' 项' : ''), r.failed > 0);
    await refresh();
  }

  function toggleTrash() {
    state.trashMode = !state.trashMode;
    state.selected = new Set();
    state.focusIdx = -1;
    state.anchorIdx = -1;
    refresh();
  }

  function pickUpload() {
    const input = document.getElementById('fileInput');
    if (input) input.click();
  }

  // ===== 拖拽上传 =====
  // 文件放进当前目录；文件夹先按相对结构建目录再上传。
  // 目标里已有同名文件夹时合并进去（文件管理器语义），同名的是文件才改用「保留两者」。
  function dropBlockedReason() {
    if (state.trashMode) return '回收站中不能上传文件';
    if (state.anonymous) return '请先登录后再操作';
    if (state.loading) return '正在加载，请稍候再试';
    return '';
  }

  function takeEntries(dt) {
    const out = [];
    const items = dt && dt.items;
    if (!items || !items.length) return out;
    for (let i = 0; i < items.length; i++) {
      const item = items[i];
      if (!item || item.kind !== 'file' || !item.webkitGetAsEntry) continue;
      const entry = item.webkitGetAsEntry();
      if (entry) out.push(entry);
    }
    return out;
  }

  function entryFile(entry) {
    return new Promise((resolve, reject) => entry.file(resolve, reject));
  }

  async function ensureDropDir(rawName, parentId) {
    const name = FG.naming.sanitizeName(rawName);
    let candidate = name;
    for (let i = 0; i < 100; i++) {
      const res = await apiPost('/api/mkdir', { parentId, name: candidate });
      if (res.ok && res.data && res.data.id) return res.data.id;
      if (res.status === 409 && res.data) {
        if (res.data.clashKind === 'dir' && res.data.clashId) return res.data.clashId;
        candidate = FG.naming.buildCandidate(name, i + 1);
        continue;
      }
      toast((res.data && res.data.error) || '创建文件夹失败：' + candidate, true);
      return null;
    }
    toast('同名文件夹过多，已跳过：' + name, true);
    return null;
  }

  async function collectDrop(entries, parentId) {
    const uploads = [];
    const failed = [];
    async function walk(entry, targetId, prefix) {
      const label = prefix ? prefix + '/' + entry.name : entry.name;
      if (entry.isFile) {
        try {
          uploads.push({ file: await entryFile(entry), parentId: targetId, label: prefix ? label : '' });
        } catch (e) {
          failed.push(label);
        }
        return;
      }
      if (!entry.isDirectory) return;
      const dirId = await ensureDropDir(entry.name, targetId);
      if (dirId == null) {
        failed.push(label);
        return;
      }
      let reader;
      try {
        reader = entry.createReader();
      } catch (e) {
        failed.push(label);
        return;
      }
      // readEntries 一次只给一批，必须读到空批次为止
      for (;;) {
        let batch;
        try {
          batch = await new Promise((resolve, reject) => reader.readEntries(resolve, reject));
        } catch (e) {
          failed.push(label);
          return;
        }
        if (!batch || !batch.length) break;
        for (const child of batch) await walk(child, dirId, label);
      }
    }
    for (const entry of entries) await walk(entry, parentId, '');
    return { uploads, failed };
  }

  async function uploadDropped(entries, fileList) {
    if (!entries.length) {
      const files = Array.from(fileList || []);
      if (files.length) await FG.upload.run(files);
      return;
    }
    const { uploads, failed } = await collectDrop(entries, state.dirId || null);
    if (failed.length) toast('已跳过 ' + failed.length + ' 项：' + failed[0], true);
    if (uploads.length) {
      await FG.upload.run(uploads);
    } else if (!failed.length) {
      toast('已创建文件夹（没有可上传的文件）');
      await refresh();
    } else {
      await refresh();
    }
  }

  function wireDropzone() {
    const overlay = document.getElementById('drop-overlay');
    if (!overlay) return;
    const tip = overlay.querySelector('.drop-tip');
    let depth = 0;
    const hasFiles = (ev) => {
      const dt = ev.dataTransfer;
      return !!dt && Array.prototype.indexOf.call(dt.types || [], 'Files') >= 0;
    };
    window.addEventListener('dragenter', (ev) => {
      if (!hasFiles(ev)) return;
      ev.preventDefault();
      depth += 1;
      if (!dropBlockedReason()) {
        if (tip) tip.textContent = '松开鼠标，将上传到 ' + (state.path ? '/' + state.path : '根目录');
        overlay.classList.add('show');
      }
    });
    window.addEventListener('dragover', (ev) => {
      if (!hasFiles(ev)) return;
      ev.preventDefault();
      ev.dataTransfer.dropEffect = dropBlockedReason() ? 'none' : 'copy';
    });
    window.addEventListener('dragleave', (ev) => {
      if (!hasFiles(ev)) return;
      depth = Math.max(0, depth - 1);
      if (!depth) overlay.classList.remove('show');
    });
    window.addEventListener('drop', (ev) => {
      if (!hasFiles(ev)) return;
      ev.preventDefault();
      depth = 0;
      overlay.classList.remove('show');
      const reason = dropBlockedReason();
      if (reason) {
        toast(reason, true);
        return;
      }
      // entry 和 files 都必须在事件回调里同步取出，await 之后 DataTransfer 就失效了
      const entries = takeEntries(ev.dataTransfer);
      const files = ev.dataTransfer.files;
      uploadDropped(entries, files).catch((err) => {
        toast('拖拽上传失败：' + (err && err.message ? err.message : err), true);
      });
    });
  }

  function wire() {
    const mk = document.getElementById('btnMkdir');
    if (mk) mk.addEventListener('click', mkdir);
    const up = document.getElementById('btnUpload');
    if (up) up.addEventListener('click', pickUpload);
    const tr = document.getElementById('btnTrash');
    if (tr) tr.addEventListener('click', toggleTrash);
    const rf = document.getElementById('btnRefresh');
    if (rf) rf.addEventListener('click', () => refresh());
    const input = document.getElementById('fileInput');
    if (input) {
      input.addEventListener('change', async () => {
        // input.files 是活对象：先抄成数组再清 value，否则清空后拿到的就是空列表，
        // 选择同一个文件也不会再触发 change。
        const files = Array.from(input.files || []);
        input.value = '';
        if (files.length) await FG.upload.run(files);
      });
    }
    const sort = document.getElementById('sort');
    if (sort) {
      sort.addEventListener('change', () => {
        state.sort = sort.value;
        FG.listing.render();
      });
    }
    wireDropzone();
  }

  // 登录状态：未启用登录时按钮隐藏；启用后显示“登录/退出”，未登录时禁用写操作
  async function loadAuth() {
    const btn = document.getElementById('btnAuth');
    const tr = document.getElementById('btnTrash');
    const res = await FG.api('/api/me');
    const info = (res.ok && res.data) || {};
    // 回收站只有登录可见；没启用登录的公开模式没有访客概念，照常显示
    if (tr) tr.style.display = !info.auth || info.loggedIn ? '' : 'none';
    if (!info.auth) return;
    if (!info.loggedIn) state.anonymous = true;
    if (btn) {
      btn.style.display = '';
      if (info.loggedIn) {
        btn.textContent = '退出';
        btn.setAttribute('href', '#');
        btn.addEventListener('click', async (ev) => {
          ev.preventDefault();
          await FG.api('/api/logout', { method: 'POST', body: {} });
          location.reload();
        });
      } else {
        btn.textContent = '登录';
        btn.setAttribute('href', '/login?next=' + encodeURIComponent(nextLocation()));
        // href 在初始化时就固定了，进过子目录后再点会把人带回根目录，所以点击时重新算一次
        btn.addEventListener('click', () => {
          btn.setAttribute('href', '/login?next=' + encodeURIComponent(nextLocation()));
        });
        ['btnMkdir', 'btnUpload'].forEach((id) => {
          const el = document.getElementById(id);
          if (el) {
            el.disabled = true;
            el.title = '登录后才能修改文件';
          }
        });
      }
    }
  }

  async function init() {
    FG.listing.attach();
    FG.selection.attach();
    FG.contextmenu.attach();
    wire();
    // 先拿到登录态再渲染首屏，否则 updateToolbar 会按「可写」把按钮点亮
    await loadAuth();
    state.path = pathFromHash();
    const sort = document.getElementById('sort');
    if (sort && sort.value) state.sort = sort.value;
    const onLocation = () => {
      const p = pathFromHash();
      if (p !== state.path) {
        state.path = p;
        state.trashMode = false;
        state.selected = new Set();
        state.focusIdx = -1;
        state.anchorIdx = -1;
        load();
      }
    };
    window.addEventListener('popstate', onLocation);
    window.addEventListener('hashchange', onLocation);
    await load();
  }

  FG.app = {
    navigate,
    refresh,
    openItem,
    downloadItem,
    copyLink,
    copyShareLink,
    shareItem,
    unshareItem,
    mkdir,
    renameItem,
    deleteItems,
    moveItems,
    copyItems,
    restoreItems,
    toggleTrash,
    pickUpload,
    load,
    loadTrash,
  };

  init().catch((err) => {
    toast('页面初始化失败：' + (err && err.message ? err.message : err), true);
  });
}
