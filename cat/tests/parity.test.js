'use strict';
// 與網站 checker_core.py 的輸出逐行對照。這是本機回歸用的：要有真實詞庫 data/errDict.json（不入庫）
// 和由 tests/parity_expected.py 產生的基準文件，缺任何一樣就略過。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
require('../js/checker.js');
const { checker } = globalThis.BC;
const file = process.env.PARITY_JSON || '/tmp/babacat_parity.json';

const dictFile = path.join(__dirname, '..', 'data', 'errDict.json');
const skip = (!fs.existsSync(file) && '沒有基準文件') || (!fs.existsSync(dictFile) && '沒有 data/errDict.json');

test('與網站檢查結果一致', { skip }, () => {
  const exp = JSON.parse(fs.readFileSync(file, 'utf8'));
  const errDict = JSON.parse(fs.readFileSync(dictFile, 'utf8'));
  const C = checker.compile(errDict, exp.tags);
  const T = checker.compileTerms(exp.terms);
  const padded = new Set(exp.terms.filter((t) => t.ja !== t.ja.trim()).map((t) => t.ja.trim()));
  let n = 0, hidden = 0;
  // 獨立的對照實現：每個術語逐個位置找，整個落在更長術語範圍裡的那一處不算，按第一次出現的位置排
  const keys = [...new Set(exp.terms.map((t) => t.ja.trim()).filter(Boolean))].map((ja) => [ja, checker.clean(ja)]).filter(([, k]) => k);
  const naive = (text) => {
    const hits = [];
    for (const [ja, k] of keys) for (let p = 0; p + k.length <= text.length; p++) if (text.startsWith(k, p)) hits.push([ja, p, p + k.length]);
    const firstAt = new Map();
    for (const [ja, s, e] of hits) {
      if (hits.some(([, s2, e2]) => e2 - s2 > e - s && s2 <= s && e <= e2)) continue;
      if (!firstAt.has(ja) || s < firstAt.get(ja)[0]) firstAt.set(ja, [s, e - s]);
    }
    return [...firstAt].sort((a, b) => a[1][0] - b[1][0] || b[1][1] - a[1][1]).map(([ja]) => ja);
  };
  for (const row of exp.rows) {
    const h = checker.hints(row.zh, C);
    assert.deepEqual(h.err, row.err, '錯詞提示不同：' + row.zh);
    assert.deepEqual(h.warn, row.warn, '易錯字提示不同：' + row.zh);
    const marks = checker.checkZh(row.zh, C);
    const red = [...new Set(marks.filter((m) => m.type === 'warn').map((m) => row.zh.slice(m.s, m.e)))].sort();
    assert.deepEqual(red, row.mark, '易錯字標記不同：' + row.zh);
    const j = checker.checkJa(row.ja, row.zh, C, T);
    // 網站不會去掉術語首尾的空格，所以那些術語在網站上永遠對不到；本工具會去掉，屬於刻意的差異
    const got = j.terms.map((t) => t.ja).filter((ja) => !padded.has(ja)).sort();
    // 網站列出所有對得上的術語；本工具長的蓋住短的（另一個刻意的差異）：
    // 工具列出的必須都在網站的結果裡，網站多出來的每一個都要包在工具列出的某個更長術語裡
    const site = [...new Set(row.terms.map((ja) => ja.trim()))].sort();
    for (const ja of got) assert.ok(site.includes(ja), '多出了術語『' + ja + '』：' + row.ja);
    for (const ja of site) {
      if (got.includes(ja)) continue;
      assert.ok(j.terms.some(({ ja: long }) => long.length > ja.length && checker.clean(long).includes(checker.clean(ja))), '少了術語『' + ja + '』：' + row.ja);
      hidden++;
    }
    // 再用一份獨立寫的笨辦法按位置算一遍，結果要完全相同（連先後順序）
    assert.deepEqual(j.terms.map((t) => t.ja), naive(checker.clean(row.ja)), '長蓋短的結果不同：' + row.ja);
    assert.deepEqual(j.trans.map((t) => t.word), row.trans, '易塞翻詞不同：' + row.ja);
    n++;
  }
  assert.ok(n > 1000, '對照行數太少：' + n);
  console.log('對照行數', n, '被更長術語蓋住的命中', hidden);
});
