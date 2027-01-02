'use strict';
// 端對端測試：用無頭 Chromium 以 file:// 打開打包後的單一 HTML，加載稿件走完整流程。
// 用法：node tests/e2e.js                                    用自編的樣本稿件和術語（tests/fixtures/make_sample.js）
//       node tests/e2e.js <稿件.xlsx> <術語.xlsx> [輸出目錄]   本機拿真實稿件回歸
const { chromium } = require('playwright-core');
const path = require('node:path');
const fs = require('node:fs');
const assert = require('node:assert/strict');
let [scenario, termFile, outDir = '/tmp/babacat_e2e'] = process.argv.slice(2);
const exe = process.env.CHROME || path.join(process.env.HOME, '.cache/ms-playwright/chromium-1254/chrome-linux64/chrome');
const distFile = path.join(__dirname, '..', 'dist', 'babacat.html');
const file_url = 'file://' + distFile;
// 完整流程改用本機網址：測試用的替代文件系統（OPFS）在 file:// 頁面上不能用
for (const f of ['zip', 'xlsx', 'checker', 'tm', 'dicts', 'disk']) require(path.join('..', 'js', f + '.js'));
const { xlsx, dicts } = globalThis.BC;
const { makeSample } = require('./fixtures/make_sample.js');
// 頁面和導入對話框裡不能出現的項目代號：測試用的假代號，加上本機清單（data/privateNames.json，不入庫）裡的真實代號
const privateFile = path.join(__dirname, '..', 'data', 'privateNames.json');
const privateNames = fs.existsSync(privateFile) ? JSON.parse(fs.readFileSync(privateFile, 'utf8')) : [];
const codeNames = ['demo', 'alpha', ...privateNames].join('|');
// 沒給文件時在臨時目錄生成一份
async function writeSample() {
  const { rows, terms } = makeSample();
  const dir = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'babacat_sample_'));
  const head = ['file', '顏色', '標籤', '重複標記', '日本語原文'];
  scenario = path.join(dir, 'scenario.xlsx');
  termFile = path.join(dir, 'terms.xlsx');
  fs.writeFileSync(scenario, await xlsx.build([head].concat(rows), 'Scenario'));
  fs.writeFileSync(termFile, await xlsx.build([['ja', 'zh-hk']].concat(terms), 'terms'));
}
// 測試裡打進第 2 行的譯文：含錯詞、易錯字、換行、全角空格
const TYPED = '與燈村先生的約定仿佛寫在裡面了，\n\u3000想象一下。';
const FIXED = TYPED.replace('仿佛', '彷彿');
// 模擬雲後台：錯詞庫、術語都要項目 ID 和密鑰都對才返回
const served = { '/tool/project/demo/k123/errdict': fs.readFileSync(path.join(__dirname, 'fixtures', 'errDict.json')), mine: new Map(), posts: [] };
const server = require('node:http').createServer((req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  const isApi = /^\/(dict|tool)\//.test(req.url);
  if (served.down && isApi) { res.statusCode = 503; res.end('down'); return; }
  // 自己登記的術語：模擬雲後台收下來，和真的一樣按「登記者|id」存、一次最多 50 條、del 就是刪除
  if (req.method === 'POST' && req.url === '/tool/project/demo/k123/myterms') {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      const data = JSON.parse(body);
      served.posts.push(data.items.length);
      if (data.items.length > 50) { res.statusCode = 413; res.end('{"error":"too many items"}'); return; }
      if (served.dropReply) { served.dropReply = false; for (const t of data.items) served.mine.set(t.by + '|' + t.id, t); req.socket.destroy(); return; }   // 收下了，但回覆沒送到
      for (const t of data.items) { if (t.del) served.mine.delete(t.by + '|' + t.id); else served.mine.set(t.by + '|' + t.id, t); }
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ ids: data.items.map((t) => t.id) }));
    });
    return;
  }
  const hit = served[req.url.split('?')[0]];
  if (hit) { res.setHeader('Content-Type', 'application/json; charset=utf-8'); res.end(hit); return; }
  if (isApi) { res.statusCode = 404; res.setHeader('Content-Type', 'application/json'); res.end('{"error":"not found"}'); return; }
  if (served.noPage) { res.statusCode = 502; res.end('bad gateway'); return; }   // 模擬鏈接版的服務器出了問題：頁面本身取不到
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.end(fs.readFileSync(distFile));
});
let page_url = '';
/** 術語表 xlsx 的行 → [{ ja, zh, alt[], note }]，只用來造測試數據。有表頭就按表頭，沒有就當作 A 原文、B 譯法 */
function parseTermRows(rows) {
  if (!rows.length) return [];
  const NAMES = {
    ja: ['日本語原文', 'ja', '原文', '日文', '日本語'],
    zh: ['繁中翻譯', 'zh-hk', 'zh-tw', 'zh', '譯法', '譯文', '中文', '繁中'],
    note: ['備註', '备注', 'note'],
    alt: ['其他可接受的譯法', '其他譯法', 'alt'],
  };
  const find = (header, key) => {
    const low = header.map((v) => String(v || '').trim().toLowerCase());
    for (const name of NAMES[key]) { const i = low.indexOf(name.toLowerCase()); if (i >= 0) return i; }
    return -1;
  };
  const head = rows[0].c;
  let ja = find(head, 'ja'), zh = find(head, 'zh');
  const hasHeader = ja >= 0;
  const alt = hasHeader ? find(head, 'alt') : -1;
  const note = hasHeader ? find(head, 'note') : -1;
  if (ja < 0) ja = 0;
  if (zh < 0) zh = ja + 1;
  const out = [];
  for (const row of hasHeader ? rows.slice(1) : rows) {
    const j = (row.c[ja] || '').trim(), z = (row.c[zh] || '').trim();
    if (!j || !z) continue;
    out.push({
      ja: j, zh: z,
      alt: alt >= 0 && row.c[alt] ? row.c[alt].split(/[\/／、,，\n]/).map((s) => s.trim()).filter(Boolean) : [],
      note: note >= 0 ? (row.c[note] || '').trim() : '',
    });
  }
  return out;
}
const log = (...a) => console.log('·', ...a);

(async () => {
  fs.mkdirSync(outDir, { recursive: true });
  if (!scenario) await writeSample();
  assert.ok(termFile, '稿件和術語兩個文件要一起給');
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  page_url = 'http://127.0.0.1:' + server.address().port + '/';
  // 測試用的派發表格：稿件 + info 頁簽。術語和錯詞庫都指向「指定地址」
  const termRows = await xlsx.readSheet(await xlsx.open(fs.readFileSync(termFile)), 0);
  const terms = parseTermRows(termRows);
  served['/tool/project/demo/k123'] = Buffer.from(JSON.stringify({ id: 'demo', name: '測試項目', tags: ['alpha', 'demo'], terms: { version: 't', word: terms }, checkUrl: 'http://check.test/chk/index.html' }));
  // 新的列順序：F 繁中翻譯、G 校對留檔、H 初翻留檔、I 備註
  const HEAD = ['file', '顏色', '標籤', '重複標記', '日本語原文', '繁中翻譯', '校對留檔', '初翻留檔', '備註'];
  // info 頁簽的固定格式：五行都要有；項目和密鑰必填，其餘的值可以空著
  const INFO = [['項目', 'demo'], ['密鑰', 'k123'], ['單行字數上限', ''], ['單格字數上限', '75'], ['行數一致', 'yes']];
  const real = (await xlsx.readSheet(await xlsx.open(fs.readFileSync(scenario)), 0)).slice(1).map((r) => r.c.slice(0, 5));
  const mk = async (name, body, info) => {
    const file = path.join(outDir, name);
    fs.writeFileSync(file, await xlsx.addSheets(await xlsx.open(await xlsx.build([HEAD].concat(body), 'Scenario')), [{ name: 'info', rows: info || INFO }]));
    return file;
  };
  const sheetOf = async (file) => new Map((await xlsx.readSheet(await xlsx.open(fs.readFileSync(file)), 0)).map((r) => [r.r, r.c]));
  // 從稿件本身算出來的期望值
  const redAll = real.filter((c) => c[1] === '紅色');
  const redTodo = redAll.length - redAll.filter((c) => dicts.rowMark({ note0: '', note: '', dup: c[3] || '' }).kind === 'copy').length;
  // 原文欄篩選用的詞：第 2 行原文裡出現的術語中，紅色行裡最常見的那個
  const redRows = redAll.filter((c) => c[4]);
  const hitsOf = (w) => redAll.filter((c) => (c[4] || '').includes(w)).length;
  const WORD = terms.map((t) => t.ja).filter((w) => redRows[1][4].includes(w)).sort((a, b) => hitsOf(b) - hitsOf(a))[0];
  assert.ok(WORD && hitsOf(WORD) > 1, '第 2 行原文要有一個別的行也出現的術語');
  // 統一術語表裡本來就有的詞
  const KNOWN = terms[0];
  // 初翻用的整份稿件：紅色的第 11、12 行是導入前就填好的話者行、保留原文行（用來測鎖定）
  let redSeen = 0;
  const dispatched = await mk('scenario.xlsx', real.map((c) => {
    const row = [c[0] || '', c[1] || '', c[2] || '', c[3] || '', c[4] || '', '', '', '', ''];
    // 默認只鎖標籤是「話者」「保留原文」而且已經有內容的行（帶不帶【】都認）
    if (c[1] === '紅色' && c[4]) { redSeen++; if (redSeen === 11 || redSeen === 12) { row[5] = '導入前就有的譯文' + redSeen; row[2] = redSeen === 11 ? '【話者】' : '保留原文'; } }
    return row;
  }));
  const red = real.filter((c) => c[1] === '紅色' && c[4]).slice(0, 200);
  // 初翻（顯示原文）：前兩行是填好的保留原文行、話者行（默認鎖定）；第 5、6 行的原文相同
  const ghostFile = await mk('ghost.xlsx', red.map((c, k) => [c[0], '紅色', k === 0 ? '【保留原文】' : k === 1 ? '話者' : c[2] || '', '', k === 5 ? red[4][4] : c[4], k < 2 ? '已有' + k : '', '', '', '']));
  // 校對：F 是初翻結果；一半的行初翻留檔是空的；第 9 行導入前已經在 Excel 裡校對過（譯文和初翻留檔不同）
  const proofFile = await mk('proof.xlsx', red.map((c, k) => [c[0], '紅色', c[2] || '', '', c[4], k === 9 ? '導入前校對改的9。' : '初翻譯文' + k + '。', '', k % 2 ? '初翻譯文' + k + '。' : '', k === 3 ? '導入前的備註' : '']));
  // 回看：H 初翻留檔、F=G 校對後的版本；每 4 行有一行校對改過；第 9 行導入前已經在 Excel 裡回看過（譯文和校對留檔不同）
  const reviewFile = await mk('review.xlsx', red.map((c, k) => { const v2 = k % 4 === 0 ? '校對改過的譯文' + k + '。' : '初翻譯文' + k + '。'; return [c[0], '紅色', c[2] || '', '', c[4], k === 9 ? '導入前回看改的9。' : v2, v2, '初翻譯文' + k + '。', '']; }));
  const browser = await chromium.launch({ executablePath: exe, headless: true });
  const ctx = await browser.newContext({ viewport: { width: 1500, height: 900 }, acceptDownloads: true });
  const page = await ctx.newPage();
  const errors = [];
  const consoleLines = [];   // 不給使用者看的具體原因寫在 console 裡：用來分辨是哪一種情況
  page.on('console', (m) => consoleLines.push(m.text()));
  page.on('pageerror', (e) => errors.push('pageerror: ' + e.message));
  page.on('console', (m) => { if (m.type() === 'error' && !/請先點擊自己負責的顏色|請先選擇現在的階段|已經在另一個標籤頁打開|模擬文件被佔用|已經有內容了|已經導入過了|不在現在的存檔文件夾裡|沒能更新|503|404|Failed to load resource|格式不合法|下載到的不是工具文件|沒能下載新版|不是要更新的那一版|不完整|詞庫更新失敗|項目非法|雲後台不認這份表格的項目或密鑰|沒有填|模擬佔用|模擬讀不了|本地術語文件的內容讀不出來|本地術語文件是新版工具寫的/.test(m.text())) errors.push('console: ' + m.text()); });
  // 先確認以 file:// 直接打開時頁面能正常啟動（使用者實際的打開方式）
  await page.goto(file_url);
  await page.waitForSelector('#btn-workdir');
  assert.equal(await page.isVisible('#btn-import2'), false, '還沒選存檔文件夾時不能導入');
  log('file:// 頁面讀取指定地址', await page.evaluate(async (u) => { const r = await fetch(u + 'tool/project/demo/k123/errdict'); return r.ok && Object.keys((await r.json()).err).length; }, page_url), '條錯詞');
  log('file:// 打開', await page.evaluate(() => ({ secure: window.isSecureContext, savePicker: !!window.showSaveFilePicker, diskSupported: BC.disk.supported, locks: !!navigator.locks })));
  // 打開工具文件：連打包時填的後台地址。從鏈接打開：連頁面自己所在的地址（這時還沒有注入測試配置，看到的就是默認值）
  assert.deepEqual(await page.evaluate(() => [BC.config.linked, /^https?:\/\//.test(BC.config.apiBase)]), [false, true]);
  await page.goto(page_url);
  assert.deepEqual(await page.evaluate(() => [BC.config.linked, BC.config.apiBase === location.origin + '/api']), [true, true], '從鏈接打開時後台地址不對');
  assert.deepEqual(errors, []);

  // 內核太舊的瀏覽器（能選文件夾，但沒有解壓 Excel 要用的格式）：打開時就說不能用，不讓人走到導入才出錯
  {
    const oldCtx = await browser.newContext();
    const old = await oldCtx.newPage();
    const oldErrors = [];
    old.on('pageerror', (e) => oldErrors.push(e.message));
    await old.addInitScript(() => {
      const Real = window.DecompressionStream;
      window.DecompressionStream = function (format) { if (format === 'deflate-raw') throw new TypeError('Unsupported compression format'); return new Real(format); };
    });
    await old.goto(file_url);
    await old.waitForFunction(() => /這個瀏覽器不能用，請改用新版本的 Chrome 或 Edge 打開。/.test(document.getElementById('wd-hint').textContent));
    assert.equal(await old.isVisible('#wd-hint'), true);
    assert.equal(await old.isVisible('#btn-workdir'), false, '不能用的瀏覽器不給選存檔文件夾');
    assert.equal(await old.isVisible('#btn-import2'), false, '不能用的瀏覽器不給導入');
    assert.deepEqual(await old.evaluate(() => [BC.zip.supported, BC.workdir.supported, BC.disk.supported]), [false, false, false]);
    assert.deepEqual(oldErrors, []);
    await old.screenshot({ path: path.join(outDir, 'old_browser.png') });
    await oldCtx.close();
    log('舊內核瀏覽器', '打開時就提示不能用');
  }

  // 用瀏覽器的私有文件系統代替系統的文件選擇窗口，走的是同一套讀寫程序
  // 保存間隔在測試裡縮短，流程才跑得完；專門測保存節奏的那一段會臨時換一組（寫在 localStorage 的 test-config）
  await page.addInitScript((base) => {
    let extra = {};
    try { extra = JSON.parse(localStorage.getItem('test-config') || '{}'); } catch (e) { extra = {}; }
    // linked: false：測試頁是本機網址（OPFS 要求），但絕大部分流程測的是「打開工具文件」的用法；鏈接版的差別另有專門的段落
    window.BABACAT_CONFIG = Object.assign({ apiBase: base, linked: false, diskMs: 1200, saveDelayMs: 300 }, extra);
  }, page_url);
  await page.addInitScript(() => {
    const root = () => navigator.storage.getDirectory();
    window.showSaveFilePicker = async (o) => (await root()).getFileHandle(o.suggestedName, { create: true });
    window.showDirectoryPicker = async () => { const sub = localStorage.getItem('test-dir'); return sub ? (await root()).getDirectoryHandle(sub, { create: true }) : root(); };   // 存檔文件夾；test-dir 用來模擬換到另一個文件夾
    window.showOpenFilePicker = async () => {
      if (!window.__pickName) { const e = new Error('cancel'); e.name = 'AbortError'; throw e; }
      return [await (await root()).getFileHandle(window.__pickName)];
    };
  });
  // 導出完成後有一個要手動關的結果對話框：讀出內容再關掉
  const closeExport = async () => {
    await page.waitForSelector('#export-result', { timeout: 180000 });
    const text = await page.textContent('#export-result');
    await page.click('dialog:has(#export-result) button:has-text("知道了")');
    await page.waitForFunction(() => !document.querySelector('dialog[open]'));
    return text;
  };
  const acceptNext = () => page.once('dialog', (d) => d.accept().catch(() => {}));
  const diskText = (name) => page.evaluate(async (n) => (await (await (await navigator.storage.getDirectory()).getFileHandle(n)).getFile()).text(), name);
  await page.goto(page_url);
  await page.screenshot({ path: path.join(outDir, 'welcome.png') });
  // 第一次使用：先選存檔文件夾，選好之後才出現導入
  assert.equal(await page.isVisible('#btn-import2'), false);
  log('首頁（未選存檔文件夾）', await page.textContent('#btn-workdir'), '；', await page.textContent('#wd-hint'));
  // 還沒選文件夾時就能看到網盤的指引（想換電腦接著翻的人，一開始就把文件夾建在網盤裡）；沒有稿件時頂欄沒有去稿檢的入口
  assert.ok(/想在另一台電腦接著翻，請把它建在網盤的同步目錄裡。/.test(await page.textContent('#wd-hint')));
  await page.click('#btn-wd-sync0');
  assert.ok(/已經有進度的話，先關掉譯稿台的頁面/.test(await page.textContent('#sync-guide')));
  await page.click('dialog[open] .dlg-foot button.primary');
  assert.equal(await page.isVisible('#btn-check'), false);
  await page.click('#btn-workdir');
  await page.waitForSelector('#btn-import2');
  assert.equal(await page.isVisible('#btn-workdir'), false);
  log('選好之後', await page.textContent('#wd-name'));

  // 導入：使用者只需要選顏色，不用填項目、標籤、字數上限，也不用導入詞庫
  await page.screenshot({ path: path.join(outDir, 'welcome.png') });
  let t = Date.now();
  const [fc] = await Promise.all([page.waitForEvent('filechooser'), page.click('#btn-import2')]);
  await fc.setFiles(dispatched);
  await page.waitForSelector('dialog .chips .chip-btn', { timeout: 120000 });
  log('讀取文件到出現顏色選項', Date.now() - t, 'ms；對話框裡的輸入項', await page.$$eval('dialog input, dialog select', (els) => els.filter((e) => e.offsetParent).length));
  log('顏色', await page.$$eval('dialog .chip-btn', (els) => els.map((e) => e.textContent)));
  assert.equal(await page.locator('dialog .chip-btn:has-text("全部")').count(), 0, '大表格不提供「全部」');
  assert.equal(await page.locator('dialog .dlg-body').evaluate((el, names) => new RegExp(names + '|字數上限|項目').test(el.textContent), codeNames), false, '導入對話框不能出現項目信息');
  await page.click('dialog .dlg-foot button.primary');
  await page.waitForSelector('.toast.error');
  assert.match(await page.textContent('.toast.error'), /請先點擊自己負責的顏色/);
  // 提示的樣子跟著外觀走：淺色外觀是白底深字（不是黑底白字）；錯誤靠左邊的紅色條和警告小圖標區分，不整塊變紅
  assert.deepEqual(await page.$eval('.toast.error', (e) => { const cs = getComputedStyle(e), tip = getComputedStyle(document.body); return [cs.backgroundColor === 'rgb(255, 255, 255)', cs.color !== 'rgb(255, 255, 255)', cs.borderLeftWidth, cs.borderLeftColor === tip.getPropertyValue('--err').trim() || /^rgb\(2\d\d, \d+, \d+\)$/.test(cs.borderLeftColor), e.querySelectorAll('svg.i').length, e.querySelectorAll('.toast-x').length]; }), [true, true, '4px', true, 1, 1]);
  // 顏色、階段要看得出是按鈕：有邊框、有底色；選中後底色變成主色
  const chipLook = () => page.locator('dialog .chip-btn:has-text("紅色")').evaluate((e) => { const c = getComputedStyle(e); return [c.borderTopWidth, c.borderTopColor, c.backgroundColor]; });
  const look0 = await chipLook();
  assert.ok(look0[0] !== '0px' && !/rgba\(0, 0, 0, 0\)|transparent/.test(look0[1]) && !/rgba\(0, 0, 0, 0\)|transparent/.test(look0[2]), '顏色按鈕看起來不像按鈕：' + look0);
  await page.click('dialog .chip-btn:has-text("紅色")');
  assert.notEqual((await chipLook())[2], look0[2], '選中的顏色按鈕要變色');
  await page.screenshot({ path: path.join(outDir, 'import_chips.png') });
  // 階段沒有默認值，沒選不能開始
  await page.click('dialog .dlg-foot button.primary');
  await page.waitForSelector('.toast.error:has-text("請先選擇現在的階段")');
  await page.click('dialog .chip-btn:has-text("初翻")');
  await page.screenshot({ path: path.join(outDir, 'import.png') });
  t = Date.now();
  await page.click('dialog .dlg-foot button.primary');
  await page.waitForSelector('#grid .row .c-zh textarea', { timeout: 120000 });
  await page.waitForFunction(() => /已保存/.test(document.getElementById('saved').textContent), null, { timeout: 20000 });
  const csvName = 'scenario・紅色・初翻_譯文.csv';
  assert.deepEqual(await page.$eval('.toast:not(.error)', (e) => [getComputedStyle(e).backgroundColor, getComputedStyle(e).borderLeftWidth, e.querySelectorAll('svg').length, e.querySelectorAll('.toast-x').length]), ['rgb(255, 255, 255)', '1px', 0, 0], '普通提示不帶色條、圖標和關閉鈕');
  log('導入提示', await page.textContent('.toast:not(.error)'));
  // 標了「回看去抄作業」的行：初翻階段鎖定、不算進度、不算「未翻譯」，篩選裡能單獨看；手動解鎖後可以照常改
  {
    const mk = await page.evaluate(() => {
      const R = BC.app.S.rows, G = BC.grid, copy = R.filter((r) => BC.dicts.rowMark(r).kind === 'copy');
      return { copy: copy.length, locked: copy.filter((r) => r.lock).length, skip: G.stats().skip, total: G.stats().total, all: R.length,
        note: copy.filter((r) => G.status(r).note).length, opt: !document.getElementById('btn-next-copy').hidden && !document.querySelector('#filter option[value=markCopy]') };
    });
    assert.ok(mk.copy > 0 && mk.locked === mk.copy && mk.skip === mk.copy && mk.total === mk.all - mk.copy && mk.note === 0 && mk.opt, '抄作業標記：' + JSON.stringify(mk));
    // 抄作業、貼答案不做成篩選，而是「跳到下一處」：連著的幾行算一處，停在這一處的第一行
    const hops = [];
    for (let k = 0; k < 3; k++) { await page.click('#btn-next-copy'); hops.push(await page.evaluate(() => BC.app.S.active.i)); }
    const okHops = await page.evaluate((list) => { const R = BC.app.S.rows, is = (i) => BC.dicts.rowMark(R[i]).kind === 'copy'; return list.every((i) => is(i) && (i === 0 || !is(i - 1))); }, hops);
    assert.ok(okHops && hops[0] < hops[1] && hops[1] < hops[2], '跳到下一處抄作業不對：' + hops);
    assert.equal(await page.textContent('#shown'), '', '跳轉不應該把別的行篩掉');
    // 下一處未翻譯：從目前的行往後找第一個空格，跳過抄作業的行和已經有譯文的行
    const todo = await page.evaluate(() => { const A = BC.app.S, from = A.active.i; document.getElementById('btn-next-todo').click(); const r = A.active;
      const want = A.rows.find((x) => x.i > from && x.zh === '' && BC.dicts.rowMark(x).kind !== 'copy'); return [r.i, want.i, r.zh, BC.dicts.rowMark(r).kind]; });
    assert.ok(todo[0] === todo[1] && todo[2] === '' && todo[3] !== 'copy', '下一處未翻譯不對：' + todo);
    await page.locator('#grid .row').nth(1).locator('.c-ja').click();
    log('抄作業標記', JSON.stringify(mk));
  }
  log('保存狀態', await page.textContent('#saved'), '；CSV 開頭', JSON.stringify((await diskText(csvName)).slice(1, 60)));
  log('建立稿件並顯示', Date.now() - t, 'ms；行數', await page.$$eval('#grid .row', (e) => e.length), '；已渲染', await page.$$eval('#grid textarea', (e) => e.length));
  log(await page.textContent('#progress'));

  // 術語和錯詞庫：打開後自動從指定地址獲取，不需要任何操作
  await page.waitForFunction(() => /術語 \d+ 條/.test(document.getElementById('dict-info').textContent) && /錯詞庫 \d/.test(document.getElementById('dict-info').textContent), null, { timeout: 20000 });
  log(await page.textContent('#dict-info'));
  assert.match(await page.getAttribute('#dict-info', 'title'), /術語：.+ 獲取　錯詞庫：.+ 獲取/, '獲取時間放在懸浮提示裡');
  await page.click('#btn-dicts');
  log('詞庫對話框', (await page.textContent('dialog .dlg-body')).replace(/\s+/g, ' ').slice(0, 200));
  assert.equal(await page.locator('dialog input, dialog select').count(), 0, '詞庫對話框不能有可填的內容');
  assert.equal(await page.locator('dialog:has-text("從新版表格更新")').count(), 0, '「從新版表格更新」暫不開放');
  await page.click('dialog .dlg-head .x');
  assert.equal(await page.evaluate((names) => new RegExp(names).test(document.documentElement.outerHTML), codeNames), false, '頁面裡不能出現項目代號');
  // 記憶庫和 TMX 暫不開放
  assert.equal(await page.locator('#btn-tm').isVisible(), false, '記憶庫按鈕要隱藏');
  assert.equal(await page.locator('#btn-ref').isVisible(), false, '參考譯文按鈕要隱藏');
  assert.equal(await page.evaluate(() => BC.config.features.memory), false, '記憶庫功能要關著（導出才會直接寫回 Excel，不出現 TMX）');
  // 加載稿件時雲後台連不上：不影響使用，底部提示並可手動重試；手上已有的詞庫照常使用
  served.down = true;
  await page.reload();
  await page.waitForSelector('#grid .row .c-zh textarea', { timeout: 120000 });
  await page.waitForSelector('footer.retry', { timeout: 30000 });
  log('加載時獲取失敗', (await page.textContent('#dict-info')).slice(0, 70));
  assert.equal(await page.textContent('#dict-info'), '⚠ 詞庫沒能更新，點此重試。');
  assert.ok(await page.evaluate(() => BC.app.S.terms.list.length > 0 && !!BC.app.S.T && !!BC.app.S.errDict), '獲取失敗時仍要用手上已有的詞庫');
  await page.click('#dict-info');
  await page.waitForSelector('.toast.error:has-text("沒能更新")');
  served.down = false;
  await page.click('#dict-info');
  await page.waitForFunction(() => !document.getElementById('dict-info').classList.contains('retry'), null, { timeout: 30000 });
  log('手動重試後', await page.textContent('#dict-info'));

  // 後台不認這個項目：只說「項目非法」，不能點、沒有懸浮說明，詞庫窗口裡也只有這一句
  {
    const keys = ['/tool/project/demo/k123', '/tool/project/demo/k123/errdict'], kept = keys.map((k) => served[k]);
    const refuse = () => keys.forEach((k) => { delete served[k]; });
    const restore = () => keys.forEach((k, i) => { served[k] = kept[i]; });
    const DENIED = '項目非法，請聯絡負責人。';
    const foot = () => page.evaluate(() => { const f = document.getElementById('dict-info'); return [f.textContent, f.classList.contains('retry'), f.title]; });
    // 在詞庫窗口裡點「立即更新」時才發現：窗口關掉，提示留著
    await page.waitForSelector('#btn-check:visible');
    await page.click('#btn-dicts');
    refuse();
    await page.click('dialog button:has-text("立即更新")');
    await page.waitForSelector('.toast.error.sticky:has-text("' + DENIED + '")');
    assert.equal(await page.isVisible('#btn-check'), false, '之前認、現在不認了：去稿檢的入口要收起來');
    assert.equal(await page.locator('dialog').count(), 0, '項目非法時不能還留著寫了詞庫內容的窗口');
    assert.deepEqual(await foot(), ['⚠ ' + DENIED, false, '']);
    await page.click('.toast.error:has-text("' + DENIED + '") .toast-x');
    // 加載稿件時就被拒絕
    await page.reload();
    await page.waitForSelector('#grid .row .c-zh textarea', { timeout: 120000 });
    await page.waitForFunction((t) => document.getElementById('dict-info').textContent === t, '⚠ ' + DENIED, { timeout: 30000 });
    assert.deepEqual(await foot(), ['⚠ ' + DENIED, false, '']);
    // 不認的項目自己在後面再問，間隔逐步拉長：10 分鐘、30 分鐘、1 小時，之後和平常一樣 4 小時
    {
      const ask = async (minutesAgo) => {
        await page.evaluate((m) => { BC.app.S.lastPull = Date.now() - m * 60 * 1000; document.dispatchEvent(new Event('visibilitychange')); }, minutesAgo);
        await page.waitForTimeout(700);
        return page.evaluate(() => BC.app.S.deniedAsks);
      };
      assert.equal(await page.evaluate(() => BC.app.S.deniedAsks), 1);
      assert.deepEqual([await ask(9), await ask(11), await ask(29), await ask(31), await ask(59), await ask(61), await ask(61), await ask(239), await ask(241)], [1, 2, 2, 3, 3, 4, 4, 4, 5]);
      assert.equal(await page.isVisible('#btn-check'), false, '後台不認的項目沒有去稿檢的入口');
    }
    await page.click('#dict-info');
    await page.waitForTimeout(500);
    assert.equal(await page.locator('.toast.error').count(), 0, '項目非法時底部那一行點了沒反應');
    await page.click('#btn-dicts');
    assert.equal(await page.textContent('dialog .dlg-body'), DENIED);
    assert.equal(await page.locator('dialog .dlg-foot button').count(), 0);
    await page.click('dialog .dlg-head .x');
    restore();
    await page.reload();
    await page.waitForSelector('#grid .row .c-zh textarea', { timeout: 120000 });
    await page.waitForFunction(() => /^術語 \d+ 條/.test(document.getElementById('dict-info').textContent), null, { timeout: 30000 });
    assert.equal(await page.evaluate(() => BC.app.S.deniedAsks), 0, '後台認了就重新計數');
    log('項目非法', '底部狀態行和詞庫窗口只顯示一句');
    // 頂欄上去稿檢的入口：後台給了檢查頁的地址才有，點了在新頁簽打開本項目的檢查頁
    await page.waitForSelector('#btn-check:visible');
    assert.equal(await page.getAttribute('#btn-check', 'title'), '打開本項目霸霸稿檢頁面');
    await page.evaluate(() => { window.opened = []; window.open = (...a) => { window.opened.push(a); }; });
    await page.click('#btn-check');
    assert.deepEqual(await page.evaluate(() => window.opened), [['http://check.test/chk/index.html?project=demo', '_blank', 'noopener']]);
  }

  // 第一行：輸入含錯詞、易錯字、換行、全角空格的譯文
  const first = page.locator('#grid .row').nth(1);
  log('第 2 筆原文', JSON.stringify(await first.locator('.c-ja').textContent()), '術語標記', await first.locator('.c-ja .mk').count());
  const ta = first.locator('textarea');
  await ta.click();
  const typed = TYPED;
  await page.keyboard.insertText(typed);
  assert.equal(await ta.inputValue(), typed);
  const bd = await first.locator('.bd').evaluate((el) => el.textContent);
  assert.equal(bd, typed + '\u200b', '底層文字要和輸入框完全一致');
  log('標記', await first.locator('.bd .mk').evaluateAll((els) => els.map((e) => e.className.replace('mk ', '') + ':' + e.textContent)));
  const geo = await first.evaluate((el) => { const a = el.querySelector('textarea'), b = el.querySelector('.bd'); return { ta: [a.clientWidth, a.clientHeight, a.scrollHeight], bd: [b.clientWidth, b.clientHeight] }; });
  log('對齊檢查', JSON.stringify(geo));
  assert.ok(geo.ta[2] <= geo.ta[1], '輸入框不應出現捲動');
  log('面板', (await page.textContent('#panel')).replace(/\s+/g, ' ').slice(0, 260));

  // 懸浮說明與一鍵修正
  const mark = first.locator('.bd .mk-err').first();
  const box = await mark.boundingBox();
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.waitForSelector('#tip:not([hidden])');
  log('懸浮說明', JSON.stringify(await page.textContent('#tip')));
  await page.screenshot({ path: path.join(outDir, 'tip.png') });
  await page.click('#tip button >> nth=0');
  log('修正後', JSON.stringify(await ta.inputValue()));
  assert.ok(!(await ta.inputValue()).includes('仿佛'));
  await page.keyboard.press('Control+z');
  log('Ctrl+Z 後', JSON.stringify(await ta.inputValue()));
  await page.keyboard.press('Control+Shift+z');

  // 易錯字的懸浮說明（橙色，不提供修正）
  const warn = first.locator('.bd .mk-warn').first();
  const wb = await warn.boundingBox();
  await page.mouse.move(wb.x + wb.width / 2, wb.y + wb.height / 2);
  await page.waitForFunction(() => /：/.test(document.getElementById('tip').textContent));
  log('易錯字說明', JSON.stringify(await page.textContent('#tip')), '按鈕數', await page.locator('#tip button').count());

  // 懸浮說明是淺色的；易錯字和錯字的顏色要分得開
  const look = await page.evaluate(() => {
    const css = (sel) => getComputedStyle(document.querySelector(sel));
    return { tip: css('#tip').backgroundColor, err: css('#grid .bd .mk-err').color, warn: css('#grid .bd .mk-warn').color };
  });
  log('配色', JSON.stringify(look));
  assert.equal(look.tip, 'rgb(255, 255, 255)', '懸浮說明應該是淺色底');
  assert.equal(look.warn, 'rgb(11, 127, 134)', '易錯字用青綠色');
  assert.notEqual(look.warn, look.err);
  // 沒有按鈕的說明：鼠標一離開標記就收起
  const tipShown = () => page.evaluate(() => !document.getElementById('tip').hidden);
  const blank = await first.locator('.c-no').boundingBox();
  assert.ok(await tipShown());
  await page.mouse.move(blank.x + 4, blank.y + 4);
  await page.waitForTimeout(80);
  assert.ok(!(await tipShown()), '沒有按鈕的說明移開後要立刻收起');
  // 有按鈕的說明：從標記慢慢移到按鈕上，中途不能消失
  const err2 = await first.locator('.bd .mk-err').first().boundingBox();
  const cx = err2.x + err2.width / 2;
  await page.mouse.move(cx, err2.y + err2.height / 2);
  await page.waitForSelector('#tip:not([hidden]) button');
  const tipBox = await page.locator('#tip').boundingBox();
  for (let y = err2.y + err2.height / 2; y <= tipBox.y + 6; y += 1) { await page.mouse.move(cx, y); await page.waitForTimeout(25); }
  assert.ok(await tipShown(), '慢慢移到說明框的途中不能消失');
  // 移開後鼠標一直在表格裡動：也要很快收起（以前會一直掛著）
  await page.mouse.move(blank.x + 4, blank.y + 4);
  for (let k = 0; k < 20; k++) { await page.mouse.move(blank.x + 4 + (k % 5), blank.y + 4 + (k % 3)); await page.waitForTimeout(20); }
  assert.ok(!(await tipShown()), '鼠標一直在動時，說明也要在很短的時間內收起');

  // 列名和提示文字
  assert.equal(await page.locator('#grid-head .c-who').evaluate((e) => e.firstChild.textContent), '標籤');
  assert.equal(await page.locator('#speaker option').first().textContent(), '全部標籤');
  assert.match(await page.getAttribute('#panel .note-box', 'placeholder'), /搭檔/);

  // Ctrl+Shift+L：在光標處列出這一格的術語（和 Trados 相同），不能再觸發鎖定
  const pickShown = () => page.evaluate(() => { const el = document.getElementById('pick'); return !!el && !el.hidden; });
  await ta.focus();
  await ta.evaluate((el) => el.setSelectionRange(el.value.length, el.value.length));
  const beforePick = await ta.inputValue();
  await page.keyboard.press('Control+Shift+L');
  await page.waitForSelector('#pick:not([hidden])');
  const picks = await page.locator('#pick .pick-item').evaluateAll((els) => els.map((e) => [e.querySelector('.pick-ja').textContent, e.querySelector('.pick-zh').textContent]));
  log('術語列表', JSON.stringify(picks));
  assert.ok(picks.length >= 1, '這一格的原文有術語，列表不該是空的');
  assert.ok(!(await first.evaluate((el) => el.classList.contains('locked'))), 'Ctrl+Shift+L 不應該鎖定這一格');
  const where = await page.evaluate(() => {
    const p = document.getElementById('pick').getBoundingClientRect(), t = document.activeElement.getBoundingClientRect();
    return { below: p.top >= t.top, inside: p.left >= t.left - 1 && p.left <= t.right };
  });
  assert.ok(where.below && where.inside, '列表要出現在光標附近：' + JSON.stringify(where));
  await page.screenshot({ path: path.join(outDir, 'pick.png') });
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('ArrowUp');
  assert.ok(await page.locator('#pick .pick-item').first().evaluate((el) => el.classList.contains('on')));
  await page.keyboard.press('Enter');
  assert.equal(await ta.inputValue(), beforePick + picks[0][1], 'Enter 把選中的譯名插入到光標位置，不換行');
  assert.ok(!(await pickShown()));
  assert.ok(await first.evaluate((el) => el.classList.contains('active')), '插入後仍在這一格');
  await page.keyboard.press('Control+z');
  assert.equal(await ta.inputValue(), beforePick, '插入的術語可以撤銷');
  // Esc 關閉；再按一次快捷鍵也是關閉；繼續打字時關閉而且字照常輸入
  // 光標在第一行的行尾（後面是換行）時，列表也要跟著光標，出現在第一行下面
  await ta.evaluate((el) => { const p = el.value.indexOf('\n'); el.setSelectionRange(p, p); });
  await page.keyboard.press('Control+Shift+L');
  assert.ok(await pickShown());
  const atLineEnd = await page.evaluate(() => {
    const p = document.getElementById('pick').getBoundingClientRect(), t = document.activeElement.getBoundingClientRect();
    return { top: Math.round(p.top - t.top), left: Math.round(p.left - t.left), height: Math.round(t.height) };
  });
  log('光標在第一行行尾時列表的位置', JSON.stringify(atLineEnd));
  assert.ok(atLineEnd.top < atLineEnd.height - 10 && atLineEnd.left > 100, '列表沒有跟著光標：' + JSON.stringify(atLineEnd));
  await page.keyboard.press('Escape');
  assert.ok(!(await pickShown()));
  await ta.evaluate((el) => el.setSelectionRange(el.value.length, el.value.length));
  await page.keyboard.press('Control+Shift+L');
  assert.ok(await pickShown());
  await page.keyboard.press('Escape');
  assert.ok(!(await pickShown()));
  await page.keyboard.press('Control+Shift+L');
  assert.ok(await pickShown());
  await page.keyboard.press('Control+Shift+L');
  assert.ok(!(await pickShown()), '列表開著時再按一次是關掉');
  await page.keyboard.press('Control+Shift+L');
  await page.keyboard.press('a');
  assert.ok(!(await pickShown()));
  assert.equal(await ta.inputValue(), beforePick + 'a');
  await page.keyboard.press('Backspace');
  // 用鼠標點也可以，焦點不離開譯文格
  await page.keyboard.press('Control+Shift+L');
  await page.locator('#pick .pick-item').last().click();
  assert.equal(await ta.inputValue(), beforePick + picks[picks.length - 1][1]);
  assert.ok(await ta.evaluate((el) => document.activeElement === el), '點列表不能搶走譯文格的焦點');
  await page.keyboard.press('Control+z');
  assert.equal(await ta.inputValue(), beforePick);
  // Ctrl+L 仍然是鎖定和解鎖
  await page.keyboard.press('Control+l');
  assert.ok(await first.evaluate((el) => el.classList.contains('locked')));
  await page.keyboard.press('Control+Shift+L');
  assert.ok(!(await pickShown()), '鎖定的格子不列術語');
  assert.ok(await first.evaluate((el) => el.classList.contains('locked')));
  await page.keyboard.press('Control+l');
  assert.ok(!(await first.evaluate((el) => el.classList.contains('locked'))));
  // 原文沒有術語的格子：提示一下，不彈空列表
  const noTerm = await page.locator('#grid .row').evaluateAll((els) => els.findIndex((el, k) => k > 2 && el.querySelector('textarea') && !el.querySelector('.c-ja .mk-term, .c-ja .mk-termMiss')));
  assert.ok(noTerm > 2, '找不到沒有術語的行');
  await page.locator('#grid .row').nth(noTerm).locator('textarea').focus();
  await page.keyboard.press('Control+Shift+L');
  await page.waitForFunction(() => /沒有術語/.test(document.getElementById('toasts').textContent));
  assert.ok(!(await pickShown()));

  // 下一行：Tab 移動、相似句
  await ta.focus();
  await page.keyboard.press('Tab');
  await page.keyboard.insertText('測試第二格');
  const second = page.locator('#grid .row.active');
  log('Tab 後所在行', await second.locator('.c-no').textContent());
  await page.waitForFunction(() => /未保存到文件|保存中/.test(document.getElementById('saved').textContent));
  await page.keyboard.press('Control+s');
  await page.waitForFunction(() => /已保存/.test(document.getElementById('saved').textContent), null, { timeout: 15000 });
  const csv1 = await diskText(csvName);
  assert.ok(csv1.includes('測試第二格') && csv1.includes(FIXED), 'CSV 裡要有剛輸入的譯文，換行與全角空格不變');
  log('Ctrl+S 後', await page.textContent('#saved'), '；', await page.textContent('#progress'), '；CSV', csv1.length, '字');

  // 刷新後譯文還在
  await page.reload();
  await page.waitForSelector('#grid .row .c-zh textarea', { timeout: 120000 });
  assert.equal(await page.locator('#grid .row').nth(1).locator('textarea').inputValue(), await ta.inputValue().catch(() => typed.replace('仿佛', '彷彿')));
  await page.waitForFunction(() => /已保存|保存中/.test(document.getElementById('saved').textContent));
  log('刷新後', await page.textContent('#progress'), await page.textContent('#proj-name'), '；', await page.textContent('#saved'));
  log('還原點', await page.evaluate(async () => { await BC.app.snapshot(); return (await BC.store.snapshots(BC.app.S.proj.id)).map((s) => s.done); }));

  // ----- 進度文件和瀏覽器備份不一致時的處理 -----
  const writeDiskText = (name, text) => page.evaluate(async ([n, t]) => { const w = await (await (await navigator.storage.getDirectory()).getFileHandle(n)).createWritable(); await w.write(t); await w.close(); }, [name, text]);
  const BC_rows = (text) => globalThis.BC.disk.fromCsv(text).rows.map((r) => [r.r, r.zh, r.note, r.lock]);
  const waitSaved = (re) => page.waitForFunction((src) => new RegExp(src).test(document.getElementById('saved').textContent), re.source, { timeout: 20000 });
  const zhOf = (n) => page.locator('#grid .row').nth(n).locator('textarea').inputValue();
  await waitSaved(/已保存/);
  const good = await diskText(csvName);

  // (1) 只有進度文件被改過（例如用 Excel 改了一格）：重開後加載進度文件，並留還原點
  // 文件裡的保存時間沒有變新，說明不是本工具改的：不能自動採用（Excel 會把 = + - @ 開頭的內容改壞），要先問，並列出差異
  await writeDiskText(csvName, good.replace('測試第二格', '在Excel裡改過'));
  await page.reload();
  await page.waitForSelector('dialog .dlg-head:has-text("備份不同")');
  const outsideText = await page.textContent('dialog .dlg-body');
  assert.ok(/在工具之外被改過/.test(outsideText), '應說明文件是在工具之外被改的：' + outsideText.slice(0, 80));
  assert.ok(/行號 \d+/.test(await page.textContent('dialog .diff-list')) && (await page.textContent('dialog .diff-list')).includes('在Excel裡改過') && (await page.textContent('dialog .diff-list')).includes('測試第二格'), '應列出不同的行和兩邊的內容');
  assert.ok((await diskText(csvName)).includes('在Excel裡改過'), '詢問期間不能寫入進度文件');
  await page.click('dialog button:has-text("用進度文件的內容")');
  await waitSaved(/已保存/);
  assert.equal(await zhOf(2), '在Excel裡改過');
  log('外部改過進度文件', outsideText.slice(0, 70), '；還原點數', await page.evaluate(async () => (await BC.store.snapshots(BC.app.S.proj.id)).length));
  // 文件比工具上次保存的版本舊（被同步盤還原、被舊副本蓋掉）：同樣先問，選瀏覽器裡的內容就不會被舊的蓋掉
  const stampOf = (text) => +/"savedAt"":(\d+)/.exec(text)[1];
  const cur1 = await diskText(csvName);
  await writeDiskText(csvName, cur1.replace('在Excel裡改過', '舊副本的內容').replace('""savedAt"":' + stampOf(cur1), '""savedAt"":' + (stampOf(cur1) - 60000)));
  await page.reload();
  await page.waitForSelector('dialog .dlg-head:has-text("備份不同")');
  assert.ok(/比上次保存的舊/.test(await page.textContent('dialog .dlg-body')), '應說明文件比上次保存的舊');
  await page.click('dialog button:has-text("用這台電腦的備份")');
  await waitSaved(/已保存/);
  assert.equal(await zhOf(2), '在Excel裡改過', '舊副本不能蓋掉較新的內容');
  assert.ok(!(await diskText(csvName)).includes('舊副本的內容'), '選了瀏覽器裡的內容後，進度文件應被寫回');
  // 文件是本工具在別處存的、而且更新（保存時間比記錄的新）：直接採用，不用問
  const cur2 = await diskText(csvName);
  await writeDiskText(csvName, cur2.replace('在Excel裡改過', '別台電腦存的').replace('""savedAt"":' + stampOf(cur2), '""savedAt"":' + (stampOf(cur2) + 60000)));
  await page.reload();
  await waitSaved(/已保存/);
  assert.equal(await zhOf(2), '別台電腦存的', '本工具在別處存的較新文件應直接採用');
  assert.equal(await page.locator('dialog[open]').count(), 0, '較新的文件不應該詢問');
  await writeDiskText(csvName, (await diskText(csvName)).replace('別台電腦存的', '在Excel裡改過'));
  await page.reload();
  await page.waitForSelector('dialog .dlg-head:has-text("備份不同")');
  await page.click('dialog button:has-text("用進度文件的內容")');
  await waitSaved(/已保存/);
  assert.equal(await zhOf(2), '在Excel裡改過');

  // (2) 兩邊都改過：先問，不自動覆蓋
  await page.locator('#grid .row').nth(3).locator('textarea').click();
  await page.keyboard.insertText('瀏覽器這邊的新譯文');
  await waitSaved(/已保存/);
  const afterLocal = await diskText(csvName);
  await page.evaluate(async () => { const S = BC.app.S; await BC.store.put('kv', { hash: 'x', time: 0 }, 'fileState:' + S.proj.id); });
  await writeDiskText(csvName, afterLocal.replace('在Excel裡改過', '文件這邊又改'));
  await page.reload();
  await page.waitForSelector('dialog .dlg-head:has-text("備份不同")');
  log('兩邊都改過', (await page.textContent('dialog .dlg-body')).slice(0, 60));
  assert.ok((await diskText(csvName)).includes('文件這邊又改'), '詢問期間不能寫入進度文件');
  // 按 Esc 關掉詢問：界面不能一直鎖著，要給出處理入口
  await page.keyboard.press('Escape');
  await waitSaved(/進度文件有問題/);
  assert.match(await page.textContent('#blocker-text'), /還沒決定用哪一份/);
  assert.equal(await page.evaluate(() => document.body.classList.contains('loading')), false, '按 Esc 關掉詢問後界面不能一直鎖著');
  await page.waitForSelector('#blocker:visible');
  await page.click('#blocker-btn');
  await page.click('dialog button:has-text("重新檢查")');
  await page.waitForSelector('dialog .dlg-head:has-text("備份不同")');
  await page.click('dialog .dlg-head .x');
  await waitSaved(/進度文件有問題/);
  assert.match(await page.textContent('#blocker-text'), /還沒決定用哪一份/);
  await page.waitForTimeout(2600);
  assert.ok((await diskText(csvName)).includes('文件這邊又改'), '沒決定之前不能寫入進度文件');
  await page.click('#saved');
  await page.click('dialog button:has-text("重新檢查")');
  await page.click('dialog button:has-text("用進度文件的內容")');
  await waitSaved(/已保存/);
  assert.equal(await zhOf(2), '文件這邊又改');
  log('選擇用進度文件後', await page.textContent('#saved'));

  // (2b) 兩邊都改過，關掉詢問後走「處理 → 覆蓋」：被蓋掉的文件內容要留在還原點裡
  {
    await page.locator('#grid .row').nth(3).locator('textarea').click();
    await page.keyboard.insertText('再改');
    await page.keyboard.press('Control+s');
    await waitSaved(/已保存/);
    const mine = await diskText(csvName);
    await page.evaluate(async () => { const S = BC.app.S; await BC.store.put('kv', { hash: 'x', time: 0 }, 'fileState:' + S.proj.id); });
    await writeDiskText(csvName, mine.replace('文件這邊又改', '文件那邊第三次改'));
    await page.reload();
    await page.waitForSelector('dialog .dlg-head:has-text("備份不同")');
    await page.keyboard.press('Escape');
    await waitSaved(/進度文件有問題/);
    assert.match(await page.textContent('#blocker-text'), /還沒決定用哪一份/);
    await page.click('#blocker-btn');
    page.once('dialog', (dlg) => dlg.accept());
    await page.click('dialog button:has-text("用目前的內容覆蓋這個文件")');
    await waitSaved(/已保存/);
    assert.deepEqual(BC_rows(await diskText(csvName)), BC_rows(mine), '覆蓋後文件裡是界面上的內容');
    const keptSnap = await page.evaluate(async () => (await BC.store.snapshots(BC.app.S.proj.id)).some((s) => s.safe && s.zh.includes('文件那邊第三次改')));
    assert.ok(keptSnap, '被覆蓋的文件內容要留在還原點裡');
    log('覆蓋前留還原點', await page.textContent('.toast >> nth=-1'));
  }

  // (3) 進度文件損壞或不是 UTF-8：不寫入，等使用者處理
  const okText = await diskText(csvName);
  await page.evaluate(async (n) => { const w = await (await (await navigator.storage.getDirectory()).getFileHandle(n)).createWritable(); await w.write(new Uint8Array([0xa4, 0xa4, 0xa4, 0xe5, 0x2c, 0x31])); await w.close(); }, csvName);
  await page.reload();
  await waitSaved(/進度文件有問題/);
  log('進度文件損壞', await page.textContent('#saved'));
  // 進度文件不能寫的時候不能翻譯（否則譯文只會留在瀏覽器裡）：表格鎖住，中間給出處理入口
  assert.equal(await page.evaluate(() => document.getElementById('work').inert), true, '進度文件有問題時表格應該鎖住');
  await page.waitForSelector('#blocker:visible');
  log('不能翻譯時的提示', await page.textContent('#blocker-text'), '／', await page.textContent('#blocker-btn'));
  await page.waitForTimeout(1500);
  assert.equal((await diskText(csvName)).length < 20, true, '有問題的進度文件不能被自動覆蓋');
  await page.click('#blocker-btn');
  page.once('dialog', (dlg) => dlg.accept());
  await page.click('dialog button:has-text("用目前的內容覆蓋這個文件")');
  await waitSaved(/已保存/);
  assert.ok((await diskText(csvName)).includes('文件這邊又改'));
  assert.equal(await page.evaluate(() => document.getElementById('work').inert), false);
  assert.equal(await page.isVisible('#blocker'), false);
  // 讀不懂的文件放不進還原點：覆蓋前要在存檔文件夾裡原樣另存一份
  const savedCopy = await page.evaluate(async () => {
    const out = [];
    for await (const [n, entry] of (await navigator.storage.getDirectory()).entries()) if (n.includes('_覆蓋前_')) out.push([n, (await entry.getFile()).size]);
    return out;
  });
  log('覆蓋前另存的文件', JSON.stringify(savedCopy));
  assert.equal(savedCopy.length, 1);
  assert.equal(savedCopy[0][1], 6, '另存的要是文件原本的內容');
  assert.ok(!savedCopy[0][0].endsWith('_譯文.csv'), '另存的文件不能被當成稿件列出來');
  // (3b) 進度文件被刪掉：說明清楚，並能用這台電腦裡的備份在存檔文件夾另存一份
  {
    const beforeText = await diskText(csvName);
    await page.evaluate(async (n) => { await (await navigator.storage.getDirectory()).removeEntry(n); }, csvName);
    await page.reload();
    await waitSaved(/進度文件有問題/);
    assert.match(await page.textContent('#blocker-text'), /找不到進度文件/);
    assert.equal(await page.evaluate(() => document.getElementById('work').inert), true);
    await page.click('#blocker-btn');
    await page.click('dialog button:has-text("用備份在存檔文件夾另存一份")');
    await waitSaved(/已保存/);
    const again = BC_rows(await diskText(csvName)), was = BC_rows(beforeText);
    assert.deepEqual(again, was, '另存出來的進度要和刪掉之前一樣');
    assert.equal(await page.evaluate(() => document.getElementById('work').inert), false);
    log('進度文件被刪後另存', await page.textContent('#saved'));
  }
  // (3c) 翻譯途中進度文件被刪掉：下一次寫入時發現，鎖住表格讓使用者處理，譯文不丟
  {
    await page.locator('#grid .row').nth(6).locator('textarea').click();
    await page.keyboard.insertText('文件被刪時打的字');
    await page.evaluate(async (n) => { await (await navigator.storage.getDirectory()).removeEntry(n); }, csvName);
    await page.keyboard.press('Control+s');
    await waitSaved(/進度文件有問題/);
    assert.match(await page.textContent('#blocker-text'), /找不到進度文件/);
    assert.equal(await page.evaluate(() => document.getElementById('work').inert), true, '進度文件不見了，表格應該鎖住');
    await page.waitForSelector('#blocker:visible');
    await page.click('#blocker-btn');
    await page.click('dialog button:has-text("用備份在存檔文件夾另存一份")');
    await waitSaved(/已保存/);
    assert.ok((await diskText(csvName)).includes('文件被刪時打的字'), '文件被刪時打的字要在另存出來的文件裡');
    assert.equal(await page.evaluate(() => document.getElementById('work').inert), false);
    log('翻譯途中文件被刪', await page.textContent('#saved'));
    // 這一格後面的檢查還要用，清回空的
    await page.locator('#grid .row').nth(6).locator('textarea').fill('');
    await page.keyboard.press('Control+s');
    await waitSaved(/已保存/);
    assert.ok(!(await diskText(csvName)).includes('文件被刪時打的字'));
  }
  log('確認覆蓋後', await page.textContent('#saved'), '；', okText.length, '→', (await diskText(csvName)).length, '字');

  // (4) 寫入失敗：顯示失敗，之後自動重試成功
  await page.evaluate(() => { const real = BC.disk.write; let n = 0; BC.disk.write = (...a) => (n++ < 1 ? Promise.reject(new Error('模擬文件被佔用')) : real(...a)); });
  await page.locator('#grid .row').nth(5).locator('textarea').click();
  await page.keyboard.insertText('寫入失敗後的修改');
  await waitSaved(/沒保存成功/);
  log('寫入失敗', await page.textContent('#saved'));
  await page.keyboard.press('Control+s');
  await waitSaved(/已保存/);
  assert.ok((await diskText(csvName)).includes('寫入失敗後的修改'));
  log('重試後', await page.textContent('#saved'));

  // (5) 寫入許可被收回：不會自動重試，提示要叫使用者點「允許」；點了之後寫進去
  {
    const box = page.locator('#grid .row').nth(5).locator('textarea');
    const before = await box.inputValue();
    await page.evaluate(() => { const real = BC.disk.write; let n = 0; BC.disk.write = (...a) => (n++ < 1 ? Promise.reject(new DOMException('模擬文件被佔用', 'NotAllowedError')) : real(...a)); });
    await box.click();
    await page.keyboard.insertText('許可收回後的修改');
    await page.keyboard.press('Control+s');
    await page.waitForSelector('.toast.error.sticky:has-text("請點表格中間的「允許」")');
    assert.equal(await page.textContent('#blocker-btn'), '允許');
    assert.ok(!(await diskText(csvName)).includes('許可收回後的修改'));
    await page.click('#blocker-btn');
    await waitSaved(/已保存/);
    assert.ok((await diskText(csvName)).includes('許可收回後的修改'));
    await page.click('.toast.error:has-text("請點表格中間的「允許」") .toast-x');

    // (6) 備份和進度文件都寫不進去：不能說譯文還在備份裡
    const LOST = '⚠ 譯文沒能保存。請不要關閉頁面，並聯絡負責人。';
    await page.evaluate(() => {
      window.__real = { save: BC.store.saveRows, write: BC.disk.write };
      BC.store.saveRows = () => Promise.reject(new Error('模擬文件被佔用'));
      BC.disk.write = () => Promise.reject(new DOMException('模擬文件被佔用', 'NotFoundError'));
    });
    await box.click();
    await page.keyboard.insertText('備份寫不進時的修改');
    await page.keyboard.press('Control+s');
    await page.waitForSelector('.toast.error.sticky:has-text("臨時備份沒寫成")');
    await page.waitForSelector('.toast.error.sticky:has-text("' + LOST + '")');
    await page.click('#blocker-btn');
    const dlgText = await page.textContent('dialog .dlg-body');
    assert.ok(dlgText.includes(LOST) && !dlgText.includes('另有一份備份'), dlgText);
    await page.click('dialog .dlg-head .x');
    await page.evaluate(() => { BC.store.saveRows = window.__real.save; BC.disk.write = window.__real.write; });
    await page.click('#blocker-btn');
    await page.click('dialog button:has-text("重新檢查")');
    await waitSaved(/已保存/);
    assert.ok((await diskText(csvName)).includes('備份寫不進時的修改'), '恢復之後要把修改寫進去');
    while (await page.locator('.toast.error .toast-x').count()) await page.locator('.toast.error .toast-x').first().click();
    await box.fill(before);
    await page.keyboard.press('Control+s');
    await waitSaved(/已保存/);
    log('許可被收回、備份寫不進', '提示和實際情況一致');
  }

  // ----- 保存的節奏：進度文件隔一段時間才寫，瀏覽器備份在離開格子時寫 -----
  {
    const cell = (n) => page.locator('#grid .row').nth(n).locator('textarea');
    const backupZh = (n) => page.evaluate(async (i) => ((await BC.store.rows(BC.app.S.proj.id))[i] || {}).zh, n);
    const acceptLeave = (d) => d.accept().catch(() => {});
    // 在測試這一側輪詢備份的內容（寫在頁面裡的異步判斷會被當成恆真）
    const waitBackup = async (n, want, ms) => {
      const end = Date.now() + ms;
      while (Date.now() < end) { if ((await backupZh(n)) === want) return true; await page.waitForTimeout(100); }
      return false;
    };
    const setTiming = async (cfg) => {
      await page.keyboard.press('Control+s');
      await waitSaved(/已保存/);
      await page.evaluate((c) => (c ? localStorage.setItem('test-config', JSON.stringify(c)) : localStorage.removeItem('test-config')), cfg);
      await page.reload();
      await waitSaved(/已保存/);
    };
    await setTiming({ diskMs: 4000, saveDelayMs: 60000 });
    // (a) 離開格子：立刻進瀏覽器備份，進度文件暫時不寫，狀態顯示還有修改沒進文件
    await cell(6).click();
    await page.keyboard.insertText('節奏甲');
    const t0 = Date.now();
    await page.keyboard.press('Tab');
    assert.ok(await waitBackup(6, '節奏甲', 2000), '離開格子後應該立刻寫進瀏覽器備份');
    await waitSaved(/未保存到文件/);
    assert.equal((await diskText(csvName)).includes('節奏甲'), false, '剛改完不應該馬上寫進度文件');
    log('離開格子後', await page.textContent('#saved'));
    // (b) 持續修改也不會把寫入時間往後推：到了間隔就寫
    let wroteAt = 0;
    for (let k = 0; k < 7 && !wroteAt; k++) {
      await page.keyboard.insertText('連續' + k);
      await page.keyboard.press('Tab');
      await page.waitForTimeout(900);
      if ((await diskText(csvName)).includes('節奏甲')) wroteAt = Date.now() - t0;
    }
    assert.ok(wroteAt >= 3000 && wroteAt <= 7500, '持續輸入時應在約 4 秒後寫入進度文件，實際 ' + wroteAt + ' ms');
    log('持續輸入時寫入進度文件的時間', wroteAt, 'ms（間隔設為 4000）');
    // (c) Ctrl+S 立刻寫
    // 上面一路 Tab 下來，停在哪一行取決於寫入的時機，有時正好停在鎖定的行（打的字會被還原）：改到固定的一行再打
    await cell(20).click();
    await page.keyboard.insertText('手動保存');
    await page.keyboard.press('Control+s');
    await page.waitForFunction(() => /已保存/.test(document.getElementById('saved').textContent), null, { timeout: 2500 });
    if (!(await diskText(csvName)).includes('手動保存')) {
      // 偶發失敗的診斷：字有沒有打進去、焦點在哪、保存狀態是什麼
      console.log('DEBUG 手動保存', JSON.stringify(await page.evaluate(() => ({
        mem: BC.app.S.rows.filter((r) => r.zh.includes('手動保存')).length, dom: [...document.querySelectorAll('#grid textarea')].filter((t) => t.value.includes('手動保存')).length,
        focus: document.activeElement ? document.activeElement.tagName + '.' + document.activeElement.className : '', saved: document.getElementById('saved').textContent,
        dialogs: document.querySelectorAll('dialog[open]').length, toasts: [...document.querySelectorAll('.toast')].map((t) => t.textContent) }))));
    }
    assert.ok((await diskText(csvName)).includes('手動保存'));
    // (c2) 停在格子裡沒離開，等到定時寫入：寫完應顯示已保存，不能還掛著「未保存」
    await cell(12).click();
    await page.keyboard.insertText('停在格子裡');
    await page.waitForFunction(() => /已保存/.test(document.getElementById('saved').textContent), null, { timeout: 8000 });
    assert.ok((await diskText(csvName)).includes('停在格子裡'));
    await page.waitForTimeout(600);
    assert.match(await page.textContent('#saved'), /已保存/, '定時寫入之後不應該再顯示未保存');
    assert.equal(await page.evaluate(() => { const ev = new Event('beforeunload', { cancelable: true }); window.dispatchEvent(ev); return ev.defaultPrevented; }), false, '都存好了，關閉頁面時不應該詢問');
    // (d) 還停在格子裡、沒到自動備份的時間：頁面切到後台時立刻進瀏覽器備份
    await cell(16).click();
    await page.keyboard.insertText('切到後台');
    await page.waitForTimeout(400);
    assert.notEqual(await backupZh(16), '切到後台', '停在格子裡時不應該每次按鍵都寫備份');
    await page.evaluate(() => { Object.defineProperty(document, 'hidden', { configurable: true, get: () => true }); document.dispatchEvent(new Event('visibilitychange')); delete document.hidden; });
    assert.ok(await waitBackup(16, '切到後台', 2000), '切到後台時應該立刻寫進瀏覽器備份');
    assert.equal((await diskText(csvName)).includes('切到後台'), false, '切到後台只寫瀏覽器備份');
    // (e) 沒等到寫文件就關掉頁面（這裡讓寫文件卡住來模擬）：瀏覽器先詢問；重開後備份裡的修改自動補進進度文件
    await page.evaluate(() => { BC.disk.write = () => new Promise(() => {}); });
    let asked = '';
    const onLeave = (d) => { asked = d.type(); acceptLeave(d); };
    page.on('dialog', onLeave);
    await page.reload();
    page.off('dialog', onLeave);
    assert.equal(asked, 'beforeunload', '還有修改沒進文件時關閉頁面，瀏覽器應該先詢問');
    await waitSaved(/已保存/);
    assert.equal(await cell(16).inputValue(), '切到後台');
    assert.ok((await diskText(csvName)).includes('切到後台'), '重開後應該把備份裡的修改補進進度文件');
    log('沒寫進文件就關閉，重開後', await page.textContent('#saved'));
    // (f) 全部存好之後關閉頁面：不詢問
    asked = '';
    page.on('dialog', onLeave);
    await page.reload();
    page.off('dialog', onLeave);
    assert.equal(asked, '', '沒有未保存的修改時不應該詢問');
    await waitSaved(/已保存/);
    // 把這一段填的內容清掉，恢復測試用的間隔
    for (const n of [6, 12, 16]) { await cell(n).click(); await page.keyboard.press('Control+a'); await page.keyboard.press('Delete'); }
    const filled = await page.evaluate(() => BC.app.S.rows.map((r, i) => (/^(連續\d|手動保存|連續\d手動保存)$/.test(r.zh) ? i : -1)).filter((i) => i >= 0));
    await page.keyboard.press('Control+s');
    for (const n of filled) { await cell(n).click(); await page.keyboard.press('Control+a'); await page.keyboard.press('Delete'); }
    await setTiming(null);
    assert.equal(await page.evaluate(() => BC.app.S.rows.filter((r) => /節奏甲|連續|手動保存|切到後台|停在格子裡/.test(r.zh)).length), 0);
  }

  // 還原點的名額：定時的最多 6 個，大改動前自動留的另外算
  {
    const kinds = await page.evaluate(async () => {
      const A = BC.app, pid = A.S.proj.id;
      const add = (safe, k) => BC.store.addSnapshot({ pid, t: Date.now() + k, rev: 0, done: k, zh: A.S.rows.map((r) => r.zh), safe }, 6, 3);
      await add(true, 9000);
      for (let k = 0; k < 9; k++) await add(false, k);
      const list = await BC.store.snapshots(pid);
      return { timed: list.filter((s) => !s.safe).length, safe: list.filter((s) => s.safe).length, kept: list.some((s) => s.done === 9000) };
    });
    assert.ok(kinds.timed === 6 && kinds.safe >= 1 && kinds.safe <= 3 && kinds.kept, '還原點名額不對：' + JSON.stringify(kinds));
    log('還原點名額', JSON.stringify(kinds));
  }

  // 瀏覽器裡的內容比進度文件新時，重選同一個進度文件：自動補進文件，不詢問、不被舊文件換掉
  {
    await page.locator('#grid .row').nth(7).locator('textarea').click();
    await page.keyboard.insertText('重選同一文件');
    await page.keyboard.press('Tab');
    // 偶發失敗的診斷：重開前，這段字進了哪一格、內存裡有沒有（這裡不讀備份，免得改變時序）
    const where = () => page.evaluate(() => ({
      dom: [...document.querySelectorAll('#grid .row textarea')].map((t, i) => (t.value === '重選同一文件' ? i : -1)).filter((i) => i >= 0),
      mem: BC.app.S.rows.map((r, i) => (r.zh === '重選同一文件' ? i : -1)).filter((i) => i >= 0),
      focus: document.activeElement ? document.activeElement.tagName : '', top: document.getElementById('grid').scrollTop,
    }));
    const pre = await where();
    // 等這一格進了瀏覽器備份再重開。離開格子時備份是立刻發出去寫的，但瀏覽器要幾毫秒才寫完；
    // 人關頁面時有「離開此網站？」的確認擋著，來得及，這裡是腳本瞬間確認，不等的話偶爾會搶在寫完之前
    for (let k = 0; k < 100; k++) {
      if (await page.evaluate(async () => (await BC.store.rows(BC.app.S.proj.id)).some((r) => r.zh === '重選同一文件'))) break;
      await page.waitForTimeout(50);
    }
    await page.evaluate(() => { BC.disk.write = () => new Promise(() => {}); });
    const leave = (d) => d.accept().catch(() => {});
    page.on('dialog', leave);
    await page.reload();
    await waitSaved(/已保存/);
    await page.evaluate((n) => { window.__pickName = n; }, csvName);
    await page.evaluate(async () => { const [handle] = await window.showOpenFilePicker(); await BC.app.openFromHandle(handle); });
    page.off('dialog', leave);
    await waitSaved(/已保存/);
    assert.equal(await page.locator('dialog .dlg-head:has-text("備份不同")').count(), 0, '重選同一個文件不應該詢問');
    if ((await zhOf(7)) !== '重選同一文件') {
      const idb = await page.evaluate(async () => (await BC.store.rows(BC.app.S.proj.id)).map((r, i) => (r.zh === '重選同一文件' ? i : -1)).filter((i) => i >= 0));
      console.log('DEBUG 重選同一文件', JSON.stringify({ pre, post: await where(), idb, file: (await diskText(csvName)).includes('重選同一文件'), rev: await page.evaluate(() => BC.app.S.proj.rev) }));
    }
    assert.equal(await zhOf(7), '重選同一文件');
    assert.ok((await diskText(csvName)).includes('重選同一文件'));
    await page.locator('#grid .row').nth(7).locator('textarea').click();
    await page.keyboard.press('Control+a'); await page.keyboard.press('Delete');
    await page.keyboard.press('Control+s');
    await waitSaved(/已保存/);
    await page.evaluate(() => { window.__pickName = ''; });
    log('重選同一個進度文件', await page.textContent('#saved'));
  }

  // 第二個標籤頁：上次打開的稿件正被第一個標籤頁開著。使用者並沒有要打開它，所以安靜地停在首頁，不報錯；
  // 他自己去點那份稿件時才擋下並說明
  const page2 = await ctx.newPage();
  await page2.goto(page_url);
  await page2.waitForSelector('.wd-item');
  await page2.waitForTimeout(500);
  assert.deepEqual([await page2.$$eval('.toast.error', (e) => e.length), await page2.evaluate(() => !!BC.app.S.proj)], [0, false], '自動打開被佔著的稿件時不該報錯');
  // 首頁存檔文件夾那一行有「換電腦接著翻？」：點開是說明；使用說明裡也有入口
  await page2.click('#btn-wd-sync');
  assert.ok(/不要兩台電腦同時開著同一份稿件/.test(await page2.textContent('#sync-guide')) && /改用別的文件夾/.test(await page2.textContent('#sync-guide')));
  await page2.click('dialog[open] .dlg-foot button.primary');
  assert.equal(await page2.$$eval('dialog[open]', (e) => e.length), 0);
  await page2.evaluate(() => BC.dialogs.help());
  await page2.click('#btn-help-sync');
  assert.equal(await page2.$$eval('#sync-guide', (e) => e.length), 1);
  for (let k = 0; k < 2; k++) await page2.click('dialog[open] >> nth=-1 >> .dlg-head .x');
  await page2.click('.wd-item:has-text("scenario・紅色・初翻")');
  await page2.waitForSelector('.toast.error:has-text("已經在另一個標籤頁打開")');
  log('第二個標籤頁', await page2.textContent('.toast.error'));
  await page2.close();

  // 相似句：把第 2 筆的原文稍微改動後查詢
  const sim = await page.evaluate(() => {
    const S = BC.app.S; const r = S.rows[1];
    return S.tm.query(r.ja.replace('。', '！'), { min: 0.6 }).map((x) => [Math.floor(x.score * 100), x.src, x.zh.slice(0, 12)]);
  });
  log('相似句查詢', JSON.stringify(sim));

  // 篩選
  await page.selectOption('#filter', 'done');
  log('篩選已翻譯', await page.textContent('#shown'));
  await page.selectOption('#filter', 'issue');
  log('篩選有提示', await page.textContent('#shown'));
  // 篩選在列頭上：下拉框在標籤列和狀態列的表頭裡；生效時列頭有標記，可以一鍵清除
  assert.equal(await page.locator('#grid-head #hf-state #filter').count(), 1, '狀態篩選要在狀態列的表頭');
  assert.equal(await page.locator('#grid-head #hf-tag #speaker').count(), 1, '標籤篩選要在標籤列的表頭');
  assert.equal(await page.locator('#scope').count(), 0, '搜索範圍不再是下拉框');
  assert.ok(await page.locator('#hf-state').evaluate((e) => e.classList.contains('on')));
  const tagName = await page.locator('#speaker option').nth(1).getAttribute('value');
  await page.selectOption('#speaker', tagName);
  assert.ok(await page.locator('#hf-tag').evaluate((e) => e.classList.contains('on')));
  // 每個篩選自己有清除按鈕，只清這一個
  await page.click('#hf-tag .hx-x');
  assert.deepEqual(await page.evaluate(() => [document.getElementById('speaker').value, document.getElementById('filter').value, document.getElementById('hf-state').classList.contains('on')]), ['', 'issue', true]);
  await page.click('#hf-state .hx-x');
  assert.equal(await page.textContent('#shown'), '');
  assert.deepEqual(await page.evaluate(() => [document.getElementById('filter').value, document.querySelectorAll('#grid-head .hf.on').length]), ['all', 0]);
  // 原文、譯文列頭上的文字篩選：只留下這一列包含這段字的行，可以疊加；清除篩選一起清掉
  assert.equal(await page.locator('#in-fja').count(), 0, '輸入框平時不在列頭上，點了才彈出');
  await page.click('#hf-ja');
  await page.fill('#in-fja', WORD);
  await page.waitForFunction((w) => document.getElementById('shown').textContent.startsWith('只看：原文含「' + w + '」，顯示 ') && /顯示 \d+ 行/.test(document.getElementById('shown').textContent), WORD);
  const jaHit = await page.evaluate((w) => { const R = BC.app.S.rows; return [R.filter((r) => r.el && !r.el.hidden).length, R.filter((r) => r.ja.includes(w)).length, document.getElementById('hf-ja').classList.contains('on')]; }, WORD);
  assert.ok(jaHit[0] > 0 && jaHit[0] === jaHit[1] && jaHit[2], '原文列篩選不對：' + jaHit);
  await page.keyboard.press('Enter');
  assert.equal(await page.locator('.col-pop').count(), 0, '按 Enter 後輸入框收起');
  assert.equal(await page.textContent('#hf-ja .hx-val'), WORD);
  await page.click('#hf-zh');
  // 用輸入法打：拼音還沒選成字時不拿去篩（等過了停手的 0.2 秒也不篩），選定的那一刻才篩
  {
    const ime = await page.context().newCDPSession(page);
    await ime.send('Input.imeSetComposition', { text: 'fangfu', selectionStart: 6, selectionEnd: 6 });
    await page.waitForTimeout(500);
    assert.deepEqual(await page.evaluate(() => [document.getElementById('in-fzh').value, BC.app.S.fzh || '']), ['fangfu', ''], '選字期間的拼音不能拿去篩選');
    await ime.send('Input.insertText', { text: '彷彿' });
    await ime.detach();
  }
  await page.waitForFunction((n) => /譯文含「彷彿」/.test(document.getElementById('shown').textContent) && !document.getElementById('shown').textContent.includes('顯示 ' + n + ' 行'), jaHit[0]);
  const both = await page.evaluate((w) => { const R = BC.app.S.rows; return [R.filter((r) => r.el && !r.el.hidden).length, R.filter((r) => r.ja.includes(w) && r.zh.includes('彷彿')).length]; }, WORD);
  assert.ok(both[0] === both[1] && both[0] >= 1 && both[0] < jaHit[0], '原文加譯文兩列一起篩選不對：' + both);
  await page.screenshot({ path: path.join(outDir, 'head_filter.png'), clip: { x: 0, y: 0, width: 1500, height: 260 } });
  await page.click('.col-pop .hx-x');   // 輸入框裡的清除：只清譯文這一列
  await page.waitForFunction((n) => document.getElementById('shown').textContent.includes('顯示 ' + n + ' 行') && !/譯文含/.test(document.getElementById('shown').textContent), jaHit[0]);
  await page.keyboard.press('Escape');
  await page.click('#hf-ja .hx-x');     // 列頭上的清除
  assert.deepEqual(await page.evaluate(() => [BC.app.S.fja, BC.app.S.fzh, document.getElementById('shown').textContent, document.querySelectorAll('#grid-head .on').length, document.querySelectorAll('.col-pop').length]), ['', '', '', 0, 0]);
  await page.selectOption('#filter', 'all');
  await page.screenshot({ path: path.join(outDir, 'main.png') });

  // 退回較早的版本：入口在「我的稿件」裡正在翻的那一行
  {
    const ta = page.locator('#grid .row').nth(7).locator('textarea');
    assert.equal(await ta.inputValue(), '');
    await page.evaluate(() => BC.app.snapshot());
    await ta.click();
    await page.keyboard.insertText('退回測試');
    await page.keyboard.press('Control+s');
    await waitSaved(/已保存/);
    await page.click('#btn-projects');
    await page.click('dialog .item:has(.badge) button:has-text("退回較早的版本")');
    await page.waitForSelector('dialog .dlg-head:has-text("退回較早的版本")');
    assert.equal(await page.locator('dialog .dlg-head:has-text("我的稿件")').count(), 0, '打開還原點列表時「我的稿件」要關掉');
    page.once('dialog', (d) => d.accept().catch(() => {}));
    await page.locator('dialog button:has-text("退回這個版本")').first().click();
    await page.waitForSelector('.toast:has-text("已退回")');
    assert.equal(await ta.inputValue(), '', '退回後這一格應該回到空的');
    assert.equal(await page.locator('dialog[open]').count(), 0);
    await page.keyboard.press('Control+s');
    await waitSaved(/已保存/);
    log('退回較早的版本', await page.textContent('.toast >> nth=-1'));
  }

  // 導出：點一下直接寫回 Excel，不再彈選單；導出的幾秒裡整個界面被擋住（不能打字、不能切換稿件），Esc 也關不掉
  t = Date.now();
  let askedBefore = '';
  page.once('dialog', (d) => { askedBefore = d.message(); d.accept().catch(() => {}); });
  const [dl, blocked] = await Promise.all([page.waitForEvent('download', { timeout: 180000 }), page.evaluate(() => {
    document.getElementById('btn-export').click();
    const dlg = document.querySelector('dialog.busy[open]');
    if (!dlg) return '沒有擋住';
    if (dlg.dispatchEvent(new Event('cancel', { cancelable: true }))) return '按 Esc 會關掉';
    dlg.close();   // 瀏覽器強行關掉時：要立刻再擋上
    return new Promise((res) => setTimeout(() => res(document.querySelector('dialog.busy[open]') ? '' : '被關掉後沒有再擋上'), 50));
  })]);
  assert.equal(blocked, '', '導出期間：' + blocked);
  assert.ok(/行沒有翻譯/.test(askedBefore) && /仍然要導出嗎/.test(askedBefore), '還有沒翻的行時，導出前要先問一句：' + askedBefore);
  // 導出的結果用要手動關的對話框告知：寫明文件名、寫了幾格、文件在哪
  await page.waitForSelector('#export-result', { timeout: 180000 });
  await page.screenshot({ path: path.join(outDir, 'export_result.png') });
  assert.equal(await page.textContent('dialog[open] .dlg-head b'), '已生成導出文件');
  const exportText = await closeExport();
  assert.ok(exportText.includes(dl.suggestedFilename()) && /寫回 \d+ 格/.test(exportText) && /下載文件夾/.test(exportText), '導出結果要寫明文件名和去向：' + exportText);
  // 文件交給瀏覽器保存之後存到了哪，工具不知道：只能說「已生成」，不能斷言它在下載文件夾裡
  assert.ok(/已生成「/.test(exportText) && /或者彈出窗口讓你選位置/.test(exportText) && !/文件在瀏覽器的下載文件夾裡/.test(exportText), exportText);
  const out = path.join(outDir, 'export.xlsx');
  await dl.saveAs(out);
  assert.match(dl.suggestedFilename(), /^scenario_紅色_初翻_\d{4}-\d{4}\.xlsx$/, '交稿的文件名要帶顏色：' + dl.suggestedFilename());
  log('導出', dl.suggestedFilename(), fs.statSync(out).size, 'bytes', Date.now() - t, 'ms');
  const mem = await page.evaluate(() => (performance.memory ? Math.round(performance.memory.usedJSHeapSize / 1048576) : null));
  log('JS 記憶體 MB', mem);

  // 模擬瀏覽器數據被清掉：刪除瀏覽器內的備份，只靠 CSV 進度文件接著翻
  await page.evaluate(async () => { (await BC.store.open()).close(); await new Promise((res, rej) => { const q = indexedDB.deleteDatabase('babacat'); q.onsuccess = res; q.onerror = rej; q.onblocked = rej; }); });
  await page.reload();
  await page.waitForSelector('#welcome', { state: 'visible' });
  // 瀏覽器不記得存檔文件夾了：重新選同一個文件夾，裡面的稿件直接列出來，點開接著翻
  assert.equal(await page.isVisible('#btn-import2'), false);
  await page.click('#btn-workdir');
  await page.waitForSelector('.wd-item');
  const drafts = await page.$$eval('.wd-item b', (els) => els.map((e) => e.textContent));
  log('存檔文件夾裡的稿件', JSON.stringify(drafts));
  assert.deepEqual(drafts, ['scenario・紅色・初翻'], '稿件列表應該只有一份、不重複');
  await page.screenshot({ path: path.join(outDir, 'welcome_list.png') });
  await page.click('.wd-item:has-text("scenario・紅色・初翻")');
  await page.waitForSelector('#grid .row .c-zh textarea', { timeout: 120000 });
  log('只靠 CSV 打開後', await page.textContent('#progress'), '；', await page.textContent('#proj-name'), '；第 3 行', JSON.stringify(await page.locator('#grid .row').nth(1).locator('textarea').inputValue()));
  assert.equal(await page.locator('#grid .row').nth(1).locator('textarea').inputValue(), FIXED);
  // 原表格的副本就在存檔文件夾裡，導出時不用再選
  acceptNext();
  const [dl3] = await Promise.all([page.waitForEvent('download', { timeout: 180000 }), page.click('#btn-export')]);
  await closeExport();
  await dl3.saveAs(path.join(outDir, 'export2.xlsx'));
  log('清掉瀏覽器數據後仍可導出', fs.statSync(path.join(outDir, 'export2.xlsx')).size, 'bytes');
  // 初翻導出：譯文和初翻留檔一起寫好；沒翻的行兩列都是空的；鎖定沒動過的行譯文不變
  {
    const out = await sheetOf(path.join(outDir, 'export2.xlsx')), src = await sheetOf(dispatched);
    assert.equal(out.get(3)[5], FIXED);
    assert.equal(out.get(3)[7], out.get(3)[5], '初翻留檔要和譯文一起寫好');
    const lockedRow = [...src].find(([, c]) => c[5] === '導入前就有的譯文11')[0];
    assert.equal(out.get(lockedRow)[5], '導入前就有的譯文11');
    let filled = 0;
    for (const [r, c] of out) if (r > 1 && c[1] === '紅色' && (c[5] || c[7])) filled++;
    log('初翻導出：有譯文的紅色行', filled, '；橙色行有沒有被動到', [...out].some(([r, c]) => r > 1 && c[1] === '橙色' && (c[5] || c[7])));
    assert.equal([...out].some(([r, c]) => r > 1 && c[1] !== '紅色' && (c[5] || c[6] || c[7] || c[8])), false, '別人的行不能被寫入');
  }

  // 稿件列表：存檔文件夾裡的稿件列在前面，不會再被當成「不在存檔文件夾裡」
  {
    await page.click('#btn-projects');
    await page.waitForSelector('dialog .item:has-text("scenario・紅色・初翻")');
    const text = await page.textContent('dialog .dlg-body');
    assert.ok(/存檔文件夾/.test(text) && !/還沒存進存檔文件夾/.test(text) && /目前打開/.test(text) && new RegExp('已譯 \\d+ / ' + redTodo + ' 行').test(text), '稿件列表不對：' + text.slice(0, 120));
    await page.screenshot({ path: path.join(outDir, 'projects.png') });
    await page.click('dialog .dlg-head .x');
    // 導入時的表格副本已經在存檔文件夾裡
    const copy = await page.evaluate(async () => (await (await (await navigator.storage.getDirectory()).getFileHandle('scenario・紅色・初翻_原表.xlsx')).getFile()).size);
    assert.equal(copy, fs.statSync(dispatched).size, '表格副本要和導入的文件一樣大');
    log('表格副本', copy, 'bytes');
    // 同名的表格副本已存在而內容不同：舊的另存，不直接蓋掉
    const kept = await page.evaluate(async () => {
      const W = BC.workdir, root = await navigator.storage.getDirectory();
      await W.saveSource('副本測試', new Uint8Array([1, 2, 3]).buffer);
      await W.saveSource('副本測試', new Uint8Array([1, 2, 3]).buffer);
      await W.saveSource('副本測試', new Uint8Array([9, 9]).buffer);
      const names = [];
      for await (const [n] of root.entries()) if (n.startsWith('副本測試')) names.push(n);
      const old = new Uint8Array(await (await (await root.getFileHandle(names.find((n) => n !== '副本測試_原表.xlsx'))).getFile()).arrayBuffer());
      for (const n of names) await root.removeEntry(n);
      return { names: names.map((n) => n.replace(/_\d{4}-\d{4}\.xlsx$/, '_時間.xlsx')).sort(), old: [...old] };
    });
    assert.deepEqual(kept, { names: ['副本測試_原表.xlsx', '副本測試_原表_時間.xlsx'], old: [1, 2, 3] });
  }

  // 換到另一個存檔文件夾：正開著的稿件仍存在原處，要明確標出來；它在稿件列表裡仍有入口
  {
    await page.evaluate(() => localStorage.setItem('test-dir', '另一個文件夾'));
    await page.evaluate(() => BC.app.changeWorkDir());
    await waitSaved(/不在存檔文件夾裡/);
    assert.match(await page.textContent('.toast.error'), /不在現在的存檔文件夾裡/);
    await page.click('#btn-projects');
    await page.waitForSelector('dialog .item:has-text("scenario・紅色・初翻")');
    const text = await page.textContent('dialog .dlg-body');
    assert.match(text, /還沒存進存檔文件夾的稿件/, '換了文件夾後，原來的稿件仍要列出來');
    assert.equal(await page.locator('dialog .item:has(.badge) button:has-text("退回較早的版本")').count(), 1, '正開著的稿件不在這個文件夾裡時，退回較早的版本仍要有入口');
    log('換文件夾後', await page.textContent('#saved'));
    await page.screenshot({ path: path.join(outDir, 'projects_old.png') });
    // 把它存進現在的存檔文件夾：寫好文件、改為以新文件為準、不再標「不在存檔文件夾裡」
    await page.click('dialog .item:has-text("scenario・紅色・初翻") button:has-text("存進存檔文件夾並打開")');
    await page.waitForSelector('.toast:has-text("已把這份稿件存進存檔文件夾")');
    await waitSaved(/已保存/);
    assert.doesNotMatch(await page.textContent('#saved'), /不在存檔文件夾裡/);
    const moved = await page.evaluate(async () => {
      const dir = await (await navigator.storage.getDirectory()).getDirectoryHandle('另一個文件夾');
      const names = []; for await (const [n] of dir.entries()) names.push(n);
      const text = await (await (await dir.getFileHandle('scenario・紅色・初翻_譯文.csv')).getFile()).text();
      return { names: names.sort(), same: BC.disk.fromCsv(text).rows.every((r, i) => r.zh === BC.app.S.rows[i].zh) };
    });
    assert.deepEqual(moved, { names: ['scenario・紅色・初翻_原表.xlsx', 'scenario・紅色・初翻_譯文.csv'], same: true });
    // 換回原來的文件夾，從列表打開原來那個文件，回到原狀
    await page.evaluate(() => localStorage.removeItem('test-dir'));
    await page.evaluate(() => BC.app.changeWorkDir());
    await waitSaved(/不在存檔文件夾裡/);
    await page.click('#btn-projects');
    await page.click('dialog .item:has-text("scenario・紅色・初翻") button:has-text("打開")');
    await page.waitForFunction(() => !/不在存檔文件夾裡/.test(document.getElementById('saved').textContent) && /已保存/.test(document.getElementById('saved').textContent), null, { timeout: 20000 }).catch(async (e) => { console.log('DEBUG saved=', await page.textContent('#saved'), 'toasts=', await page.$$eval('.toast', (t) => t.map((x) => x.textContent)), 'dialogs=', await page.$$eval('dialog .dlg-head', (t) => t.map((x) => x.textContent))); throw e; });
    assert.equal(await page.locator('dialog .dlg-head:has-text("備份不同")').count(), 0);
  }

  // ---------- 工具函數：導入一份表格、導出並讀回 ----------
  const S = (fn, arg) => page.evaluate(fn, arg);
  // table：稿件名裡的表格名。文件名帶著本工具導出時加的後綴時，表格名和文件名不同，要另外給
  const importFile = async (file, stageName, ghost, table) => {
    const [chooser] = await Promise.all([page.waitForEvent('filechooser'), (async () => { await page.click('#btn-projects'); await page.click('dialog button:has-text("導入新的 Excel")'); })()]);
    await chooser.setFiles(file);
    await page.waitForSelector('dialog .chips .chip-btn');
    await page.click('dialog .chip-btn:has-text("紅色")');
    await page.click('dialog .chip-btn:text-is("' + stageName + '")');
    assert.equal(await page.locator('dialog .chip-btn:text-is("顯示原文")').count(), 0, '導入時不問要不要顯示原文');
    await page.click('dialog .dlg-foot button.primary');
    await page.waitForFunction((n) => document.getElementById('proj-name').textContent === n, (table || path.basename(file, '.xlsx')) + '・紅色・' + stageName, { timeout: 60000 });
    await waitSaved(/已保存/);
    if (ghost) {   // 「空白格顯示原文」只在翻譯界面開
      await page.click('#btn-ghost');
      await page.waitForFunction(() => BC.app.S.proj.ghost === true);
      await waitSaved(/已保存/);
    }
  };
  const exportTo = async (name) => {
    await waitSaved(/已保存/);
    acceptNext();
    const [d] = await Promise.all([page.waitForEvent('download', { timeout: 120000 }), page.click('#btn-export')]);
    await closeExport();
    exportTo.lastName = d.suggestedFilename();
    const file = path.join(outDir, name);
    await d.saveAs(file);
    return sheetOf(file);
  };
  const rowLoc = (n) => page.locator('#grid .row').nth(n);
  const typeIn = async (n, text) => { await rowLoc(n).locator('textarea').click(); await page.keyboard.insertText(text); };

  // ---------- 初翻 + 顯示原文：鎖定、灰色原文、備註、重複句 ----------
  await importFile(ghostFile, '初翻', true);
  // 版面：每一行的原文格和譯文格要在同一橫排，表格裡不能出現多餘的字
  const layout = async () => S(() => { const r = document.querySelector('#grid .row'); const a = r.querySelector('.c-ja').getBoundingClientRect(), b = r.querySelector('.c-zh').getBoundingClientRect(); return { sameLine: Math.abs(a.top - b.top) < 2, zhWidth: Math.round(b.width), junk: /null|undefined/.test(document.getElementById('grid-wrap').textContent) }; });
  log('版面（初翻）', JSON.stringify(await layout()));
  assert.equal((await layout()).sameLine && !(await layout()).junk && (await layout()).zhWidth > 300, true, '初翻的版面不對');
  const ghostCsv = 'ghost・紅色・初翻_譯文.csv';
  const snap = () => S(() => { const R = BC.app.S.rows; return { locked: R.filter((r) => r.lock).length, done: R.filter((r) => r.zh !== '').length, total: R.length }; });
  log('顯示原文稿件', JSON.stringify(await snap()), await page.textContent('.toast:not(.error) >> nth=-1'));
  assert.deepEqual(await snap(), { locked: 2, done: 2, total: 200 });
  // 鎖定的行不能輸入、不能套用；解鎖後才能改
  assert.equal(await rowLoc(0).locator('textarea').evaluate((t) => t.readOnly), true);
  await rowLoc(0).locator('textarea').click();
  await page.keyboard.type('x');
  assert.equal(await S(() => BC.app.S.rows[0].zh), '已有0');
  assert.equal(await S(() => BC.grid.setZh(BC.app.S.rows[0], '程式硬改')), false, '鎖定的行不能被程序改寫');
  await page.waitForSelector('.toast.error:has-text("已鎖定")');
  await rowLoc(0).locator('[data-act=lock]').click();
  await typeIn(0, '改');
  assert.equal(await S(() => BC.app.S.rows[0].lock), false);
  assert.ok((await S(() => BC.app.S.rows[0].zh)).includes('改'));
  // 灰色原文：顯示的是原文，但內容是空的
  const ja2 = await S(() => BC.app.S.rows[2].ja);
  assert.equal((await rowLoc(2).locator('.bd').textContent()).replace('\u200b', ''), ja2);
  assert.equal(await rowLoc(2).locator('.c-zh').evaluate((e) => e.classList.contains('ghost')), true);
  assert.equal(await rowLoc(2).locator('textarea').inputValue(), '');
  // 點進去：原文進入輸入框可供修改，但還不算譯文；不改就離開，恢復成空的
  await rowLoc(2).locator('textarea').click();
  assert.equal(await rowLoc(2).locator('textarea').inputValue(), ja2);
  assert.equal(await S(() => BC.app.S.rows[2].zh), '');
  await page.keyboard.press('Tab');
  assert.equal(await S(() => BC.app.S.rows[2].zh), '', 'Tab 走過去不能把原文變成譯文');
  assert.equal(await rowLoc(2).locator('textarea').inputValue(), '');
  // 第 4 行（Tab 過來的）：Ctrl+Enter 確認，原文才成為譯文
  assert.equal(await S(() => BC.app.S.rows[3].zh), '');
  await page.keyboard.press('Control+Enter');
  assert.equal(await S(() => BC.app.S.rows[3].zh), await S(() => BC.app.S.rows[3].ja), '確認後才算譯文');
  // 一路 Tab 走 20 行，不能多出任何譯文
  for (let k = 0; k < 20; k++) await page.keyboard.press('Tab');
  assert.deepEqual(await snap(), { locked: 1, done: 3, total: 200 });
  // 用快捷鍵一路往下走：當前行不會貼在表格最底下。兩個比例都從同一側量：下邊緣進了離底四分之一，就滾到下邊緣離底約三分之一；
  // 每次只挪一小段，不能一下跳大半屏。往上走時對稱（上邊緣、離頂）
  {
    const where = () => S(() => { const g = document.getElementById('grid'), b = g.getBoundingClientRect(), r = BC.app.S.active.el.getBoundingClientRect(); return { top: (r.top - b.top) / b.height, bottom: (r.bottom - b.top) / b.height, scroll: g.scrollTop, max: g.scrollHeight - g.clientHeight, height: b.height, i: BC.app.S.active.i }; });
    let scrolled = 0, last = (await where()).scroll;
    for (let k = 0; k < 30; k++) {
      await page.keyboard.press('Tab');
      const w = await where();
      assert.ok(w.bottom <= 0.75 + 0.01 || w.scroll >= w.max - 1, '往下走到第 ' + w.i + ' 行時它貼在底部：' + JSON.stringify(w));
      if (w.scroll !== last) {
        scrolled++;
        assert.ok(Math.abs(w.bottom - 2 / 3) < 0.02 || w.scroll >= w.max - 1, '自動滾動後當前行的下邊緣應在離底約三分之一處：' + JSON.stringify(w));
        assert.ok(w.scroll - last < w.height * 0.2, '一次只挪一小段，不能跳大半屏：挪了 ' + (w.scroll - last) + '，表格高 ' + w.height);
      }
      last = w.scroll;
    }
    assert.ok(scrolled >= 5, '往下走 30 行應該一小段一小段地滾很多次，實際 ' + scrolled);
    let up = 0; last = (await where()).scroll;
    for (let k = 0; k < 30; k++) {
      await page.keyboard.press('Shift+Tab');
      const w = await where();
      assert.ok(w.top >= 0.25 - 0.01 || w.scroll <= 1, '往上走到第 ' + w.i + ' 行時它貼在頂部：' + JSON.stringify(w));
      if (w.scroll !== last) {
        up++;
        assert.ok(Math.abs(w.top - 1 / 3) < 0.02 || w.scroll <= 1, '往上自動滾動後當前行的上邊緣應在離頂約三分之一處：' + JSON.stringify(w));
        assert.ok(last - w.scroll < w.height * 0.2, '往上也只挪一小段：挪了 ' + (last - w.scroll));
      }
      last = w.scroll;
    }
    assert.ok(up >= 5, '往上走 30 行也應該滾很多次，實際 ' + up);
    // 用鼠標點靠近底部的行：不滾
    const before = (await where()).scroll;
    const lowIdx = await S(() => { const g = document.getElementById('grid').getBoundingClientRect(); const R = BC.app.S.rows.filter((r) => r.rendered && !r.el.hidden && !r.lock); const hit = R.filter((r) => { const b = r.el.getBoundingClientRect(); return b.top > g.top + g.height * 0.8 && b.bottom < g.bottom - 4; })[0]; return hit ? hit.i : -1; });
    if (lowIdx >= 0) { await rowLoc(lowIdx).locator('textarea').click(); assert.equal((await where()).scroll, before, '用鼠標點靠近底部的行，表格不應該自己滾'); await page.keyboard.press('Escape'); }
    assert.deepEqual(await snap(), { locked: 1, done: 3, total: 200 }, '來回走動不能多出譯文');
  }
  // 灰色原文上打了字、離開這一格（這時已經存成譯文）、再回來把那個字刪掉：內容和原文一模一樣，
  // 這是一句存過的譯文被改成和原文相同（只有標點的台詞常常如此），要照樣存下，不能丟成空格
  {
    const gj = await S(() => BC.app.S.rows.findIndex((r, i) => i > 40 && r.zh === '' && !r.lock && !/\n/.test(r.ja)));
    await S((i) => BC.grid.focusRow(BC.app.S.rows[i], true), gj);
    await page.keyboard.press('Control+End');
    await page.keyboard.insertText('字');
    assert.equal(await S((i) => BC.app.S.rows[i].zh === BC.app.S.rows[i].ja + '字', gj), true);
    await page.keyboard.press('Tab');
    await S((i) => BC.grid.focusRow(BC.app.S.rows[i], true), gj);
    await page.keyboard.press('Control+End');
    await page.keyboard.press('Backspace');
    assert.equal(await S((i) => BC.app.S.rows[i].zh === BC.app.S.rows[i].ja, gj), true, '存過的譯文改成和原文一樣，要照樣存下');
    await page.keyboard.press('Tab');
    assert.equal(await S((i) => BC.app.S.rows[i].zh === BC.app.S.rows[i].ja, gj), true, '離開後也還在');
    await S((i) => { BC.grid.setZh(BC.app.S.rows[i], ''); }, gj);   // 清回空格，後面的行數統計不受影響
    await page.keyboard.press('Tab');
    assert.equal(await S((i) => BC.app.S.rows[i].zh, gj), '');
    // 同一趟進入裡，打了字又刪掉、內容回到和原文一樣：1.1 起算譯文——手動改過就算（漢字和原文一樣的詞要求刪掉重打，重打出來自然和原文一樣）。
    // 1.0 是「仍然算空格」；撤銷回原文的仍然不算，另有測試
    {
      const g2 = await S(() => BC.app.S.rows.findIndex((r, i) => i > 45 && r.zh === '' && !r.lock && !/\n/.test(r.ja)));
      await S((i) => BC.grid.focusRow(BC.app.S.rows[i], true), g2);
      await page.keyboard.press('Control+End');
      await page.keyboard.insertText('字');
      await page.keyboard.press('Backspace');
      assert.equal(await S((i) => BC.app.S.rows[i].zh === BC.app.S.rows[i].ja, g2), true, '同一趟裡打了字又刪掉：手動改過，算譯文');
      // 把內容刪光後，在同一格裡再點一下（左鍵、右鍵）：不能把原文悄悄放回輸入框
      await page.keyboard.press('Control+A');
      await page.keyboard.press('Delete');
      const cellTa = page.locator('#grid .row').nth(g2).locator('textarea');
      await cellTa.click();
      assert.equal(await cellTa.inputValue(), '', '刪光後在同一格再點一下，輸入框裡不能出現原文');
      await cellTa.dispatchEvent('mousedown', { button: 2 });
      assert.equal(await cellTa.inputValue(), '', '右鍵點同一格也一樣');
      await page.keyboard.insertText('譯');
      assert.equal(await S((i) => BC.app.S.rows[i].zh, g2), '譯', '刪光再點一下之後打的字，不能和整句原文混在一起');
      await page.keyboard.press('Control+A');
      await page.keyboard.press('Delete');
      // 譯文格不接受拖放：拖進來、鬆手都被擋下
      const drag = await cellTa.evaluate((ta) => ['dragstart', 'dragover', 'drop'].map((type) => !ta.dispatchEvent(new DragEvent(type, { bubbles: true, cancelable: true, dataTransfer: new DataTransfer() }))));
      assert.deepEqual(drag, [true, true, true], '譯文格的拖放都要被擋下');
      await page.keyboard.press('Tab');
      assert.equal(await S((i) => BC.app.S.rows[i].zh, g2), '');
      // 這一格沒有可撤銷的內容時按 Ctrl+Z：不能去改別的格子
      const g3 = await S(() => BC.app.S.rows.findIndex((r, i) => i > 50 && r.zh === '' && !r.lock && !/\n/.test(r.ja)));
      await S((i) => BC.grid.focusRow(BC.app.S.rows[i], true), g3);
      await page.keyboard.press('Control+A');
      await page.keyboard.insertText('甲乙丙');
      const far = await S((i) => BC.app.S.rows.findIndex((r, k) => k > i + 3 && r.zh === '' && !r.lock), g3);
      await S((i) => BC.grid.focusRow(BC.app.S.rows[i], true), far);
      for (let k = 0; k < 4; k++) await page.keyboard.press('Control+Z');
      assert.equal(await S((i) => BC.app.S.rows[i].zh, g3), '甲乙丙', '在別的格子按 Ctrl+Z，不能撤銷到這一格');
      assert.equal(await S((i) => document.activeElement === BC.app.S.rows[i].ta, far), true, '焦點也不能被帶走');
      await S((i) => { BC.grid.setZh(BC.app.S.rows[i], ''); }, g3);
      await page.keyboard.press('Tab');      // 灰色原文的空格：打字、清空、離開、再回來按 Ctrl+Z。瀏覽器記著的是更早的撤銷步驟，
      // 套到剛放進去的原文上會拼出「原文＋舊譯文」；只能撤銷這一趟進入之後的修改
      for (const typed of ['譯文', 'x']) {
        const g4 = await S(() => BC.app.S.rows.findIndex((r, i) => i > 70 && r.zh === '' && !r.lock && !/\n/.test(r.ja)));
        await S((i) => BC.grid.focusRow(BC.app.S.rows[i], true), g4);
        await page.keyboard.press('Control+A');
        await page.keyboard.type(typed);
        await page.keyboard.press('Control+A');
        await page.keyboard.press('Delete');
        await page.keyboard.press('Tab');
        await page.keyboard.press('Shift+Tab');
        assert.equal(await S((i) => document.activeElement === BC.app.S.rows[i].ta, g4), true);
        for (let k = 0; k < 3; k++) await page.keyboard.press('Control+Z');
        assert.equal(await S((i) => BC.app.S.rows[i].zh, g4), '', '回到空格後按 Ctrl+Z，不能把更早的撤銷步驟套到原文上（打的是「' + typed + '」）');
        // 這一趟裡自己打的字照樣能撤銷、能重做
        await page.keyboard.press('Control+End');
        await page.keyboard.type('甲');
        assert.equal(await S((i) => BC.app.S.rows[i].zh === BC.app.S.rows[i].ja + '甲', g4), true);
        await page.keyboard.press('Control+Z');
        assert.equal(await S((i) => BC.app.S.rows[i].zh, g4), '', '這一趟打的字可以撤銷，撤回原文仍然算空格');
        await page.keyboard.press('Control+Y');
        assert.equal(await S((i) => BC.app.S.rows[i].zh === BC.app.S.rows[i].ja + '甲', g4), true, '剛撤銷的可以重做');
        await page.keyboard.press('Control+Z');
        // 切到別的窗口再回來不算離開這一格：之後撤回原文仍然算空格
        await page.keyboard.type('乙');
        await S((i) => { const ta = BC.app.S.rows[i].ta; ta.dispatchEvent(new FocusEvent('focusout', { bubbles: true })); ta.dispatchEvent(new FocusEvent('focusin', { bubbles: true })); }, g4);
        await page.keyboard.press('Control+Z');
        assert.equal(await S((i) => BC.app.S.rows[i].zh, g4), '', '切出窗口再回來後撤回原文，不能被當成譯文');
        await page.keyboard.press('Tab');
        assert.equal(await S((i) => BC.app.S.rows[i].zh, g4), '');
      }
    }
    // 沒有焦點的灰色格，從右側點術語：只放進術語，不能連整句原文一起存進去
    const gk = await S(() => BC.app.S.rows.findIndex((r, i) => i > 60 && r.zh === '' && !r.lock));
    await page.locator('#grid .row').nth(2).locator('.c-ja').click();
    assert.equal(await S((i) => { BC.grid.insertAtCaret(BC.app.S.rows[i], '術語甲'); return BC.app.S.rows[i].zh; }, gk), '術語甲');
    await S((i) => BC.grid.setZh(BC.app.S.rows[i], ''), gk);
    assert.equal(await S((i) => BC.app.S.rows[i].zh, gk), '');
  }
  // 自己登記術語：馬上生效（原文標出來、Ctrl+Shift+L 能選）、可以改和刪、存在存檔文件夾的術語文件裡（1.3 起）
  {
    const TF = '本地術語_demo.json';
    const fileTerms = () => S(async (n) => { const t = await BC.workdir.readText(n); return t == null ? null : BC.myterms.fromFile(t); }, TF);
    const inBrowser = () => S(async () => (await BC.store.get('kv', 'myTerms:p:demo')) || null);
    const aliveHas = (ja) => S((j) => BC.myterms.alive(BC.app.S.mine).some((t) => t.ja === j), ja);
    const mt = await S(() => { const R = BC.app.S.rows; const i = R.findIndex((r, k) => k > 100 && r.zh === '' && !r.lock && r.ja.length > 6 && BC.checker.checkJa(r.ja, '', BC.app.S.C, BC.app.S.T).terms.length === 0); return [i, R[i].ja.replace(/[「」（）\s]/g, '').slice(0, 3)]; });
    await S((i) => BC.grid.focusRow(BC.app.S.rows[i], true), mt[0]);
    assert.equal(await page.locator('#panel h4:has-text("術語") button:has-text("新增本地術語")').count(), 1, '按鈕要在「術語」小標題旁');
    await page.click('#panel button:has-text("新增本地術語")');
    assert.match(await page.textContent('dialog[open]'), /保存後立即生效，會發給負責人。收進術語表後自動移除。/);
    await page.fill('#mt-ja', mt[1]);
    await page.fill('#mt-zh', '自訂譯名');
    await page.click('dialog .dlg-foot button.primary');
    await page.waitForSelector('.toast:has-text("已新增本地術語")');
    assert.deepEqual(await S((i) => BC.app.S.rows[i].jr.terms.map((t) => [t.zh.join('/'), t.note]), mt[0]), [['自訂譯名', '']]);
    assert.equal(await page.locator('#panel .term .mine-mark').count(), 1, '本地術語的翻譯旁要有小三角標記');
    await page.screenshot({ path: path.join(outDir, 'myterm.png') });
    assert.deepEqual([(await fileTerms()).map((t) => t.zh), await inBrowser()], [['自訂譯名'], null], '登記要寫進術語文件，瀏覽器裡不留');
    await page.reload();
    await page.waitForSelector('#grid .row .c-zh textarea');
    assert.equal(await S(() => BC.myterms.alive(BC.app.S.mine).length), 1, '重開後登記還在');
    await page.click('#btn-dicts');
    await page.click('dialog button:has-text("查看和修改")');
    await page.fill('#mt-list input', '改過的譯名');
    await page.locator('#mt-list input').blur();
    await page.waitForFunction(() => BC.myterms.alive(BC.app.S.mine)[0].zh === '改過的譯名');
    page.once('dialog', (d) => d.accept().catch(() => {}));
    await page.click('#mt-list button:has-text("刪除")');
    await page.waitForFunction(() => BC.myterms.alive(BC.app.S.mine).length === 0);
    await page.click('dialog .dlg-head .x');
    assert.equal(await S((i) => BC.app.S.rows[i].jr.terms.length, mt[0]), 0, '刪掉後不再提示');
    // 提交給雲後台：登記、改、刪都送到了，最後那邊也是空的
    const settle = () => page.waitForFunction(() => BC.myterms.unsent(BC.app.S.mine).length === 0, null, { timeout: 10000 });
    await settle();
    assert.equal(served.mine.size, 0, '登記又刪掉之後，雲後台不應該留著：' + [...served.mine.keys()]);
    // 回覆沒送到（對方其實收下了）之後馬上刪除：要告訴雲後台刪掉，不能留下孤兒
    served.dropReply = true;
    await S(() => BC.app.mineAdd('孤兒詞', '譯名', null));
    // 等模擬的雲後台收到（在測試這一側輪詢；頁面裡那個「送過、未確認」的狀態很短，直接等它偶爾會錯過）
    for (let k = 0; k < 100 && served.mine.size !== 1; k++) await page.waitForTimeout(50);
    assert.equal(served.mine.size, 1);
    await page.waitForFunction(() => BC.app.S.mine.some((t) => t.ja === '孤兒詞' && t.everSent));
    await S(() => BC.app.mineRemove(BC.app.S.mine.find((t) => t.ja === '孤兒詞').id));
    await settle();
    assert.deepEqual([served.mine.size, await S(() => BC.myterms.alive(BC.app.S.mine).length)], [0, 0], '回覆丟失後刪除，兩邊都要乾淨');
    assert.ok(await S(() => BC.app.S.mine.every((t) => t.del && t.sent)), '刪掉的只留「已刪」的記號，而且都已經告訴雲後台');
    // 離線期間攢了很多條：分批送，每批不超過 50 條，全部送到
    served.down = true;
    for (let k = 0; k < 120; k++) await S((n) => BC.app.mineAdd('批量詞' + n, '譯' + n, null), k);
    served.down = false; served.posts.length = 0;
    await S(() => BC.app.updateNow());
    await settle();
    assert.ok(served.mine.size === 120 && served.posts.every((n) => n <= 50), '分批提交不對：' + served.mine.size + ' / ' + served.posts);
    // 同一個項目在另一個標籤頁登記：兩邊各登記一條，都要留著，不能互相蓋掉
    const other = await ctx.newPage();
    await other.goto(page_url);
    await other.waitForFunction(() => globalThis.BC && BC.store);
    await other.evaluate(async () => {
      const store = BC.store, name = 'myTerms:p:demo';
      await navigator.locks.request('babacat-mine-' + name, async () => { const cur = (await store.get('kv', name)) || []; await store.put('kv', BC.myterms.add(cur, { ja: '別的標籤頁', zh: '登記的' }), name); });
    });
    await other.close();
    await S(() => BC.app.mineAdd('這個標籤頁', '登記的', null));
    assert.deepEqual(await S(() => ['別的標籤頁', '這個標籤頁'].map((ja) => BC.app.S.mine.some((t) => t.ja === ja))), [true, true], '兩個標籤頁的登記互相蓋掉了');
    // 統一術語表裡本來就有的詞和譯名：下次更新時自動去掉（術語表本身沒有變也要去掉）
    await S((t) => BC.app.mineAdd(t.ja, t.zh, null), KNOWN);
    await settle();
    await S(() => BC.app.updateNow());
    await page.waitForFunction((ja) => !BC.app.S.mine.some((t) => t.ja === ja), KNOWN.ja);
    assert.equal(await inBrowser(), null, '別的標籤頁留在瀏覽器裡的那條，併進術語文件之後要清掉');
    assert.ok((await fileTerms()).some((t) => t.ja === '別的標籤頁' && !t.del));
    // ---- 換電腦：清單跟著術語文件走 ----
    // 1.2 留在瀏覽器裡的清單（沒有 everSent 這一欄）：打開稿件時併進術語文件，寫成功後瀏覽器裡清掉
    await settle();
    const OLD = [{ id: 'old1', ja: '舊版詞', zh: '舊版譯名', by: '紅色', t: 1000, row: 0, src: '', sent: true }];
    await S((old) => BC.store.put('kv', old, 'myTerms:p:demo'), OLD);
    await page.reload();
    await page.waitForSelector('#grid .row .c-zh textarea');
    await page.waitForFunction(() => BC.myterms.alive(BC.app.S.mine).some((t) => t.ja === '舊版詞'));
    assert.deepEqual([(await fileTerms()).some((t) => t.id === 'old1' && t.sent && !t.del), await inBrowser()], [true, null], '舊清單要併進文件並從瀏覽器裡清掉');
    assert.ok(await aliveHas('這個標籤頁'), '文件裡原有的不能被舊清單蓋掉');
    // 另一台電腦改了術語文件（新增一條、刪掉一條）：下次更新詞庫時讀進來
    await S(async (n) => {
      const M = BC.myterms, list = M.fromFile(await BC.workdir.readText(n));
      const next = M.remove(list, 'old1').concat({ id: 'pc2', ja: '另一台電腦', zh: '登記的', by: '紅色', t: Date.now(), row: 0, src: '', sent: true, everSent: true });
      await BC.workdir.writeText(n, M.toFile(next, 'demo'));
    }, TF);
    await S(() => BC.app.updateNow());
    await page.waitForFunction(() => { const a = BC.myterms.alive(BC.app.S.mine).map((t) => t.ja); return a.includes('另一台電腦') && !a.includes('舊版詞'); });
    await settle();
    // 已經刪掉的詞，一台還沒更新的電腦帶著刪之前的舊內容回來：不能復活
    await S((old) => BC.store.put('kv', old, 'myTerms:p:demo'), OLD);
    await S(() => BC.app.updateNow());
    await page.waitForFunction(async () => !(await BC.store.get('kv', 'myTerms:p:demo')));
    assert.deepEqual([await aliveHas('舊版詞'), (await fileTerms()).filter((t) => t.id === 'old1').map((t) => !!t.del)], [false, [true]], '刪掉的詞被舊內容帶回來了');
    // 術語文件寫不進去（例如被別的程序佔用）：改動先留在瀏覽器裡並提示，之後能寫時補進文件
    await S(() => { const W = BC.workdir; W.realWriteText = W.writeText; W.writeText = async () => { throw new DOMException('模擬佔用', 'NoModificationAllowedError'); }; });
    await S(() => BC.app.mineAdd('寫不進去', '先留著', null));
    await page.waitForSelector('.toast:has-text("本地術語沒能寫進存檔文件夾，先留在這台電腦裡。")');
    assert.deepEqual([(await inBrowser()).some((t) => t.ja === '寫不進去'), (await fileTerms()).some((t) => t.ja === '寫不進去'), await aliveHas('寫不進去'), await aliveHas('另一台電腦')], [true, false, true, true]);
    await S(() => { const W = BC.workdir; W.writeText = W.realWriteText; delete W.realWriteText; });
    await S(() => BC.app.updateNow());
    await page.waitForFunction(async () => !(await BC.store.get('kv', 'myTerms:p:demo')));
    assert.ok((await fileTerms()).some((t) => t.ja === '寫不進去' && !t.del), '能寫之後要補進文件');
    // 術語文件一時讀不了（被佔用、網盤只留了空殼）：清單不能縮水，這時改和刪也要算數，之後補進文件
    await S(() => { const W = BC.workdir; W.realReadText = W.readText; W.readText = async () => { throw new DOMException('模擬讀不了', 'NotReadableError'); }; });
    await S(() => BC.app.updateNow());
    await page.waitForSelector('.toast:has-text("讀不到本地術語文件，目前的清單可能不完整。")');
    assert.deepEqual([await aliveHas('寫不進去'), await aliveHas('另一台電腦'), await aliveHas('這個標籤頁')], [true, true, true], '讀不了文件時清單縮水了');
    await S(async () => { const M = BC.myterms, find = (ja) => M.alive(BC.app.S.mine).find((t) => t.ja === ja); await BC.app.mineUpdate(find('寫不進去').id, '讀不了時改的'); await BC.app.mineRemove(find('另一台電腦').id); });
    assert.deepEqual([await S(() => BC.myterms.alive(BC.app.S.mine).find((t) => t.ja === '寫不進去').zh), await aliveHas('另一台電腦')], ['讀不了時改的', false]);
    await S(() => { const W = BC.workdir; W.readText = W.realReadText; delete W.realReadText; });
    await S(() => BC.app.updateNow());
    await page.waitForFunction(async () => !(await BC.store.get('kv', 'myTerms:p:demo')));
    assert.deepEqual(((l) => [l.find((t) => t.ja === '寫不進去' && !t.del).zh, l.filter((t) => t.ja === '另一台電腦').map((t) => !!t.del), l.some((t) => t.ja === '這個標籤頁' && !t.del)])(await fileTerms()), ['讀不了時改的', [true], true], '讀不了時做的改動要補進文件，文件裡原有的不能丟');
    await settle();
    // 兩台電腦在同步完成前都寫過：網盤把另一份改名留下（名字後面多出電腦名）。要併進來並刪掉副本；別的項目的文件不能動
    await S(async () => {
      const M = BC.myterms, W = BC.workdir, mine = M.alive(BC.app.S.mine).find((t) => t.ja === '寫不進去');
      await W.writeText('本地術語_demo-PC2.json', M.toFile([
        { id: 'cf1', ja: '衝突副本裡的', zh: '另一邊登記的', by: '紅色', t: Date.now(), row: 0, src: '', sent: true, everSent: true },
        Object.assign({}, mine, { del: true, t: Date.now() + 5, sent: false }),   // 另一邊刪了、還沒來得及告訴雲後台
      ], 'demo'));
      await W.writeText('本地術語_demo2.json', M.toFile([{ id: 'x1', ja: '別的項目', zh: '不相干', by: '', t: 1, row: 0, src: '', sent: true, everSent: true }], 'demo2'));
    });
    await S(() => BC.app.updateNow());
    await page.waitForFunction(() => BC.myterms.alive(BC.app.S.mine).some((t) => t.ja === '衝突副本裡的'));
    assert.deepEqual([await aliveHas('寫不進去'), await aliveHas('別的項目'), await S(() => BC.workdir.readText('本地術語_demo-PC2.json')), await S(async () => BC.myterms.readFile(await BC.workdir.readText('本地術語_demo2.json')).items.length)],
      [false, false, null, 1], '衝突副本要併入並刪掉；另一個項目的文件不能併、不能刪');
    assert.deepEqual(await S(() => ['衝突副本裡的', '寫不進去'].map((ja) => BC.app.S.T.terms.some((t) => t.ja === ja))), [true, false], '清單變了，原文裡的術語標示要跟著變');
    assert.ok((await fileTerms()).some((t) => t.id === 'cf1' && !t.del));
    await S(() => BC.workdir.removeFile('本地術語_demo2.json'));
    await settle();
    // 使用者自己複製的備份（原名後面有空格）不是衝突副本：不併入、不刪
    await S(async () => { const M = BC.myterms; await BC.workdir.writeText('本地術語_demo - 複製.json', M.toFile([{ id: 'bk1', ja: '自己的備份', zh: '不要動', by: '', t: Date.now(), row: 0, src: '', sent: true, everSent: true }], 'demo')); });
    await S(() => BC.app.updateNow());
    assert.deepEqual([await aliveHas('自己的備份'), await S(async () => (await BC.workdir.readText('本地術語_demo - 複製.json')) != null)], [false, true], '使用者自己的備份不能被併入或刪掉');
    await S(() => BC.workdir.removeFile('本地術語_demo - 複製.json'));
    // 術語文件成了空殼（網盤正在替換、或上次沒寫成）：不能當成沒有術語把空清單寫回去，清單也不能縮水
    const before = await S((n) => BC.workdir.readText(n), TF);
    await S((n) => BC.workdir.writeText(n, ''), TF);
    await S(() => BC.app.updateNow());
    assert.deepEqual([await S((n) => BC.workdir.readText(n), TF), await aliveHas('衝突副本裡的'), await aliveHas('這個標籤頁')], ['', true, true], '空殼文件被重寫了，或者清單縮水了');
    await S(([n, t]) => BC.workdir.writeText(n, t), [TF, before]);
    // 讀完到寫回之間，文件被網盤換成了別的電腦的新版本：要照新的重新合併再寫，不能拿舊的蓋掉對方的改動
    await settle();
    await S(async (n) => {
      const W = BC.workdir, M = BC.myterms, real = W.readText;
      let hit = false;
      W.readText = async (name) => {
        const t = await real(name);
        if (name === n && !hit) { hit = true; await W.writeText(n, M.toFile(M.fromFile(t).concat([{ id: 'race1', ja: '夾在中間', zh: '別的電腦', by: '', t: Date.now(), row: 0, src: '', sent: true, everSent: true }]), 'demo')); }
        return t;
      };
      try { await BC.app.mineAdd('讀寫之間', '這台電腦', null); } finally { W.readText = real; }
    }, TF);
    await settle();
    assert.deepEqual([await aliveHas('夾在中間'), await aliveHas('讀寫之間'), (await fileTerms()).filter((t) => !t.del && (t.ja === '夾在中間' || t.ja === '讀寫之間')).length], [true, true, 2], '讀寫之間文件被換掉，對方的改動被蓋掉了');
    // 文件同步到一半（內容壞的），手上又有還沒提交的條目：更新詞庫時會去記提交狀態，這不是使用者的改動，不能因此重寫文件
    served.down = true;
    await S(() => BC.app.mineAdd('還沒提交的', '離線登記', null));
    // 登記之後工具會馬上在後台試著提交，並先把「送過」記進文件；等這一筆寫完再去換文件，不然換進去的壞文件會被這筆在途的寫入蓋掉（讀和寫之間文件被換是已知的缺口，不是這裡要驗的）
    await page.waitForFunction(() => BC.app.S.mine.some((t) => t.ja === '還沒提交的' && t.everSent), null, { timeout: 10000 });
    await S((n) => BC.workdir.writeText(n, '{"items": [半截'), TF);
    served.down = false;
    await S(() => BC.app.updateNow());
    await settle();
    assert.deepEqual([await S((n) => BC.workdir.readText(n), TF), await S(() => BC.workdir.readText('本地術語_demo_讀不出來.json')), await aliveHas('還沒提交的'), await aliveHas('衝突副本裡的')], ['{"items": [半截', null, true, true], '工具自己記提交狀態時把壞文件重寫了');
    await S(([n, t]) => BC.workdir.writeText(n, t), [TF, before]);   // 網盤同步完，文件好了
    await S(() => BC.app.updateNow());
    await page.waitForFunction(async () => !(await BC.store.get('kv', 'myTerms:p:demo')));
    assert.ok((await fileTerms()).some((t) => t.ja === '還沒提交的' && !t.del && t.sent), '文件好了之後，期間的改動和提交狀態要補進去');
    // 重開瀏覽器後存檔文件夾要先點「允許」：允許之前讀不到文件，允許之後要馬上讀進來（這裡用假的許可狀態模擬）
    await S(async () => {
      const W = BC.workdir; let asked = false;
      W.realReady = W.ready; W.realGrant = W.grant;
      W.ready = () => asked; W.grant = async () => { asked = true; return true; };
      BC.app.S.mine = [];
      await BC.app.ensureWorkDir();
      W.ready = W.realReady; W.grant = W.realGrant; delete W.realReady; delete W.realGrant;
    });
    assert.ok(await aliveHas('衝突副本裡的'), '允許使用存檔文件夾之後，術語文件裡的要讀進來');
    // 收尾：全部刪掉
    await S(async () => { for (const t of BC.myterms.alive(BC.app.S.mine)) await BC.app.mineRemove(t.id); });
    await settle();
    assert.deepEqual([await S(() => BC.myterms.alive(BC.app.S.mine).length), [...served.mine.values()].filter((t) => t.ja !== KNOWN.ja).length], [0, 0]);
    // 術語文件的內容壞了：原樣另存一份再重新寫，不能當成沒有術語直接蓋掉，也不能卡住
    // 只是重新讀一遍時不動它（網盤沒同步完的文件過一會兒可能自己就好了），提示一次；真有改動要寫時才另存再重寫
    await S((n) => BC.workdir.writeText(n, '{"items": 壞掉了'), TF);
    await S(() => BC.app.updateNow());
    await page.waitForSelector('.toast:has-text("本地術語文件讀不出來，目前的清單可能不完整。請聯絡負責人。")');
    assert.deepEqual([await S((n) => BC.workdir.readText(n), TF), await S(() => BC.workdir.readText('本地術語_demo_讀不出來.json'))], ['{"items": 壞掉了', null], '沒有改動時不能重寫壞文件');
    await S(() => BC.app.mineAdd('壞文件之後', '照常登記', null));
    await page.waitForSelector('.toast:has-text("本地術語文件讀不出來，已另存為「本地術語_demo_讀不出來.json」。")');
    // 登記之後工具還會再寫一次術語文件（記下已經送到雲後台）；等它寫完再讀，不然正好讀到文件被換掉的那一刻會報找不到
    await page.waitForFunction(() => BC.app.S.mine.some((t) => t.ja === '壞文件之後' && t.everSent));
    assert.deepEqual([(await fileTerms()).filter((t) => !t.del).map((t) => t.ja), await S(() => BC.workdir.readText('本地術語_demo_讀不出來.json'))], [['壞文件之後'], '{"items": 壞掉了']);
    // 更新的版本寫的文件：一律不碰，改動留在瀏覽器裡
    const NEWER = JSON.stringify({ format: 2, project: 'demo', items: [], extra: '以後的版本才有的內容' });
    await settle();   // 等上一條提交完：它還在寫術語文件時就換文件，換上去的會被它蓋掉
    await S(([n, t]) => BC.workdir.writeText(n, t), [TF, NEWER]);
    await S(() => BC.app.mineAdd('新版文件之後', '留在瀏覽器', null));
    await page.waitForSelector('.toast:has-text("本地術語文件是新版工具寫的，請先更新工具。")');
    assert.deepEqual([await S((n) => BC.workdir.readText(n), TF), (await inBrowser()).some((t) => t.ja === '新版文件之後'), await aliveHas('新版文件之後'), await aliveHas('壞文件之後')], [NEWER, true, true, true]);
    await S((n) => BC.workdir.removeFile(n), TF);   // 拿走之後恢復正常：這次打開以來的清單會重新寫出來
    await S(() => BC.app.updateNow());
    await page.waitForFunction(async () => !(await BC.store.get('kv', 'myTerms:p:demo')));
    assert.deepEqual((await fileTerms()).filter((t) => !t.del).map((t) => t.ja).sort(), ['壞文件之後', '新版文件之後'].sort());
    await S(async () => { for (const t of BC.myterms.alive(BC.app.S.mine)) await BC.app.mineRemove(t.id); });
    await settle();
    assert.equal([...served.mine.values()].filter((t) => t.ja !== KNOWN.ja).length, 0);
    log('本地術語文件', '寫進術語文件、舊清單併入、另一台電腦的改動、刪掉的不復活、寫不進去或讀不了時不丟、衝突副本併入、允許後讀入、壞文件和新版文件不亂蓋');
  }
  // 上面重開過頁面，工具會跳回上次所在的行；行是捲到附近才畫出來的，後面要用開頭幾行，先捲回去畫好
  await rowLoc(0).scrollIntoViewIfNeeded();
  await page.waitForSelector('#grid .row >> nth=8 >> textarea', { state: 'attached' });
  // 連打兩個半角空格換成一個全角空格，Ctrl+Z 變回兩個半角；單個半角空格不動
  {
    const gs = await S(() => BC.app.S.rows.findIndex((r, i) => i > 80 && r.zh === '' && !r.lock));
    await S((i) => BC.grid.setZh(BC.app.S.rows[i], '甲'), gs);
    await S((i) => BC.grid.focusRow(BC.app.S.rows[i], true), gs);
    await page.keyboard.press('Control+End');
    await page.keyboard.type(' ');
    assert.equal(await S((i) => BC.app.S.rows[i].zh, gs), '甲 ');
    await page.keyboard.type(' ');
    assert.equal(await S((i) => BC.app.S.rows[i].zh, gs), '甲\u3000', '兩個半角空格要換成一個全角空格');
    await page.keyboard.type('乙 丙');
    assert.equal(await S((i) => BC.app.S.rows[i].zh, gs), '甲\u3000乙 丙');
    // 打進來的中文引號換成直角引號（直接打的、經輸入法選定的都算），Ctrl+Z 變回原來的引號；英文引號和粘貼的不換
    {
      const zhOf = () => S((i) => BC.app.S.rows[i].zh, gs);
      const base = '甲\u3000乙 丙';
      await page.keyboard.insertText('\u201c');
      assert.equal(await zhOf(), base + '「', '前雙引號要換成「');
      await page.keyboard.press('Control+z');
      assert.equal(await zhOf(), base + '\u201c', '撤銷一次變回原來打的引號');
      await page.keyboard.press('Control+z');
      assert.equal(await zhOf(), base);
      await page.keyboard.insertText('\u201c');
      await page.keyboard.type('丁');
      await page.keyboard.insertText('\u201d');
      await page.keyboard.insertText('\u2018');
      await page.keyboard.insertText('\u2019');
      assert.equal(await zhOf(), base + '「丁」『』');
      await page.keyboard.type('"\'');
      assert.equal(await zhOf(), base + '「丁」『』"\'', '英文引號不換');
      // 經輸入法：組字中不動，選定的那一刻換；一次送進來的字裡夾著引號也換
      const ime2 = await page.context().newCDPSession(page);
      await ime2.send('Input.imeSetComposition', { text: '\u201c', selectionStart: 1, selectionEnd: 1 });
      assert.equal(await zhOf(), base + '「丁」『』"\'', '組字中不動');
      assert.ok((await S((i) => BC.app.S.rows[i].ta.value, gs)).endsWith('\u201c'), '組字中格子裡還是原來的引號');
      await ime2.send('Input.insertText', { text: '你\u201c好\u201d' });
      await page.waitForFunction((i) => BC.app.S.rows[i].zh.endsWith('你「好」'), gs);
      assert.equal(await zhOf(), base + '「丁」『』"\'你「好」');
      await ime2.detach();
      // 光標在中間時只換剛打的那個，前後已有的內容不動
      await S((i) => BC.grid.setZh(BC.app.S.rows[i], '\u201c舊的\u201d'), gs);
      await S((i) => { const ta = BC.app.S.rows[i].ta; ta.focus(); ta.setSelectionRange(2, 2); }, gs);
      await page.keyboard.insertText('\u2018');
      assert.equal(await zhOf(), '\u201c舊『的\u201d', '已有的中文引號不動');
      // 粘貼的不換
      await S(() => { const t = document.createElement('textarea'); t.id = 'clip-src'; t.value = '\u201c貼\u201d'; document.body.appendChild(t); t.focus(); t.select(); });
      await page.keyboard.press('Control+c');
      await S((i) => { document.getElementById('clip-src').remove(); const ta = BC.app.S.rows[i].ta; ta.focus(); ta.setSelectionRange(ta.value.length, ta.value.length); }, gs);
      await page.keyboard.press('Control+v');
      assert.equal(await zhOf(), '\u201c舊『的\u201d\u201c貼\u201d', '粘貼進來的引號不換');
      await S(([i, text]) => BC.grid.setZh(BC.app.S.rows[i], text), [gs, base]);
      await S((i) => BC.grid.focusRow(BC.app.S.rows[i], true), gs);
      await page.keyboard.press('Control+End');
    }
    // 使用說明裡的「對調：單引號鍵打「」」開關：打開後對調，關掉恢復；記在瀏覽器裡，重開窗口還是開著
    {
      const gq = await S(() => BC.app.S.rows.findIndex((r, i) => i > 90 && r.zh === '' && !r.lock));
      const zq = () => S((i) => BC.app.S.rows[i].zh, gq);
      const closeHelp = () => page.click('dialog[open] .dlg-head .x');
      const toggle = async () => { await page.click('#btn-help'); await page.click('#set-quote-swap'); const on = await page.getAttribute('#set-quote-swap', 'aria-checked'); await closeHelp(); return on; };
      assert.equal(await toggle(), 'true');
      const startQ = '引';   // 先放一個字：空格子進去會顯示灰色原文，打的字會接在原文後面
      await S(([i, text]) => BC.grid.setZh(BC.app.S.rows[i], text), [gq, startQ]);
      await S((i) => BC.grid.focusRow(BC.app.S.rows[i], true), gq);
      await page.keyboard.press('Control+End');
      for (const ch of ['\u2018', '\u2019', '\u201c', '\u201d']) await page.keyboard.insertText(ch);
      assert.equal(await zq(), startQ + '「」『』', '打開後：單引號換成「」，雙引號換成『』');
      await page.click('#btn-help');
      assert.equal(await page.getAttribute('#set-quote-swap', 'aria-checked'), 'true', '開關記得住');
      await page.click('#set-quote-swap');
      await closeHelp();
      assert.equal(await page.$$eval('#btn-settings', (e) => e.length), 0, '頂欄沒有設置按鈕');
      await S((i) => BC.grid.focusRow(BC.app.S.rows[i], true), gq);
      await page.keyboard.press('Control+End');
      for (const ch of ['\u2018', '\u2019', '\u201c', '\u201d']) await page.keyboard.insertText(ch);
      assert.equal(await zq(), startQ + '「」『』『』「」', '關掉後恢復常規對應');
      await S((i) => BC.grid.setZh(BC.app.S.rows[i], ''), gq);
      log('引號對調', '使用說明裡的開關：打開對調，關掉恢復，記在瀏覽器裡');
    }
    // 「顯示原文」開關：關掉後空格子不再顯示灰色原文，再開又顯示；譯文和已有內容不受影響
    const before2 = await snap();
    const ghostRow = rowLoc(7).locator('.c-zh');
    assert.equal(await ghostRow.evaluate((e) => e.classList.contains('ghost')), true);
    await page.click('#btn-ghost');
    assert.equal(await ghostRow.evaluate((e) => e.classList.contains('ghost')), false, '關掉後不應該再顯示灰色原文');
    assert.equal(await S(() => BC.app.S.proj.ghost), false);
    await page.click('#btn-ghost');
    assert.equal(await ghostRow.evaluate((e) => e.classList.contains('ghost')), true);
    assert.deepEqual(await snap(), before2, '切換顯示原文不能改動任何譯文');
    // 查找和替換：進度欄下面展開的一行。查找是跳到下一處、不藏行；只有譯文能替換；鎖定的格子不改；全部替換前留還原點
    const snaps0 = await S(async () => (await BC.store.snapshots(BC.app.S.proj.id)).length);
    await S((i) => { BC.grid.setZh(BC.app.S.rows[i + 3], '甲在這裡，甲也在這裡'); BC.grid.setZh(BC.app.S.rows[i + 6], '最後一個甲'); }, gs);
    assert.equal(await page.isVisible('#findbar'), false);
    await S((i) => BC.grid.focusRow(BC.app.S.rows[i], true), gs);   // 查找從目前所在的行往後找
    await page.keyboard.press('Control+f');
    assert.equal(await page.evaluate(() => document.activeElement.id), 'find-q', 'Ctrl+F 後光標要在查找框裡');
    await page.fill('#find-q', '甲');
    await page.waitForFunction(() => document.getElementById('find-count').textContent === '共 4 處');
    assert.equal(await page.textContent('#shown'), '', '查找不能把別的行藏起來');
    assert.equal(await page.locator('#grid .find').count() >= 1, true, '找到的字要標出來');
    await page.keyboard.press('Enter');
    const hop = async () => [await page.textContent('#find-count'), await S(() => BC.app.S.active.i), await page.evaluate(() => document.activeElement.id), await page.locator('#grid .find-cur').count()];
    assert.deepEqual(await hop(), ['第 1 處，共 4 處', gs, 'find-q', 1]);
    await page.keyboard.press('Enter');
    await page.keyboard.press('Enter');
    assert.deepEqual(await hop(), ['第 3 處，共 4 處', gs + 3, 'find-q', 1]);
    await page.keyboard.press('Shift+Enter');
    assert.deepEqual((await hop()).slice(0, 2), ['第 2 處，共 4 處', gs + 3]);
    await page.screenshot({ path: path.join(outDir, 'findbar.png') });
    // 替換這一處：只換目前停在的那一處，然後跳到下一處
    await page.fill('#find-to', '子');
    await page.click('#find-one');
    assert.equal(await S((i) => BC.app.S.rows[i + 3].zh, gs), '子在這裡，甲也在這裡');
    assert.deepEqual((await hop()).slice(0, 2), ['第 2 處，共 3 處', gs + 3]);
    // 鎖定的格子：查找照樣停在上面，替換這一處會跳過不改
    await S((i) => BC.grid.toggleLock(BC.app.S.rows[i + 3]), gs);
    await page.click('#find-one');
    await page.waitForSelector('.toast:has-text("已鎖定，這一處沒有改")');
    assert.equal(await S((i) => BC.app.S.rows[i + 3].zh, gs), '子在這裡，甲也在這裡');
    // 全部替換：鎖定的不改，其餘都改，並留還原點
    page.once('dialog', (d) => d.accept().catch(() => {}));
    await page.click('#find-all');
    await page.waitForSelector('.toast:has-text("已替換 2 處（2 個格子）；1 個鎖定的格子沒有改")');
    assert.deepEqual(await S((i) => [BC.app.S.rows[i].zh, BC.app.S.rows[i + 3].zh, BC.app.S.rows[i + 6].zh], gs), ['子\u3000乙 丙', '子在這裡，甲也在這裡', '最後一個子']);
    assert.equal(await rowLoc(gs).locator('textarea').inputValue(), '子\u3000乙 丙', '已經畫出來的格子要跟著變');
    assert.ok((await S(async () => (await BC.store.snapshots(BC.app.S.proj.id)).length)) > snaps0, '全部替換前要留還原點');
    await page.waitForFunction(() => document.getElementById('find-count').textContent === '共 1 處');
    // 有篩選時「全部替換」只換看得見的行：被篩選藏起來的行裡即使有這個字也不動
    await S(() => { BC.app.S.fzh = '最後一個'; BC.app.applyFilter(); });
    await page.fill('#find-q', '子');
    await page.waitForFunction(() => document.getElementById('find-count').textContent === '共 1 處');
    await page.fill('#find-to', '丑');
    page.once('dialog', (d) => d.accept().catch(() => {}));
    await page.click('#find-all');
    await page.waitForSelector('.toast:has-text("已替換 1 處（1 個格子）")');
    await S(() => { BC.app.S.fzh = ''; BC.app.applyFilter(); });
    assert.deepEqual(await S((i) => [BC.app.S.rows[i].zh, BC.app.S.rows[i + 6].zh], gs), ['子\u3000乙 丙', '最後一個丑'], '被篩選藏起來的行不能被替換');
    // 查找欄開著時在格子裡打字：計數跟著更新
    await page.fill('#find-q', '新打的字');
    await page.waitForFunction(() => document.getElementById('find-count').textContent === '沒有找到');
    await S((i) => BC.grid.setZh(BC.app.S.rows[i + 6], '這裡有新打的字'), gs);
    await page.waitForFunction(() => /共 1 處/.test(document.getElementById('find-count').textContent));
    // 表格被鎖住（不能翻譯）時，替換不能用
    // 先等上面的修改寫完：保存狀態一變，工具會按自己的狀態重設表格鎖，把下面模擬的鎖解掉
    await page.keyboard.press('Control+s');
    await waitSaved(/已保存/);
    await S(() => { document.getElementById('work').inert = true; });
    await page.click('#find-q');
    await page.fill('#find-to', '不該寫進去');
    await page.click('#find-one');
    await page.click('#find-all');
    await page.waitForSelector('.toast.error:has-text("現在不能修改譯文")');
    await S(() => { document.getElementById('work').inert = false; });
    assert.equal(await S((i) => BC.app.S.rows[i + 6].zh, gs), '這裡有新打的字');
    // Ctrl+H：切到譯文；範圍是原文時也一樣
    await page.click('#findbar [data-scope=ja]');
    await page.keyboard.press('Control+h');
    assert.equal(await page.evaluate(() => document.querySelector('#findbar [data-scope=zh]').classList.contains('on')), true);
    await page.fill('#find-q', '甲');
    await page.waitForFunction(() => document.getElementById('find-count').textContent === '共 1 處');
    // 找到的字的底色要蓋得過別的標記（校對改動、術語未照用也有底色）
    assert.equal(await page.locator('#grid .find').first().evaluate((e) => getComputedStyle(e).backgroundColor), 'rgb(255, 228, 118)');
    // 原文、備註只能查找：替換相關的不能用
    await page.click('#findbar [data-scope=ja]');
    assert.deepEqual(await page.evaluate(() => [document.getElementById('find-to').disabled, document.getElementById('find-one').disabled, document.getElementById('find-all').disabled]), [true, true, true]);
    await page.click('#findbar [data-scope=zh]');
    // 有篩選時只在看得見的行裡找，並提示
    await page.selectOption('#filter', 'locked');
    await page.waitForFunction(() => /只在篩選出的 \d+ 行裡/.test(document.getElementById('find-note').textContent));
    await page.selectOption('#filter', 'all');
    assert.equal(await page.isVisible('#find-note'), false);
    // Esc 收起，底色跟著消失
    await page.locator('#find-q').press('Escape');
    assert.deepEqual([await page.isVisible('#findbar'), await page.locator('#grid .find').count()], [false, 0]);
    // 跳到指定的行：不藏別的行；稿件裡沒有的行號有提示
    await page.click('#btn-goto');
    const want = await S((i) => BC.app.S.rows[i + 20].r, gs);
    await page.fill('#goto-row', String(want));
    await page.keyboard.press('Enter');
    assert.deepEqual([await S(() => BC.app.S.active.r), await page.isVisible('#goto-pop'), await page.textContent('#shown')], [want, false, '']);
    await page.keyboard.press('Control+g');
    await page.fill('#goto-row', '99999999');
    await page.keyboard.press('Enter');
    await page.waitForSelector('.toast.error:has-text("沒有第 99999999 行")');
    await page.keyboard.press('Escape');
    await S((i) => { BC.grid.toggleLock(BC.app.S.rows[i + 3]); BC.grid.setZh(BC.app.S.rows[i + 3], ''); BC.grid.setZh(BC.app.S.rows[i + 6], ''); }, gs);
    await S((i) => BC.grid.setZh(BC.app.S.rows[i], ''), gs);
    await page.keyboard.press('Control+s');
    await waitSaved(/已保存/);
  }
  // 灰色原文上用 Ctrl+Shift+L 插入術語、再撤銷：回到和原文一模一樣，仍然是空格，不能被存成譯文
  {
    const gi = await S(() => BC.app.S.rows.findIndex((r, i) => i > 30 && r.zh === '' && !r.lock && BC.checker.checkJa(r.ja, '', BC.app.S.C, BC.app.S.T).terms.length > 0));
    assert.ok(gi > 30, '找不到原文有術語的空行');
    await S((i) => BC.grid.focusRow(BC.app.S.rows[i], true), gi);
    const jaG = await S((i) => BC.app.S.rows[i].ja, gi);
    assert.equal(await rowLoc(gi).locator('textarea').inputValue(), jaG);
    // 記下列表開關的經過：偶發「列表沒出現」時用來判斷是沒打開，還是打開後被滾動之類的事件關掉了
    await S(() => { const P = BC.pick, o = P.open, c = P.close; window.__pick = []; P.open = (...a) => { window.__pick.push('open'); return o(...a); }; P.close = (...a) => { if (P.isOpen()) window.__pick.push('close ' + new Error().stack.split('\n').slice(2, 4).join(' | ')); return c(...a); }; });
    await page.keyboard.press('Control+Shift+L');
    await page.waitForSelector('#pick:not([hidden])', { timeout: 5000 }).catch(async (e) => {
      console.log('DEBUG 術語列表', JSON.stringify(await S(() => ({ log: window.__pick, focus: document.activeElement.tagName, toasts: [...document.querySelectorAll('.toast')].map((t) => t.textContent) }))));
      throw e;
    });
    await page.keyboard.press('Enter');
    assert.ok((await S((i) => BC.app.S.rows[i].zh, gi)).startsWith(jaG) && (await S((i) => BC.app.S.rows[i].zh, gi)).length > jaG.length, '術語插在原文的光標處');
    await page.keyboard.press('Control+z');
    assert.equal(await rowLoc(gi).locator('textarea').inputValue(), jaG);
    assert.equal(await S((i) => BC.app.S.rows[i].zh, gi), '', '撤銷回原文後仍然是空格');
    await page.keyboard.press('Tab');
    assert.equal(await S((i) => BC.app.S.rows[i].zh, gi), '', '離開後不能把原文存成譯文');
  }
  // 打了一個字又撤銷：內容回到和原文一模一樣，仍然算空的，不能被保存成譯文
  await rowLoc(8).locator('textarea').click();
  await page.keyboard.insertText('誤');
  assert.notEqual(await S(() => BC.app.S.rows[8].zh), '');
  await page.keyboard.press('Control+z');
  assert.equal(await rowLoc(8).locator('textarea').inputValue(), await S(() => BC.app.S.rows[8].ja));
  assert.equal(await S(() => BC.app.S.rows[8].zh), '', '撤銷回原文後不能算譯文');
  // 把內容全部刪掉：輸入框是空的，底下不能再疊一層灰色原文
  await page.keyboard.press('Control+a');
  await page.keyboard.press('Delete');
  assert.equal(await S(() => BC.app.S.rows[8].zh), '');
  assert.equal((await rowLoc(8).locator('.bd').textContent()).replace('\u200b', ''), '', '刪空後不能在輸入框底下顯示灰色原文');
  await page.keyboard.press('Tab');
  assert.deepEqual(await snap(), { locked: 1, done: 3, total: 200 });
  // 在原文的基礎上修改：改動一個字就成為譯文
  await rowLoc(2).locator('textarea').click();
  await page.keyboard.press('End');
  await page.keyboard.insertText('改');
  assert.equal(await S(() => BC.app.S.rows[2].zh), await rowLoc(2).locator('textarea').inputValue());
  assert.ok((await S(() => BC.app.S.rows[2].zh)).length === ja2.length + 1);
  // 重複句：第 5、6 行原文相同，譯文不同時兩行都有標記
  await S(() => { BC.grid.setZh(BC.app.S.rows[4], '同一句的譯法甲'); BC.grid.setZh(BC.app.S.rows[5], '同一句的譯法乙'); });
  assert.match(await rowLoc(4).locator('.p-alert').getAttribute('title'), /原文相同、譯文不同/);
  // 三角感歎號：顏色取最高的級別，超過一種問題時旁邊有數字，數字和提示裡的條數一致
  const alerts = await S(() => [...document.querySelectorAll('#grid .p-alert')].map((el) => [el.className.match(/lv-(\w+)/)[1], el.title.split('\n').length, el.querySelector('b') ? +el.querySelector('b').textContent : 1]));
  assert.ok(alerts.length > 0 && alerts.every(([lv, lines, n]) => ['err', 'warn', 'info'].includes(lv) && lines === n), '三角感歎號的數字不對：' + JSON.stringify(alerts.slice(0, 5)));
  assert.equal(await page.locator('#grid .dot').count(), 0, '舊的圓點不應該再出現');
  // 術語沒照用降成提醒：三角只有紅（錯誤）和藍（提醒）兩種，不再有橙色
  assert.ok(alerts.every(([lv]) => lv === 'err' || lv === 'info'), '不應該再有橙色這一級：' + JSON.stringify(alerts.slice(0, 5)));
  assert.equal(await page.locator('#grid .p-alert.lv-info').first().evaluate((e) => getComputedStyle(e).color), 'rgb(36, 104, 216)', '提醒級的三角是藍色');
  // 中間列：四個固定的位置排在同一行，圖標再多也不折行、不撐高這一行
  const mid = await S(() => [...document.querySelectorAll('#grid .row:not([hidden]) .c-st')].map((el) => [el.children.length, new Set([...el.children].map((c) => c.offsetTop)).size, el.offsetWidth]));
  assert.ok(mid.length > 5 && mid.every(([n, lines, w]) => n === 4 && lines === 1 && w === 68), '中間列的四個位置不對：' + JSON.stringify(mid.slice(0, 5)));
  const oneLine = await S(() => { const rows = [...document.querySelectorAll('#grid .row:not([hidden])')].filter((r) => r.querySelector('.c-ja') && r.querySelector('.c-ja').getClientRects().length && r.querySelector('.c-ja').offsetHeight < 40 && (r.querySelector('.c-zh') ? r.querySelector('.c-zh').offsetHeight < 40 : true)); return [...new Set(rows.map((r) => r.querySelector('.c-st').offsetHeight))]; });
  assert.equal(oneLine.length, 1, '單行的格子，中間列的高度應該都一樣：' + oneLine);
  // 別的顏色的行不收進來：沒有「本文件其他部分」這份參考數據
  assert.equal(await S(async () => (await BC.store.all('tms')).filter((t) => t.id[0] === 'p').length), 0, '不應該存別的顏色的譯文');
  assert.match(await rowLoc(5).locator('.p-alert').getAttribute('title'), /原文相同、譯文不同/);
  await page.selectOption('#filter', 'dup');
  log('重複句不一致', await page.textContent('#shown'), '；面板', (await page.textContent('#panel')).replace(/\s+/g, ' ').match(/原文相同的其他行.{0,40}/)[0]);
  await page.selectOption('#filter', 'all');
  await S(() => BC.grid.setZh(BC.app.S.rows[5], '同一句的譯法甲'));
  assert.doesNotMatch((await rowLoc(4).locator('.p-alert').count()) ? await rowLoc(4).locator('.p-alert').getAttribute('title') : '', /原文相同、譯文不同/, '改成一致後這一條提示消失');
  // 備註
  await rowLoc(6).locator('textarea').click();
  await page.locator('#panel .note-box').click();
  await page.keyboard.insertText('這句存疑，回頭再看');
  assert.equal(await rowLoc(6).locator('.p-note').count(), 1);
  await page.selectOption('#filter', 'note');
  assert.ok((await page.textContent('#shown')).includes('顯示 1 行'), await page.textContent('#shown'));
  await page.selectOption('#filter', 'all');
  await rowLoc(2).locator('textarea').click();
  await page.click('#btn-find');
  await page.click('#findbar [data-scope=note]');
  await page.fill('#find-q', '存疑');
  await page.waitForFunction(() => document.getElementById('find-count').textContent === '共 1 處');
  await page.keyboard.press('Enter');
  assert.deepEqual([await S(() => BC.app.S.active.i), await page.textContent('#shown')], [6, ''], '在備註裡查找：跳到那一行，不藏別的行');
  await page.click('#find-close');
  await page.click('#btn-find');
  await page.click('#findbar [data-scope=zh]');
  await page.click('#find-close');
  await page.screenshot({ path: path.join(outDir, 'ghost.png') });
  // 保存的進度文件裡，沒動過的格子必須是空的（灰色原文不能被寫進去）
  await waitSaved(/已保存/);
  const before = await snap();
  const inCsv = await S(async (n) => { const d = BC.disk.fromCsv(await (await (await (await navigator.storage.getDirectory()).getFileHandle(n)).getFile()).text()); return { done: d.rows.filter((r) => r.zh !== '').length, locked: d.rows.filter((r) => r.lock).length, notes: d.rows.filter((r) => r.note).length, ghost: d.project.ghost, stage: d.project.stage }; }, ghostCsv);
  log('進度文件內容', JSON.stringify(inCsv), '；界面', JSON.stringify(before));
  assert.deepEqual([inCsv.done, inCsv.locked, inCsv.notes, inCsv.ghost, inCsv.stage], [before.done, before.locked, 1, true, 'first']);
  // 第二次打開：鎖定的行數不變，空格仍是空的（用戶最在意的一點）
  await page.reload();
  await page.waitForSelector('#grid .row .c-zh textarea');
  await waitSaved(/已保存/);
  assert.deepEqual(await snap(), before, '重新打開後，鎖定和已譯的行數都不能變');
  // 清掉瀏覽器數據、只靠進度文件打開：仍然一樣
  await S(async () => { (await BC.store.open()).close(); await new Promise((res, rej) => { const q = indexedDB.deleteDatabase('babacat'); q.onsuccess = res; q.onerror = rej; q.onblocked = rej; }); });
  await page.reload();
  await page.waitForSelector('#welcome', { state: 'visible' });
  await page.click('#btn-workdir');
  await page.click('.wd-item:has-text("' + ghostCsv.replace('_譯文.csv', '') + '")');
  await page.waitForSelector('#grid .row .c-zh textarea');
  await waitSaved(/已保存/);
  assert.deepEqual(await snap(), before, '只靠進度文件打開後，鎖定和已譯的行數也不能變');
  assert.equal(await rowLoc(7).locator('.c-zh').evaluate((e) => e.classList.contains('ghost')), true, '「顯示原文」的設置跟著稿件走');
  log('第二次打開與只靠進度文件打開', JSON.stringify(await snap()));
  {
    acceptNext();
    const [dx] = await Promise.all([page.waitForEvent('download', { timeout: 120000 }), page.click('#btn-export')]);
    await closeExport();
    await dx.saveAs(path.join(outDir, 'ghost_out.xlsx'));
    const out = await sheetOf(path.join(outDir, 'ghost_out.xlsx'));
    let withF = 0, kana = 0;
    for (const [r, c] of out) if (r > 1) { if (c[5]) withF++; if (c[5] && c[5] === c[4] && r !== 5) kana++; }
    log('顯示原文稿件導出：有譯文的行', withF, '；備註列', JSON.stringify(out.get(8)[8]), '；初翻留檔', JSON.stringify(out.get(4)[7]));
    assert.equal(withF, before.done, '導出的譯文行數要等於真正翻過的行數');
    assert.equal(kana, 0, '沒動過的格子不能被寫成原文');
    assert.equal(out.get(8)[8], '這句存疑，回頭再看');
    assert.equal(out.get(4)[7], out.get(4)[5]);
  }

  // 同一份表格、同樣的顏色和階段再導入一次：存檔文件夾裡已有進度，必須拒絕，舊譯文不能被空稿覆蓋
  {
    const keep = await diskText(ghostCsv);
    const [chooser] = await Promise.all([page.waitForEvent('filechooser'), (async () => { await page.click('#btn-projects'); await page.click('dialog button:has-text("導入新的 Excel")'); })()]);
    await chooser.setFiles(ghostFile);
    await page.waitForSelector('dialog .chips .chip-btn');
    await page.click('dialog .chip-btn:has-text("紅色")');
    await page.click('dialog .chip-btn:text-is("初翻")');
    await page.click('dialog .dlg-foot button.primary');
    await page.waitForSelector('.toast.error:has-text("已經導入過了")');
    assert.equal(await diskText(ghostCsv), keep, '已有的進度文件不能被動到');
    await page.click('dialog .dlg-head .x');
    log('重複導入時選到舊進度文件', '已拒絕，舊文件沒有變');
  }

  // info 頁簽缺行：不是標準的派發表格，不能導入
  {
    const bad = await mk('badinfo.xlsx', red.slice(0, 5).map((c) => [c[0], '紅色', '', '', c[4], '', '', '', '']), [['項目', 'demo'], ['密鑰', 'k123'], ['字數上限', '75']]);
    const [chooser] = await Promise.all([page.waitForEvent('filechooser'), (async () => { await page.click('#btn-projects'); await page.click('dialog button:has-text("導入新的 Excel")'); })()]);
    await chooser.setFiles(bad);
    await page.waitForSelector('.toast.error:has-text("項目非法，請聯絡負責人。")');
    assert.equal(await page.textContent('.toast.error:has-text("項目非法") span'), '項目非法，請聯絡負責人。');
    assert.ok(consoleLines.some((x) => x.includes('格式不合法')), '具體原因要寫進 console');
    log('info 缺行', await page.textContent('.toast.error:has-text("項目非法")'));
    assert.equal(await page.locator('dialog').count(), 0);
    await page.click('.toast.error:has-text("項目非法") .toast-x');
  }
  // 項目或密鑰沒填：不能加載（沒有它們取不到術語和錯詞庫）
  for (const [who, info, want] of [['項目', [['項目', ''], ['密鑰', 'k123']], '沒有填項目，'], ['密鑰', [['項目', 'demo'], ['密鑰', '']], '沒有填密鑰，'], ['兩個都', [['項目', ''], ['密鑰', '']], '沒有填項目和密鑰，']]) {
    const blank = await mk('blank.xlsx', red.slice(0, 5).map((c) => [c[0], '紅色', '', '', c[4], '', '', '', '']), info.concat([['單行字數上限', ''], ['單格字數上限', ''], ['行數一致', '']]));
    const [chooser] = await Promise.all([page.waitForEvent('filechooser'), (async () => { await page.click('#btn-projects'); await page.click('dialog button:has-text("導入新的 Excel")'); })()]);
    const from = consoleLines.length;
    await chooser.setFiles(blank);
    await page.waitForSelector('.toast.error:has-text("項目非法，請聯絡負責人。")');
    assert.ok(consoleLines.slice(from).some((x) => x.includes(want)), who + '沒填：原因要寫進 console');
    assert.equal(await page.locator('dialog').count(), 0, who + '沒填時不能進到選顏色那一步');
    await page.click('.toast.error:has-text("項目非法") .toast-x');
  }
  log('項目或密鑰沒填', '三種情況都拒絕加載');
  // 項目或密鑰不對：雲後台明確不認，就不導入（導入了術語也永遠取不到，重新導入還會被「已經導入過」擋住）；提示留著不自動消失
  {
    const info = (code) => [['項目', 'demo'], ['密鑰', code], ['單行字數上限', '10'], ['單格字數上限', ''], ['行數一致', '']];
    const body = red.slice(0, 5).map((c) => [c[0], '紅色', '', '', c[4], '', '', '', '']);
    const wrong = await mk('wrongkey.xlsx', body, info('nope'));
    const [chooser] = await Promise.all([page.waitForEvent('filechooser'), (async () => { await page.click('#btn-projects'); await page.click('dialog button:has-text("導入新的 Excel")'); })()]);
    await chooser.setFiles(wrong);
    await page.waitForSelector('dialog .chips .chip-btn');
    await page.click('dialog .chip-btn:has-text("紅色")');
    await page.click('dialog .chip-btn:text-is("初翻")');
    const keyFrom = consoleLines.length;
    await page.click('dialog .dlg-foot button.primary');
    await page.waitForSelector('.toast.error:has-text("項目非法")');
    assert.ok(consoleLines.slice(keyFrom).some((x) => x.includes('雲後台不認這份表格的項目或密鑰')), '界面上不說原因，具體原因要寫進 console：' + consoleLines.slice(keyFrom).join(' | '));
    log('密鑰不對', (await page.textContent('.toast.error:has-text("項目非法")')).slice(0, 60));
    // 提示要顯示在對話框上面（放在對話框裡），不能被遮罩壓住；長的錯誤提示不自動消失，要能手動關
    assert.equal(await page.evaluate(() => !!document.querySelector('dialog[open] #toasts .toast.sticky')), true, '錯誤提示應放在開著的對話框裡，且不自動消失');
    assert.equal(await page.evaluate(() => { const t = document.querySelector('.toast.error:last-child'), r = t.getBoundingClientRect(); const top = document.elementFromPoint(r.left + 5, r.top + 5); return !!top && t.contains(top); }), true, '錯誤提示不能被對話框蓋住');
    assert.notEqual(await page.textContent('#proj-name'), 'wrongkey・紅色・初翻', '密鑰不對時不能建出稿件');
    assert.equal(await page.evaluate(async () => (await BC.workdir.used('wrongkey・紅色・初翻'))), false, '也不能留下進度文件');
    await page.click('.toast.error:has-text("項目非法") .toast-x');
    assert.equal(await page.locator('.toast.error:has-text("項目非法")').count(), 0, '提示可以手動關掉');
    await page.click('dialog .dlg-head .x');
    // 密鑰對的同一份表格：照常導入，用來查字數上限
    await importFile(await mk('limits.xlsx', body, info('k123')), '初翻', false);
    // 單行上限 10、沒有單格上限、不檢查行數
    await typeIn(0, '這一行超過十個字的譯文內容\n第二行');
    const fmt = await S(() => BC.app.S.rows[0].fmt);
    log('單行上限', JSON.stringify(fmt));
    assert.deepEqual(fmt, ['單行字數超過：第 1 行 13 字，上限 10']);
    await waitSaved(/已保存/);
  }

  // ---------- 校對 ----------
  await importFile(proofFile, '校對', false);
  assert.equal((await layout()).sameLine && !(await layout()).junk && (await layout()).zhWidth > 300, true, '校對的版面不對');
  assert.equal(await S(() => BC.app.S.rows.filter((r) => r.lock).length), 0, '校對階段沒有鎖定');
  // 導入前就和初翻留檔不同的行：一導入就算校對改過，上方顯示的是初翻留檔；其餘沒改的格子不顯示兩遍
  assert.deepEqual(await S(() => BC.app.S.rows.filter((r) => BC.grid.status(r).proofChanged).map((r) => r.i)), [9], '導入前校對過的行要標出來，別的行不標');
  await rowLoc(9).scrollIntoViewIfNeeded();
  await page.waitForSelector('#grid .row >> nth=9 >> .c-zh.changed');
  assert.ok((await rowLoc(9).locator('.old').textContent()).includes('初翻譯文9。'), '上方顯示的是初翻留檔');
  await rowLoc(2).locator('textarea').click();
  await page.keyboard.press('Control+a');
  await page.keyboard.insertText('初翻譯文2，校對改了這裡。');
  await page.waitForSelector('#grid .row >> nth=2 >> .c-zh.changed');
  log('校對改過的格子', JSON.stringify(await rowLoc(2).locator('.old').textContent()), '高亮', await rowLoc(2).locator('.bd .hl-proof').evaluateAll((e) => e.map((x) => x.textContent)));
  assert.ok((await rowLoc(2).locator('.old').textContent()).includes('初翻譯文2。'));
  assert.ok((await rowLoc(2).locator('.bd .hl-proof').count()) > 0);
  await page.selectOption('#filter', 'proofChanged');
  assert.ok((await page.textContent('#shown')).includes('顯示 2 行'), await page.textContent('#shown'));
  await page.selectOption('#filter', 'all');
  await page.screenshot({ path: path.join(outDir, 'proof.png') });
  {
    const proofCsv = 'proof・紅色・校對_譯文.csv';
    await waitSaved(/已保存/);
    const cur = await diskText(proofCsv);
    await writeDiskText(proofCsv, cur.replace('初翻譯文5。', '別的程序改的譯文5。'));
    await typeIn(7, '工具這邊同時也改了');
    await page.waitForSelector('dialog .dlg-head:has-text("備份不同")', { timeout: 20000 });
    assert.ok((await diskText(proofCsv)).includes('別的程序改的譯文5。'), '發現文件被改過後不能直接覆蓋');
    await page.click('dialog button:has-text("用這台電腦的備份")');
    await waitSaved(/已保存/);
    assert.ok((await diskText(proofCsv)).includes('工具這邊同時也改了'));
    log('工具開著時進度文件被別處改動', '先詢問，沒有直接覆蓋');
    await S(() => BC.grid.setZh(BC.app.S.rows[7], BC.app.S.rows[7].zh0));
    await waitSaved(/已保存/);
  }
  {
    const out = await exportTo('proof_out.xlsx'), src = await sheetOf(proofFile);
    assert.equal(out.get(4)[5], '初翻譯文2，校對改了這裡。');
    assert.equal(out.get(4)[6], '初翻譯文2，校對改了這裡。', '校對留檔要一併貼好');
    assert.equal(out.get(4)[7], '初翻譯文2。', '初翻留檔原本是空的，要用導入時的譯文補上');
    assert.equal(out.get(5)[7], src.get(5)[7], '原本就有的初翻留檔不能動');
    assert.equal(out.get(5)[6], out.get(5)[5]);
    assert.equal(out.get(5)[8], '導入前的備註');
    let bad = 0;
    // 初翻留檔：原本有的不動（包括導入前就和譯文不同的那一行），原本空的用導入時的譯文補上
    for (const [r, c] of out) if (r > 1 && (c[6] !== c[5] || c[7] !== (src.get(r)[7] || src.get(r)[5]))) bad++;
    log('校對導出：留檔不對的行數', bad);
    assert.equal(bad, 0);
  }
  // ---------- 導出週報：只有自己這部分，file、標籤、原文，加各階段的譯文；沒有行號、備註、顏色、info 頁簽 ----------
  const weekly = async (name) => {
    const [d] = await Promise.all([page.waitForEvent('download', { timeout: 60000 }), page.click('#btn-weekly')]);
    const file = path.join(outDir, name);
    await d.saveAs(file);
    const wb = await xlsx.open(fs.readFileSync(file));
    return { name: d.suggestedFilename(), sheets: wb.sheets.map((s) => s.name), rows: await sheetOf(file), raw: fs.readFileSync(file) };
  };
  {
    const w = await weekly('weekly_proof.xlsx');
    assert.match(w.name, /^proof_紅色_校對_週報_\d{4}-\d{2}-\d{2}\.xlsx$/);
    assert.deepEqual(w.sheets, ['週報'], '只有一個工作表，沒有 info 頁簽');
    assert.deepEqual(w.rows.get(1), ['file', '標籤', '原文', '初翻', '校對']);
    assert.equal(w.rows.size, (await S(() => BC.app.S.rows.length)) + 1, '自己這部分的所有行都在');
    // 第 2 行：初翻留檔是空的，用導入時的譯文當初翻；第 4 行校對改過；第 3 行初翻留檔本來就有
    assert.deepEqual(w.rows.get(2).slice(3), ['初翻譯文0。', '初翻譯文0。']);
    assert.deepEqual(w.rows.get(4).slice(3), ['初翻譯文2。', '初翻譯文2，校對改了這裡。']);
    assert.deepEqual([w.rows.get(2)[0], w.rows.get(2)[2]], [red[0][0], red[0][4]]);
    assert.ok([...w.rows.values()].every((c) => c.length <= 5), '不能多出別的列');
    // 不該出去的東西：備註、項目、密鑰、後台地址、顏色名。每一格的文字裡都不能有；文件裡每個部件解開後也不能有
    const parts = globalThis.BC.zip.read(w.raw), names = parts.entries.map((e) => e.name), texts = [];
    for (const n of names) texts.push(new TextDecoder('utf-8').decode(await parts.get(n)));
    assert.ok(names.includes('xl/worksheets/sheet1.xml') && names.length >= 5, names.join(' '));
    assert.deepEqual(names.filter((n) => /docProps|comments|sheet2/.test(n)), [], '不該有作者信息、批註、第二個工作表之類的部件：' + names.join(' '));
    for (const leak of ['導入前的備註', 'k123', 'demo', '127.0.0.1', '紅色']) {
      assert.ok(![...w.rows.values()].some((c) => c.some((v) => String(v || '').includes(leak))), '週報的格子裡不能有 ' + leak);
      assert.ok(!texts.some((x) => x.includes(leak)), '週報文件的任何部件裡都不能有 ' + leak);
    }
    assert.ok(texts.some((x) => /<col min="3" max="3" width="46"/.test(x)), '原文列要夠寬');
  }

  // ---------- 回看 ----------
  await importFile(reviewFile, '回看', false);
  assert.equal((await layout()).sameLine && !(await layout()).junk && (await layout()).zhWidth > 200, true, '回看的版面不對');
  assert.equal(await page.locator('#grid-head .c-proof').count(), 1, '回看要多一列校對稿');
  await page.waitForSelector('#grid .row >> nth=0 >> .c-proof.changed');
  log('回看：校對稿列', JSON.stringify(await rowLoc(0).locator('.c-proof').textContent()), '；沒改的行', JSON.stringify(await rowLoc(1).locator('.c-proof').textContent()));
  assert.equal(await rowLoc(1).locator('.c-proof.changed').count(), 0);
  // 導入前就和校對留檔不同的行：一導入就算回看改過，「校對稿」列顯示的是校對留檔
  assert.deepEqual(await S(() => BC.app.S.rows.filter((r) => BC.grid.status(r).reviewChanged).map((r) => r.i)), [9], '導入前回看過的行要標出來，別的行不標');
  await rowLoc(9).scrollIntoViewIfNeeded();
  assert.equal(await rowLoc(9).locator('.c-proof .ptext').textContent(), '初翻譯文9。');
  await page.selectOption('#filter', 'proofChanged');
  assert.ok((await page.textContent('#shown')).includes('顯示 50 行'), await page.textContent('#shown'));
  await page.selectOption('#filter', 'all');
  await rowLoc(1).locator('textarea').click();
  await page.keyboard.press('End');
  await page.keyboard.insertText('回看補了一句。');
  await page.waitForSelector('#grid .row >> nth=1 >> .c-zh.changed .hl-review');
  await page.selectOption('#filter', 'reviewChanged');
  assert.ok((await page.textContent('#shown')).includes('顯示 2 行'), await page.textContent('#shown'));
  await page.selectOption('#filter', 'all');
  await page.screenshot({ path: path.join(outDir, 'review.png') });
  {
    const out = await exportTo('review_out.xlsx'), src = await sheetOf(reviewFile);
    assert.equal(out.get(3)[5], '初翻譯文1。回看補了一句。');
    let touched = 0;
    for (const [r, c] of out) if (r > 1) { if (c[6] !== src.get(r)[6] || c[7] !== src.get(r)[7]) touched++; if (r !== 3) assert.equal(c[5], src.get(r)[5]); }
    log('回看導出：被動到的留檔格', touched);
    assert.equal(touched, 0, '回看只寫譯文列，不動留檔');
  }
  {
    const w = await weekly('weekly_review.xlsx');
    assert.match(w.name, /^review_紅色_回看_週報_\d{4}-\d{2}-\d{2}\.xlsx$/);
    assert.deepEqual(w.rows.get(1), ['file', '標籤', '原文', '初翻', '校對', '回看']);
    assert.deepEqual(w.rows.get(3).slice(3), ['初翻譯文1。', '初翻譯文1。', '初翻譯文1。回看補了一句。']);
    assert.deepEqual(w.rows.get(2).slice(3), ['初翻譯文0。', '校對改過的譯文0。', '校對改過的譯文0。']);
    log('週報', '校對 5 列、回看 6 列；' + (w.rows.size - 1) + ' 行');
  }
  // ---------- 控制碼、注音標記、相同原文的新算法、按原因篩選 ----------
  {
    const line = (ja) => ['f', '紅色', '', '', ja, '', '', '', ''];
    const codeFile = await mk('codes.xlsx', [
      line('#Color[23]\u3000こんにちは#Name[1]'),          // 0：兩個控制碼
      line('こんにちは'),                                   // 1：清理後和第 0 行一樣 → 相同原文
      line('「こんにちは」'),                               // 2：只差引號 → 相似，不算相同
      line('#Ruby[町はずれ,ハズレ]へ\n行く'),               // 3：注音標記
      line("[町はずれ'まちはずれ]へ行く"),                  // 4：另一種注音寫法，本體相同 → 和第 3 行相同
      line('軟件と計画'),                                   // 5
      line('#Scale[1.2]おはよう'),                          // 6
    ], [['項目', 'demo'], ['密鑰', 'k123'], ['單行字數上限', '6'], ['單格字數上限', ''], ['行數一致', '']]);
    await importFile(codeFile, '初翻', false);
    const R = (fn, arg) => S(fn, arg);
    // 相同原文：不看控制碼、換行、全角空格，注音只看本體；只差引號的歸到相似句
    assert.deepEqual(await R(() => BC.app.S.rows.map((r) => BC.grid.dupOthers(r).map((o) => o.i))), [[1], [0], [], [4], [3], [], []]);
    // 顯示：控制碼整個、注音的外殼和讀音帶淡化的標記，本體不帶
    const dim = (n, col) => rowLoc(n).locator(col + ' .cd').evaluateAll((els) => els.map((e) => e.textContent));
    assert.deepEqual(await dim(0, '.c-ja'), ['#Color[23]', '#Name[1]']);
    assert.deepEqual(await dim(3, '.c-ja'), ['#Ruby[', ',ハズレ]']);
    assert.deepEqual(await dim(4, '.c-ja'), ['[', "'まちはずれ]"]);
    // 字數不算控制碼；控制碼少了一個是紅色錯誤
    await typeIn(0, '#Color[23]你好啊各位');
    assert.deepEqual(await R(() => [BC.app.S.rows[0].fmt, BC.app.S.rows[0].codeErr]), [[], ['控制碼個數和原文不一致：#Name[1] 原文 1 個、譯文 0 個']]);
    assert.ok((await page.textContent('#panel')).includes('譯文：5字×1行'), '右側的字數不算控制碼：' + (await page.textContent('#panel')).slice(0, 80));
    assert.deepEqual(await dim(0, '.c-zh .bd'), ['#Color[23]']);
    assert.equal(await rowLoc(0).locator('.p-alert.lv-err').count(), 1, '控制碼個數不對應該是紅色三角');
    // 鼠標移到原文的控制碼上：懸浮框裡的按鈕把它插到譯文的光標位置
    await rowLoc(0).locator('.c-ja .cd', { hasText: '#Name[1]' }).hover();
    await page.waitForSelector('#tip:visible button:has-text("插入到譯文")');
    await page.click('#tip button:has-text("插入到譯文")');
    assert.equal(await R(() => BC.app.S.rows[0].zh), '#Color[23]你好啊各位#Name[1]');
    assert.deepEqual(await R(() => BC.app.S.rows[0].codeErr), []);
    await page.screenshot({ path: path.join(outDir, 'codes.png'), clip: { x: 0, y: 0, width: 1500, height: 420 } });
    // Ctrl+Shift+L：術語後面接著列控制碼
    await rowLoc(6).locator('textarea').click();
    await page.keyboard.press('Control+Shift+L');
    await page.waitForSelector('#pick:visible');
    assert.ok((await page.textContent('#pick')).includes('#Scale[1.2]'), '列表裡應該有這一格的控制碼');
    await page.keyboard.press('Enter');
    assert.equal(await R(() => BC.app.S.rows[6].zh), '#Scale[1.2]');
    // 相同原文的譯文是否一致：同樣不看控制碼和換行
    await typeIn(1, '你好啊\n各位');
    assert.deepEqual(await R(() => [0, 1].map((i) => BC.grid.status(BC.app.S.rows[i]).conflict)), [false, false], '只差控制碼和換行的兩句譯文算一致');
    await rowLoc(1).locator('textarea').click();
    await page.keyboard.press('Control+A');
    await page.keyboard.insertText('你們好');
    assert.deepEqual(await R(() => [0, 1].map((i) => BC.grid.status(BC.app.S.rows[i]).conflict)), [true, true]);
    // 只差引號的那一句（第 2 行）不在「相同原文」裡，而是把上面兩句列在相似句裡（相似句只列已經有譯文的行）
    assert.deepEqual(await R(() => BC.app.S.tm.query(BC.app.S.rows[2].ja, { min: 0.6, limit: 6, skip: (e) => e === BC.app.S.rows[2].tmEntry }).map((x) => [x.row, x.score]).sort()), [[0, 1], [1, 1]], '只差引號的句子應該出現在相似句裡');
    // 按原因篩選：下拉裡各項帶行數，沒有的不列出來
    await typeIn(5, '軟件');                 // 錯詞（項目標籤 alpha 的條目）
    await typeIn(4, '一二三四五六七');       // 單行超過 6 個字 → 格式錯誤
    await page.keyboard.press('Tab');
    await waitSaved(/已保存/);
    const opts = () => page.$$eval('#filter option[data-name]', (els) => Object.fromEntries(els.map((e) => [e.value, e.hidden ? null : e.textContent])));
    // 下拉裡的行數是跟著進度欄刷新的，而進度欄在改動之後 0.3 秒才刷新：等它刷新了再比（以前直接讀，偶爾讀到刷新之前的）
    await page.waitForFunction(() => /（2）/.test(document.querySelector('#filter option[value=errAll]').textContent), null, { timeout: 5000 });
    assert.deepEqual(await opts(), { errAll: '全部錯誤（2）', errWord: '錯詞（1）', errKana: null, errFmt: '格式錯誤（1）', errCode: null, infoAll: '全部提醒（2）', miss: null, dup: '原文相同、譯文不同（2）' });
    for (const [value, want] of [['errWord', [5]], ['errFmt', [4]], ['errAll', [4, 5]], ['dup', [0, 1]], ['infoAll', [0, 1]]]) {
      await page.selectOption('#filter', value);
      assert.deepEqual(await R(() => BC.app.S.rows.filter((r) => !r.el.hidden).map((r) => r.i)), want, '篩選 ' + value);
    }
    await page.selectOption('#filter', 'all');
    await rowLoc(6).locator('textarea').click();
    await page.keyboard.press('Control+A');
    await page.keyboard.press('Delete');
    await page.keyboard.press('Tab');
    await typeIn(6, '早安');
    await page.keyboard.press('Tab');
    await page.waitForFunction(() => { const o = document.querySelector('#filter option[value=errCode]'); return !o.hidden && o.textContent === '控制碼個數不對（1）'; }, null, { timeout: 10000 });
    await waitSaved(/已保存/);
  }

  // ---------- 統一：只有「回看留檔」有內容的表格才有這個階段 ----------
  {
    const head9 = ['file', '顏色', '標籤', '備註', '日本語原文', '繁中翻譯', '回看留檔', '校對留檔', '初翻留檔'];
    const INFO5 = [['項目', 'demo'], ['密鑰', 'k123'], ['單行字數上限', ''], ['單格字數上限', ''], ['行數一致', '']];
    const body = (withReview) => {
      let n = 0;
      const row = (color, note, ja, f, g, hh, i) => [n++ < 2 ? 'f1' : n <= 4 ? 'f2' : 'f3', color, '', note, ja, f, withReview ? g : '', hh, i];
      const out = [
        row('紅色', '', 'こんにちは', '你好', '你好', '您好', '您好'),
        row('月白', '', '#Color[23]こんにちは', '#Color[23]哈囉', '#Color[23]哈囉', '#Color[23]哈囉', '#Color[23]哈囉'),
        row('紅色', '回看階段請去統一表抄作業', '計画を立てる', '訂立計畫', '訂立計畫', '訂立計劃', '訂立計劃'),
        row('橙色', '', '軟件', '軟件，已統一', '軟件', '軟件', '軟件'),   // 拿到手時「繁中翻譯」已經和回看留檔不同：算統一改過
      ];
      // 最後一行沒有回看稿（回看稿只匯總了一部分時會這樣）
      for (let k = 0; k < 1100; k++) out.push(row('橙色', '', 'テスト' + k, '測試' + k, k === 1099 ? '' : '測試' + k, '測試' + k, '測試' + k));
      return out;
    };
    const mk9 = async (name, withReview) => {
      const file = path.join(outDir, name);
      fs.writeFileSync(file, await xlsx.addSheets(await xlsx.open(await xlsx.build([head9].concat(body(withReview)), 'Scenario')), [{ name: 'info', rows: INFO5 }]));
      return file;
    };
    const openImport = async (file) => {
      const [chooser] = await Promise.all([page.waitForEvent('filechooser'), (async () => { await page.click('#btn-projects'); await page.click('dialog button:has-text("導入新的 Excel")'); })()]);
      await chooser.setFiles(file);
      await page.waitForSelector('dialog .dlg-foot button.primary');   // 統一表的對話框裡沒有顏色、階段的按鈕，等「開始」出現
    };
    const chipTexts = () => page.$$eval('dialog .chip-btn', (els) => els.filter((e) => e.offsetParent).map((e) => e.textContent));
    // 組員拿到的回看表格：回看留檔列是空的，走平常的流程——要選顏色和階段，沒有「統一」，大表格沒有「全部」
    await openImport(await mk9('review9.xlsx', false));
    assert.deepEqual([(await chipTexts()).includes('統一'), (await chipTexts()).includes('全部'), (await chipTexts()).includes('回看'), await page.isVisible('#unify-line')], [false, false, true, false], '回看留檔是空的表格不能出現統一');
    // 選顏色的按鈕上帶小色塊：認得的名字是它的顏色，認不出的名字（月白）是斜紋
    assert.deepEqual(await page.$$eval('dialog .chip-btn', (els) => els.filter((e) => e.querySelector('i.csw')).map((e) => [e.textContent.split(' ')[0], getComputedStyle(e.querySelector('i.csw')).backgroundColor, e.querySelector('i.csw').classList.contains('unknown')])),
      [['紅色', 'rgb(217, 83, 79)', false], ['月白', 'rgba(0, 0, 0, 0)', true], ['橙色', 'rgb(240, 138, 36)', false]]);
    // 一般組員的稿件（不是統一階段）：沒有色條，行號列頭的小窗裡只有 file，沒有顏色
    assert.equal(await page.$$eval('#grid .c-no.rc', (els) => els.length), 0, '統一以外的階段不能有色條');
    await page.click('dialog .dlg-head .x');
    assert.notEqual(await S(() => BC.app.S.proj.stage), 'unify');
    await page.click('#hf-no');
    assert.deepEqual([await page.$$eval('.no-pop #np-files .np-item', (els) => els.length > 1), await page.$$eval('.no-pop #np-colors', (els) => els.length)], [true, 0], '一般組員只有 file 篩選，沒有顏色篩選');
    await page.keyboard.press('Escape');
    // 匯總好的統一表：不用選顏色和階段（對話框裡根本不列），直接就是全部顏色、統一階段
    const unifyFile = await mk9('unify.xlsx', true);
    await openImport(unifyFile);
    assert.deepEqual(await chipTexts(), [], '統一表的導入對話框裡不應該有顏色和階段的選項');
    assert.ok(/統一用的表格/.test(await page.textContent('#unify-line')) && /共 1104 行/.test(await page.textContent('#unify-line')), await page.textContent('#unify-line'));
    await page.screenshot({ path: path.join(outDir, 'import_unify.png') });
    await page.click('dialog .dlg-foot button.primary');
    await page.waitForFunction(() => document.getElementById('proj-name').textContent === 'unify・統一', null, { timeout: 60000 });
    await waitSaved(/已保存/);
    assert.equal(await page.textContent('#stage-badge'), '統一');
    assert.equal(await page.isVisible('#btn-weekly'), false, '統一階段沒有週報');
    // 階段的牌子有自己的顏色；「我的稿件」裡每份稿件都帶階段牌子，目前打開的那一份是整行的樣子，不再是牌子
    {
      const color = (sel) => page.$eval(sel, (e) => getComputedStyle(e).backgroundColor);
      assert.equal(await color('#stage-badge'), 'rgb(164, 71, 60)', '統一的牌子是紅褐色');
      await page.click('#btn-projects');
      await page.waitForSelector('dialog .item.cur');
      const items = await page.$$eval('dialog .list .item', (els) => els.map((e) => ({ cur: e.classList.contains('cur'), badge: (e.querySelector('.badge') || {}).textContent || '', bg: e.querySelector('.badge') ? getComputedStyle(e.querySelector('.badge')).backgroundColor : '', now: !!e.querySelector('.cur-text'), text: e.textContent })));
      assert.equal(items.filter((x) => x.cur).length, 1);
      assert.deepEqual([items.find((x) => x.cur).badge, items.find((x) => x.cur).now, /目前打開/.test(items.find((x) => x.cur).text), items.some((x) => /正在翻/.test(x.text))], ['統一', true, true, false]);
      const kinds = new Map(items.filter((x) => x.badge).map((x) => [x.badge, x.bg]));
      assert.ok(kinds.size >= 2 && new Set(kinds.values()).size === kinds.size, '不同階段的牌子顏色要不同：' + JSON.stringify([...kinds]));
      await page.screenshot({ path: path.join(outDir, 'projects_stage.png') });
      await page.click('dialog .dlg-head .x');
    }
    const U = (fn, arg) => S(fn, arg);
    assert.deepEqual(await U(() => [BC.app.S.rows.length, BC.app.S.rows.filter((r) => r.lock).length, BC.app.S.rows[2].v3, BC.app.S.rows[0].v2]), [1104, 0, '訂立計畫', '您好'], '全部顏色都收進來、什麼都不鎖、三個留檔都讀到');
    assert.ok((await page.textContent('#grid-head')).includes('回看稿') && (await page.textContent('#hf-zh')).includes('統一'));
    assert.equal(await rowLoc(0).locator('.c-proof.changed').count(), 1, '回看相對校對改過的行，對照稿要標出來');
    // 查錯詞庫時項目標籤 alpha 換成 fin_alpha：只標 fin_alpha 的「計畫」報錯，只標 alpha 的「軟件」不報
    assert.deepEqual(await U(() => [2, 3].map((i) => BC.app.S.rows[i].zm.filter((m) => m.type === 'err').map((m) => m.word))), [['計畫'], []]);
    // 抄作業行照常算進度；不同顏色之間相同原文的譯文不一致也要提示
    assert.deepEqual(await U(() => [BC.grid.status(BC.app.S.rows[2]).skip, BC.grid.status(BC.app.S.rows[0]).conflict, BC.grid.status(BC.app.S.rows[1]).conflict]), [false, true, true]);
    assert.equal(await page.$eval('#filter option[value=unifyChanged]', (e) => e.hidden), false);
    // 「統一改過」是和回看留檔比，不是和導入時比：剛導入、一個字都還沒動，第 4 行（index 3）就已經算改過，改動的字有底色
    assert.deepEqual(await U(() => [0, 1, 3].map((i) => BC.grid.status(BC.app.S.rows[i]).unifyChanged)), [false, false, true]);
    assert.equal(await rowLoc(3).locator('.c-zh.changed').count(), 1);
    assert.deepEqual(await rowLoc(3).locator('.bd .hl-review').evaluateAll((els) => els.map((e) => e.textContent)), ['，已統一']);
    await page.selectOption('#filter', 'unifyChanged');
    assert.deepEqual(await U(() => BC.app.S.rows.filter((r) => !r.el.hidden).map((r) => r.i)), [3]);
    await page.selectOption('#filter', 'all');
    // ---- 每一行的顏色：行號左邊的色條；認不出的名字是斜紋；都不往格子裡加東西（不影響行高） ----
    assert.deepEqual(await U(() => [0, 1, 3].map((i) => BC.app.S.rows[i].color)), ['紅色', '月白', '橙色']);
    assert.deepEqual(await page.$$eval('#grid .row', (els) => els.slice(0, 4).map((e) => { const c = e.querySelector('.c-no'); return [c.classList.contains('rc'), c.classList.contains('unknown'), c.children.length, /rgb\(217, 83, 79\)/.test(getComputedStyle(c).boxShadow), /repeating-linear-gradient/.test(getComputedStyle(c).backgroundImage)]; })),
      [[true, false, 0, true, false], [true, true, 0, false, true], [true, false, 0, true, false], [true, false, 0, false, false]]);
    // ---- 行號列頭的小窗：file 和顏色兩個篩選 ----
    const shownRows = () => U(() => BC.app.S.rows.filter((r) => !r.el.hidden).map((r) => r.i));
    await page.click('#hf-no');
    assert.deepEqual(await page.$$eval('#np-files .np-item', (els) => els.map((e) => e.textContent)), ['全部 file1104', 'f12', 'f22', 'f31100']);
    assert.deepEqual(await page.$$eval('#np-colors .np-item', (els) => els.map((e) => e.textContent)), ['全部顏色1104', '紅色2', '月白1', '橙色1101']);
    await page.fill('#in-ffile', 'f2');
    assert.deepEqual(await page.$$eval('#np-files .np-item', (els) => els.map((e) => e.textContent)), ['f22']);
    await page.keyboard.press('Enter');
    assert.deepEqual(await shownRows(), [2, 3]);
    assert.ok(await page.$eval('#hf-no', (e) => e.classList.contains('on')) && /file「f2」/.test(await page.textContent('#shown')), await page.textContent('#shown'));
    await page.click('#np-colors .np-item:has-text("紅色")');
    assert.deepEqual(await shownRows(), [2], 'file 和顏色兩個篩選可以疊加');
    assert.ok(/file「f2」、顏色「紅色」/.test(await page.textContent('#shown')), await page.textContent('#shown'));
    await page.screenshot({ path: path.join(outDir, 'unify_filter.png'), clip: { x: 0, y: 0, width: 1500, height: 520 } });
    await page.click('#np-clear');
    assert.equal((await shownRows()).length, 1104);
    await page.click('#np-colors .np-item:has-text("月白")');
    assert.deepEqual(await shownRows(), [1]);
    await page.keyboard.press('Escape');
    assert.equal(await page.$$eval('.no-pop', (els) => els.length), 0, 'Esc 收起小窗');
    await page.click('#btn-clear-filters');
    assert.deepEqual([(await shownRows()).length, await U(() => BC.app.S.fcolor + BC.app.S.ffile), await page.$eval('#hf-no', (e) => e.classList.contains('on'))], [1104, '', false]);
    // ---- 右側面板「各階段的稿」：初翻、校對、回看、現在；初翻上方是負責顏色 ----
    await rowLoc(0).locator('textarea').click();
    assert.deepEqual(await page.$$eval('#panel .ver', (els) => els.map((e) => e.textContent)), ['初翻您好', '校對和初翻相同', '回看你好', '現在和回看相同']);
    assert.deepEqual(await page.$$eval('#panel .ver .hl-proof', (els) => els.map((e) => e.textContent)), ['你']);
    assert.deepEqual(await page.$eval('#panel', (e) => { const by = e.querySelector('.ver-by'), first = e.querySelector('.ver'); return [by.textContent, !!by.querySelector('i.csw.rc'), by.getBoundingClientRect().bottom <= first.getBoundingClientRect().top + 1]; }), ['紅色', true, true], '負責顏色在初翻的上方，單獨一行');
    await page.screenshot({ path: path.join(outDir, 'unify_panel.png') });
    await rowLoc(1).locator('textarea').click();
    await page.keyboard.press('Control+A');
    await page.keyboard.insertText('#Color[23]你好');
    await page.keyboard.press('Tab');
    assert.deepEqual(await U(() => [BC.grid.status(BC.app.S.rows[0]).conflict, BC.grid.status(BC.app.S.rows[1]).unifyChanged]), [false, true]);
    assert.equal(await rowLoc(1).locator('.c-zh.changed').count(), 1);
    await page.screenshot({ path: path.join(outDir, 'unify.png'), clip: { x: 0, y: 0, width: 1500, height: 420 } });
    // 導出：只寫改過的「繁中翻譯」，三個留檔列一格都不動
    const out = await exportTo('unify_out.xlsx'), src = await sheetOf(unifyFile);
    assert.equal(out.get(3)[5], '#Color[23]你好');
    let touched = 0;
    for (const [r, c] of out) for (const k of [0, 1, 2, 3, 4, 6, 7, 8]) if ((c[k] || '') !== ((src.get(r) || [])[k] || '')) touched++;
    for (const [r, c] of out) if (r !== 3 && (c[5] || '') !== ((src.get(r) || [])[5] || '')) touched++;
    assert.equal(touched, 0, '統一導出只能動改過的那一格');
    assert.match(exportTo.lastName, /^unify_統一_\d{4}-\d{4}\.xlsx$/, '統一階段的文件名沒有顏色：' + exportTo.lastName);
    log('統一', '選項只在回看留檔有內容時出現；全部顏色 ' + (await U(() => BC.app.S.rows.length)) + ' 行；導出只動 1 格');
    // ---- 刪掉了什麼：加的字有底色，刪的字看不見，所以在刪除的位置留紅色小記號，鼠標放上去看 ----
    const cuts = (i) => U((k) => BC.app.S.rows[k].zm.filter((m) => ['swap', 'cut', 'cutEnd'].includes(m.type)).map((m) => [m.type, BC.app.S.rows[k].zh.slice(m.s, m.e), m.tip]), i);
    assert.deepEqual(await cuts(1), [['swap', '你好', '原來是：哈囉']], '換掉的字：標在換上去的字上');
    assert.deepEqual(await cuts(3), [], '只是加了字的不標');
    assert.equal(await rowLoc(1).locator('.bd .xswap').evaluate((e) => [e.textContent, /inset/.test(getComputedStyle(e).boxShadow), e.classList.contains('hl-review')].join('|')), '你好|true|true');
    {
      // 譯文格上面蓋著透明的輸入框，鼠標實際落在輸入框上；工具是按鼠標的位置去找底下的標記的，所以直接把鼠標移到那個位置
      const box = await rowLoc(1).locator('.bd .xswap').boundingBox();
      await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
      await page.mouse.move(box.x + box.width / 2 + 1, box.y + box.height / 2);
    }
    await page.waitForSelector('#tip:visible');
    assert.ok((await page.textContent('#tip')).includes('原來是：哈囉'), await page.textContent('#tip'));
    await page.mouse.move(5, 5);
    await U(() => BC.grid.setZh(BC.app.S.rows[2], '訂立畫'));        // 回看稿「訂立計畫」，刪掉中間的「計」
    assert.deepEqual(await cuts(2), [['cut', '畫', '這裡刪掉了：計']]);
    await U(() => BC.grid.setZh(BC.app.S.rows[2], '訂立'));          // 刪掉句尾的「計畫」
    assert.deepEqual(await cuts(2), [['cutEnd', '立', '後面刪掉了：計畫']]);
    assert.equal(await rowLoc(2).locator('.bd .xcut-end').count(), 1);
    // 記號要真的畫在畫面上：有寬度、有紅線
    const drawn = (sel) => rowLoc(2).locator('.bd ' + sel).evaluateAll((els) => els.map((e) => [e.textContent, e.getBoundingClientRect().width > 3, /inset/.test(getComputedStyle(e).boxShadow)]));
    assert.deepEqual(await drawn('.xcut-end'), [['立', true, true]]);
    await U(() => BC.grid.setZh(BC.app.S.rows[2], '訂立畫'));
    assert.deepEqual(await drawn('.xcut'), [['畫', true, true]]);
    // 刪的字正好在換行前：換行在畫面上沒有寬度，記號要掛到同一行前面的字上
    await U(() => { const r = BC.app.S.rows[2]; r.v3 = '訂立啊\n計畫'; BC.grid.setZh(r, '訂立\n計畫'); });
    assert.deepEqual(await cuts(2), [['cutEnd', '立', '這一行末尾刪掉了：啊']]);
    assert.deepEqual(await drawn('.xcut-end'), [['立', true, true]]);
    // 標點換成了換行
    await U(() => { const r = BC.app.S.rows[2]; r.v3 = '訂立，計畫'; BC.grid.setZh(r, '訂立\n計畫'); });
    assert.deepEqual(await cuts(2), [['cutEnd', '立', '原來是：，（現在是換行）']]);
    // 譯文以換行結尾、刪的在最後；刪的是空格
    await U(() => { const r = BC.app.S.rows[2]; r.v3 = '訂立\n\u3000 啊'; BC.grid.setZh(r, '訂立\n'); });
    assert.deepEqual(await cuts(2), [['cutEnd', '立', '後面刪掉了：□␣啊']]);
    // 同一個字前面、後面都刪過：兩邊的紅線都要在
    await U(() => { const r = BC.app.S.rows[2]; r.v3 = '啊好啊'; BC.grid.setZh(r, '好'); });
    assert.deepEqual((await cuts(2)).map((m) => m[0]).sort(), ['cut', 'cutEnd']);
    assert.equal(await rowLoc(2).locator('.bd .xcut.xcut-end').evaluate((e) => getComputedStyle(e).boxShadow.split('inset').length - 1), 2, '左右兩道紅線都要畫出來');
    await U(() => { const r = BC.app.S.rows[2]; r.v3 = '訂立計畫'; BC.grid.setZh(r, '訂立'); });
    await U(() => BC.grid.setZh(BC.app.S.rows[2], ''));              // 整格刪空：沒有字可掛，不標，也不能報錯
    assert.deepEqual(await cuts(2), []);
    await U(() => BC.grid.setZh(BC.app.S.rows[2], '訂立計畫'));      // 改回和回看稿一樣：記號消失
    assert.deepEqual([await cuts(2), await rowLoc(2).locator('.bd .xcut, .bd .xcut-end, .bd .xswap').count()], [[], 0]);
    // 記號不改變字的位置：有記號和沒記號時，同一段文字的寬度一樣
    assert.equal(await page.evaluate(() => { const mk = (cls) => { const s = document.createElement('span'); s.className = cls; s.textContent = '你好'; document.querySelector('#grid .c-zh .bd').append(s); const w = s.getBoundingClientRect().width; s.remove(); return w; }; return mk('') === mk('xswap') && mk('') === mk('xcut') && mk('') === mk('xcut-end'); }), true, '記號不能改變字寬');
    await page.screenshot({ path: path.join(outDir, 'unify_cut.png'), clip: { x: 0, y: 0, width: 1500, height: 420 } });
    // 沒有回看稿的行（回看留檔是空的）：對照稿直說沒有，不能顯示成「回看把整句刪了」
    await U(() => BC.grid.showRow(BC.app.S.rows[1103]));
    await rowLoc(1103).locator('textarea').click();
    assert.equal(await rowLoc(1103).locator('.c-proof').textContent(), '（沒有回看稿）');
    assert.deepEqual(await page.$$eval('#panel .ver', (els) => els.map((e) => e.textContent)), ['初翻測試1099', '校對和初翻相同', '回看（沒有回看稿）', '現在測試1099']);
    assert.equal(await U(() => BC.grid.status(BC.app.S.rows[1103]).unifyChanged), false, '沒有回看稿的行不算統一改過');
    // 矮的窗口裡小窗不能伸到窗口外面
    await page.setViewportSize({ width: 1500, height: 420 });
    await page.click('#hf-no');
    assert.ok(await page.$eval('.no-pop', (e) => e.getBoundingClientRect().bottom <= innerHeight && e.scrollHeight > e.clientHeight), '小窗要留在窗口裡並且可以滾');
    await page.keyboard.press('Escape');
    await page.setViewportSize({ width: 1500, height: 900 });
    // 統一表裡標籤列是【話者】的行：導入時也鎖上（統一階段不按「看過」算進度，所以不記看過）
    const spFile = path.join(outDir, 'unifysp.xlsx');
    fs.writeFileSync(spFile, await xlsx.addSheets(await xlsx.open(await xlsx.build([head9,
      ['f1', '紅色', '【話者】', '', '玄徳', '玄德', '玄德', '玄德', '玄德'],
      ['f1', '橙色', '玄德', '', 'こんにちは', '你好', '你好', '您好', '您好']], 'Scenario')), [{ name: 'info', rows: INFO5 }]));
    await openImport(spFile);
    await page.click('dialog .dlg-foot button.primary');
    await page.waitForFunction(() => document.getElementById('proj-name').textContent === 'unifysp・統一', null, { timeout: 60000 });
    await waitSaved(/已保存/);
    assert.deepEqual(await S(() => BC.app.S.rows.map((r) => [r.lock, r.seen])), [[true, false], [false, false]], '統一階段：話者行鎖上，別的行不鎖');
  }
  // 灰色原文的空格裡插入控制碼：只放進控制碼，不能連整句原文一起存；用懸浮框插到別的行時插在末尾，不用很久以前的光標位置
  {
    const line = (ja) => ['f', '紅色', '', '', ja, '', '', '', ''];
    const g = await mk('codes2.xlsx', [line('#Name[1]こんにちは'), line('さようなら'), line('#Scale[1.2]おはよう')]);
    await importFile(g, '初翻', true);
    {
      // 初翻階段的週報：1 列譯文；格子裡顯示的灰色原文不是譯文，週報裡是空的
      const w = await weekly('weekly_first.xlsx');
      assert.match(w.name, /^codes2_紅色_初翻_週報_/);
      assert.deepEqual([...w.rows.values()], [['file', '標籤', '原文', '初翻'], ['f', '', '#Name[1]こんにちは'], ['f', '', 'さようなら'], ['f', '', '#Scale[1.2]おはよう']].map((c, k) => (k ? c : c)), JSON.stringify([...w.rows.values()]));
    }
    {
      // 按鍵和 Excel 一樣：Enter 到下一行、Shift+Enter 到上一行。Enter 不把沒動過的灰色原文存成譯文
      await rowLoc(1).locator('textarea').click();
      assert.deepEqual(await page.$$eval('#panel .p-actions button', (els) => els.map((e) => [e.textContent, e.querySelectorAll('svg').length])), [['直接採用原文', 0], ['鎖定這一行', 1]], '右側兩個按鈕；鎖定的那個前面有鎖的圖標');
      await page.keyboard.press('Enter');
      assert.deepEqual(await S(() => [BC.app.S.active.i, BC.app.S.rows[1].zh]), [2, ''], 'Enter 到下一行，灰色原文不算譯文');
      await page.keyboard.press('Shift+Enter');
      assert.deepEqual(await S(() => [BC.app.S.active.i, BC.app.S.rows[2].zh]), [1, '']);
      // 初翻階段沒有「已看」和「未看」
      assert.ok(/^已譯 /.test(await page.textContent('#progress')) && !(await page.isVisible('#btn-next-unseen')), await page.textContent('#progress'));
      await page.evaluate(() => document.activeElement.blur());
    }
    const hoverInsert = async (n, code) => {
      await rowLoc(n).locator('.c-ja .cd', { hasText: code }).hover();
      await page.waitForSelector('#tip:visible button:has-text("插入到譯文")');
      await page.click('#tip button:has-text("插入到譯文")');
    };
    await rowLoc(2).locator('textarea').click();
    await page.keyboard.press('Control+End');
    assert.equal(await S(() => BC.app.S.rows[2].ghosting && BC.app.S.rows[2].zh === ''), true);
    await hoverInsert(2, '#Scale[1.2]');
    assert.equal(await S(() => BC.app.S.rows[2].zh), '#Scale[1.2]', '光標在沒動過的灰色原文裡插入控制碼，只能放進控制碼');
    await rowLoc(0).locator('textarea').click();
    await page.keyboard.press('Control+A');
    await page.keyboard.insertText('甲乙丙丁');
    await page.keyboard.press('Home');
    await rowLoc(1).locator('.c-ja').click();
    await rowLoc(2).locator('textarea').click();
    await hoverInsert(0, '#Name[1]');
    assert.equal(await S(() => BC.app.S.rows[0].zh), '甲乙丙丁#Name[1]', '插到別的行時插在末尾');
    // 輸入法選字期間（拼音還沒變成字）：不把拼音當成譯文、右上角的字數不跳；格子照選字前的樣子，不顯示拼音、光標藏起來。
    // 選定後才存下；取消則恢復原樣。用瀏覽器的調試接口模擬輸入法
    {
      const ime = await page.context().newCDPSession(page);
      const panelCount = async () => (/譯文：[^\n]*?行/.exec(await page.textContent('#panel')) || [''])[0];
      await rowLoc(0).locator('textarea').click();
      await page.keyboard.press('Control+End');
      const before = [await S(() => BC.app.S.rows[0].zh), await panelCount()];
      for (const text of ['n', 'ni', 'nih', 'niha', 'nihao']) {
        await ime.send('Input.imeSetComposition', { text, selectionStart: text.length, selectionEnd: text.length });
        assert.deepEqual([await S(() => BC.app.S.rows[0].zh), await panelCount()], before, '選字期間譯文和字數都不能變（打到 ' + text + '）');
      }
      const imeLook = () => rowLoc(0).evaluate((el) => [el.querySelector('.bd').textContent.replace('\u200b', ''), getComputedStyle(el.querySelector('textarea')).caretColor]);
      assert.deepEqual(await imeLook(), [before[0], 'rgba(0, 0, 0, 0)'], '選字期間格子裡不顯示拼音，光標藏起來');
      await page.screenshot({ path: path.join(outDir, 'ime_composing.png') });
      await ime.send('Input.insertText', { text: '你好' });
      await page.waitForFunction(() => BC.app.S.rows[0].zh === '甲乙丙丁#Name[1]你好');
      assert.notEqual(await panelCount(), before[1], '選定之後字數才更新');
      assert.notEqual((await imeLook())[1], 'rgba(0, 0, 0, 0)', '選定之後光標回來');
      // 灰色原文的空格裡選字又取消：仍然是空格
      await rowLoc(1).locator('textarea').click();
      await page.keyboard.press('Control+End');
      await ime.send('Input.imeSetComposition', { text: 'zai', selectionStart: 3, selectionEnd: 3 });
      assert.equal(await S(() => BC.app.S.rows[1].zh), '');
      await ime.send('Input.imeSetComposition', { text: '', selectionStart: 0, selectionEnd: 0 });
      await page.waitForFunction(() => !BC.app.S.rows[1].composing);
      assert.deepEqual(await S(() => [BC.app.S.rows[1].zh, BC.app.S.rows[1].ta.value === BC.app.S.rows[1].ja]), ['', true], '選字取消後灰色原文的格子仍然是空的');
      // 選字還沒結束就點到別的格子：已經在輸入框裡的內容照正常輸入處理，不會留下沒人管的狀態
      await ime.send('Input.imeSetComposition', { text: 'jian', selectionStart: 4, selectionEnd: 4 });
      await rowLoc(2).locator('textarea').click();
      assert.equal(await S(() => BC.app.S.rows[1].composing), false);
      await S(() => { if (BC.app.S.rows[1].zh !== '') BC.grid.setZh(BC.app.S.rows[1], ''); });
      await ime.detach();
    }
    // 淡化的樣子：控制碼和注音外殼換成淡色；虛線只給原文列的控制碼
    {
      const look = (n, sel) => rowLoc(n).locator(sel).first().evaluate((e) => { const c = getComputedStyle(e); return [c.color, c.textDecorationLine]; });
      const body = await page.evaluate(() => getComputedStyle(document.querySelector('#grid .row .c-ja')).color);
      const jaCode = await look(0, '.c-ja .cdc'), zhCode = await look(0, '.c-zh .bd .cd');
      assert.ok(jaCode[0] !== body && jaCode[1].includes('underline'), '原文列的控制碼：淡色加虛線 ' + jaCode);
      assert.ok(zhCode[0] !== body && !zhCode[1].includes('underline'), '譯文裡的控制碼：只變淡，沒有線 ' + zhCode);
    }
    await page.keyboard.press('Tab');
    await waitSaved(/已保存/);
  }

  // 六萬行時打開稿件的耗時：同步佔用（界面卡住的時間）、第一屏畫出來、全部行就位
  {
    const perf = await page.evaluate(async () => {
      if (document.activeElement && document.activeElement.blur) document.activeElement.blur();   // 光標先離開表格，再換數據
      const A = BC.app.S, keep = A.rows, big = [];
      while (big.length < 60000) for (const r of keep) { if (big.length >= 60000) break; big.push(Object.assign({}, r, { i: big.length, el: null, ta: null, rendered: false })); }
      A.rows = big;
      const t = performance.now();
      BC.grid.mount(A);
      const sync = Math.round(performance.now() - t);
      await new Promise((res) => requestAnimationFrame(() => setTimeout(res, 0)));
      const first = Math.round(performance.now() - t);
      while (!big[big.length - 1].el.isConnected) await new Promise((res) => setTimeout(res, 30));
      await new Promise((res) => requestAnimationFrame(() => setTimeout(res, 0)));
      const all = Math.round(performance.now() - t);
      window.__keepRows = keep;
      return { rows: big.length, sync, first, all };
    });
    log('六萬行掛載耗時 ms', JSON.stringify(perf));
    // 六萬行都在頁面裡時佔多少內存（只在 Linux 上讀得到進程的佔用；讀不到就略過）。
    // 這是測試跑到最後的數字，之前開過的稿件多少還留著一些，比只開一份稿件略高
    try {
      const cdp = await browser.newBrowserCDPSession();
      const { processInfo } = await cdp.send('SystemInfo.getProcessInfo');
      const rss = processInfo.filter((p) => p.type === 'renderer').map((p) => { try { return Math.round(+/VmRSS:\s+(\d+)/.exec(fs.readFileSync('/proc/' + p.id + '/status', 'utf8'))[1] / 1024); } catch (e) { return 0; } });
      const heap = await page.evaluate(() => (performance.memory ? Math.round(performance.memory.usedJSHeapSize / 1048576) : null));
      log('六萬行時的內存 MB', JSON.stringify({ jsHeap: heap, rendererRss: Math.max(0, ...rss) }));
    } catch (e) { log('六萬行時的內存', '讀不到：' + e.message); }
    await page.evaluate(() => { const A = BC.app.S; A.rows = window.__keepRows; delete window.__keepRows; BC.grid.mount(A); });
  }
  // ---------- Ctrl+數字 套用右側的譯文：原文相同的其他行在前、相似句在後；一種譯文只編一個號；快捷鍵寫在「套用」按鈕上 ----------
  {
    const line = (ja, zh) => ['f', '紅色', '', '', ja, zh || '', '', '', ''];
    const f = await mk('picks.xlsx', [line('ワンワン！'), line('ワンワン！', '汪汪！'), line('ワンワン！', '汪汪！'), line('ワンワン！'), line('ワンワンワン！', '汪汪汪！'), line('ワンワン！', '汪！汪！')]);
    await importFile(f, '校對');
    await rowLoc(0).locator('textarea').click();
    await page.waitForFunction(() => /Ctrl\+3/.test(document.getElementById('panel').textContent), null, { timeout: 10000 });
    const btns = () => page.$$eval('#panel .sim', (els) => els.map((e) => { const b = e.querySelector('button.mini'); return [e.querySelector('.sim-zh').textContent, b ? b.textContent : null]; }));
    assert.deepEqual(await btns(), [['汪汪！', '套用Ctrl+1'], ['汪！汪！', '套用Ctrl+2'], ['汪汪汪！', '套用Ctrl+3']],
      '原文相同的在前，相同的譯文合成一張卡片，相似句接著編');
    // 相同譯文的兩行合在一張卡片上，行號都列出來；沒翻譯的那一行不展開成卡片，合成最後一行小字
    assert.deepEqual(await page.$$eval('#panel .sim .dup-rows', (els) => els.map((e) => e.textContent)), ['第 3、4 行', '第 7 行']);
    assert.equal(await page.textContent('#panel .dup-todo'), '未翻譯 1 行：第 5 行');
    assert.ok(/共 4 行/.test(await page.textContent('#panel')), '標題上仍然是總行數');
    await page.click('#panel .sim .dup-rows button:has-text("4")');
    assert.equal(await S(() => BC.app.S.active.i), 2, '點卡片上的行號跳到那一行');
    await rowLoc(0).locator('textarea').click();
    await page.waitForFunction(() => /Ctrl\+3/.test(document.getElementById('panel').textContent), null, { timeout: 10000 });
    await page.keyboard.press('Control+3');
    assert.equal(await S(() => BC.app.S.rows[0].zh), '汪汪汪！', 'Ctrl+3 套用相似句的譯文');
    await page.keyboard.press('Control+2');
    assert.equal(await S(() => BC.app.S.rows[0].zh), '汪！汪！', 'Ctrl+2 套用原文相同的那一行的譯文');
    await page.keyboard.press('Control+9');
    assert.equal(await S(() => BC.app.S.rows[0].zh), '汪！汪！', '沒有第 9 個：什麼都不做');
    // 按完之後面板上的編號就是下一次按鍵會用的編號（和看到的一致）
    const shown = await btns(), n = shown.find((x) => x[0] === '汪汪！' && x[1]);
    await page.keyboard.press('Control+' + n[1].replace('套用Ctrl+', ''));
    assert.equal(await S(() => BC.app.S.rows[0].zh), '汪汪！', '按鈕上寫的是幾，按幾就套用哪一個');
    // 鎖定的行不能套用
    await page.keyboard.press('Control+l');
    assert.ok((await btns()).every((x) => x[1] === null), '鎖定後沒有套用按鈕');
    await page.keyboard.press('Control+1'); await page.keyboard.press('Control+2');
    assert.equal(await S(() => BC.app.S.rows[0].zh), '汪汪！', '鎖定的行按快捷鍵也不改');
    await page.keyboard.press('Control+l');
    await page.screenshot({ path: path.join(outDir, 'picks.png') });
    await page.evaluate(() => document.activeElement.blur());
    log('套用的快捷鍵', JSON.stringify(shown));
  }
  // ---------- 不用翻的原文：只由引號、括號、問號歎號、成對的省略號和破折號等組成的，光標經過就成為譯文 ----------
  {
    const line = (ja) => ['f', '紅色', '', '', ja, '', '', '', ''];
    const JA = ['「……！」', '……', '…', '――', '【女主名】？', 'こんにちは', '（——）♪～', '———', 'おはよう', 'さようなら', '？？'];
    const f = await mk('pass.xlsx', JA.map(line));
    await importFile(f, '初翻', true);                    // 開著「空格顯示原文」
    await rowLoc(0).locator('textarea').click();
    assert.equal(await S(() => BC.app.S.rows[0].zh), '', '人還停在上面時不算');
    for (let k = 0; k < 8; k++) await page.keyboard.press('Enter');     // 走過前 8 行，停在第 9 行上
    await page.evaluate(() => document.activeElement.blur());
    assert.deepEqual(await S(() => BC.app.S.rows.map((r) => r.zh)), ['「……！」', '……', '', '', '【女主名】？', '', '（——）♪～', '', '', '', ''],
      '符合的照用原文；單個省略號、日文破折號、要翻的句子、奇數個破折號都仍然是空的');
    // 手動改過再改回和原文一樣：算譯文（漢字一樣的詞要求刪掉重打）。撤銷回原文的不算
    await rowLoc(5).locator('textarea').click();
    await page.keyboard.press('End');
    await page.keyboard.press('Backspace');           // 刪掉最後一個字
    await page.keyboard.insertText('は');             // 再打回去，和原文一模一樣
    await page.keyboard.press('Enter');
    assert.equal(await S(() => BC.app.S.rows[5].zh), 'こんにちは', '刪了又打回去：算譯文');
    // 下面每種情況各用一行還沒動過的（存過譯文的格子清空後不再顯示灰色原文，不能拿同一行反覆試）
    await rowLoc(3).locator('textarea').click();      // 原文「――」
    await page.keyboard.press('End');
    await page.keyboard.insertText('啊');
    await page.keyboard.press('Backspace');           // 加了字又用退格刪掉：也是手動改過
    await page.keyboard.press('Enter');
    assert.equal(await S(() => BC.app.S.rows[3].zh), '――', '加了字又刪掉：算譯文');
    await rowLoc(2).locator('textarea').click();      // 原文「…」
    await page.keyboard.press('End');
    await page.keyboard.insertText('啊');
    await page.keyboard.press('Control+z');           // 撤銷回原文：反悔，不算
    assert.equal(await page.evaluate(() => document.activeElement.value), '…');
    await page.keyboard.press('Enter');
    assert.equal(await S(() => BC.app.S.rows[2].zh), '', '打了字又撤銷回原文：仍然是空的');
    await rowLoc(7).locator('textarea').click();      // 原文「———」，沒動過
    await page.keyboard.press('Shift+Enter');
    assert.equal(await S(() => BC.app.S.rows[7].zh), '', '只是光標經過：仍然是空的');
    // 選中整句原文、不先刪，直接打出一模一樣的字：內容從頭到尾沒變過，但確實動手打了，算譯文
    await rowLoc(8).locator('textarea').click();
    await page.keyboard.press('Control+A');
    await page.keyboard.insertText('おはよう');
    await page.keyboard.press('Enter');
    assert.equal(await S(() => BC.app.S.rows[8].zh), 'おはよう', '選中原文直接重打成一樣的：算譯文');
    // 手動改回成和原文一樣之後，再打字又撤銷：撤回到的是已經算數的譯文，不能作廢
    await rowLoc(9).locator('textarea').click();
    await page.keyboard.press('End');
    await page.keyboard.press('Backspace');
    await page.keyboard.insertText('ら');
    await page.keyboard.insertText('X');
    await page.keyboard.press('Control+z');
    assert.equal(await page.evaluate(() => document.activeElement.value), 'さようなら');
    await page.keyboard.press('Enter');
    assert.equal(await S(() => BC.app.S.rows[9].zh), 'さようなら', '改回原文後再打字又撤銷：仍然是譯文');
    // 停在不用翻的格子上，直接去點右側的備註框：要點得進去，打的字要在（那一格同時被採用成譯文）
    await rowLoc(10).locator('textarea').click();
    await page.click('#panel .note-box');
    await page.keyboard.insertText('備註字');
    assert.deepEqual(await page.evaluate(() => [document.activeElement.classList.contains('note-box'), document.activeElement.value]), [true, '備註字'], '從不用翻的格子點到備註框，焦點和打的字都不能丟');
    assert.equal(await S(() => BC.app.S.rows[10].zh), '？？');
    await page.evaluate(() => document.activeElement.blur());
    // Ctrl+Alt+Enter 不是「直接採用原文」
    await rowLoc(2).locator('textarea').click();
    await page.keyboard.press('Control+Alt+Enter');
    await page.keyboard.press('Shift+Enter');
    assert.equal(await S(() => BC.app.S.rows[2].zh), '', 'Ctrl+Alt+Enter 不能把灰色原文存成譯文');
    // 譯文裡奇數個的省略號、中文破折號是紅色的格式錯誤
    await S(() => { BC.grid.setZh(BC.app.S.rows[5], '你好…再見———'); });
    assert.deepEqual(await S(() => BC.app.S.rows[5].fmt.filter((x) => /成對/.test(x))), ['省略號要成對出現（……）：有 1 處是奇數個', '破折號要成對出現（——）：有 1 處是奇數個']);
    assert.deepEqual(await S(() => [BC.grid.status(BC.app.S.rows[5]).fmt, BC.grid.status(BC.app.S.rows[0]).fmt]), [true, false]);
    await S(() => { BC.grid.setZh(BC.app.S.rows[5], '你好……再見——'); });
    assert.deepEqual(await S(() => BC.app.S.rows[5].fmt.filter((x) => /成對/.test(x))), []);
    // 關著「空格顯示原文」時不生效：格子是空的，光標經過不能自己冒出內容
    await page.click('#btn-ghost');
    await S(() => { const r = BC.app.S.rows[1]; BC.grid.setZh(r, ''); });
    await rowLoc(1).locator('textarea').click();
    await page.keyboard.press('Enter');
    assert.equal(await S(() => BC.app.S.rows[1].zh), '', '關著顯示原文時光標經過不填內容');
    await page.click('#btn-ghost');
    log('不用翻的原文', '光標經過即成為譯文；奇數個省略號、破折號報格式錯誤');
  }
  // ---------- 標籤列是「話者」「保留原文」的行（帶不帶【】都認，只認繁體）：每個階段導入時都鎖上；校對、回看直接算看過 ----------
  {
    const f = await mk('speaker.xlsx', [
      ['f', '紅色', '【話者】', '', '玄徳', '玄德', '', '', ''],          // 話者行，譯名已填
      ['f', '紅色', '【話者】', '', '孟徳', '', '', '', ''],              // 話者行，還沒有譯名：不鎖，要人來填
      ['f', '紅色', '玄德', '', '一行目', '初翻稿', '', '', ''],          // 普通的行
      ['f', '紅色', '【話者】玄德', '', '二行目', '初翻稿二', '', '', ''],  // 標籤不是正好【話者】：不算
      ['f', '紅色', '話者', '', '雲長', '雲長', '', '', ''],              // 不帶【】也認
      ['f', '紅色', '【保留原文】', '', 'ＡＢＣ', 'ＡＢＣ', '', '', ''],    // 保留原文的行
      ['f', '紅色', '保留原文', '', 'ＤＥＦ', 'ＤＥＦ', '', '', ''],
      ['f', '紅色', '【话者】', '', '翼徳', '翼德', '', '', ''],          // 簡體的不認
    ]);
    const FIX = [true, false, false, false, true, true, true, false];
    const fixSeen = FIX.map((x) => [x, x]), fixOnly = FIX.map((x) => [x, false]);
    for (const stageName of ['校對', '回看']) {
      await importFile(f, stageName);
      assert.deepEqual(await S(() => BC.app.S.rows.map((r) => [r.lock, r.seen])), fixSeen, stageName + '：只鎖填好內容的話者行、保留原文行，並算看過');
      assert.match(await page.textContent('#progress'), /^已看 4 \/ 8（50%）/, stageName + '：話者行不用光標走過就算看過');
      // 寫進進度文件，重開頁面後鎖定和看過都還在
      assert.deepEqual(await S(async () => BC.disk.fromCsv(await (await BC.app.S.disk.handle.getFile()).text()).rows.map((r) => [!!r.lock, !!r.seen])), fixSeen, stageName + '：進度文件裡要有鎖定和看過');
      await page.reload();
      await page.waitForSelector('#grid .row .c-zh textarea');
      assert.deepEqual(await S(() => BC.app.S.rows.map((r) => [r.lock, r.seen])), fixSeen, stageName + '：重開後還在');
    }
    // 鎖著的話者行改不了；解鎖之後可以改
    await S(() => BC.grid.setZh(BC.app.S.rows[0], '改不動'));
    assert.equal(await S(() => BC.app.S.rows[0].zh), '玄德');
    await S(() => { const r = BC.app.S.rows[0]; BC.grid.toggleLock(r); BC.grid.setZh(r, '劉備'); });
    assert.equal(await S(() => BC.app.S.rows[0].zh), '劉備');
    await importFile(f, '初翻');
    assert.deepEqual(await S(() => BC.app.S.rows.map((r) => [r.lock, r.seen])), fixOnly, '初翻也一樣：只鎖話者行、保留原文行，別的行有內容也不鎖');
    log('默認鎖定', '每個階段都只鎖填好內容的話者行、保留原文行（帶不帶【】都認，簡體不認）；校對、回看算看過');
  }
  // ---------- 週報裡的「【待統一】」：抄作業的行還沒有譯文時寫上，每個空著的譯文列都寫 ----------
  {
    const f = await mk('weekcopy.xlsx', [
      ['f', '紅色', '', '回看去抄作業', '一行目', '', '', '', ''],                         // 標記在重複標記列，沒翻
      ['f', '紅色', '', '', '二行目', '', '', '', '回看階段請去統一表抄作業'],             // 標記在備註列，稍後解鎖自己翻
      ['f', '紅色', '', '', '三行目', '初翻稿', '', '', ''],                               // 普通的行，有初翻
      ['f', '紅色', '', '', '四行目', '', '', '', ''],                                     // 普通的行，沒翻：留空，不寫待統一
    ]);
    await importFile(f, '校對');
    assert.deepEqual(await S(() => BC.app.S.rows.map((r) => r.lock)), [true, true, false, false], '抄作業的行在校對階段自動鎖上');
    await S(() => { const r = BC.app.S.rows[1]; BC.grid.toggleLock(r); BC.grid.setZh(r, '自己翻了'); });
    const w = await weekly('weekly_copy.xlsx');
    assert.deepEqual([...w.rows.values()].map((c) => c.slice(2)), [['原文', '初翻', '校對'], ['一行目', '【待統一】', '【待統一】'], ['二行目', '【待統一】', '自己翻了'], ['三行目', '初翻稿', '初翻稿'], ['四行目']]);
    // 只寫在週報裡：稿件本身、交稿的表格都不能出現這幾個字
    assert.deepEqual(await S(() => BC.app.S.rows.map((r) => r.zh)), ['', '自己翻了', '初翻稿', '']);
    const out = await exportTo('weekcopy_out.xlsx');
    assert.ok(![...out.values()].some((c) => c.some((v) => String(v || '').includes('待統一'))), '正常導出的表格裡不能有「待統一」');
    log('週報待統一', '抄作業空行每個譯文列都寫；解鎖自己翻的照實導出；稿件和交稿表格不受影響');
    // ---- 校對、回看階段的進度按「看過」算：光標進過就算；抄作業的行不算在內 ----
    await page.evaluate(() => document.activeElement && document.activeElement.blur());
    await S(() => { for (const r of BC.app.S.rows) { r.seen = false; BC.grid.refreshRow(r); } BC.app.updateBar(); });
    const ticks = () => page.$$eval('#grid .row', (els) => els.map((e) => e.querySelectorAll('.p-done').length));
    assert.match(await page.textContent('#progress'), /^已看 0 \/ 2（0%）/, '一打開不能就是 100%');
    assert.deepEqual(await ticks(), [0, 0, 0, 0], '校對階段：格子裡有內容不等於打勾');
    assert.equal(await page.isVisible('#btn-next-unseen'), true);
    {
      // 還有沒看過的行就導出：先問一句（點取消就不導出）
      const asked = new Promise((resolve) => page.once('dialog', (d) => { const m = d.message(); d.dismiss().then(() => resolve(m)); }));
      await page.click('#btn-export');
      assert.match(await asked, /還有 2 行沒看過/);
      await page.waitForTimeout(300);
      assert.equal(await page.$$eval('#export-result', (e) => e.length), 0, '點了取消就不導出');
    }
    // 抄作業的行（index 0、1）進去再離開也不算看過
    await S(() => BC.grid.focusRow(BC.app.S.rows[0], true));
    await S(() => BC.grid.focusRow(BC.app.S.rows[1], true));
    await rowLoc(2).locator('textarea').click();
    assert.deepEqual(await S(() => BC.app.S.rows.map((r) => !!r.seen)), [false, false, false, false], '抄作業的行離開了也不算；人還停在上面的那一行不算看過');
    await page.keyboard.press('Enter');           // 離開第 3 行（index 2），到第 4 行
    await page.waitForFunction(() => /^已看 1 \/ 2（50%）/.test(document.getElementById('progress').textContent));
    assert.deepEqual([await S(() => BC.app.S.active.i), await ticks()], [3, [0, 0, 1, 0]], '離開的那一行打上勾');
    await page.click('#btn-next-unseen');          // 點按鈕時離開了第 4 行，它也算看過了：沒有沒看的行了
    await page.waitForSelector('.toast:has-text("所有行都看過了")');
    await page.waitForFunction(() => /^已看 2 \/ 2（100%）/.test(document.getElementById('progress').textContent));
    assert.deepEqual(await S(() => BC.app.S.rows.map((r) => !!r.seen)), [false, false, true, true], '抄作業的行不算');
    // 「未看」跳到下一個沒看過的行
    await S(() => { const r = BC.app.S.rows[3]; r.seen = false; BC.grid.refreshRow(r); });
    await rowLoc(2).locator('textarea').click();
    await page.click('#btn-next-unseen');
    assert.equal(await S(() => BC.app.S.active.i), 3);
    // Alt+Enter 格內換行；Enter 到下一行
    await rowLoc(2).locator('textarea').click();
    await page.keyboard.press('End');
    await page.keyboard.press('Alt+Enter');
    await page.keyboard.insertText('第二行');
    await page.keyboard.press('Enter');
    assert.deepEqual(await S(() => [BC.app.S.active.i, BC.app.S.rows[2].zh]), [3, '初翻稿\n第二行'], 'Alt+Enter 換行，Enter 到下一行');
    // 「看過」跟著進度文件保存，重新讀出來還在
    await page.keyboard.press('Control+s');
    await waitSaved(/已保存/);
    assert.deepEqual(await page.evaluate(async () => BC.disk.fromCsv(await (await BC.app.S.disk.handle.getFile()).text()).rows.map((r) => r.seen)), [false, false, true, true]);
    // ---- 「看過」不算稿件的內容：比對用的指紋必須和 1.0 的算法一模一樣（瀏覽器裡存著 1.0 算出來的基準） ----
    {
      const sample = [{ r: 2, zh: '你好', note: '', lock: false, ref: '', seen: true }, { r: 3, zh: '', note: '備註\n兩行', lock: true, ref: '參考', seen: false }];
      const v10 = (rows) => { let v = 2166136261; const mix = (s) => { for (let i = 0; i < s.length; i++) v = Math.imul(v ^ s.charCodeAt(i), 16777619) >>> 0; v = Math.imul(v ^ 0x1f, 16777619) >>> 0; };
        for (const r of rows) { mix(String(r.r)); mix(String(r.zh)); mix(String(r.note)); mix(r.lock ? '1' : ''); mix(String(r.ref)); } return rows.length + ':' + v.toString(16); };
      assert.equal(await S((rows) => BC.app.contentHash(rows), sample), v10(sample), '指紋要和 1.0 的算法一致，而且不看「看過」');
      assert.equal(await S((rows) => BC.app.contentHash(rows), sample.map((r) => Object.assign({}, r, { seen: !r.seen }))), v10(sample));
    }
    // 另一台電腦上多看了幾行（文件裡記著看過、這邊沒有）：內容一樣，不能彈出詢問，兩邊的記錄合起來
    // 只改這邊記的，不碰文件（文件裡第 3 行仍然記著看過）
    await S(() => { const R = BC.app.S.rows; R[2].seen = false; BC.grid.refreshRow(R[2]); });
    assert.deepEqual(await page.evaluate(async () => BC.disk.fromCsv(await (await BC.app.S.disk.handle.getFile()).text()).rows.map((r) => r.seen)), [false, false, true, true], '測試的前提：文件裡記著看過');
    await S(() => BC.app.syncDisk());
    assert.deepEqual([await S(() => BC.app.S.rows.map((r) => !!r.seen)), await page.$$eval('dialog[open]', (e) => e.length), await S(() => BC.app.S.disk.ready)], [[false, false, true, true], 0, true], '文件裡的「看過」合進來，不詢問');
    // 這邊看了、還沒寫進文件：同樣不詢問，之後補寫進文件
    await S(async () => { const txt = await (await BC.app.S.disk.handle.getFile()).text(); const w = await BC.app.S.disk.handle.createWritable(); await w.write(txt.replace(/"是"\r\n/g, '""\r\n')); await w.close(); });
    assert.deepEqual(await page.evaluate(async () => BC.disk.fromCsv(await (await BC.app.S.disk.handle.getFile()).text()).rows.map((r) => r.seen)), [false, false, false, false], '測試的前提：文件裡的「看過」已經被抹掉');
    await S(() => BC.app.syncDisk());
    assert.deepEqual([await S(() => BC.app.S.rows.map((r) => !!r.seen)), await page.$$eval('dialog[open]', (e) => e.length)], [[false, false, true, true], 0]);
    await page.keyboard.press('Control+s');
    await waitSaved(/已保存/);
    assert.deepEqual(await page.evaluate(async () => BC.disk.fromCsv(await (await BC.app.S.disk.handle.getFile()).text()).rows.map((r) => r.seen)), [false, false, true, true], '補寫進文件');
    log('已看', '校對階段按看過算進度；未看跳轉；Alt+Enter 換行；記錄隨進度文件保存；不算內容、兩邊合併');
  }
  // ---------- 導出的文件交給下一個人再導入：文件名裡工具加的後綴要去掉，不然每過一手長一段 ----------
  {
    const f = await mk('chain_紅色_初翻_1230-0442_紅色_校對_1231-0910 (1).xlsx', [['f', '紅色', '', '', '一行目', '校對稿', '校對稿', '初翻稿', '']]);
    await importFile(f, '回看', false, 'chain');
    assert.equal(await page.textContent('#proj-name'), 'chain・紅色・回看', '稿件名用去掉後綴的表格名');
    await S(() => BC.grid.setZh(BC.app.S.rows[0], '回看改了'));
    await exportTo('chain_out.xlsx');
    assert.match(exportTo.lastName, /^chain_紅色_回看_\d{4}-\d{4}\.xlsx$/, exportTo.lastName);
    const w = await weekly('chain_weekly.xlsx');
    assert.match(w.name, /^chain_紅色_回看_週報_/);
    // 同一張表、同顏色、同階段再導入一次（哪怕是另一個時間導出的）：撞名，擋住，不覆蓋
    const again = await mk('chain_紅色_校對_0101-0101.xlsx', [['f', '紅色', '', '', '一行目', '另一版', '另一版', '初翻稿', '']]);
    const [chooser] = await Promise.all([page.waitForEvent('filechooser'), (async () => { await page.click('#btn-projects'); await page.click('dialog button:has-text("導入新的 Excel")'); })()]);
    await chooser.setFiles(again);
    await page.click('dialog .chip-btn:has-text("紅色")');
    await page.click('dialog .chip-btn:has-text("回看")');
    await page.click('dialog .dlg-foot button.primary');
    await page.waitForSelector('.toast.error:has-text("已經導入過了")');
    assert.equal(await S(() => BC.app.S.rows[0].zh), '回看改了', '被擋住之後原來的稿件和譯文不變');
    for (let k = 0; k < 3 && await page.$('dialog[open] .dlg-head .x'); k++) await page.click('dialog[open] .dlg-head .x');
    log('文件名後綴', '導入時去掉；稿件名 chain・紅色・回看；再導出 ' + exportTo.lastName);
  }
  // ---------- 兩個標籤頁各開一份不同的稿件：刷新其中一個，要回到它自己的那一份 ----------
  {
    const open = async (name) => { const p = await ctx.newPage(); await p.goto(page_url); await p.waitForSelector('.wd-item'); await p.click('.wd-item:has-text("' + name + '")'); await p.waitForFunction((n) => document.getElementById('proj-name').textContent === n, name, { timeout: 60000 }); return p; };
    const pA = await open('weekcopy・紅色・校對');
    const pB = await open('codes2・紅色・初翻');     // 整個瀏覽器「最後打開的」現在是這一份
    await pA.reload();
    await pA.waitForFunction(() => document.getElementById('proj-name').textContent === 'weekcopy・紅色・校對', null, { timeout: 60000 });
    assert.equal(await pA.$$eval('.toast.error', (e) => e.length), 0, '刷新後回到自己的稿件，不去搶另一個標籤頁的，也不報錯');
    assert.equal(await pB.textContent('#proj-name'), 'codes2・紅色・初翻');
    await pA.close(); await pB.close();
    log('兩個標籤頁', '各開一份，刷新後回到自己的那一份');
  }
  // 「我的稿件」窗口裡存檔文件夾那一行也有「換電腦接著翻？」（稿件開著時看不到首頁，換文件夾是從這裡換的）
  {
    await page.click('#btn-projects');
    await page.click('#btn-projects-sync');
    assert.ok(/不要兩台電腦同時開著同一份稿件/.test(await page.textContent('#sync-guide')));
    for (let k = 0; k < 2; k++) await page.click('dialog[open] >> nth=-1 >> .dlg-head .x');
    assert.equal(await page.$$eval('dialog[open]', (e) => e.length), 0);
  }
  // ---------- 術語選擇框記住選到第幾項；撤銷、前進按鈕；多行選中、複製、粘貼 ----------
  {
    await ctx.grantPermissions(['clipboard-read', 'clipboard-write']);
    const line = (ja, zh, tag) => ['f', '紅色', tag || '', '', ja, zh || '', '', '', ''];
    const f = await mk('multi.xlsx', [
      line('#Name[1]あ#Scale[1.2]い#Wait[3]'), line('玄徳', '玄德', '【話者】'),
      line('二行目'), line('三行目'), line('四行目', '原有四'), line('五行目'), line('六行目')]);
    await importFile(f, '初翻');
    const ta = (i) => rowLoc(i).locator('textarea');
    const zhs = () => S(() => BC.app.S.rows.map((r) => r.zh));
    const focusAt = () => S(() => { const el = document.activeElement && document.activeElement.closest('#grid .row'); return el ? +el.dataset.i : -1; });
    const selRows = () => page.$$eval('#grid .row', (els) => els.map((e, i) => (e.classList.contains('sel') ? i : -1)).filter((i) => i >= 0));

    // 術語選擇框：這一格裡選過一項，再打開就先停在下一項；選到最後一項之後回到第一項；離開這一格就不記
    await ta(0).click();
    const seq = [];
    for (let k = 0; k < 4; k++) {
      await page.keyboard.press('Control+Shift+L');
      await page.waitForSelector('#pick:not([hidden])');
      seq.push(await page.textContent('#pick .pick-item.on .pick-zh'));
      await page.keyboard.press('Enter');
    }
    assert.deepEqual(seq, ['#Name[1]', '#Scale[1.2]', '#Wait[3]', '#Name[1]']);
    assert.equal((await zhs())[0], '#Name[1]#Scale[1.2]#Wait[3]#Name[1]');
    await ta(2).click();
    await ta(0).click();
    await page.keyboard.press('Control+Shift+L');
    await page.waitForSelector('#pick:not([hidden])');
    assert.equal(await page.textContent('#pick .pick-item.on .pick-zh'), '#Name[1]', '換過格子再回來，從第一項開始');
    await page.keyboard.press('Escape');
    log('術語選擇框', '同一格裡依次落在下一項，到底回到第一項；離開格子後重新從第一項開始');

    // 撤銷、前進按鈕：和在格子裡按 Ctrl+Z、Ctrl+Y 一樣，點按鈕不把光標帶走
    await ta(2).click();
    assert.deepEqual([await page.isDisabled('#btn-undo'), await page.isDisabled('#btn-redo')], [true, true], '剛進格子，沒有可撤銷的');
    await page.keyboard.type('甲');
    await page.keyboard.type('乙');
    assert.deepEqual([await page.isDisabled('#btn-undo'), await page.isDisabled('#btn-redo')], [false, true]);
    let clicks = 0;
    while (!(await page.isDisabled('#btn-undo')) && clicks++ < 5) await page.click('#btn-undo');
    assert.equal((await zhs())[2], '', '按鈕把這一格撤回到進來時的樣子');
    assert.equal(await focusAt(), 2, '點按鈕之後光標還在這一格');
    assert.equal(await page.isDisabled('#btn-redo'), false);
    clicks = 0;
    while (!(await page.isDisabled('#btn-redo')) && clicks++ < 5) await page.click('#btn-redo');
    assert.equal((await zhs())[2], '甲乙', '前進按鈕把撤掉的做回來');
    assert.equal(await page.isDisabled('#btn-undo'), false);
    // 按鈕撤銷一步、鍵盤重做一步：兩邊數的是同一套
    await page.click('#btn-undo');
    await page.keyboard.press('Control+y');
    assert.equal((await zhs())[2], '甲乙');
    await ta(5).click();
    assert.deepEqual([await page.isDisabled('#btn-undo'), await page.isDisabled('#btn-redo')], [true, true], '換了格子：新的一格沒有可撤銷的');
    log('撤銷、前進按鈕', '效果和 Ctrl+Z、Ctrl+Y 一樣，光標不離開格子');

    // 選中多行：點一格，按住 Shift 點另一格；光標留在原來的格子
    await S(() => BC.grid.setZh(BC.app.S.rows[3], '第一行\n第二行"引"'));
    await ta(2).click();
    await ta(4).click({ modifiers: ['Shift'] });
    assert.deepEqual(await selRows(), [2, 3, 4]);
    assert.equal(await focusAt(), 2, '按住 Shift 點別的行，光標不挪過去');
    await page.screenshot({ path: path.join(outDir, 'multi_select.png') });
    // 複製：一行一格；格子裡有換行、引號也不會錯位
    await page.keyboard.press('Control+c');
    await page.waitForSelector('.toast:has-text("已複製 3 行譯文。")');
    const clip = await page.evaluate(async () => { const out = {}; for (const item of await navigator.clipboard.read()) for (const t of item.types) out[t] = await (await item.getType(t)).text(); return out; });
    assert.equal(clip['text/plain'].replace(/\r\n/g, '\n'), '甲乙\n"第一行\n第二行""引"""\n原有四');
    assert.ok(/第一行<br>第二行"引"/.test(clip['text/html']) && (clip['text/html'].match(/<tr/g) || []).length === 3, clip['text/html']);
    assert.deepEqual(await S((c) => BC.multi.cellsFrom(c['text/html'], c['text/plain']), clip), { cells: ['甲乙', '第一行\n第二行"引"', '原有四'] }, '自己複製出去的能原樣讀回來');
    // Esc 取消選中；在行號上拖也能選
    await page.keyboard.press('Escape');
    assert.deepEqual(await selRows(), []);
    const noBox = async (i) => { const b = await rowLoc(i).locator('.c-no').boundingBox(); return [b.x + b.width / 2, b.y + b.height / 2]; };
    await page.mouse.move(...(await noBox(2)));
    await page.mouse.down();
    await page.mouse.move(...(await noBox(3)));
    await page.mouse.move(...(await noBox(5)));
    await page.mouse.up();
    assert.deepEqual(await selRows(), [2, 3, 4, 5]);
    // 直接在譯文格裡拖：拖到別的行就是選多行，光標留在按下的那一格，格子裡不留選中的字
    await page.keyboard.press('Escape');
    const taBox = async (i, fx) => { const b = await ta(i).boundingBox(); return [b.x + b.width * (fx || 0.5), b.y + b.height / 2]; };
    await page.mouse.move(...(await taBox(2)));
    await page.mouse.down();
    await page.mouse.move(...(await taBox(3)));
    await page.mouse.move(...(await taBox(4)));
    await page.mouse.up();
    assert.deepEqual([await selRows(), await focusAt(), await S(() => { const t = document.activeElement; return t.selectionEnd - t.selectionStart; })], [[2, 3, 4], 2, 0]);
    await page.keyboard.press('Control+c');
    await page.waitForSelector('.toast:has-text("已複製 3 行譯文。")');
    // 在同一格裡橫著拖：照舊是選這一格的字，不選行
    await page.mouse.move(...(await taBox(4, 0.02)));
    await page.mouse.down();
    await page.mouse.move(...(await taBox(4, 0.3)));
    await page.mouse.move(...(await taBox(4, 0.6)));
    await page.mouse.up();
    assert.deepEqual([await selRows(), await focusAt()], [[], 4]);
    assert.ok((await S(() => { const t = document.activeElement; return t.selectionEnd - t.selectionStart; })) > 0, '同一格裡拖是選字');
    // 在原文格裡拖過幾行：是選原文的字，不選行
    const jaBox = async (i) => { const b = await rowLoc(i).locator('.c-ja').boundingBox(); return [b.x + 30, b.y + b.height / 2]; };
    await page.mouse.move(...(await jaBox(2)));
    await page.mouse.down();
    await page.mouse.move(...(await jaBox(3)));
    await page.mouse.move(...(await jaBox(4)));
    await page.mouse.up();
    assert.deepEqual(await selRows(), []);
    // 拖到表格下邊會自動往下滾，選到原來看不到的行
    await S(() => { const g = document.getElementById('grid'); g.style.maxHeight = '130px'; g.style.flex = 'none'; g.scrollTop = 0; });
    await page.mouse.move(...(await taBox(0)));
    await page.mouse.down();
    const gb = await page.locator('#grid').boundingBox();
    await page.mouse.move(gb.x + gb.width - 200, gb.y + gb.height - 20);
    await page.mouse.move(gb.x + gb.width - 200, gb.y + gb.height - 5);
    await page.waitForFunction(() => document.querySelectorAll('#grid .row.sel').length === 7, null, { timeout: 10000 });
    await page.mouse.up();
    assert.ok((await S(() => document.getElementById('grid').scrollTop)) > 0, '拖到下邊要自動滾動');
    assert.deepEqual(await selRows(), [0, 1, 2, 3, 4, 5, 6]);
    await S(() => { const g = document.getElementById('grid'); g.style.maxHeight = ''; g.style.flex = ''; g.scrollTop = 0; });
    await page.keyboard.press('Escape');
    // 光標不在輸入框裡時 Esc 也能取消
    await page.evaluate(() => document.activeElement && document.activeElement.blur());
    await page.keyboard.press('Escape');
    assert.deepEqual(await selRows(), [], '在行號上拖選之後按 Esc 取消');
    // 按住 Shift 點別的行的原文、鎖：只是選多行，目前這一行不換，鎖也不動
    await ta(2).click();
    await rowLoc(1).locator('[data-act=lock]').click({ modifiers: ['Shift'] });
    assert.deepEqual([await selRows(), await S(() => BC.app.S.active.i), await S(() => BC.app.S.rows[1].lock), await focusAt()], [[1, 2], 2, true, 2]);
    // 用鍵盤走到選中範圍以外：範圍作廢
    await page.keyboard.press('Enter');
    assert.deepEqual([await selRows(), await focusAt()], [[], 3]);
    await ta(2).click();
    await ta(4).click({ modifiers: ['Shift'] });
    await rowLoc(6).locator('.c-ja').click();
    assert.deepEqual(await selRows(), [], '點別處就取消選中');
    // 剪貼板內容的邊界：空格子寫成 <br> 或只有排版的空白都算空；Excel 的純文字把開頭的引號吃掉時以表格為準
    assert.deepEqual(await S(() => BC.multi.cellsFrom('<table><tr><td>甲</td></tr><tr><td><br></td></tr><tr><td>\n  乙 \n</td></tr><tr><td>　全角縮進</td></tr></table>', '')), { cells: ['甲', '', '乙', '　全角縮進'] });
    assert.deepEqual(await S(() => BC.multi.cellsFrom('<html xmlns:x="urn:schemas-microsoft-com:office:excel"><table><tr><td>"啊"</td></tr><tr><td>好</td></tr></table></html>', '"啊"\r\n好\r\n')), { cells: ['"啊"', '好'] });

    // 粘貼：在線表格複製出來的樣子（純文字裡多行的格子沒有引號，靠 HTML 表格分格）
    const table = (cells, wrap) => (wrap || ['', ''])[0] + '<table><tbody>' + cells.map((c) => '<tr><td>' + c.replace(/\n/g, '<br>') + '</td></tr>').join('') + '</tbody></table>' + (wrap || ['', ''])[1];
    const paste = (html, plain) => page.evaluate(([h, p]) => { const dt = new DataTransfer(); dt.setData('text/html', h); dt.setData('text/plain', p); const ev = new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }); document.activeElement.dispatchEvent(ev); return ev.defaultPrevented; }, [html, plain]);
    const cellsA = ['玄德', '貼一\n貼一下', '貼二', '貼三', '', '貼五', '貼六'];
    const before = await zhs();
    await ta(1).click();   // 從鎖定的話者行開始貼：它的內容一樣，不算改動，也不用問
    assert.equal(await paste(table(cellsA, ['<tdocs>', '</tdocs>']), cellsA.join('\n')), true);
    await page.waitForSelector('#multi-confirm');
    assert.equal((await page.textContent('#multi-confirm')).replace(/\s+/g, ''), '從第3行開始貼入，會改動4行。其中3行已有譯文，會被蓋掉。');
    // 取消：什麼都不改
    await page.click('dialog .dlg-foot button:has-text("取消")');
    assert.deepEqual(await zhs(), before);
    await ta(1).click();
    await paste(table(cellsA, ['<tdocs>', '</tdocs>']), cellsA.join('\n'));
    await page.click('dialog .dlg-foot button.primary');
    await page.waitForSelector('.toast:has-text("已貼入 4 行")');
    assert.ok((await page.textContent('.toast >> nth=-1')).includes('表格只剩 6 行，後面的 1 格沒有貼。'));
    const after = [before[0], '玄德', '貼一\n貼一下', '貼二', '貼三', '', '貼五'];
    assert.deepEqual(await zhs(), after, '空的格子不貼，放不下的不貼');
    assert.deepEqual(await S(() => BC.app.S.rows.map((r) => r.lock)), [false, true, false, false, false, false, false]);
    assert.deepEqual(await selRows(), [1, 2, 3, 4, 5, 6], '貼完選中貼的範圍');
    assert.equal(await page.inputValue('#grid .row:nth-child(4) textarea'), '貼二', '畫出來的格子跟著變');
    // 整批撤銷、重做：鍵盤和按鈕都可以
    assert.equal(await page.isDisabled('#btn-undo'), false);
    await ta(1).focus();
    await page.keyboard.press('Control+z');
    await page.waitForSelector('.toast:has-text("已撤回剛才貼入的 4 行。")');
    assert.deepEqual(await zhs(), before, 'Ctrl+Z 一下撤回整批');
    assert.deepEqual([await page.isDisabled('#btn-undo'), await page.isDisabled('#btn-redo')], [true, false]);
    await page.click('#btn-redo');
    assert.deepEqual(await zhs(), after);
    await page.click('#btn-undo');
    assert.deepEqual(await zhs(), before, '按鈕也是整批撤回');
    await page.keyboard.press('Control+y');
    assert.deepEqual(await zhs(), after);
    // 被蓋掉的譯文進了歷史版本
    await waitSaved(/已保存/);
    assert.ok((await S(async () => (await BC.store.history(BC.app.S.proj.id, 4)).map((x) => x.zh))).includes('原有四'), '粘貼蓋掉的譯文要能在歷史版本裡找回');
    // 表格被鎖住（進度文件有問題等）時：不能貼，也不能整批撤銷
    await S(() => { document.getElementById('work').inert = true; });
    assert.equal(await paste(table(['鎖一', '鎖二']), '鎖一\n鎖二'), false, '表格鎖住時不接管粘貼');
    await page.click('#btn-undo');
    assert.deepEqual(await zhs(), after, '表格鎖住時撤銷按鈕不動譯文');
    await S(() => { document.getElementById('work').inert = false; });
    // 貼完又改了別的格子：不能再整批撤回
    await typeIn(6, '丙');
    await page.keyboard.press('Control+z');
    assert.deepEqual(await zhs(), after, '改過別的格子之後，Ctrl+Z 只撤這一格');
    assert.deepEqual(await selRows(), []);

    // 內容不同的鎖定行：問要不要覆蓋；貼完仍然鎖著
    await ta(1).click();
    await paste(table(['劉備', '貼一\n貼一下']), '劉備\n貼一\n貼一下');
    await page.waitForSelector('#multi-confirm');
    assert.equal((await page.textContent('#multi-confirm')).replace(/\s+/g, ''), '從第3行開始貼入，會改動1行。其中1行已有譯文，會被蓋掉。其中1行是鎖定的，也會被改寫。');
    await page.click('dialog .dlg-foot button.primary');
    await page.waitForSelector('.toast:has-text("已貼入 1 行")');
    assert.deepEqual(await S(() => [BC.app.S.rows[1].zh, BC.app.S.rows[1].lock, BC.app.S.rows[1].ta.readOnly]), ['劉備', true, true]);
    // 內容全都一樣：不問，也不改
    await paste(table(['劉備', '貼一\n貼一下']), '劉備\n貼一\n貼一下');
    await page.waitForSelector('.toast:has-text("和現在的譯文一樣，沒有改動。")');
    // 不止一列：不貼
    assert.equal(await paste('<table><tr><td>甲</td><td>乙</td></tr><tr><td>丙</td><td>丁</td></tr></table>', '甲\t乙\n丙\t丁'), true);
    await page.waitForSelector('.toast.error:has-text("一次只能貼一列譯文。")');
    // 只有一格、或者不是表格：照平常的方式貼進這一格，不攔
    assert.equal(await paste(table(['單格']), '單格'), false);
    assert.equal(await paste('', '第一行\n第二行'), false);
    // Excel 複製出來的樣子：HTML 裡長句被折行，以它寫法嚴格的純文字為準（多行的格子有引號）
    const XL = ['<html xmlns:x="urn:schemas-microsoft-com:office:excel"><body>', '</body></html>'];
    await ta(5).click();
    await paste(XL[0] + '<table><tr><td>長句\r\n  折行<br>\r\n  第二行</td></tr><tr><td>短"句"</td></tr></table>' + XL[1], '"長句折行\n第二行"\r\n"短""句"""\r\n');
    await page.click('dialog .dlg-foot button.primary');   // 第二格原來有譯文，會先問
    await page.waitForSelector('.toast:has-text("已貼入 2 行")');
    assert.deepEqual((await zhs()).slice(5), ['長句折行\n第二行', '短"句"']);
    // 開著篩選時只往看得到的行貼
    await S(() => { BC.app.S.fzh = '貼'; BC.app.applyFilter(); });
    assert.deepEqual(await page.$$eval('#grid .row', (els) => els.map((e, i) => (e.hidden ? -1 : i)).filter((i) => i >= 0)), [2, 3, 4]);
    await ta(2).click();
    await paste(table(['篩一', '篩二', '篩三', '篩四']), '篩一\n篩二\n篩三\n篩四');
    await page.click('dialog .dlg-foot button.primary');
    await page.waitForSelector('.toast:has-text("表格只剩 3 行，後面的 1 格沒有貼。")');
    await S(() => { BC.app.S.fzh = ''; BC.app.applyFilter(); });
    assert.deepEqual((await zhs()).slice(1), ['劉備', '篩一', '篩二', '篩三', '長句折行\n第二行', '短"句"']);
    // 真的用鍵盤貼一次（瀏覽器給的粘貼事件）：光標在鎖定的格子裡也要貼得進去
    await page.evaluate(async (h) => { await navigator.clipboard.write([new ClipboardItem({ 'text/html': new Blob([h], { type: 'text/html' }), 'text/plain': new Blob(['劉備\n真一\n真二'], { type: 'text/plain' }) })]); }, table(['劉備', '真一', '真二']));
    await ta(1).click();
    await page.keyboard.press('Control+v');
    await page.waitForSelector('#multi-confirm');
    await page.click('dialog .dlg-foot button.primary');
    await page.waitForSelector('.toast:has-text("已貼入 2 行")');
    assert.deepEqual((await zhs()).slice(1, 4), ['劉備', '真一', '真二']);
    assert.deepEqual(errors, []);
    log('多行複製粘貼', '在譯文格裡拖、按住 Shift 點或在行號上拖選多行；複製一行一格；粘貼逐行往下填，蓋掉譯文、改鎖定行先問，整批撤銷和重做');
  }
  // ---------- 工具本身的新版本：提示、下載、過舊必須更新 ----------
  {
    const ver = await page.evaluate(() => BC.config.version);
    assert.match(ver, /^\d+\.\d+$/, '打包出來的工具要帶版本號');
    assert.ok((await page.textContent('#dict-info')).includes('工具版本 ' + ver), await page.textContent('#dict-info'));
    const [major, minor] = ver.split('.').map(Number), next = major + '.' + (minor + 1);
    const REL = '/tool/project/demo/k123/release', GET = '/tool/project/demo/k123/download';
    const publish = (obj) => { served[REL] = Buffer.from(JSON.stringify(obj)); };
    const check = () => page.evaluate(() => BC.app.checkRelease());
    assert.ok(await page.evaluate(() => !!BC.app.remote()), '要有一份帶項目和密鑰的稿件開著');
    // 使用說明窗口的兩個頁簽；更新紀錄不在工具文件裡，點到頁簽時才向雲後台取
    {
      const LOG = '/tool/project/demo/k123/changelog';
      let asked = 0;
      const count = (req) => { if (req.url().includes('/changelog')) asked++; };
      page.on('request', count);
      served[LOG] = Buffer.from(JSON.stringify({ latest: next, items: [{ version: '0.5', notes: ['很舊的'] }, { version: next, date: '2027-01-02', notes: ['下一版的說明'] }, { version: ver, date: '2026-12-30', notes: ['這一版的第一條', '這一版的第二條', 5], extra: 1 }, { version: 'x', notes: ['不認的'] }, { version: '0.9', notes: [] }] }));
      // 倉庫裡真正的更新紀錄不能打包進工具文件
      for (const it of JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'changelog.json'), 'utf8')).items) for (const n of it.notes) assert.ok(!fs.readFileSync(distFile, 'utf8').replace(/<meta name="babacat-notes"[^>]*>/, '').includes(n), '更新紀錄被打包進工具了：' + n);   // 頂欄提示用的那一句短說明本來就在工具裡，不算
      await page.click('#btn-help');
      assert.deepEqual([await page.isVisible('#help-guide'), await page.isVisible('#help-log'), asked], [true, false, 0], '默認是使用說明，這時還不去取更新紀錄');
      await page.click('#tab-help-log');
      await page.waitForFunction(() => /這一版的第二條/.test(document.querySelector('#help-log').textContent));
      const text = await page.textContent('#help-log');
      assert.ok(text.includes(next + '（2027-01-02）') && text.includes(ver + '（2026-12-30）當前版本') && text.includes('下一版的說明') && !text.includes('不認的') && !text.includes('0.9'), text);
      assert.equal(await page.isVisible('#help-guide'), false);
      await page.screenshot({ path: path.join(outDir, 'help_log.png') });
      // 新的在上；最新那一版上有「立即更新」，當前版本上沒有
      assert.deepEqual(await page.$$eval('#help-log .log-ver h4', (els) => els.map((e) => [e.firstChild.textContent.split('（')[0], !!e.querySelector('#btn-log-get'), !!e.querySelector('.log-cur')])), [[next, true, false], [ver, false, true], ['0.5', false, false]]);
      await page.click('#tab-help-guide'); await page.click('#tab-help-log');
      assert.deepEqual([await page.isVisible('#help-log'), asked], [true, 1], '來回切頁簽只取一次');
      await page.keyboard.press('Escape');
      // 取不到：一句話，不報錯；再點一次會重新取
      served.down = true;
      await page.click('#btn-help'); await page.click('#tab-help-log');
      await page.waitForFunction(() => /暫時取不到更新紀錄/.test(document.querySelector('#help-log').textContent));
      served.down = false;
      await page.click('#tab-help-guide'); await page.click('#tab-help-log');
      await page.waitForFunction(() => /這一版的第一條/.test(document.querySelector('#help-log').textContent));
      await page.keyboard.press('Escape');
      // 已經是最新：沒有「立即更新」；更新紀錄裡還沒寫到最新版時，補一條只有版本號的並給按鈕
      served[LOG] = Buffer.from(JSON.stringify({ latest: ver, items: [{ version: ver, notes: ['這一版的第一條'] }] }));
      await page.click('#btn-help'); await page.click('#tab-help-log');
      await page.waitForFunction(() => /這一版的第一條/.test(document.querySelector('#help-log').textContent));
      assert.equal(await page.$$eval('#btn-log-get', (e) => e.length), 0);
      await page.keyboard.press('Escape');
      served[LOG] = Buffer.from(JSON.stringify({ latest: next, items: [{ version: ver, notes: ['這一版的第一條'] }] }));
      await page.click('#btn-help'); await page.click('#tab-help-log');
      await page.waitForFunction(() => /這一版的第一條/.test(document.querySelector('#help-log').textContent));
      assert.deepEqual(await page.$$eval('#help-log .log-ver h4', (els) => els.map((e) => [e.firstChild.textContent, !!e.querySelector('#btn-log-get')])), [[next, true], [ver, false]]);
      await page.keyboard.press('Escape');
      delete served[LOG];
      page.off('request', count);
    }
    // 後台還沒發佈過、發佈的就是自己這一版、後台連不上：都不提示
    for (const rel of [{ latest: '', date: '', notes: '', min: '' }, { latest: ver, date: '2026-12-30', notes: '', min: '' }, { latest: ver, date: '', notes: '', min: ver }]) {
      publish(rel); await check();
      assert.deepEqual([await page.isVisible('#release-bar'), await page.$$eval('#forced-update', (e) => e.length)], [false, 0], JSON.stringify(rel));
    }
    delete served[REL]; await check();
    served.down = true; await check(); served.down = false;
    assert.equal(await page.isVisible('#release-bar'), false);
    // 有新版：一條提示，可以下載，可以關掉；照常能用
    const NEW = Buffer.from('<!doctype html>\n<meta charset="utf-8">\n<meta name="babacat-version" content="' + next + '|2027-01-02">\n<title>新版</title></html>');
    served[GET] = NEW;
    publish({ latest: next, date: '2027-01-02', notes: '修了幾個問題', min: '' }); await check();
    assert.ok(/工具有新版/.test(await page.textContent('#release-bar')) && (await page.textContent('#release-bar')).includes(next + '（2027-01-02）') && /修了幾個問題/.test(await page.textContent('#release-bar')), await page.textContent('#release-bar'));
    await page.screenshot({ path: path.join(outDir, 'release_bar.png'), clip: { x: 0, y: 0, width: 1500, height: 160 } });
    // ---- 原地更新。測試裡的選擇窗口換成了「返回瀏覽器私有目錄裡名叫 __pickName 的文件」；真實的許可詢問測不到 ----
    const TOOL = '霸霸譯稿台.html';
    const built = await page.evaluate(() => BC.config.built);
    const MINE = '<!doctype html>\n<meta charset="utf-8">\n<meta name="babacat-version" content="' + ver + '|' + built + '">\n<title>正在用的</title></html>';
    const putFile = (name, text) => page.evaluate(async ([n, t]) => { const f = await (await navigator.storage.getDirectory()).getFileHandle(n, { create: true }); const w = await f.createWritable(); await w.write(t); await w.close(); }, [name, text]);
    const getFile = (name) => page.evaluate(async (n) => { try { return await (await (await (await navigator.storage.getDirectory()).getFileHandle(n)).getFile()).text(); } catch (e) { return null; } }, name);
    const topBtn = 'dialog[open] >> nth=-1 >> .dlg-foot button.primary';
    await putFile(TOOL, MINE);
    await putFile('別的東西.html', '<html><body>這是我的筆記，不是工具</body></html>');
    await page.click('#btn-release-get');
    await page.waitForSelector('#tool-pick');
    assert.ok(/請選中你正在用的工具文件「霸霸譯稿台.html」/.test(await page.textContent('#tool-pick')) && /只需要這一次/.test(await page.textContent('#tool-pick')), await page.textContent('#tool-pick'));
    await page.screenshot({ path: path.join(outDir, 'release_pick.png') });
    // 在選擇窗口裡點了取消：什麼都不動，說明還留著
    await page.evaluate(() => { window.__pickName = ''; });
    const errsBefore = await page.$$eval('.toast.error', (e) => e.length);   // 前面留著幾條要手動關的錯誤提示，只看有沒有多出來
    await page.click(topBtn);
    await page.waitForTimeout(300);
    assert.deepEqual([await getFile(TOOL), await page.$$eval('#tool-pick', (e) => e.length), (await page.$$eval('.toast.error', (e) => e.length)) - errsBefore], [MINE, 1, 0], '取消選擇：不寫文件、不報錯');
    // 選錯了文件（不是工具）：一個字都不能動它，並說明
    await page.evaluate(() => { window.__pickName = '別的東西.html'; });
    await page.click(topBtn);
    await page.waitForSelector('#tool-pick-note:not([hidden])');
    assert.ok(/不是譯稿台的工具文件，沒有改動它/.test(await page.textContent('#tool-pick-note')));
    assert.deepEqual([await getFile('別的東西.html'), await getFile(TOOL)], ['<html><body>這是我的筆記，不是工具</body></html>', MINE], '選錯的文件和原來的工具文件都原封不動');
    // 選對了：新版寫進去，和後台發佈的一字不差
    await page.evaluate((n) => { window.__pickName = n; }, TOOL);
    await page.click(topBtn);
    await page.waitForSelector('#tool-updated');
    assert.equal(await getFile(TOOL), NEW.toString('utf8'), '寫進去的要和後台發佈的一字不差');
    assert.ok((await page.textContent('#tool-updated')).includes('新版已寫進「霸霸譯稿台.html」，請關掉這個頁面，改用它。') && (await page.$$eval('#tool-pick', (e) => e.length)) === 0);
    await page.screenshot({ path: path.join(outDir, 'release_updated.png') });
    await page.click(topBtn);
    // 記住了上次選的文件：它還是「正在用的這一個」（版本和這個頁面一樣）時，不再彈選擇窗口，直接寫
    const NEWER = Buffer.from(NEW.toString('utf8').replace('<title>新版</title>', '<title>更新的版</title>'));
    served[GET] = NEWER;
    await putFile(TOOL, MINE);
    await page.evaluate(() => { window.__realOpen = window.showOpenFilePicker; window.showOpenFilePicker = async () => { throw new Error('第二次不應該再讓人選文件'); }; });
    await page.click('#btn-release-get');
    await page.waitForSelector('#tool-updated');
    assert.deepEqual([await getFile(TOOL), await page.$$eval('#tool-pick', (e) => e.length)], [NEWER.toString('utf8'), 0], '第二次直接寫進上次選的文件');
    await page.click(topBtn);
    await page.evaluate(() => { window.showOpenFilePicker = window.__realOpen; });
    // 記住的文件已經不是正在用的這一個了（這裡它已經是新版，頁面還是舊的；或被換成了別的東西）：不能悄悄往裡寫，重新讓人選
    await page.click('#btn-release-get');
    await page.waitForSelector('#tool-pick');
    assert.equal(await getFile(TOOL), NEWER.toString('utf8'));
    await page.click('dialog[open] >> nth=-1 >> .dlg-head .x');
    // 連點兩下「更新」：只下載一次，只出一個窗口
    await page.evaluate(() => { document.getElementById('btn-release-get').click(); document.getElementById('btn-release-get').click(); });
    await page.waitForSelector('#tool-pick');
    await page.waitForTimeout(300);
    assert.equal(await page.$$eval('#tool-pick', (e) => e.length), 1);
    await page.click('dialog[open] >> nth=-1 >> .dlg-head .x');
    // 後台給的不是要更新的那一版（比如還是舊的）、或者不完整：不寫
    const GIVE_UP = '.toast.error.sticky:has-text("沒能下載新版，請稍後再試，或聯絡負責人。")';
    const failedDownload = async (why) => {
      const from = consoleLines.length;
      await page.click('#btn-release-get');
      await page.waitForSelector(GIVE_UP);
      assert.ok(consoleLines.slice(from).some((x) => x.includes(why)), '原因要寫進 console：' + why);
      await page.click(GIVE_UP + ' .toast-x');
    };
    served[GET] = Buffer.from(MINE);
    await failedDownload('不是要更新的那一版');
    served[GET] = Buffer.from(NEW.toString('utf8').replace('</html>', ''));
    await failedDownload('不完整');
    // 重新載入之後核對：說是更新到了新版，頁面卻還是舊的 → 寫進的不是正在用的文件，要告訴使用者並忘掉那個文件
    await page.evaluate((v) => { sessionStorage.setItem('babacat-updated-to', v); }, next);
    await page.evaluate(() => BC.app.checkUpdated());
    await page.waitForSelector('#tool-wrong-file');
    assert.ok(/寫進的不是你正在用的這個文件/.test(await page.textContent('#tool-wrong-file')));
    assert.deepEqual(await page.evaluate(async () => [!!(await BC.store.get('kv', 'toolFile')), sessionStorage.getItem('babacat-updated-to')]), [false, null], '忘掉那個文件，核對只做一次');
    await page.click(topBtn);
    await page.evaluate(() => BC.app.checkUpdated());
    await page.waitForTimeout(200);
    assert.equal(await page.$$eval('#tool-wrong-file', (e) => e.length), 0);
    // 不支持直接寫文件的瀏覽器：仍然走下載，文件名帶版本號
    served[GET] = NEWER;
    {
      await page.evaluate(() => { window.__realOpen = window.showOpenFilePicker; window.showOpenFilePicker = undefined; });
      const [d] = await Promise.all([page.waitForEvent('download', { timeout: 60000 }), page.click('#btn-release-get')]);
      assert.equal(d.suggestedFilename(), '霸霸譯稿台_' + next + '.html');
      const file = path.join(outDir, 'release_new.html');
      await d.saveAs(file);
      assert.ok(fs.readFileSync(file).equals(NEWER), '下載到的要和後台發佈的一字不差');
      await page.evaluate(() => { window.showOpenFilePicker = window.__realOpen; });
    }
    served[GET] = NEW;
    // 後台回的不是工具（出錯頁之類）：不保存，說清楚
    served[GET] = Buffer.from('<html><body>502 Bad Gateway</body></html>');
    await failedDownload('下載到的不是工具文件');
    delete served[GET];
    await failedDownload('雲後台上找不到這一版');
    served[GET] = NEW;
    // 後台返回的字段類型不對：不報錯、不提示
    for (const bad of [{ latest: 12, min: { toString: 1 }, date: {}, notes: [] }, { latest: null, min: null }, [], 'x', { latest: next, min: 3 }]) {
      publish(bad); await check();
      assert.equal(await page.$$eval('#forced-update', (e) => e.length), 0, JSON.stringify(bad));
    }
    publish({ latest: next, date: '2027-01-02', notes: '修了幾個問題', min: '' }); await check();
    await page.click('#release-bar .x');
    await check();
    assert.equal(await page.isVisible('#release-bar'), false, '關掉之後這次打開期間不再提示');
    assert.equal(await page.$$eval('#forced-update', (e) => e.length), 0);
    // 比最低可用版本還舊：關不掉的窗口，表格不能再改
    // 正在一個格子裡打字、還沒離開：彈窗之前這些字要先寫進進度文件，寫好了才說「已保存」
    await page.click('#grid .row:not([hidden]) textarea:not([readonly])');   // 要挑一個沒鎖的格子
    await page.keyboard.press('End');
    await page.keyboard.insertText('強更前打的字');
    assert.ok(await page.evaluate(() => document.activeElement.value.includes('強更前打的字')), '字要真的打進了格子');
    const diskText = () => page.evaluate(async () => (await (await BC.app.S.disk.handle.getFile()).text()));
    assert.ok(!(await diskText()).includes('強更前打的字'), '還沒離開格子，文件裡此時不該有');
    publish({ latest: next, date: '2027-01-02', notes: '', min: next });
    await Promise.all([check(), check()]);   // 同時查兩次也只彈一個
    await page.waitForSelector('#forced-update[open] #forced-saved');
    assert.equal(await page.$$eval('#forced-update', (e) => e.length), 1);
    assert.equal(await page.textContent('#forced-update .dlg-body'), '當前版本過舊，必須更新才能繼續使用。※現有進度已保存，更新後使用同一存檔文件夾即可繼續。');
    assert.ok((await diskText()).includes('強更前打的字'), '說「已保存」時進度文件裡必須已經有剛打的字');
    assert.equal(await page.isVisible('#btn-forced-save'), false);
    for (let k = 0; k < 4; k++) await page.keyboard.press('Escape');
    await page.waitForTimeout(200);
    assert.deepEqual(await page.evaluate(() => { const ta = document.querySelector('#grid .row:not([hidden]) textarea'); if (ta) ta.focus(); return [document.getElementById('forced-update').open, !!ta && document.activeElement === ta, document.querySelectorAll('#forced-update .x').length]; }), [true, false, 0], '窗口關不掉、沒有關閉鈕、表格點不進去');
    await check();
    assert.equal(await page.$$eval('#forced-update', (e) => e.length), 1, '不會重複彈');
    // 必須更新的窗口裡也是同一個更新
    await putFile(TOOL, MINE);
    await page.evaluate((n) => { window.__pickName = n; }, TOOL);
    await page.click('#btn-forced-get');
    await page.waitForSelector('#tool-pick');
    await page.click(topBtn);
    await page.waitForSelector('#tool-updated');
    assert.equal(await getFile(TOOL), NEW.toString('utf8'));
    await page.screenshot({ path: path.join(outDir, 'release_forced.png') });
    log('新版本', '目前 ' + ver + '；提示、下載、強制更新都驗過');

    // 強制更新時正好碰上進度文件被別的程序改過：那一次沒寫成，不能說「已保存」
    publish({ latest: next, date: '2027-01-02', notes: '', min: '' });
    await page.evaluate(() => sessionStorage.removeItem('babacat-updated-to'));
    await page.reload();
    await waitSaved(/已保存/);
    await page.waitForSelector('#release-bar:not([hidden])', { timeout: 30000 });
    // 從鏈接打開時點「更新」：不選文件、不下載，把手上的修改存好後直接重新載入（服務器上的已經是新版）
    {
      // 服務器出了問題、頁面取不到：不重新載入（不然手上能用的工具會變成錯誤頁），提示一句，界面照常能用
      await page.evaluate(() => { BC.config.linked = true; });
      served.noPage = true;
      await page.evaluate(() => { window.__stay = true; });
      await page.click('#btn-release-get');
      await page.waitForSelector('.toast.error.sticky:has-text("現在連不上服務器，沒有更新。")');
      assert.deepEqual(await page.evaluate(() => [window.__stay, document.body.classList.contains('loading')]), [true, false], '取不到頁面時不能重新載入，界面也不能一直鎖著');
      served.noPage = false;
      // 取得到：把手上的修改寫進進度文件，然後才重新載入
      // 按文件名直接讀存檔文件夾裡的進度文件（重新載入後稿件還沒打開，不能靠 S.disk.handle）
      const fileText = (name) => page.evaluate(async (n) => { const root = await navigator.storage.getDirectory(), sub = localStorage.getItem('test-dir'); const dir = sub ? await root.getDirectoryHandle(sub) : root; return (await (await dir.getFileHandle(n)).getFile()).text(); }, name);
      const fileName = await page.evaluate(() => { BC.grid.setZh(BC.app.S.rows.find((r) => !r.lock), '鏈接版更新前改的'); return BC.app.S.disk.handle.name; });
      assert.ok(!(await fileText(fileName)).includes('鏈接版更新前改的'), '點更新之前文件裡還沒有');
      await Promise.all([page.waitForEvent('load'), page.click('#btn-release-get')]);
      // 新頁面剛出來、還沒來得及做任何保存：字已經在進度文件裡，說明是重新載入之前寫的
      assert.ok((await fileText(fileName)).includes('鏈接版更新前改的'), '重新載入前要先把修改寫進進度文件');
      assert.equal(await page.evaluate(() => window.__stay), undefined, '要真的重新載入了');
      await waitSaved(/已保存/);
      assert.equal(await page.$$eval('#tool-pick, #tool-updated', (e) => e.length), 0, '鏈接版不該出現選文件的窗口');
      await page.waitForSelector('#release-bar:not([hidden])', { timeout: 30000 });
    }
    publish({ latest: next, date: '2027-01-02', notes: '', min: next });
    await page.evaluate(async () => {
      const S = BC.app.S, handle = S.disk.handle;
      const bytes = await (await handle.getFile()).arrayBuffer();
      await new Promise((r) => setTimeout(r, 20));
      const w = await handle.createWritable(); await w.write(bytes); await w.close();   // 內容不變，只是修改時間變了
      BC.grid.setZh(S.rows.find((r) => !r.lock), '強更撞上外部修改');
      await BC.app.checkRelease();
    });
    await page.waitForSelector('#forced-update[open] #forced-unsaved');
    assert.equal(await page.$$eval('#forced-saved', (e) => e.length), 0);
    assert.equal(await page.textContent('#forced-unsaved'), '※還有修改沒保存。請先不要關閉頁面：關掉正開著進度文件的 Excel，再點「重試保存」。還不行請聯絡負責人。');
    await waitSaved(/已保存/);
    await page.click('#btn-forced-save');
    await page.waitForSelector('#forced-update #forced-saved');
    assert.ok((await diskText()).includes('強更撞上外部修改'));
  }
  log('錯誤', errors);
  await browser.close();
  server.close();
  assert.deepEqual(errors, []);
  console.log('E2E OK');
})().catch((e) => { console.error('E2E FAIL', e); server.close(); process.exit(1); });
