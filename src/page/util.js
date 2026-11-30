// 页面共用的小工具：HTML 转义、延迟、SHA-256 十六进制等。
// 本模块最先加载，后续模块通过 FG.util 调用。
export function utilModule(FG) {
  // HTML 转义：防止 XSS，所有用户可控内容插入 HTML 前都要转义
  function esc(s) {
    return String(s == null ? '' : s)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  async function sha256Hex(buf) {
    const digest = await crypto.subtle.digest('SHA-256', buf);
    const bytes = new Uint8Array(digest);
    let out = '';
    for (let i = 0; i < bytes.length; i++) out += bytes[i].toString(16).padStart(2, '0');
    return out;
  }

  FG.util = { esc, sleep, sha256Hex };
}
