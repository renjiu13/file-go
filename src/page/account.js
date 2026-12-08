// 个人中心：站点设置、中继配置、修改密码、数据库备份与恢复。
// 全部接口都在登录会话之后，写操作带 X-File-Go-Csrf 头。

import { renderShell } from './shell.js';

export function renderAccount(info) {
  const cfg = info || {};
  const body = `
<div class="card">
  <h2>站点</h2>
  <p class="hint">显示名称与访问策略，保存在数据库里。</p>
  <label class="field">站点名称
    <input id="siteName" type="text" value="${cfg.siteName || 'File-Go!'}">
  </label>
  <label class="check"><input id="publicRead" type="checkbox" ${cfg.publicRead ? 'checked' : ''}> 允许未登录浏览文件列表（只保护写操作）</label>
  <div class="row"><button id="btnSite" class="primary" type="button">保存</button><span class="msg" id="siteMsg" style="margin:0"></span></div>
</div>

<div class="card">
  <h2>中继</h2>
  <p class="hint">NAS 不保存 Bot Token，上传/下载都委托给 Worker 中继。修改后立即生效。</p>
  <label class="field">中继地址
    <input id="relayUrl" type="text" value="${cfg.relayUrl || ''}" placeholder="https://your-worker.workers.dev">
  </label>
  <label class="field">中继密钥
    <input id="relayKey" type="text" value="" placeholder="${cfg.relayKeyMasked ? '已保存 ' + cfg.relayKeyMasked + '（留空保持不变）' : '与 Worker 上 RELAY_KEY 一致'}" autocomplete="off">
  </label>
  <div class="row">
    <button id="btnRelay" type="button">测试并保存</button>
    <span class="msg" id="relayMsg" style="margin:0"></span>
  </div>
</div>

<div class="card">
  <h2>修改密码</h2>
  <p class="hint">改密码会让所有已登录设备失效（当前页面会保持登录）。</p>
  <label class="field">当前密码
    <input id="pwCurrent" type="password" autocomplete="current-password">
  </label>
  <label class="field">新密码
    <input id="pwNew" type="password" placeholder="至少 6 位" autocomplete="new-password">
  </label>
  <label class="field">确认新密码
    <input id="pwNew2" type="password" autocomplete="new-password">
  </label>
  <div class="row"><button id="btnPw" type="button">修改密码</button><span class="msg" id="pwMsg" style="margin:0"></span></div>
</div>

<div class="card">
  <h2>数据库备份</h2>
  <p class="hint">备份是完整的 .sqlite.gz（含站点配置），上传到 Telegram 频道保存。恢复会在重启后生效。</p>
  <label class="check"><input id="backupAuto" type="checkbox" ${cfg.backupAuto ? 'checked' : ''}> 自动备份</label>
  <div class="row" style="margin-bottom:14px">
    <label class="field" style="margin:0;width:120px">保留份数
      <input id="backupKeep" type="number" min="1" max="100" value="${cfg.backupKeep || 7}">
    </label>
    <label class="field" style="margin:0;width:150px">间隔（小时）
      <input id="backupInterval" type="number" min="1" max="720" value="${cfg.backupIntervalHours || 24}">
    </label>
    <button id="btnBackupCfg" type="button" style="margin-top:22px">保存备份设置</button>
    <button id="btnBackupNow" class="primary" type="button" style="margin-top:22px">立即备份</button>
    <span class="msg" id="backupMsg" style="margin:22px 0 0"></span>
  </div>
  <div id="backupList"><div class="empty">加载中…</div></div>
</div>

<div class="card">
  <h2>服务</h2>
  <div class="row">
    <button id="btnRestart" class="danger" type="button">重启服务</button>
    <span class="note" style="margin:0">用于让“恢复备份”生效；Docker 需配 restart 策略或手动删除容器。</span>
  </div>
  <div class="msg" id="svcMsg"></div>
</div>`;

  const script = `
(function () {
  var $ = function (id) { return document.getElementById(id); };
  function say(el, text, ok) {
    el.textContent = text || '';
    el.className = 'msg' + (ok ? ' ok' : '');
  }
  function req(url, init) {
    var opts = init || {};
    opts.headers = Object.assign({ 'X-File-Go-Csrf': '1' }, opts.headers || {});
    opts.credentials = 'same-origin';
    return fetch(url, opts).then(function (res) {
      return res.json().catch(function () { return {}; }).then(function (data) {
        return { status: res.status, data: data };
      });
    });
  }
  function post(url, body) {
    return req(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body || {})
    });
  }
  function fmtSize(n) {
    if (!n) return '0 B';
    var u = ['B', 'KB', 'MB', 'GB'];
    var i = 0;
    while (n >= 1024 && i < u.length - 1) { n /= 1024; i++; }
    return (i ? n.toFixed(1) : n) + ' ' + u[i];
  }
  function fmtTime(ts) {
    var d = new Date(ts);
    var p = function (x) { return x < 10 ? '0' + x : '' + x; };
    return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate()) + ' ' + p(d.getHours()) + ':' + p(d.getMinutes());
  }

  // ---- 站点 ----
  $('btnSite').addEventListener('click', function () {
    $('btnSite').disabled = true;
    post('/api/account/settings', {
      siteName: $('siteName').value.trim(),
      publicRead: $('publicRead').checked ? '1' : '0'
    }).then(function (r) {
      $('btnSite').disabled = false;
      say($('siteMsg'), r.status === 200 ? '已保存' : ((r.data && (r.data.error || (r.data.errors || []).join('；'))) || '保存失败'), r.status === 200);
    }).catch(function () {
      $('btnSite').disabled = false;
      say($('siteMsg'), '网络错误');
    });
  });

  // ---- 中继 ----
  $('btnRelay').addEventListener('click', function () {
    var payload = {
      relayUrl: $('relayUrl').value.trim(),
      relayKey: $('relayKey').value.trim()
    };
    $('btnRelay').disabled = true;
    say($('relayMsg'), '正在测试…', true);
    post('/api/account/relay', payload).then(function (r) {
      $('btnRelay').disabled = false;
      if (r.status === 200 && r.data.ok) {
        say($('relayMsg'), '中继正常，已保存', true);
        $('relayKey').value = '';
      } else {
        say($('relayMsg'), (r.data && (r.data.error || (r.data.errors || []).join('；'))) || '保存失败');
      }
    }).catch(function () {
      $('btnRelay').disabled = false;
      say($('relayMsg'), '网络错误');
    });
  });

  // ---- 密码 ----
  $('btnPw').addEventListener('click', function () {
    if (!$('pwNew').value || $('pwNew').value.length < 6) { say($('pwMsg'), '新密码至少 6 位'); return; }
    if ($('pwNew').value !== $('pwNew2').value) { say($('pwMsg'), '两次输入的新密码不一致'); return; }
    $('btnPw').disabled = true;
    post('/api/account/password', { current: $('pwCurrent').value, next: $('pwNew').value }).then(function (r) {
      $('btnPw').disabled = false;
      if (r.status === 200 && r.data.ok) {
        say($('pwMsg'), '密码已修改', true);
        $('pwCurrent').value = $('pwNew').value = $('pwNew2').value = '';
      } else {
        say($('pwMsg'), (r.data && r.data.error) || '修改失败');
      }
    }).catch(function () {
      $('btnPw').disabled = false;
      say($('pwMsg'), '网络错误');
    });
  });

  // ---- 备份 ----
  function renderBackups(list) {
    var box = $('backupList');
    if (!list || !list.length) { box.innerHTML = '<div class="empty">还没有备份</div>'; return; }
    var html = '<table><thead><tr><th>时间</th><th>大小</th><th>类型</th><th></th></tr></thead><tbody>';
    list.forEach(function (b) {
      html += '<tr><td>' + fmtTime(b.createdAt) + '</td><td>' + fmtSize(b.size) + '</td>' +
        '<td>' + (b.kind === 'auto' ? '自动' : '手动') + '</td>' +
        '<td class="actions">' +
        '<a href="/api/backup/' + encodeURIComponent(b.id) + '/download"><button type="button">下载</button></a>' +
        '<button type="button" data-restore="' + b.id + '">恢复</button>' +
        '<button type="button" class="danger" data-del="' + b.id + '">删除</button>' +
        '</td></tr>';
    });
    box.innerHTML = html + '</tbody></table>';
    box.querySelectorAll('[data-del]').forEach(function (btn) {
      btn.addEventListener('click', function () {
        if (!confirm('删除这份备份？频道里的消息也会一起删掉。')) return;
        req('/api/backup?id=' + encodeURIComponent(btn.getAttribute('data-del')), { method: 'DELETE' })
          .then(function (r) { say($('backupMsg'), r.status === 200 ? '已删除' : '删除失败', r.status === 200); load(); })
          .catch(function () { say($('backupMsg'), '网络错误'); });
      });
    });
    box.querySelectorAll('[data-restore]').forEach(function (btn) {
      btn.addEventListener('click', function () {
        if (!confirm('用这份备份覆盖当前数据库？恢复后需要重启服务，当前数据将被替换。')) return;
        say($('backupMsg'), '正在取回备份…', true);
        post('/api/backup/' + encodeURIComponent(btn.getAttribute('data-restore')) + '/restore', {})
          .then(function (r) {
            if (r.status === 200 && r.data.ok) say($('backupMsg'), '已暂存，重启服务后生效', true);
            else say($('backupMsg'), (r.data && r.data.error) || '恢复失败');
          }).catch(function () { say($('backupMsg'), '网络错误'); });
      });
    });
  }
  function load() {
    req('/api/backup').then(function (r) {
      renderBackups(r.status === 200 ? r.data.backups : []);
    }).catch(function () { renderBackups([]); });
  }
  $('btnBackupNow').addEventListener('click', function () {
    $('btnBackupNow').disabled = true;
    say($('backupMsg'), '正在生成本地快照并上传…', true);
    post('/api/backup', {}).then(function (r) {
      $('btnBackupNow').disabled = false;
      if (r.status === 200 && r.data.ok) { say($('backupMsg'), '备份完成：' + r.data.backup.name, true); load(); }
      else say($('backupMsg'), (r.data && r.data.error) || '备份失败');
    }).catch(function () {
      $('btnBackupNow').disabled = false;
      say($('backupMsg'), '网络错误');
    });
  });
  $('btnBackupCfg').addEventListener('click', function () {
    $('btnBackupCfg').disabled = true;
    post('/api/account/settings', {
      backupAuto: $('backupAuto').checked ? '1' : '0',
      backupKeep: $('backupKeep').value,
      backupIntervalHours: $('backupInterval').value
    }).then(function (r) {
      $('btnBackupCfg').disabled = false;
      say($('backupMsg'), r.status === 200 ? '备份设置已保存' : ((r.data && (r.data.errors || []).join('；')) || '保存失败'), r.status === 200);
    }).catch(function () {
      $('btnBackupCfg').disabled = false;
      say($('backupMsg'), '网络错误');
    });
  });

  // ---- 重启 ----
  $('btnRestart').addEventListener('click', function () {
    if (!confirm('重启服务？当前请求会中断，稍后刷新页面。')) return;
    post('/api/restart', {}).then(function () {
      say($('svcMsg'), '服务正在重启，请稍后刷新', true);
    }).catch(function () {
      say($('svcMsg'), '服务正在重启，请稍后刷新', true);
    });
  });

  load();
})();
`;

  return renderShell({
    title: '个人中心 · File-Go!',
    siteName: cfg.siteName,
    brandNote: '个人中心',
    body,
    script,
    showLogout: true,
  });
}
