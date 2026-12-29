// 生成工具的圖標：深藍方角底、白色「霸」字、右上角粉色折角（和網頁後台的粉色圓形區分開）。圖形和 index.html 的 #i-logo 一致。
// 用法：node tools/make_icon.js　→ 覆蓋 assets/ 下的 favicon-16/32.png、apple-touch-icon.png、babacat.ico
const { chromium } = require('playwright-core');
const path = require('node:path');
const fs = require('node:fs');

const svg = () => `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><path d="M13 0h31l20 20v31a13 13 0 0 1-13 13H13A13 13 0 0 1 0 51V13A13 13 0 0 1 13 0z" fill="#2c4a7c"/><path d="M44 0l20 20H52a8 8 0 0 1-8-8z" fill="#e0527a"/><text x="30" y="48" text-anchor="middle" font-family="'Noto Serif CJK TC','PMingLiU','Songti TC',serif" font-weight="700" font-size="40" fill="#fff">霸</text></svg>`;

(async () => {
  const exe = process.env.CHROME || path.join(process.env.HOME, '.cache/ms-playwright/chromium-1254/chrome-linux64/chrome');
  const browser = await chromium.launch({ executablePath: exe, headless: true });
  const page = await (await browser.newContext({ deviceScaleFactor: 1 })).newPage();
  const shot = async (size) => {
    await page.setViewportSize({ width: size, height: size });
    await page.setContent('<body style="margin:0;background:transparent">' + svg().replace('<svg ', '<svg width="' + size + '" height="' + size + '" ') + '</body>');
    return page.screenshot({ omitBackground: true, clip: { x: 0, y: 0, width: size, height: size } });
  };
  const out = (name) => path.join(__dirname, '..', 'assets', name);
  const png = {};
  for (const size of [16, 32, 48, 180, 256]) png[size] = await shot(size);
  await browser.close();
  fs.writeFileSync(out('favicon-16.png'), png[16]);
  fs.writeFileSync(out('favicon-32.png'), png[32]);
  fs.writeFileSync(out('apple-touch-icon.png'), png[180]);
  // ico：文件頭 + 每張圖一條目錄 + 各張 PNG 原樣接在後面
  const sizes = [16, 32, 48, 256];
  const head = Buffer.alloc(6 + 16 * sizes.length);
  head.writeUInt16LE(1, 2); head.writeUInt16LE(sizes.length, 4);
  let at = head.length;
  sizes.forEach((size, k) => {
    const o = 6 + 16 * k;
    head.writeUInt8(size === 256 ? 0 : size, o); head.writeUInt8(size === 256 ? 0 : size, o + 1);
    head.writeUInt16LE(1, o + 4); head.writeUInt16LE(32, o + 6);
    head.writeUInt32LE(png[size].length, o + 8); head.writeUInt32LE(at, o + 12);
    at += png[size].length;
  });
  fs.writeFileSync(out('babacat.ico'), Buffer.concat([head, ...sizes.map((s) => png[s])]));
  fs.writeFileSync('/tmp/babacat_colors/logo_preview.png', png[256]);
  console.log('icons written');
})();
