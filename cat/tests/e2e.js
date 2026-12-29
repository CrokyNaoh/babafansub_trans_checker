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
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.end(fs.readFileSync(distFile));
});
let page_url = '';
const log = (...a) => console.log('·', ...a);

(async () => {
  fs.mkdirSync(outDir, { recursive: true });
  if (!scenario) await writeSample();
  assert.ok(termFile, '稿件和術語兩個文件要一起給');
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  page_url = 'http://127.0.0.1:' + server.address().port + '/';
  // 測試用的派發表格：稿件 + info 頁簽。術語和錯詞庫都指向「指定地址」
  const termRows = await xlsx.readSheet(await xlsx.open(fs.readFileSync(termFile)), 0);
  const terms = dicts.parseTermRows(termRows);
  served['/tool/project/demo/k123'] = Buffer.from(JSON.stringify({ id: 'demo', name: '測試項目', tags: ['alpha', 'demo'], terms: { version: 't', word: terms } }));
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
  // 初翻用的整份稿件：紅色的第 11、12 行在導入前就有譯文（用來測鎖定）
  let redSeen = 0;
  const dispatched = await mk('scenario.xlsx', real.map((c) => {
    const row = [c[0] || '', c[1] || '', c[2] || '', c[3] || '', c[4] || '', '', '', '', ''];
    if (c[1] === '紅色' && c[4]) { redSeen++; if (redSeen === 11 || redSeen === 12) row[5] = '導入前就有的譯文' + redSeen; }
    return row;
  }));
  const red = real.filter((c) => c[1] === '紅色' && c[4]).slice(0, 200);
  // 初翻（顯示原文）：前兩行有內容；第 5、6 行的原文相同
  const ghostFile = await mk('ghost.xlsx', red.map((c, k) => [c[0], '紅色', c[2] || '', '', k === 5 ? red[4][4] : c[4], k < 2 ? '已有' + k : '', '', '', '']));
  // 校對：F 是初翻結果；一半的行初翻留檔是空的
  const proofFile = await mk('proof.xlsx', red.map((c, k) => [c[0], '紅色', c[2] || '', '', c[4], '初翻譯文' + k + '。', '', k % 2 ? '初翻譯文' + k + '。' : '', k === 3 ? '導入前的備註' : '']));
  // 回看：H 初翻留檔、F=G 校對後的版本；每 4 行有一行校對改過
  const reviewFile = await mk('review.xlsx', red.map((c, k) => { const v2 = k % 4 === 0 ? '校對改過的譯文' + k + '。' : '初翻譯文' + k + '。'; return [c[0], '紅色', c[2] || '', '', c[4], v2, v2, '初翻譯文' + k + '。', '']; }));
  const browser = await chromium.launch({ executablePath: exe, headless: true });
  const ctx = await browser.newContext({ viewport: { width: 1500, height: 900 }, acceptDownloads: true });
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push('pageerror: ' + e.message));
  page.on('console', (m) => { if (m.type() === 'error' && !/請先點擊自己負責的顏色|請先選擇現在的階段|已經在另一個標籤頁打開|模擬文件被佔用|已經有內容了|已經導入過了|不在現在的存檔文件夾裡|沒能更新|503|404|Failed to load resource|格式不合法|詞庫更新失敗|項目或密鑰不對|沒有填/.test(m.text())) errors.push('console: ' + m.text()); });
  // 先確認以 file:// 直接打開時頁面能正常啟動（使用者實際的打開方式）
  await page.goto(file_url);
  await page.waitForSelector('#btn-workdir');
  assert.equal(await page.isVisible('#btn-import2'), false, '還沒選存檔文件夾時不能導入');
  log('file:// 頁面讀取指定地址', await page.evaluate(async (u) => { const r = await fetch(u + 'tool/project/demo/k123/errdict'); return r.ok && Object.keys((await r.json()).err).length; }, page_url), '條錯詞');
  log('file:// 打開', await page.evaluate(() => ({ secure: window.isSecureContext, savePicker: !!window.showSaveFilePicker, diskSupported: BC.disk.supported, locks: !!navigator.locks })));
  assert.deepEqual(errors, []);

  // 用瀏覽器的私有文件系統代替系統的文件選擇窗口，走的是同一套讀寫程序
  // 保存間隔在測試裡縮短，流程才跑得完；專門測保存節奏的那一段會臨時換一組（寫在 localStorage 的 test-config）
  await page.addInitScript((base) => {
    let extra = {};
    try { extra = JSON.parse(localStorage.getItem('test-config') || '{}'); } catch (e) { extra = {}; }
    window.BABACAT_CONFIG = Object.assign({ apiBase: base, diskMs: 1200, saveDelayMs: 300 }, extra);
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
  await page.waitForFunction(() => /術語：\d+ 條/.test(document.getElementById('dict-info').textContent) && /錯詞庫：\d/.test(document.getElementById('dict-info').textContent), null, { timeout: 20000 });
  log(await page.textContent('#dict-info'));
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
  assert.match(await page.textContent('#dict-info'), /術語：\d+ 條/, '獲取失敗時仍要用手上已有的詞庫');
  await page.click('#dict-info');
  await page.waitForSelector('.toast.error:has-text("沒能更新")');
  served.down = false;
  await page.click('#dict-info');
  await page.waitForFunction(() => !document.getElementById('dict-info').classList.contains('retry'), null, { timeout: 30000 });
  log('手動重試後', await page.textContent('#dict-info'));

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
  await page.waitForSelector('dialog .dlg-head:has-text("內容不同")');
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
  await page.waitForSelector('dialog .dlg-head:has-text("內容不同")');
  assert.ok(/比工具上次保存的版本舊/.test(await page.textContent('dialog .dlg-body')), '應說明文件比上次保存的舊');
  await page.click('dialog button:has-text("用瀏覽器裡的內容")');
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
  await page.waitForSelector('dialog .dlg-head:has-text("內容不同")');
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
  await page.waitForSelector('dialog .dlg-head:has-text("內容不同")');
  log('兩邊都改過', (await page.textContent('dialog .dlg-body')).slice(0, 60));
  assert.ok((await diskText(csvName)).includes('文件這邊又改'), '詢問期間不能寫入進度文件');
  // 按 Esc 關掉詢問：界面不能一直鎖著，要給出處理入口
  await page.keyboard.press('Escape');
  await waitSaved(/還沒決定用哪一份/);
  assert.equal(await page.evaluate(() => document.body.classList.contains('loading')), false, '按 Esc 關掉詢問後界面不能一直鎖著');
  await page.waitForSelector('#blocker:visible');
  await page.click('#blocker-btn');
  await page.click('dialog button:has-text("重新檢查")');
  await page.waitForSelector('dialog .dlg-head:has-text("內容不同")');
  await page.click('dialog .dlg-head .x');
  await waitSaved(/還沒決定用哪一份/);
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
    await page.waitForSelector('dialog .dlg-head:has-text("內容不同")');
    await page.keyboard.press('Escape');
    await waitSaved(/還沒決定用哪一份/);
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
  await waitSaved(/尚未寫入進度文件/);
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
    await waitSaved(/找不到進度文件/);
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
    await waitSaved(/找不到進度文件/);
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
  await waitSaved(/保存失敗/);
  log('寫入失敗', await page.textContent('#saved'));
  await page.keyboard.press('Control+s');
  await waitSaved(/已保存/);
  assert.ok((await diskText(csvName)).includes('寫入失敗後的修改'));
  log('重試後', await page.textContent('#saved'));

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

  // 瀏覽器裡的內容比進度文件新時，用「打開進度文件」重選同一個文件：自動補進文件，不詢問、不被舊文件換掉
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
    await page.evaluate(() => BC.app.openFromFile());
    page.off('dialog', leave);
    await waitSaved(/已保存/);
    assert.equal(await page.locator('dialog .dlg-head:has-text("內容不同")').count(), 0, '重選同一個文件不應該詢問');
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

  // 同一份稿件開第二個標籤頁：應該被擋下
  const page2 = await ctx.newPage();
  await page2.goto(page_url);
  await page2.waitForSelector('.toast.error');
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
  await page.fill('#in-fzh', '彷彿');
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
  const exportText = await closeExport();
  assert.ok(exportText.includes(dl.suggestedFilename()) && /寫回 \d+ 格/.test(exportText) && /下載文件夾/.test(exportText), '導出結果要寫明文件名和去向：' + exportText);
  const out = path.join(outDir, 'export.xlsx');
  await dl.saveAs(out);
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
    assert.ok(/存檔文件夾/.test(text) && !/還沒存進存檔文件夾/.test(text) && /正在翻/.test(text) && new RegExp('已譯 \\d+ / ' + redTodo + ' 行').test(text), '稿件列表不對：' + text.slice(0, 120));
    await page.screenshot({ path: path.join(outDir, 'projects.png') });
    await page.click('dialog .dlg-head .x');
    // 導入時的表格副本已經在存檔文件夾裡
    const copy = await page.evaluate(async () => (await (await (await navigator.storage.getDirectory()).getFileHandle('scenario・紅色・初翻_原表.xlsx')).getFile()).size);
    assert.equal(copy, fs.statSync(dispatched).size, '表格副本要和導入的文件一樣大');
    log('表格副本', copy, 'bytes');
    // 同名的表格副本已存在而內容不同：舊的另存，不直接蓋掉
    const kept = await page.evaluate(async () => {
      const W = BC.workdir, root = await navigator.storage.getDirectory();
      await W.saveSource('副本測試', new Uint8Array([1, 2, 3]).buffer, 't1');
      await W.saveSource('副本測試', new Uint8Array([1, 2, 3]).buffer, 't2');
      await W.saveSource('副本測試', new Uint8Array([9, 9]).buffer, 't3');
      const names = [];
      for await (const [n] of root.entries()) if (n.startsWith('副本測試')) names.push(n);
      const old = new Uint8Array(await (await (await root.getFileHandle('副本測試_原表_t3.xlsx')).getFile()).arrayBuffer());
      for (const n of names) await root.removeEntry(n);
      return { names: names.sort(), old: [...old] };
    });
    assert.deepEqual(kept, { names: ['副本測試_原表.xlsx', '副本測試_原表_t3.xlsx'], old: [1, 2, 3] });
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
    assert.equal(await page.locator('dialog .dlg-head:has-text("內容不同")').count(), 0);
  }

  // ---------- 工具函數：導入一份表格、導出並讀回 ----------
  const S = (fn, arg) => page.evaluate(fn, arg);
  const importFile = async (file, stageName, ghost) => {
    const [chooser] = await Promise.all([page.waitForEvent('filechooser'), (async () => { await page.click('#btn-projects'); await page.click('dialog button:has-text("導入新的 Excel")'); })()]);
    await chooser.setFiles(file);
    await page.waitForSelector('dialog .chips .chip-btn');
    await page.click('dialog .chip-btn:has-text("紅色")');
    await page.click('dialog .chip-btn:text-is("' + stageName + '")');
    if (ghost) await page.click('dialog .chip-btn:text-is("顯示原文")');
    await page.click('dialog .dlg-foot button.primary');
    await page.waitForFunction((n) => document.getElementById('proj-name').textContent === n, path.basename(file, '.xlsx') + '・紅色・' + stageName, { timeout: 60000 });
    await waitSaved(/已保存/);
  };
  const exportTo = async (name) => {
    await waitSaved(/已保存/);
    acceptNext();
    const [d] = await Promise.all([page.waitForEvent('download', { timeout: 120000 }), page.click('#btn-export')]);
    await closeExport();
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
    // 同一趟進入裡，打了字又刪掉、內容回到和原文一樣：仍然算空格
    {
      const g2 = await S(() => BC.app.S.rows.findIndex((r, i) => i > 45 && r.zh === '' && !r.lock && !/\n/.test(r.ja)));
      await S((i) => BC.grid.focusRow(BC.app.S.rows[i], true), g2);
      await page.keyboard.press('Control+End');
      await page.keyboard.insertText('字');
      await page.keyboard.press('Backspace');
      assert.equal(await S((i) => BC.app.S.rows[i].zh, g2), '', '同一趟裡打了字又刪掉，仍然算空格');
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
  // 自己登記術語：馬上生效（原文標出來、Ctrl+Shift+L 能選）、可以改和刪、存在這台電腦上
  {
    const mt = await S(() => { const R = BC.app.S.rows; const i = R.findIndex((r, k) => k > 100 && r.zh === '' && !r.lock && r.ja.length > 6 && BC.checker.checkJa(r.ja, '', BC.app.S.C, BC.app.S.T).terms.length === 0); return [i, R[i].ja.replace(/[「」（）\s]/g, '').slice(0, 3)]; });
    await S((i) => BC.grid.focusRow(BC.app.S.rows[i], true), mt[0]);
    assert.equal(await page.locator('#panel h4:has-text("術語") button:has-text("新增本地術語")').count(), 1, '按鈕要在「術語」小標題旁');
    await page.click('#panel button:has-text("新增本地術語")');
    assert.match(await page.textContent('dialog[open]'), /僅自己可見，保存後立即生效。會同步給負責人；被統一術語表收錄後自動移除。/);
    await page.fill('#mt-ja', mt[1]);
    await page.fill('#mt-zh', '自訂譯名');
    await page.click('dialog .dlg-foot button.primary');
    await page.waitForSelector('.toast:has-text("已新增本地術語")');
    assert.deepEqual(await S((i) => BC.app.S.rows[i].jr.terms.map((t) => [t.zh.join('/'), t.note]), mt[0]), [['自訂譯名', '']]);
    assert.equal(await page.locator('#panel .term .mine-mark').count(), 1, '本地術語的翻譯旁要有小三角標記');
    await page.screenshot({ path: path.join(outDir, 'myterm.png') });
    assert.equal(await S(async () => (await BC.store.get('kv', 'myTerms:p:demo')).length), 1, '登記要存下來');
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
    assert.deepEqual([served.mine.size, await S(() => BC.app.S.mine.length)], [0, 0], '回覆丟失後刪除，兩邊都要乾淨');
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
    // 收尾：全部刪掉
    await S(async () => { for (const t of BC.myterms.alive(BC.app.S.mine)) await BC.app.mineRemove(t.id); });
    await settle();
    assert.deepEqual([await S(() => BC.app.S.mine.length), [...served.mine.values()].filter((t) => t.ja !== KNOWN.ja).length], [0, 0]);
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
  assert.match(await rowLoc(4).locator('.p-alert').getAttribute('title'), /原文相同的行譯文不一致/);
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
  assert.match(await rowLoc(5).locator('.p-alert').getAttribute('title'), /原文相同的行譯文不一致/);
  await page.selectOption('#filter', 'dup');
  log('重複句不一致', await page.textContent('#shown'), '；面板', (await page.textContent('#panel')).replace(/\s+/g, ' ').match(/相同原文的其他行.{0,40}/)[0]);
  await page.selectOption('#filter', 'all');
  await S(() => BC.grid.setZh(BC.app.S.rows[5], '同一句的譯法甲'));
  assert.doesNotMatch((await rowLoc(4).locator('.p-alert').count()) ? await rowLoc(4).locator('.p-alert').getAttribute('title') : '', /原文相同的行譯文不一致/, '改成一致後這一條提示消失');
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
    await page.waitForSelector('.toast.error:has-text("格式不合法")');
    log('info 缺行', await page.textContent('.toast.error:has-text("格式不合法")'));
    assert.equal(await page.locator('dialog').count(), 0);
  }
  // 項目或密鑰沒填：不能加載（沒有它們取不到術語和錯詞庫）
  for (const [who, info, want] of [['項目', [['項目', ''], ['密鑰', 'k123']], '沒有填項目，'], ['密鑰', [['項目', 'demo'], ['密鑰', '']], '沒有填密鑰，'], ['兩個都', [['項目', ''], ['密鑰', '']], '沒有填項目和密鑰，']]) {
    const blank = await mk('blank.xlsx', red.slice(0, 5).map((c) => [c[0], '紅色', '', '', c[4], '', '', '', '']), info.concat([['單行字數上限', ''], ['單格字數上限', ''], ['行數一致', '']]));
    const [chooser] = await Promise.all([page.waitForEvent('filechooser'), (async () => { await page.click('#btn-projects'); await page.click('dialog button:has-text("導入新的 Excel")'); })()]);
    await chooser.setFiles(blank);
    await page.waitForSelector('.toast.error:has-text("' + want + '")');
    assert.equal(await page.locator('dialog').count(), 0, who + '沒填時不能進到選顏色那一步');
    await page.click('.toast.error:has-text("' + want + '") .toast-x');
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
    await page.click('dialog .dlg-foot button.primary');
    await page.waitForSelector('.toast.error:has-text("項目或密鑰不對")');
    log('密鑰不對', (await page.textContent('.toast.error:has-text("項目或密鑰不對")')).slice(0, 60));
    // 提示要顯示在對話框上面（放在對話框裡），不能被遮罩壓住；長的錯誤提示不自動消失，要能手動關
    assert.equal(await page.evaluate(() => !!document.querySelector('dialog[open] #toasts .toast.sticky')), true, '錯誤提示應放在開著的對話框裡，且不自動消失');
    assert.equal(await page.evaluate(() => { const t = document.querySelector('.toast.error:last-child'), r = t.getBoundingClientRect(); const top = document.elementFromPoint(r.left + 5, r.top + 5); return !!top && t.contains(top); }), true, '錯誤提示不能被對話框蓋住');
    assert.notEqual(await page.textContent('#proj-name'), 'wrongkey・紅色・初翻', '密鑰不對時不能建出稿件');
    assert.equal(await page.evaluate(async () => (await BC.workdir.used('wrongkey・紅色・初翻'))), false, '也不能留下進度文件');
    await page.click('.toast.error:has-text("項目或密鑰不對") .toast-x');
    assert.equal(await page.locator('.toast.error:has-text("項目或密鑰不對")').count(), 0, '提示可以手動關掉');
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
  assert.equal(await page.locator('#grid .changed').count(), 0, '沒改的格子不顯示兩遍');
  await rowLoc(2).locator('textarea').click();
  await page.keyboard.press('Control+a');
  await page.keyboard.insertText('初翻譯文2，校對改了這裡。');
  await page.waitForSelector('#grid .row >> nth=2 >> .c-zh.changed');
  log('校對改過的格子', JSON.stringify(await rowLoc(2).locator('.old').textContent()), '高亮', await rowLoc(2).locator('.bd .hl-proof').evaluateAll((e) => e.map((x) => x.textContent)));
  assert.ok((await rowLoc(2).locator('.old').textContent()).includes('初翻譯文2。'));
  assert.ok((await rowLoc(2).locator('.bd .hl-proof').count()) > 0);
  await page.selectOption('#filter', 'proofChanged');
  assert.ok((await page.textContent('#shown')).includes('顯示 1 行'), await page.textContent('#shown'));
  await page.selectOption('#filter', 'all');
  await page.screenshot({ path: path.join(outDir, 'proof.png') });
  {
    const proofCsv = 'proof・紅色・校對_譯文.csv';
    await waitSaved(/已保存/);
    const cur = await diskText(proofCsv);
    await writeDiskText(proofCsv, cur.replace('初翻譯文5。', '別的程序改的譯文5。'));
    await typeIn(7, '工具這邊同時也改了');
    await page.waitForSelector('dialog .dlg-head:has-text("內容不同")', { timeout: 20000 });
    assert.ok((await diskText(proofCsv)).includes('別的程序改的譯文5。'), '發現文件被改過後不能直接覆蓋');
    await page.click('dialog button:has-text("用瀏覽器裡的內容")');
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
    for (const [r, c] of out) if (r > 1 && (c[6] !== c[5] || c[7] !== src.get(r)[5])) bad++;
    log('校對導出：留檔不對的行數', bad);
    assert.equal(bad, 0);
  }

  // ---------- 回看 ----------
  await importFile(reviewFile, '回看', false);
  assert.equal((await layout()).sameLine && !(await layout()).junk && (await layout()).zhWidth > 200, true, '回看的版面不對');
  assert.equal(await page.locator('#grid-head .c-proof').count(), 1, '回看要多一列校對稿');
  await page.waitForSelector('#grid .row >> nth=0 >> .c-proof.changed');
  log('回看：校對稿列', JSON.stringify(await rowLoc(0).locator('.c-proof').textContent()), '；沒改的行', JSON.stringify(await rowLoc(1).locator('.c-proof').textContent()));
  assert.equal(await rowLoc(1).locator('.c-proof.changed').count(), 0);
  await page.selectOption('#filter', 'proofChanged');
  assert.ok((await page.textContent('#shown')).includes('顯示 50 行'), await page.textContent('#shown'));
  await page.selectOption('#filter', 'all');
  await rowLoc(1).locator('textarea').click();
  await page.keyboard.press('End');
  await page.keyboard.insertText('回看補了一句。');
  await page.waitForSelector('#grid .row >> nth=1 >> .c-zh.changed .hl-review');
  await page.selectOption('#filter', 'reviewChanged');
  assert.ok((await page.textContent('#shown')).includes('顯示 1 行'), await page.textContent('#shown'));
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
  // 六萬行時打開稿件的耗時：同步佔用（界面卡住的時間）、第一屏畫出來、全部行就位
  {
    const perf = await page.evaluate(async () => {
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
      A.rows = keep;
      BC.grid.mount(A);
      return { rows: big.length, sync, first, all };
    });
    log('六萬行掛載耗時 ms', JSON.stringify(perf));
  }
  log('錯誤', errors);
  await browser.close();
  server.close();
  assert.deepEqual(errors, []);
  console.log('E2E OK');
})().catch((e) => { console.error('E2E FAIL', e); server.close(); process.exit(1); });
