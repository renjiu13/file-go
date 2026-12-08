// 独立页面外壳：安装向导、个人中心共用一套极简样式。
// 这两页不加载主应用的任何模块，避免未登录时执行列表/上传逻辑。

const SHELL_CSS = `
* { box-sizing: border-box; }
body {
  margin: 0; background: #f5f6f8; color: #1a1a1a;
  font: 14px/1.6 -apple-system, BlinkMacSystemFont, "Segoe UI", "Microsoft YaHei", sans-serif;
}
.wrap { max-width: 720px; margin: 40px auto 64px; padding: 0 16px; }
.brand { display: flex; align-items: center; gap: 8px; margin-bottom: 18px; }
.brand h1 { font-size: 18px; margin: 0; font-weight: 600; }
.brand span { color: #999; font-size: 12px; }
.card {
  background: #fff; border: 1px solid #e6e6e6; border-radius: 8px;
  padding: 20px 22px; margin-bottom: 16px;
}
.card h2 { font-size: 14px; margin: 0 0 4px; }
.card p.hint { margin: 0 0 16px; font-size: 12px; color: #999; }
label.field { display: block; margin-bottom: 12px; font-size: 12px; color: #666; }
label.field input[type="text"], label.field input[type="password"], label.field input[type="number"] {
  display: block; width: 100%; margin-top: 5px; padding: 8px 10px; font-size: 13px;
  border: 1px solid #ddd; border-radius: 5px; outline: none; background: #fff;
}
label.field input:focus { border-color: #4a90d9; }
label.check { display: flex; gap: 8px; align-items: center; margin: 4px 0 14px; font-size: 13px; color: #444; }
.row { display: flex; gap: 10px; flex-wrap: wrap; align-items: center; }
button {
  padding: 8px 14px; font-size: 13px; border-radius: 5px; cursor: pointer;
  border: 1px solid #d5d5d5; background: #fff; color: #333;
}
button:hover { border-color: #bbb; }
button.primary { background: #4a90d9; border-color: #4a90d9; color: #fff; }
button.primary:hover { background: #3f83c9; }
button.danger { color: #c0392b; border-color: #e3b7b1; }
button:disabled { opacity: .55; cursor: default; }
.msg { font-size: 12px; min-height: 18px; margin: 10px 0 0; color: #c0392b; }
.msg.ok { color: #2e7d32; }
.note { font-size: 12px; color: #999; margin-top: 10px; }
table { width: 100%; border-collapse: collapse; font-size: 13px; }
th, td { text-align: left; padding: 8px 6px; border-bottom: 1px solid #f0f0f0; }
th { color: #999; font-weight: 500; font-size: 12px; }
td.actions { text-align: right; white-space: nowrap; }
td.actions button { padding: 4px 8px; font-size: 12px; margin-left: 4px; }
.empty { color: #999; font-size: 13px; padding: 12px 0; }
code { background: #f3f3f3; padding: 1px 4px; border-radius: 3px; font-size: 12px; }
.foot { text-align: center; margin-top: 22px; font-size: 12px; color: #aaa; }
.foot a { color: #888; text-decoration: none; margin: 0 8px; }
.foot a:hover { text-decoration: underline; }
`;

function esc(str) {
  return String(str == null ? '' : str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

// opts: { title, body, script, brandNote }
export function renderShell(opts) {
  const o = opts || {};
  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(o.title || 'File-Go!')}</title>
<style>${SHELL_CSS}</style>
</head>
<body>
<div class="wrap">
  <div class="brand">
    <h1>${esc(o.siteName || 'File-Go!')}</h1>
    <span>${esc(o.brandNote || '')}</span>
  </div>
  ${o.body || ''}
  <div class="foot">
    <a href="/">文件列表</a>
    ${o.showAccount ? '<a href="/account">个人中心</a>' : ''}
    ${o.showLogin ? '<a href="/login">登录</a>' : ''}
    ${o.showLogout ? '<a href="/api/logout">退出登录</a>' : ''}
  </div>
</div>
${o.script ? `<script>${o.script}</script>` : ''}
</body>
</html>`;
}

export { SHELL_CSS, esc };
