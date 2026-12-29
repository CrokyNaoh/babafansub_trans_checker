'use strict';
// 在派發的表格後面加上 info 頁簽，另存為新文件，原文件不動。
// 用法：node tools/make_dispatch.js <原表格.xlsx> <輸出.xlsx> [--project <項目ID>] [--code <項目密鑰>] [--line-limit 25] [--cell-limit 75] [--same-lines yes]
// 項目和密鑰在雲後台管理頁每個項目的「複製工具 info」裡；不在命令行給的話，info 頁簽裡留空，之後直接貼進去。
// 加上 --standard 是：把待翻譯頁簽重排成標準的八列（A 路線、B 顏色、C 標籤、D 備註、E 日本語原文、F 繁中翻譯、G 校對留檔、H 初翻留檔）再加 info。
//   D 備註 = 原來的「重複標記」（只留文字：派發的標記、「本篇：…」；公式和純數字清掉），原來另有備註列時接在後面。
//   這個模式是從零生成新表格，原表格的底色、列寬等格式不會帶過來。
// info 頁簽固定五行：項目、密鑰、單行字數上限、單格字數上限、行數一致；沒給的值留空，留空就是不檢查。
const fs = require('node:fs');
const path = require('node:path');
for (const f of ['zip', 'xlsx', 'dicts']) require(path.join(__dirname, '..', 'js', f + '.js'));
const { xlsx, dicts } = globalThis.BC;

(async () => {
  const [src, out, ...rest] = process.argv.slice(2);
  if (!src || !out) throw new Error('用法：node tools/make_dispatch.js <原表格.xlsx> <輸出.xlsx> [選項]');
  if (path.resolve(src) === path.resolve(out)) throw new Error('輸出不能和原表格是同一個文件');
  const opt = {};
  for (let i = 0; i < rest.length; i++) { const k = rest[i].replace(/^--/, ''); if (k === 'standard') opt.standard = true; else opt[k] = rest[++i]; }
  // info 頁簽的格式固定：這五行都要有，沒給的值留空
  const info = [['項目', opt.project || ''], ['密鑰', opt.code || ''], ['單行字數上限', opt['line-limit'] ? String(opt['line-limit']) : ''],
    ['單格字數上限', opt['cell-limit'] ? String(opt['cell-limit']) : ''], ['行數一致', opt['same-lines'] || '']];
  if (opt.standard) {
    const wb = await xlsx.open(fs.readFileSync(src));
    const found = (await dicts.loadWorkbookConfig(wb)).sheets;
    if (found.length !== 1) throw new Error('--standard 需要表格裡恰好有一個待翻譯頁簽，現在有 ' + found.length + ' 個');
    const idx = wb.sheets.findIndex((sh) => sh.name === found[0].name);
    const rows = await xlsx.readSheet(wb, idx);
    const head = rows[0].c, dupAt = head.indexOf('重複標記'), noteAt = head.indexOf('備註'), col = dicts.detectCols(head);
    const at = (r, i) => (i >= 0 ? r.c[i] || '' : '');
    // 公式（沒有快取值時讀到的是「=…」，有快取值時多半是數字）不是給人看的提示，清掉
    const text = (v) => (/^=/.test(v) || /^-?\d+(\.\d+)?$/.test(v.trim()) ? '' : v);
    let cleared = 0;
    const body = rows.slice(1).map((r) => {
      const raw = at(r, dupAt), mark = text(raw), note = dupAt === noteAt ? '' : at(r, noteAt);
      if (raw && !mark) cleared++;
      return [at(r, col.file), at(r, col.color), at(r, col.tag), [mark, note].filter(Boolean).join('\n'), at(r, col.ja), at(r, col.zh), at(r, col.proof), at(r, col.first)];
    });
    const sheet = [['file', '顏色', '標籤', '備註', '日本語原文', '繁中翻譯', '校對留檔', '初翻留檔']].concat(body);
    fs.writeFileSync(out, await xlsx.addSheets(await xlsx.open(await xlsx.build(sheet, found[0].name)), [{ name: 'info', rows: info }]));
    console.log('已重排成標準八列：' + body.length + ' 行，清掉 D 列的公式或數字 ' + cleared + ' 格');
  } else fs.writeFileSync(out, await xlsx.addSheets(await xlsx.open(fs.readFileSync(src)), [{ name: 'info', rows: info }]));
  const check = await dicts.loadWorkbookConfig(await xlsx.open(fs.readFileSync(out)));
  console.log('已輸出', out, '｜待翻譯頁簽', check.sheets.map((s) => s.name).join('、') || '無', '｜不處理的頁簽', check.ignored.join('、') || '無',
    '｜項目', check.info.project || '未填', '｜密鑰', check.info.code ? '已填' : '未填', '｜單行上限', check.info.lineLimit || '不限', '｜單格上限', check.info.limit || '不限', '｜行數一致', check.info.sameLines ? '檢查' : '不檢查');
})().catch((e) => { console.error('失敗：' + e.message); process.exit(1); });
