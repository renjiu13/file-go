// 页面共用的小工具：延迟与 SHA-256 十六进制，上传/下载模块共用一份实现。
export function utilModule(FG) {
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

  FG.util = { sleep, sha256Hex };
}
