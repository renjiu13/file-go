// 安装向导：首次启动时替代 .env，所有配置写进数据库。
// 只有一个页面：中继地址/密钥 + 管理员口令，保存后自动登录并跳回文件列表。

import { renderShell } from './shell.js';

export function renderSetup() {
  const body = `
<div class="card">
  <h2>初始化 File-Go!</h2>
  <p class="hint">配置会写入本机数据库（<code>settings</code> 表），以后迁移只需带走 .sqlite 文件。</p>

  <label class="field">中继地址
    <input id="relayUrl" type="text" placeholder="https://your-worker.workers.dev" autocomplete="off">
  </label>
  <label class="field">中继密钥
    <input id="relayKey" type="text" placeholder="与 Worker 上 RELAY_KEY 一致" autocomplete="off">
  </label>
  <div class="row" style="margin-bottom:16px">
    <button id="btnTest" type="button">测试连接</button>
    <span class="msg" id="testMsg" style="margin:0"></span>
  </div>

  <label class="field">Bot Token（可选）
    <input id="botToken" type="password" placeholder="123456789:AAE…（之后也能在个人中心填）" autocomplete="off">
  </label>
  <label class="field">Bot 所有者用户 ID（配置 Bot 时必填）
    <input id="botOwnerId" type="text" placeholder="123456789（向 @userinfobot 查询）" autocomplete="off">
  </label>
  <label class="field">存储频道 Chat ID（可选）
    <input id="chatId" type="text" placeholder="-1001234567890" autocomplete="off">
  </label>
  <label class="field">本站公网地址（可选，用于注册 Webhook）
    <input id="publicUrl" type="text" placeholder="https://file.example.com（留空则走中继转发）" autocomplete="off">
  </label>

  <label class="field">站点名称（可选）
    <input id="siteName" type="text" placeholder="File-Go!" autocomplete="off">
  </label>
  <label class="field">管理员密码
    <input id="password" type="password" placeholder="至少 6 位" autocomplete="new-password">
  </label>
  <label class="field">确认密码
    <input id="password2" type="password" autocomplete="new-password">
  </label>
  <label class="check"><input id="publicRead" type="checkbox"> 允许未登录浏览文件列表（只保护写操作）</label>

  <div class="row">
    <button id="btnInstall" class="primary" type="button">完成安装</button>
  </div>
  <div class="msg" id="msg"></div>
  <div class="note">安装完成后，此页面会自动关闭；配置可在“个人中心”里修改。</div>
</div>`;

  const script = `
(function () {
  var $ = function (id) { return document.getElementById(id); };
  var msg = $('msg'), testMsg = $('testMsg');
  function say(el, text, ok) {
    el.textContent = text || '';
    el.className = 'msg' + (ok ? ' ok' : '');
  }
  function payload(withPassword) {
    var body = {
      relayUrl: $('relayUrl').value.trim(),
      relayKey: $('relayKey').value.trim(),
      siteName: $('siteName').value.trim(),
      publicRead: $('publicRead').checked ? '1' : '0',
      botToken: $('botToken').value.trim(),
      botOwnerId: $('botOwnerId').value.trim(),
      chatId: $('chatId').value.trim(),
      publicUrl: $('publicUrl').value.trim()
    };
    if (withPassword) body.password = $('password').value;
    return body;
  }
  function post(url, body) {
    return fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-File-Go-Csrf': '1' },
      credentials: 'same-origin',
      body: JSON.stringify(body)
    }).then(function (res) {
      return res.json().catch(function () { return {}; }).then(function (data) {
        return { status: res.status, data: data };
      });
    });
  }

  $('btnTest').addEventListener('click', function () {
    var p = payload(false);
    if (!p.relayUrl || !p.relayKey) { say(testMsg, '请先填写中继地址和密钥'); return; }
    $('btnTest').disabled = true;
    say(testMsg, '正在连接…', true);
    post('/api/setup/test', p).then(function (r) {
      $('btnTest').disabled = false;
      if (r.status === 200 && r.data.ok) say(testMsg, '连接正常，中继可用', true);
      else say(testMsg, (r.data && r.data.error) || '连接失败');
    }).catch(function () {
      $('btnTest').disabled = false;
      say(testMsg, '网络错误，请重试');
    });
  });

  $('btnInstall').addEventListener('click', function () {
    var p = payload(true);
    if (!p.relayUrl || !p.relayKey) { say(msg, '请填写中继地址和密钥'); return; }
    if (!p.password || p.password.length < 6) { say(msg, '密码至少 6 位'); return; }
    if (p.password !== $('password2').value) { say(msg, '两次输入的密码不一致'); return; }
    $('btnInstall').disabled = true;
    say(msg, '正在写入配置…', true);
    post('/api/setup', p).then(function (r) {
      if (r.status === 200 && r.data.ok) {
        say(msg, '安装完成，正在进入…', true);
        location.href = '/';
        return;
      }
      $('btnInstall').disabled = false;
      var errs = r.data && r.data.errors;
      say(msg, (errs && errs.join('；')) || (r.data && r.data.error) || '安装失败');
    }).catch(function () {
      $('btnInstall').disabled = false;
      say(msg, '网络错误，请重试');
    });
  });
})();
`;

  return renderShell({
    title: '安装 · File-Go!',
    brandNote: '首次运行',
    body,
    script,
  });
}
