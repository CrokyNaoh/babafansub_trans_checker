'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
for (const f of ['zip', 'xlsx', 'checker', 'tm']) require(path.join('..', 'js', f + '.js'));
const { zip, xlsx, checker, tm } = globalThis.BC;
const enc = new TextEncoder(), dec = new TextDecoder();

test('zip: 寫出後能讀回，原樣搬運的條目內容不變', async () => {
  const a = enc.encode('hello '.repeat(500)), b = enc.encode('短');
  const z1 = await zip.write([{ name: 'a.txt', data: a }, { name: 'dir/b.txt', data: b }]);
  const r1 = zip.read(z1);
  assert.deepEqual(r1.entries.map((e) => e.name), ['a.txt', 'dir/b.txt']);
  assert.equal(dec.decode(await r1.get('a.txt')), dec.decode(a));
  const z2 = await zip.write(r1.entries.map((e) => ({ name: e.name, rawEntry: e, rawBytes: r1.raw(e.name) })));
  const r2 = zip.read(z2);
  assert.equal(dec.decode(await r2.get('dir/b.txt')), '短');
  assert.equal(r2.entries[0].crc, zip.crc32(a));
});

test('zip: 不是 zip 時給出明確錯誤', () => {
  assert.throws(() => zip.read(enc.encode('not a zip file at all, just text')), /打不開/);
});

test('xlsx: build → 讀回，換行、全角空格、特殊字符都保留', async () => {
  const rows = [['ja', 'zh'], ['「あ\n\u3000い」', '「啊\n\u3000咿」'], ['a<b>&"c"', '_x000D_ 字面\r\n換行'], ['', '\u3000開頭空格  ']];
  const wb = await xlsx.open(await xlsx.build(rows, '表<1>'));
  assert.equal(wb.sheets[0].name, '表<1>');
  const got = await xlsx.readSheet(wb, 0);
  assert.deepEqual(got.map((r) => r.r), [1, 2, 3, 4]);
  assert.deepEqual(got[1].c, ['「あ\n\u3000い」', '「啊\n\u3000咿」']);
  assert.deepEqual(got[2].c, ['a<b>&"c"', '_x000D_ 字面\n換行']);
  assert.deepEqual(got[3].c, ['', '\u3000開頭空格  ']);
});

test('xlsx: patch 只改目標格，其他格與其他條目不變', async () => {
  const wb = await xlsx.open(await xlsx.build([['ja', 'zh', 'x'], ['一', '', '留'], ['二', '舊', '留'], ['三']], 'S'));
  const out = await xlsx.patch(wb, 0, 1, new Map([[2, '新\n\u3000行'], [3, ''], [4, '補上']]));
  const wb2 = await xlsx.open(out);
  const got = await xlsx.readSheet(wb2, 0);
  assert.deepEqual(got.map((r) => r.c), [['ja', 'zh', 'x'], ['一', '新\n\u3000行', '留'], ['二', '', '留'], ['三', '補上']]);
  assert.match(wb2.wbXml, /fullCalcOnLoad="1"/);
  for (const name of ['xl/styles.xml', '[Content_Types].xml']) {
    assert.deepEqual(Buffer.from(await wb2.zip.get(name)), Buffer.from(await wb.zip.get(name)));
  }
  await assert.rejects(() => xlsx.patch(wb, 0, 1, new Map([[99, 'x']])), /找不到/);
});

test('xlsx: 帶命名空間前綴、共用字串、注音、富文本的文件', async () => {
  const X = '<?xml version="1.0"?>';
  const files = {
    'xl/workbook.xml': X + '<x:workbook xmlns:x="m" xmlns:r="r"><x:sheets><x:sheet name="S" sheetId="1" r:id="rId1"/></x:sheets></x:workbook>',
    'xl/_rels/workbook.xml.rels': X + '<Relationships><Relationship Id="rId1" Type="t/worksheet" Target="/xl/worksheets/s.xml"/><Relationship Id="rId2" Type="t/sharedStrings" Target="sst.xml"/></Relationships>',
    'xl/sst.xml': X + '<x:sst><x:si><x:t>漢字</x:t><x:rPh sb="0" eb="2"><x:t>カンジ</x:t></x:rPh><x:phoneticPr fontId="1"/></x:si><x:si><x:r><x:rPr><x:b/></x:rPr><x:t xml:space="preserve">紅 </x:t></x:r><x:r><x:t>字_x000D_\n尾</x:t></x:r></x:si><x:si/></x:sst>',
    'xl/worksheets/s.xml': X + '<x:worksheet><x:sheetData><x:row r="1"><x:c r="A1" t="s"><x:v>0</x:v></x:c><x:c r="C1" s="5" t="s"><x:v>1</x:v></x:c></x:row><x:row r="3"><x:c r="A3"><x:v>12.5</x:v></x:c><x:c r="B3" t="str"><x:f>A3&amp;"x"</x:f><x:v>12.5x</x:v></x:c></x:row></x:sheetData></x:worksheet>',
  };
  const buf = await zip.write(Object.keys(files).map((n) => ({ name: n, data: enc.encode(files[n]) })));
  const wb = await xlsx.open(buf);
  assert.deepEqual((await xlsx.readSheet(wb, 0)).map((r) => [r.r, r.c]), [[1, ['漢字', '', '紅 字\n尾']], [3, ['12.5', '12.5x']]]);
  const wb2 = await xlsx.open(await xlsx.patch(wb, 0, 2, new Map([[1, '改'], [3, '加']])));
  const sheet = await wb2.text('xl/worksheets/s.xml');
  assert.match(sheet, /<x:c r="C1" s="5" t="inlineStr"><x:is><x:t xml:space="preserve">改<\/x:t><\/x:is><\/x:c>/);
  assert.deepEqual((await xlsx.readSheet(wb2, 0)).map((r) => r.c), [['漢字', '', '改'], ['12.5', '12.5x', '加']]);
});

// 自編的小樣本錯詞庫；真實詞庫不入庫
const errDict = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', 'errDict.json'), 'utf8'));

test('checker: 標籤過濾與可替換寫法', () => {
  const alpha = checker.compile(errDict, ['fin_alpha']);
  const beta = checker.compile(errDict, ['fin_beta']);
  assert.ok(alpha.err.some((e) => e.word === '計畫') && !alpha.err.some((e) => e.word === '計劃'));
  assert.ok(beta.err.some((e) => e.word === '計劃') && !beta.err.some((e) => e.word === '計畫'));
  assert.deepEqual(checker.fixChoices('仿佛', '彷彿'), ['彷彿']);
  assert.deepEqual(checker.fixChoices('信息', '訊息/資訊'), ['訊息', '資訊']);
  assert.deepEqual(checker.fixChoices('水平', '水準(幾何上的水平不改)'), ['水準']);
  assert.deepEqual(checker.fixChoices('猛地', '用『忽然』更通順'), []);
  assert.deepEqual(checker.fixChoices('白癡', '笨拙遲鈍等（帶貶義，不使用）'), []);
  assert.deepEqual(checker.fixChoices('丑', '除丑角/丑時外，用【醜】'), []);
  assert.deepEqual(checker.fixChoices('！？', '？！'), ['？！']);
});

test('checker: 譯文標記', () => {
  const C = checker.compile(errDict, ['alpha']);
  const text = '他仿佛在裡面，想象著想象。好好';
  const marks = checker.checkZh(text, C);
  const of = (t) => marks.filter((m) => m.type === t).map((m) => text.slice(m.s, m.e));
  assert.deepEqual(of('err').sort(), ['仿佛', '想象', '想象']);
  assert.ok(of('warn').includes('裡'));
  assert.deepEqual(of('rep'), ['好好']);
  assert.deepEqual(checker.checkZh('謝謝……！！', C).filter((m) => m.type === 'rep'), []);
  assert.equal(checker.checkZh('這是カタカナ', C).filter((m) => m.type === 'kana').length, 4);
  const segs = checker.segments(text.length, marks);
  assert.equal(segs.map((s) => text.slice(s.s, s.e)).join(''), text);
});

test('checker: 術語跨換行與全角空格、是否照用', () => {
  const T = checker.compileTerms([{ ja: '灯村', zh: '燈村' }, { ja: '先輩', zh: '學長' }, { ja: '先輩', zh: '學姐' }, { ja: '星灯祭', zh: '星燈節', note: '節日' }]);
  const C = checker.compile(errDict, []);
  const ja = '灯村さんと先\n\u3000輩は星灯祭へ';
  const r = checker.checkJa(ja, '燈村和學姐去了星燈祭', C, T);
  assert.deepEqual(r.terms.map((t) => [t.ja, t.used]), [['灯村', true], ['先輩', true], ['星灯祭', false]]);
  const m = r.marks.find((x) => x.tip.startsWith('先輩'));
  assert.equal(ja.slice(m.s, m.e), '先\n\u3000輩');
  assert.equal(r.marks.find((x) => x.tip.startsWith('星灯祭')).type, 'termMiss');
  assert.equal(checker.checkJa(ja, '', C, T).terms[2].used, null);
});

test('checker: 術語長的蓋住短的，只在整個被包住的那一處生效', () => {
  const T = checker.compileTerms([
    { ja: '学園', zh: '學園' }, { ja: '学園星巡記', zh: '學園星巡記' }, { ja: '星巡', zh: '星巡' },
    { ja: '灯村先生', zh: '燈村老師' }, { ja: '先生方', zh: '老師們' },
  ]);
  const C = checker.compile(errDict, []);
  const names = (ja, zh) => checker.checkJa(ja, zh, C, T).terms.map((t) => t.ja);
  // 短的整個落在長的裡面：只提示長的，短的也不再檢查有沒有照用
  const one = checker.checkJa('学園星巡記を読む', '讀學園星巡記', C, T);
  assert.deepEqual(one.terms.map((t) => [t.ja, t.used]), [['学園星巡記', true]]);
  assert.deepEqual(one.marks.map((m) => [m.s, m.e, m.type]), [[0, 5, 'term']]);
  // 別處還有單獨出現的短術語：兩個都提示，依出現的先後排列，標記只落在單獨出現的那一處
  const two = checker.checkJa('学園星巡記は学園の話', '學園星巡記的故事', C, T);
  assert.deepEqual(two.terms.map((t) => [t.ja, t.used]), [['学園星巡記', true], ['学園', true]]);
  assert.deepEqual(two.marks.map((m) => [m.s, m.e]), [[0, 5], [6, 8]]);
  assert.deepEqual(names('学園で学園星巡記', ''), ['学園', '学園星巡記']);
  // 只是部分交疊：兩個都保留
  assert.deepEqual(names('灯村先生方', ''), ['灯村先生', '先生方']);
  // 中間隔著換行或全角空格時也一樣
  assert.deepEqual(names('学園\n\u3000星巡記', ''), ['学園星巡記']);
  // 沒有長術語時短的照常提示
  assert.deepEqual(names('星巡と学園', ''), ['星巡', '学園']);
  // 長術語自己首尾相同、在原文裡交疊出現：交疊的那一處也蓋得住裡面的短術語
  const T2 = checker.compileTerms([{ ja: 'アマア', zh: '甲' }, { ja: 'マア', zh: '乙' }]);
  assert.deepEqual(checker.checkJa('アマアマア', '', C, T2).terms.map((t) => t.ja), ['アマア']);
  assert.deepEqual(checker.checkJa('アマアとマア', '', C, T2).terms.map((t) => t.ja), ['アマア', 'マア']);
});

test('checker: 格式提示（字數上限和行數一致都由 info 頁簽決定，不寫就不檢查）', () => {
  const all = { limit: 75, lineLimit: 20, sameLines: true };
  assert.deepEqual(checker.checkFormat('「あ\n\u3000い」', '「啊\n\u3000咿」', all), []);
  assert.deepEqual(checker.checkFormat('「あ\n\u3000い」', '', all), []);
  // 行數一致：寫了才檢查；行首空格、多餘空行跟著它走
  assert.match(checker.checkFormat('「あ\n\u3000い」', '「啊咿」', all)[0], /行數不對/);
  assert.deepEqual(checker.checkFormat('「あ\n\u3000い」', '「啊咿」', {}), []);
  assert.match(checker.checkFormat('「あ\n\u3000い」', '「啊\n咿」', all)[0], /行首空格.*第 2 行/);
  assert.deepEqual(checker.checkFormat('「あ\n\u3000い」', '「啊\n咿」', {}), []);
  // 引號、括號、行尾空格一直檢查
  assert.match(checker.checkFormat('あ', '啊 ')[0], /行尾/);
  assert.deepEqual(checker.checkFormat('「あ」', '啊'), ['前後缺引號']);
  assert.deepEqual(checker.checkFormat('『あ』', '「啊」'), []);
  assert.deepEqual(checker.checkFormat('（あ）', '(啊)'), ['前後缺括號']);
  // 單格上限：整格總字數；單行上限：任何一行
  assert.deepEqual(checker.checkFormat('あ', '啊'.repeat(76), { limit: 75 }), ['單格字數超過：整格 76 字，上限 75']);
  assert.deepEqual(checker.checkFormat('あ', '啊'.repeat(75), { limit: 75 }), []);
  assert.deepEqual(checker.checkFormat('あ', '啊'.repeat(76)), [], '都不寫就是不限');
  assert.deepEqual(checker.checkFormat('あ\nい', '啊'.repeat(21) + '\n' + '咿'.repeat(20), { lineLimit: 20 }), ['單行字數超過：第 1 行 21 字，上限 20']);
  assert.deepEqual(checker.checkFormat('あ\nい', '啊'.repeat(20) + '\n' + '咿'.repeat(20), { lineLimit: 20, limit: 75 }), []);
  assert.deepEqual(checker.measure('「一二三\n\u3000ab四」'), { lines: 2, maxLine: 4, total: 8.5 });
});

test('tm: 完全相同、相似、排除與差異標示', () => {
  const t = tm.create();
  t.add('灯村さんとの約束の日取りが決まった。', '和燈村先生約好的日子定下來了。', '本篇', 10);
  t.add('灯村さんとの約束の日取りが決まったらしい。', '聽說日子定了。', '本篇', 11);
  t.add('まったく関係のない文章です。', '完全無關。', '本篇', 12);
  t.add('未翻譯の行', '', 'FD', 13);
  const r = t.query('「灯村さんとの約束の日取りが決まった。」');
  assert.equal(r[0].score, 1);
  assert.equal(r[0].row, 10);
  assert.ok(r[1].score > 0.8 && r[1].score < 1);
  assert.equal(r.length, 2);
  assert.equal(t.query('灯村さんとの約束の日取りが決まった。', { skip: (e) => e.row === 10 })[0].row, 11);
  assert.deepEqual(t.query('未翻譯の行'), []);
  assert.deepEqual(tm.diff('決まった。', '決まったらしい。').filter((p) => p.diff).map((p) => p.text), ['らしい']);
});

require('../js/dicts.js');
const { dicts } = globalThis.BC;

test('dicts: 列辨識（表頭名稱優先；留檔與備註只按名稱認，不猜位置）', () => {
  const std = ['file', '顏色', '標籤', '重複標記', '日本語原文', '繁中翻譯', '校對留檔', '初翻留檔', '備註'];
  assert.deepEqual(dicts.detectCols(std), { ja: 4, zh: 5, color: 1, tag: 2, dup: 3, file: 0, review: -1, proof: 6, first: 7, note: 8, named: true });
  // 統一用的表格多一列「回看留檔」（G 列）：只按名稱認
  const nine = ['file', '顏色', '標籤', '備註', '日本語原文', '繁中翻譯', '回看留檔', '校對留檔', '初翻留檔'];
  assert.deepEqual(dicts.detectCols(nine), { ja: 4, zh: 5, color: 1, tag: 2, dup: -1, file: 0, review: 6, proof: 7, first: 8, note: 3, named: true });
  const old = ['file', '顏色', '標籤', '重複標記', '日本語原文', '繁中翻譯', '繁中字數', '檢查', '工具統一詞', '校對留檔', '初翻留檔'];
  assert.deepEqual(dicts.detectCols(old), { ja: 4, zh: 5, color: 1, tag: 2, dup: -1, file: 0, review: -1, proof: 9, first: 10, note: 3, named: true });   // 只有「重複標記」一列時，它就是備註列
  assert.deepEqual(dicts.detectCols(['ja', 'zh-hk']), { ja: 0, zh: 1, color: -1, tag: -1, dup: -1, file: -1, review: -1, proof: -1, first: -1, note: -1, named: true });
  const unnamed = dicts.detectCols(['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h', 'i']);
  assert.deepEqual([unnamed.named, unnamed.ja, unnamed.zh, unnamed.proof, unnamed.first, unnamed.note], [false, 4, 5, -1, -1, -1]);
});

test('dicts: 術語表（有無表頭、其他可接受的譯法）', () => {
  const r = (c) => ({ c });
  assert.deepEqual(dicts.parseTermRows([r(['ja', 'zh-hk']), r(['灯村さん', '燈村先生', 'self']), r(['', 'x']), r(['空'])]),
    [{ ja: '灯村さん', zh: '燈村先生', alt: [], note: '' }]);
  assert.deepEqual(dicts.parseTermRows([r(['原文', '譯法', '其他可接受的譯法', '備註']), r(['先輩', '學長', '學姐/前輩', '按性別'])]),
    [{ ja: '先輩', zh: '學長', alt: ['學姐', '前輩'], note: '按性別' }]);
  assert.deepEqual(dicts.parseTermRows([r(['灯村', '燈村'])]), [{ ja: '灯村', zh: '燈村', alt: [], note: '' }]);
});

test('dicts: TMX 導出後可讀回，換行與特殊字符不變', () => {
  const pairs = [['「あ\n\u3000い」', '「啊\n\u3000咿」'], ['a<b>&c', 'x&y']];
  assert.deepEqual(dicts.parseTmx(dicts.buildTmx(pairs, 'ja-JP', 'zh-HK')), pairs);
  const tmx = '<tmx><body><tu tuid="1"><tuv xml:lang="zh-hk"><seg>中</seg></tuv><tuv xml:lang="ja"><seg>日本<ph x="1"/>語<bpt i="1">&lt;b&gt;</bpt>です<ept i="1">&lt;/b&gt;</ept></seg></tuv></tu></body></tmx>';
  assert.deepEqual(dicts.parseTmx(tmx), [['日本語です', '中']]);   // 行內格式碼連同內容一起去掉
});

require('../js/disk.js');
const { disk } = globalThis.BC;

test('disk: 稿件 CSV 存取後內容完全一致（換行、引號、逗號、全角空格、備註、鎖定、留檔）', () => {
  const blank = { file: '', tag: '', dup: '', zh: '', note: '', zh0: '', v3: '', v2: '', v1: '', lock: false, note0: '', ref: '', color: '', seen: false };
  const data = {
    rev: 7, savedAt: 123, project: { id: 'p1', name: '測試・紅色', stage: 'proof', tags: ['alpha'], cols: { ja: 4, zh: 5 } },
    rows: [
      Object.assign({}, blank, { r: 2, file: '星巡記ＥＸ_灯村', tag: '【標題】', ja: '約束の前に' }),
      Object.assign({}, blank, { r: 3, file: 'a,b', tag: '柚葉', dup: '本篇：「我要"告白"。」', ja: '「あ\n\u3000い」', zh: '「啊，\n\u3000咿」  ', note: '這句存疑\n"再看"', zh0: '「啊\n\u3000咿」', v1: '初翻', v2: '校對', v3: '回看', lock: true, ref: '參考\n譯文', color: '墨藍', seen: true }),
      Object.assign({}, blank, { r: 15277, dup: '=F2', ja: '\u3000\n\u3000', zh: '-開頭是減號' }),
    ],
  };
  const csv = disk.toCsv(data);
  assert.equal(csv.charCodeAt(0), 0xfeff);
  const back = disk.fromCsv(csv);
  assert.deepEqual(back.rows, data.rows);
  assert.deepEqual(back.project, data.project);
  assert.equal(back.rev, 7);
  assert.equal(disk.parseCsv(csv)[0][5], '譯文');
  assert.equal(disk.parseCsv(csv)[0][2], '標籤');
  // 舊版只有 7 列的進度文件也讀得進來，缺的內容視為空
  const oldCsv = '"行號","路線","話者","重複標記","' + '日' + '文' + '","譯文","參考譯文","BabaCAT:{""format"":2,""rev"":1,""project"":{""id"":""x""}}"\r\n"2","f","t","","あ","啊","參"\r\n';
  const old = disk.fromCsv(oldCsv);
  assert.deepEqual(old.rows, [Object.assign({}, blank, { r: 2, file: 'f', tag: 't', ja: 'あ', zh: '啊', ref: '參' })]);
  // 並且要說明這份文件實際有哪些列，缺的列不能被當成「內容被清空」
  assert.deepEqual(old.fields.sort(), ['dup', 'file', 'ja', 'r', 'ref', 'tag', 'zh']);
  assert.ok(back.fields.includes('lock') && back.fields.includes('note0'));
});

test('disk: 不是本工具的 CSV 或被改壞時給出明確錯誤', () => {
  assert.throws(() => disk.fromCsv('a,b\r\n1,2\r\n'), /不是譯稿台的進度文件/);
  const csv = disk.toCsv({ rev: 1, savedAt: 1, project: { id: 'x' }, rows: [{ r: 2, ja: 'あ', zh: '啊' }] });
  const warned = [], warn = console.warn;
  console.warn = (x) => warned.push(String(x));
  try { assert.throws(() => disk.fromCsv(csv.replace('"2"', '"abc"')), /進度文件壞了/); } finally { console.warn = warn; }
  assert.match(warned.join(), /行號不正確/);
  assert.deepEqual(disk.parseCsv('a,"b ""q""",c\n"x\ny",,\n'), [['a', 'b "q"', 'c'], ['x\ny', '', '']]);
});

test('xlsx: addSheets 加入工作表後，原有內容不變，新工作表可讀', async () => {
  const wb = await xlsx.open(await xlsx.build([['ja', 'zh'], ['一', '甲']], '正文'));
  const out = await xlsx.addSheets(wb, [{ name: 'info', rows: [['標籤', 'alpha,demo'], ['字數上限', '75']] }, { name: '術語', rows: [['ja', 'zh-hk'], ['灯村', '燈村']] }]);
  const wb2 = await xlsx.open(out);
  assert.deepEqual(wb2.sheets.map((s) => s.name), ['正文', 'info', '術語']);
  assert.deepEqual((await xlsx.readSheet(wb2, 0)).map((r) => r.c), [['ja', 'zh'], ['一', '甲']]);
  assert.deepEqual((await xlsx.readSheet(wb2, 2)).map((r) => r.c), [['ja', 'zh-hk'], ['灯村', '燈村']]);
  assert.deepEqual(Buffer.from(await wb2.zip.get('xl/worksheets/sheet1.xml')), Buffer.from(await wb.zip.get('xl/worksheets/sheet1.xml')));
  await assert.rejects(() => xlsx.addSheets(wb2, [{ name: 'INFO', rows: [] }]), /已經有/);
});

test('dicts: info 頁簽的固定格式；表格裡只認 info 和格式標準的待翻譯頁簽', async () => {
  const r = (c) => ({ c });
  const FULL = [['項目', 'demo'], ['密鑰', 'abc123'], ['單行字數上限', '25字'], ['單格字數上限', '７５'], ['行數一致', 'YES']];
  assert.deepEqual(dicts.parseInfo(FULL.map(r)), { project: 'demo', code: 'abc123', limit: 75, lineLimit: 25, sameLines: true, invalid: '' });
  // 五行都要有，值可以空著：空著就按缺省（不限、不檢查）
  // 行數一致只認 yes / y / 1 / true（不分大小寫）；「是」這類寫法不認
  for (const [v, want] of [['y', true], ['Yes', true], ['1', true], ['TRUE', true], ['是', false], ['要', false], ['一致', false], ['no', false], ['', false]])
    assert.equal(dicts.parseInfo(FULL.map((x) => (x[0] === '行數一致' ? ['行數一致', v] : x)).map(r)).sameLines, want, '行數一致填「' + v + '」');
  // 字數上限寫 0 和留空一樣，都是不限
  const zero = dicts.parseInfo(FULL.map((x) => (/上限/.test(x[0]) ? [x[0], '0'] : x)).map(r));
  assert.deepEqual([zero.limit, zero.lineLimit, zero.invalid], [0, 0, '']);
  assert.deepEqual(BC.checker.checkFormat('一二三', '一二三四五六七八九十', { limit: 0, lineLimit: 0 }).filter((m) => /字數/.test(m)), []);
  const EMPTY = [['項目'], ['密鑰', ''], ['單行字數上限'], ['單格字數上限', ''], ['行數一致', '否']];
  assert.deepEqual(dicts.parseInfo(EMPTY.map(r)), { project: '', code: '', limit: 0, lineLimit: 0, sameLines: false, invalid: '' });
  // 不合法的幾種情況：缺行、多了別的行、名稱不是規定的寫法、順序不對
  assert.match(dicts.parseInfo(FULL.slice(0, 3).map(r)).invalid, /缺少這幾行：單格字數上限、行數一致/);
  assert.match(dicts.parseInfo([]).invalid, /缺少這幾行：項目、密鑰、單行字數上限、單格字數上限、行數一致/);
  assert.match(dicts.parseInfo(FULL.concat([['標籤', 'alpha']]).map(r)).invalid, /多了不認識的行：標籤/);
  assert.match(dicts.parseInfo([['項目', 'x'], ['密鑰', 'y'], ['單行字數上限'], ['字數上限', '75'], ['行數一致']].map(r)).invalid, /缺少這幾行：單格字數上限/);
  assert.match(dicts.parseInfo([FULL[1], FULL[0], FULL[2], FULL[3], FULL[4]].map(r)).invalid, /順序不對/);
  assert.equal(dicts.parseInfo(FULL.slice(0, 3).map(r)).project, '', '不合法時不取任何值');

  const HEAD = ['file', '顏色', '標籤', '重複標記', '日本語原文', '繁中翻譯', '校對留檔', '初翻留檔', '備註'];
  const base = await xlsx.open(await xlsx.build([HEAD, ['a', '紅色', '', '', '灯村さん', '', '', '', '']], 'Scenario'));
  const plain = await dicts.loadWorkbookConfig(base);
  assert.equal(plain.hasInfo, false);
  assert.deepEqual(plain.sheets.map((x) => [x.idx, x.name, x.rows.length]), [[0, 'Scenario', 2]]);

  // 空值的行寫進表格後仍然讀得到（不會被當成缺行）；術語、errDict、雜項頁簽一律不處理
  const full = await xlsx.open(await xlsx.addSheets(base, [
    { name: 'Info', rows: [['項目', 'demo'], ['密鑰', 'abc123'], ['單行字數上限', ''], ['單格字數上限', '75'], ['行數一致', '']] },
    { name: 'errDict', rows: [['類型', '詞', '說明'], ['錯詞', '仿佛', '彷彿']] },
    { name: '雜項', rows: [['隨手記的東西'], ['不是稿件']] },
    { name: '第二章', rows: [HEAD, ['b', '紅色', '', '', '汐見', '', '', '', '']] }]));
  const cfg = await dicts.loadWorkbookConfig(full);
  assert.equal(cfg.hasInfo, true);
  assert.deepEqual(cfg.info, { project: 'demo', code: 'abc123', limit: 75, lineLimit: 0, sameLines: false, invalid: '' });
  assert.deepEqual(cfg.warnings, []);
  assert.deepEqual(cfg.sheets.map((x) => x.name), ['Scenario', '第二章']);
  assert.deepEqual(cfg.ignored, ['errDict', '雜項']);
  const noKey = await dicts.loadWorkbookConfig(await xlsx.open(await xlsx.addSheets(base, [{ name: 'info', rows: [['項目', ''], ['密鑰', ''], ['單行字數上限', ''], ['單格字數上限', ''], ['行數一致', '']] }])));
  assert.equal(noKey.info.invalid, '');
  assert.deepEqual(noKey.warnings, []);
});

test('xlsx: patchCols 一次寫回多列，其他格不變', async () => {
  const wb = await xlsx.open(await xlsx.build([['ja', 'zh', '校對留檔', '初翻留檔', '備註'], ['一', '甲', '', '', ''], ['二', '乙', '', '舊初翻', '']], 'S'));
  const out = await xlsx.patchCols(wb, 0, new Map([[1, new Map([[2, '甲改']])], [2, new Map([[2, '甲改'], [3, '乙']])], [4, new Map([[3, '存疑\n再看']])]]));
  assert.deepEqual((await xlsx.readSheet(await xlsx.open(out), 0)).map((r) => r.c),
    [['ja', 'zh', '校對留檔', '初翻留檔', '備註'], ['一', '甲改', '甲改'], ['二', '乙', '乙', '舊初翻', '存疑\n再看']]);
  await assert.rejects(() => xlsx.patchCols(wb, 0, new Map([[1, new Map([[9, 'x']])]])), /找不到/);
});

test('tm.diff: 太長時不逐字比，但仍回報是否不同', () => {
  const long = '字'.repeat(401);
  assert.deepEqual(tm.diff(long, long + '改'), [{ text: long + '改', diff: true }]);
  assert.deepEqual(tm.diff(long, long), [{ text: long, diff: false }]);
});

test('dicts: 雲後台返回的術語格式', () => {
  assert.throws(() => dicts.termsFromJson({ nope: 1 }), /格式不對/);
  assert.deepEqual(dicts.termsFromJson({ word: [] }), []);
  assert.deepEqual(dicts.termsFromJson({ word: [{ ja: '灯村', zh: '燈村', note: '' }, { ja: '', zh: 'x' }] }), [{ ja: '灯村', zh: '燈村', alt: [], note: '' }]);
});

test('dicts: 派發標記只認導入時就有的固定幾句，使用者的備註接在後面、標記刪不掉', () => {
  const D = BC.dicts;
  const row = (note0, note, dup) => ({ note0, note: note === undefined ? note0 : note, dup: dup || '' });
  assert.deepEqual(D.rowMark(row('回看階段請去統一表抄作業')), { kind: 'copy', head: '回看階段請去統一表抄作業', rest: '' });
  assert.deepEqual(D.rowMark(row('【回看去貼答案】', '【回看去貼答案】\n這句存疑')), { kind: 'paste', head: '【回看去貼答案】', rest: '這句存疑' });
  // 舊表格：標記在「重複標記」列，備註整格都是使用者的
  assert.deepEqual(D.rowMark(row('', '自己的備註', '回看階段請把你的翻譯貼到統一表')), { kind: 'paste', head: '', rest: '自己的備註' });
  // 別的寫法、「本篇：」參考、數字都不算標記
  for (const note of ['我回看去抄作業了', '本篇：「回看去抄作業」', '0', '']) assert.equal(D.rowMark(row(note, note, '0')).kind, '');
  // 使用者自己在備註裡打出和標記一樣的句子：不算標記，邊打邊存也不會重複
  let r = row('', '');
  for (const typed of ['回看去抄作業', '回看去抄作業的行', '']) { r = Object.assign({}, r, { note: D.withMark(r, typed) }); assert.equal(r.note, typed); assert.equal(D.rowMark(r).kind, ''); }
  r = row('回看去抄作業', '回看去抄作業\n舊備註');
  assert.equal(D.withMark(r, '新備註'), '回看去抄作業\n新備註');
  assert.equal(D.withMark(r, ''), '回看去抄作業');
  assert.equal(D.withMark(row('', '舊備註', '回看去抄作業'), '新備註'), '新備註');
});

test('dicts: 只有一列備註時就是 D 列，表頭寫「備註」或「重複標記」都認；兩列都有時照舊', () => {
  const D = BC.dicts;
  const one = D.detectCols(['file', '顏色', '標籤', '重複標記', '日本語原文', '繁中翻譯', '校對留檔', '初翻留檔']);
  assert.deepEqual([one.note, one.dup, one.ja, one.zh], [3, -1, 4, 5]);
  const named = D.detectCols(['file', '顏色', '標籤', '備註', '日本語原文', '繁中翻譯', '校對留檔', '初翻留檔']);
  assert.deepEqual([named.note, named.dup], [3, -1]);
  const both = D.detectCols(['file', '顏色', '標籤', '重複標記', '日本語原文', '繁中翻譯', '校對留檔', '初翻留檔', '備註']);
  assert.deepEqual([both.note, both.dup], [8, 3]);
});

test('xlsx: patchCols 遇到公式格（含共享公式的從屬格）跳過並回報，其他格照寫；不要清單時整個取消', async () => {
  const base = await xlsx.open(await xlsx.build([['ja', 'zh', '備註'], ['一', '甲', 'n1'], ['二', '乙', 'n2'], ['三', '丙', 'n3']], 'S'));
  const sheetPath = base.sheets[0].path;
  let xml = await base.text(sheetPath);
  const cellRe = (ref) => new RegExp('<c r="' + ref + '"[^>]*>[\\s\\S]*?</c>');
  assert.match(xml, cellRe('C2'));
  xml = xml.replace(cellRe('C2'), '<c r="C2"><f>LEN(A2)</f><v>1</v></c>').replace(cellRe('C3'), '<c r="C3"><f t="shared" si="0"/><v>1</v></c>');
  const wb = await xlsx.open(await BC.zip.write(base.zip.entries.map((e) => (e.name === sheetPath ? { name: e.name, data: new TextEncoder().encode(xml) } : { name: e.name, rawEntry: e, rawBytes: base.zip.raw(e.name) }))));
  const change = () => new Map([[1, new Map([[2, '甲改']])], [2, new Map([[2, '備註改'], [3, '備註改'], [4, '備註改']])]]);
  await assert.rejects(() => xlsx.patchCols(wb, 0, change()), /C 列是公式/);
  const skipped = [];
  const out = await xlsx.readSheet(await xlsx.open(await xlsx.patchCols(wb, 0, change(), skipped)), 0);
  assert.deepEqual(skipped, ['C2', 'C3']);
  assert.deepEqual(out.map((r) => r.c), [['ja', 'zh', '備註'], ['一', '甲改', '1'], ['二', '乙', '1'], ['三', '丙', '備註改']]);
});

test('myterms: 登記、改、刪；和統一表核對；提交狀態', () => {
  require(path.join('..', 'js', 'myterms.js'));
  const M = BC.myterms;
  let list = M.add([], { ja: ' 兵法書 ', zh: '兵書', by: '紅色', row: 12, src: 'その兵法書は' });
  assert.deepEqual([list.length, list[0].ja, list[0].zh, list[0].by, list[0].row, list[0].sent], [1, '兵法書', '兵書', '紅色', 12, false]);
  assert.throws(() => M.add(list, { ja: '', zh: 'x' }), /原文/);
  assert.throws(() => M.add(list, { ja: 'x', zh: ' ' }), /翻譯/);
  // 同一個詞再登記一次：改譯名，不多出一條
  list = M.add(list, { ja: '兵法書', zh: '兵法書冊' });
  assert.deepEqual([list.length, list[0].zh], [1, '兵法書冊']);
  list = M.add(list, { ja: '句会', zh: '詩詞聚會' });
  list = M.add(list, { ja: '茶会', zh: '茶會' });
  // 提交成功：標成已提交；送出後又改過的那條不算
  const sentNow = M.unsent(list);
  assert.equal(sentNow.length, 3);
  const edited = M.update(list, list[1].id, '句會').map((t) => (t.ja === '句会' ? Object.assign({}, t, { t: t.t + 5 }) : t));
  const after = M.markSent(edited, sentNow);
  assert.deepEqual(after.map((t) => [t.ja, t.sent]), [['兵法書', true], ['句会', false], ['茶会', true]]);
  // 統一表：茶会＝茶會（一樣，本地去掉）；兵法書＝兵書／兵法（不同，留著並提示）；句会沒有
  const r = M.reconcile(after, [{ ja: '茶会', zh: '茶會', alt: [] }, { ja: '兵法書', zh: '兵書', alt: ['兵法'] }]);
  assert.equal(r.dropped, 1);
  assert.deepEqual(r.list.map((t) => t.ja), ['兵法書', '句会']);
  assert.deepEqual([...r.conflicts.values()], [['兵書', '兵法']]);
  const terms = M.asTerms(r.list, r.conflicts);
  assert.match(terms[0].note, /和術語表不同/);
  assert.equal(terms[1].note, '');   // 沒有衝突的本地術語不帶文字說明，只靠小三角標記
  // 其他可接受的譯法裡有同樣的譯名，也算已收
  assert.equal(M.reconcile(M.add([], { ja: '兵法書', zh: '兵法' }), [{ ja: '兵法書', zh: '兵書', alt: ['兵法'] }]).dropped, 1);
  // 刪除（1.3 起）：不管提交過沒有都只記成已刪、要再告訴雲後台；告訴之後記號也留著，
  // 否則另一台電腦上的舊內容合併進來時會把它帶回來
  const never = M.remove(r.list, r.list[1].id);
  assert.deepEqual([never.length, never[1].del, never[1].sent, M.alive(never).length], [2, true, false, 1]);
  const gone = M.remove(r.list, r.list[0].id);
  assert.deepEqual([gone.length, gone[0].del, gone[0].sent, M.alive(gone).length], [2, true, false, 1]);
  const told = M.markSent(gone, M.unsent(gone));
  assert.deepEqual([told.length, told[0].del, told[0].sent, M.alive(told).length, M.unsent(told).length], [2, true, true, 1, 0]);
  // 已刪的不能再刪一次（時間不能被往後推）；已刪的詞可以重新登記，是新的一條
  assert.equal(M.remove(told, told[0].id)[0].t, told[0].t);
  const again = M.add(told, { ja: told[0].ja, zh: '新譯名' });
  assert.deepEqual([again.length, M.alive(again).length, again[2].id !== told[0].id], [3, 2, true]);
});

test('myterms: 兩台電腦的清單合併；術語文件的讀寫', () => {
  const M = BC.myterms;
  const e = (id, ja, zh, t, more) => Object.assign({ id, ja, zh, by: '紅色', t, row: 0, src: '', sent: false, everSent: false }, more || {});
  // 各有各的：都留下
  assert.deepEqual(M.merge([e('a', '甲', '一', 10)], [e('b', '乙', '二', 20)]).map((t) => t.id), ['a', 'b']);
  // 同一條：留改得晚的，不管它在哪一邊
  assert.equal(M.merge([e('a', '甲', '舊', 10)], [e('a', '甲', '新', 20)])[0].zh, '新');
  assert.equal(M.merge([e('a', '甲', '新', 20)], [e('a', '甲', '舊', 10)])[0].zh, '新');
  // 這邊刪了、那邊還是刪之前的舊內容：仍然是已刪，不會被帶回來
  const dead = e('a', '甲', '一', 30, { del: true, sent: true, everSent: true });
  for (const m of [M.merge([dead], [e('a', '甲', '一', 10)]), M.merge([e('a', '甲', '一', 10)], [dead])]) assert.deepEqual([m.length, !!m[0].del, M.alive(m).length], [1, true, 0]);
  // 刪了之後那邊又改過（更晚）：以改的為準
  assert.equal(M.alive(M.merge([dead], [e('a', '甲', '再改', 40)])).length, 1);
  // 時間一樣：已刪的優先；都沒刪時已經送達的優先
  assert.equal(!!M.merge([e('a', '甲', '一', 10)], [e('a', '甲', '一', 10, { del: true })])[0].del, true);
  assert.equal(M.merge([e('a', '甲', '一', 10)], [e('a', '甲', '一', 10, { sent: true, everSent: true })])[0].sent, true);
  assert.equal(M.merge([e('a', '甲', '一', 10, { sent: true, everSent: true })], [e('a', '甲', '一', 10)])[0].sent, true);
  // 只要有一邊送過就算送過（刪除時才知道要告訴雲後台）
  assert.deepEqual(((t) => [t.zh, t.everSent, t.sent])(M.merge([e('a', '甲', '舊', 10, { sent: true, everSent: true })], [e('a', '甲', '新', 20)])[0]), ['新', true, false]);
  // 兩台電腦各自登記了同一個詞：留改得晚的，另一條記成已刪並且要告訴雲後台；再合併一次不再變
  const two = M.merge([e('a', '甲', '早', 10, { sent: true, everSent: true })], [e('b', '甲', '晚', 20)], 99);
  assert.deepEqual(two.map((t) => [t.id, !!t.del, t.t, t.sent]), [['a', true, 99, false], ['b', false, 20, false]]);
  assert.deepEqual(M.merge(two, two, 500), two);
  // 已刪的同一個詞不擋新登記的
  assert.equal(M.alive(M.merge([e('a', '甲', '早', 10, { del: true })], [e('b', '甲', '晚', 5)])).length, 1);
  // 不改動傳入的清單
  const x = [e('a', '甲', '舊', 10)], y = [e('a', '甲', '新', 20, { everSent: true })], snap = JSON.stringify([x, y]);
  M.merge(x, y); M.merge(y, x);
  assert.equal(JSON.stringify([x, y]), snap);
  // 文件：寫出再讀回是同一份；讀回再寫出一字不差（內容沒變時不重寫文件就靠這個）
  const list = [e('a', '甲', '一', 10, { row: 3, src: '甲がいる' }), e('b', '乙', '二', 20, { del: true, sent: true, everSent: true })];
  const text = M.toFile(list, 'demo');
  assert.deepEqual(M.fromFile(text), list);
  assert.equal(M.toFile(M.fromFile(text), 'demo'), text);
  assert.equal(JSON.parse(text).project, 'demo');
  // 1.2 存在瀏覽器裡的條目沒有 everSent 這一欄：寫出時補齊
  assert.equal(M.fromFile(M.toFile([{ id: 'c', ja: '丙', zh: '三', by: '', t: 5, row: 0, src: '', sent: true }], 'demo'))[0].everSent, false);
  // 讀不出來要報錯，不能當成沒有術語；個別不合格的條目丟掉，其餘照收
  assert.throws(() => M.fromFile('不是 JSON'));
  assert.throws(() => M.fromFile('{"items":"x"}'), /不是本地術語文件/);
  assert.throws(() => M.fromFile('[]'), /不是本地術語文件/);
  // 更新的版本寫的文件：報錯並帶 newer 標記（照舊格式寫回去會弄丟認不得的內容）
  assert.throws(() => M.readFile(JSON.stringify({ format: 2, project: 'demo', items: [] })), (err) => err.newer === true);
  assert.deepEqual(M.readFile(text).project, 'demo');
  assert.deepEqual(M.fromFile(JSON.stringify({ items: [null, { id: '', ja: '甲', zh: '一' }, { id: 'k', ja: '', zh: '一' }, { id: 5, ja: '甲', zh: '一' }, { id: 'ok', ja: '甲', zh: '一' }] })).map((t) => t.id), ['ok']);
});

test('dicts.isFixedTag: 標籤列是話者或保留原文的行，帶不帶【】都認，只認繁體', () => {
  const is = BC.dicts.isFixedTag;
  assert.deepEqual(['【話者】', ' 【話者】 ', '話者', '【保留原文】', '保留原文', ' 保留原文 '].map(is), [true, true, true, true, true, true]);
  assert.deepEqual(['【话者】', '话者', '【話者】玄德', '話者玄德', '玄德', '【標題】', '【話者', '保留', '', null, undefined].map(is), Array(11).fill(false));
});

test('myterms: 送過就不能直接拿掉；改了還沒送出的不被核對去掉；自己的長詞不蓋統一表的短詞', () => {
  const M = BC.myterms, ck = BC.checker;
  // 送出之前先記「送過」。之後即使沒收到回覆，刪除也只是記成已刪，等告訴雲後台
  let list = M.add([], { ja: '句会', zh: '詩詞聚會' });
  list = M.markTried(list, M.unsent(list));
  assert.deepEqual([list[0].everSent, list[0].sent], [true, false]);
  const gone = M.remove(list, list[0].id);
  assert.deepEqual([gone.length, gone[0].del, M.unsent(gone).length], [1, true, 1]);
  // 送過、又改成和統一表一樣、但這次修改還沒送出去：先留著，送出去之後才去掉
  let sent = M.markSent(list, list);
  sent = M.update(sent, sent[0].id, '句會');
  const unified = [{ ja: '句会', zh: '句會', alt: [] }];
  assert.equal(M.reconcile(sent, unified).dropped, 0);
  assert.equal(M.reconcile(M.markSent(sent, sent), unified).dropped, 1);
  // 從來沒送過的，和統一表一樣就直接去掉
  assert.equal(M.reconcile(M.add([], { ja: '句会', zh: '句會' }), unified).dropped, 1);
  // 自己登記了「茶会の間」，統一表的「茶会」照樣提示；統一表自己的長詞仍然蓋住短詞
  const base = [{ ja: '茶会', zh: '茶會' }, { ja: '灯村', zh: '燈村' }, { ja: '灯村さん', zh: '燈村先生' }];
  const T = ck.compileTerms(base.concat(M.asTerms(M.add([], { ja: '茶会の間', zh: '茶會廳' }))));
  const got = ck.checkJa('灯村さんは茶会の間にいる', '', { errIndex: { find: () => [] }, err: [], warn: [], repeat: new Set(), trans: [] }, T).terms.map((t) => t.ja);
  assert.deepEqual(got, ['灯村さん', '茶会の間', '茶会']);
  // 同一個詞兩邊譯名不同：合在一組，標出哪個是自己的，兩邊的說明都在
  const both = ck.compileTerms([{ ja: '兵法書', zh: '兵書', note: '書名' }].concat(M.asTerms(M.add([], { ja: '兵法書', zh: '兵法書冊' })))).terms[0];
  assert.deepEqual([both.zh, both.mineZh, both.mine, both.note], [['兵書', '兵法書冊'], ['兵法書冊'], false, '書名']);
});

test('checker: 譯文裡的術語被換行或全角空格隔開，也算照用了', () => {
  const T = checker.compileTerms([{ ja: '灯村', zh: '燈村' }]);
  assert.equal(checker.checkJa('灯\n村が来た', '這是燈\n村', null, T).terms[0].used, true);
  assert.equal(checker.checkJa('灯村が来た', '這是燈\u3000村', null, T).terms[0].used, true);
  assert.equal(checker.checkJa('灯村が来た', '這是汐見', null, T).terms[0].used, false);
  assert.equal(checker.checkJa('灯村が来た', '', null, T).terms[0].used, null);
});

test('tm.diff: 罕用漢字和表情不被劈成兩半', () => {
  const d = tm.diff('𠮷野家', '𠮟野家');
  assert.deepEqual(d, [{ text: '𠮟', diff: true }, { text: '野家', diff: false }]);
  assert.equal(tm.diff('好😀', '好😁').map((x) => x.text).join(''), '好😁');
  assert.ok(tm.diff('好😀', '好😁').every((x) => !/^[\udc00-\udfff]|[\ud800-\udbff]$/.test(x.text)));
});

test('myterms: 翻譯和統一表相同但還等著提交的，不算「和統一表不同」；術語裡的換行會去掉', () => {
  require(path.join('..', 'js', 'myterms.js'));
  const M = globalThis.BC.myterms;
  const unified = [{ ja: '兵法書', zh: '兵書', alt: [] }];
  let list = M.add([], { ja: '兵法書', zh: '兵書' });
  list = M.markTried(list, list);   // 送過、還沒被確認收下
  const same = M.reconcile(list, unified);
  assert.equal(same.dropped, 0, '還等著提交的先留著');
  assert.equal(same.conflicts.size, 0, '翻譯相同，不能提示和統一表不同');
  const other = M.reconcile(M.add([], { ja: '兵法書', zh: '兵法' }), unified);
  assert.equal(other.conflicts.size, 1, '翻譯不同才提示');
  const nl = M.add([], { ja: '灯\n村', zh: '燈\r\n村' })[0];
  assert.deepEqual([nl.ja, nl.zh], ['灯村', '燈村']);
  assert.equal(M.update([nl], nl.id, '汐\n見')[0].zh, '汐見');
});

test('checker: 控制碼和注音標記的識別；清理後的文字用來算字數和比對重複', () => {
  const text = "#Color[23]　あ#Ruby[町はずれ,ハズレ]い[見習い番人'ガード]#Scale[1.2]#Name[abc][Error][主人公]";
  const found = checker.scanMarkup(text);
  assert.deepEqual(found.map((f) => [f.kind, text.slice(f.s, f.e)]), [
    ['code', '#Color[23]'], ['ruby', '#Ruby[町はずれ,ハズレ]'], ['ruby', "[見習い番人'ガード]"], ['code', '#Scale[1.2]']]);
  // 注音只留本體；方括號裡不是數字的 #Name[abc]、沒有撇號的 [Error] 和 [主人公] 不認，原樣保留
  assert.equal(checker.plain(text), '\u3000あ町はずれい見習い番人#Name[abc][Error][主人公]');
  assert.deepEqual(checker.codesOf('#Color[23]甲#Color[23]乙#Name[1]'), ['#Color[23]', '#Name[1]']);
  // 讀音是空的、跨行、裡面還有撇號的方括號句子不是注音，原樣保留
  for (const t of ["[注：'引用']", "[abc']", "[甲\n乙'丙]", '#Ruby[甲\n乙,丙]']) assert.equal(checker.plain(t), t);
  // 相同原文：不看控制碼、換行、全角空格，注音只看本體；只差「」『』【】的不算相同，算相似
  assert.equal(checker.sameKey('#Color[23]\u3000あ\nい'), checker.sameKey('あい'));
  assert.equal(checker.sameKey('#Ruby[町,マチ]へ'), checker.sameKey("[町'まち]へ"));
  assert.notEqual(checker.sameKey('「あい」'), checker.sameKey('あい'));
  assert.equal(checker.looseKey('「あい」'), checker.looseKey('【あ\u3000い】'));
  assert.equal(tm.norm('#Color[23]「あ\nい」'), tm.norm('あい'));
  // 字數：控制碼不算，注音只算本體；原文譯文同一套算法
  assert.equal(checker.textWidth('#Color[23]甲乙#Ruby[城郊,Hazure]'), 4);
  assert.deepEqual(checker.measure('#Color[23]甲乙\n#Scale[1.2]丙'), { lines: 2, maxLine: 2, total: 3.5 });
  assert.deepEqual(checker.checkFormat('あ', '#Color[23]一二三四五', { lineLimit: 5, limit: 5 }), []);
  assert.deepEqual(checker.checkFormat('あ', '#Color[23]一二三四五六', { lineLimit: 5 }), ['單行字數超過：第 1 行 6 字，上限 5']);
});

test('checker: 控制碼的個數要和原文一致（每種分開數）；注音標記不查；術語仍用原樣的完整文字', () => {
  assert.deepEqual(checker.checkCodes('#Color[23]あ#Color[23]い', '#Color[23]甲#Color[23]乙'), []);
  assert.deepEqual(checker.checkCodes('#Color[23]あ#Color[23]い#Name[1]', '#Color[23]甲#Scale[1.2]'),
    ['控制碼個數和原文不一致：#Color[23] 原文 2 個、譯文 1 個；#Name[1] 原文 1 個、譯文 0 個；#Scale[1.2] 原文 0 個、譯文 1 個']);
  assert.deepEqual(checker.checkCodes('#Color[23]あ', ''), [], '還沒翻的格子不查');
  assert.deepEqual(checker.checkCodes("#Ruby[町,マチ][番人'ガード]", '城鎮'), [], '注音標記不查個數');
  // [本體'讀音] 整個是一條術語；#Ruby[甲,乙] 裡的甲、乙各是一條。都在原樣文字裡找
  const T = checker.compileTerms([{ ja: "[見習い番人'ガード]", zh: "[見習守衛'Guard]" }, { ja: '町はずれ', zh: '城郊' }, { ja: 'ハズレ', zh: 'Hazure' }]);
  const used = (ja, zh) => Object.fromEntries(checker.checkJa(ja, zh, null, T).terms.map((t) => [t.ja, t.used]));
  assert.deepEqual(used("[見習い番人'ガード]が#Ruby[町はずれ,ハズレ]へ", "[見習守衛'Guard]去了#Ruby[城郊,Hazure]"), { "[見習い番人'ガード]": true, 町はずれ: true, ハズレ: true });
  assert.deepEqual(used("[見習い番人'ガード]が#Ruby[町はずれ,ハズレ]へ", '見習守衛去了城郊'), { "[見習い番人'ガード]": false, 町はずれ: true, ハズレ: false });
  // 顯示用的標記：控制碼整個、注音的外殼和讀音（本體不標）
  const ja = '#Color[23]#Ruby[町,マチ]へ';
  assert.deepEqual(checker.markupMarks(ja).map((m) => [m.type, ja.slice(m.s, m.e)]), [['code', '#Color[23]'], ['ruby', '#Ruby['], ['ruby', ',マチ]']]);
});

test('tm.changes: 改了哪幾處，連刪掉的內容一起給出', () => {
  const { changes } = globalThis.BC.tm;
  assert.deepEqual(changes('一樣', '一樣'), []);
  assert.deepEqual(changes('本作為收錄了', '本作收錄了'), [{ s: 2, e: 2, old: '為' }]);                 // 純刪除：位置在「收」前面
  assert.deepEqual(changes('，將其合二為一', '，推出合二為一'), [{ s: 1, e: 3, old: '將其' }]);       // 換掉
  assert.deepEqual(changes('你好', '你好啊'), [{ s: 2, e: 3, old: '' }]);                               // 純粹加字
  assert.deepEqual(changes('你好啊。', '你好'), [{ s: 2, e: 2, old: '啊。' }]);                         // 刪的是句尾
  assert.deepEqual(changes('甲乙丙', ''), [{ s: 0, e: 0, old: '甲乙丙' }]);
  // 佔兩個單位的字：下標按 UTF-16 算，不能把一個字劈開
  assert.deepEqual(changes('𠮷野家很好', '𠮷野很好'), [{ s: 3, e: 3, old: '家' }]);
  assert.deepEqual(changes('好𠮷', '好'), [{ s: 1, e: 1, old: '𠮷' }]);
  assert.deepEqual(changes('字'.repeat(401), '字'), [], '太長的不比');
});

test('dicts.tableName: 去掉文件名結尾由本工具導出時加的後綴', () => {
  const { tableName } = globalThis.BC.dicts;
  assert.equal(tableName('稿子.xlsx', '紅色'), '稿子');
  assert.equal(tableName('稿子_紅色_初翻_1230-0442.xlsx', '紅色'), '稿子');
  assert.equal(tableName('稿子_已校_回看_1230-0442.xlsx', '紅色'), '稿子_已校', '舊格式沒有顏色；表格名本身帶的字不動');
  assert.equal(tableName('稿子_紅色_初翻_1230-0442_紅色_校對_1231-0910.xlsx', '紅色'), '稿子', '疊了兩層');
  assert.equal(tableName('稿子_紅色_初翻_1230-0442 (1).xlsx', '紅色'), '稿子', '瀏覽器給重名下載加的 (1)');
  assert.equal(tableName('稿子 (1).xlsx', '紅色'), '稿子 (1)', '前面不是本工具的後綴時，(1) 不動');
  assert.equal(tableName('稿子_藍色_初翻_1230-0442.xlsx', '紅色'), '稿子_藍色', '顏色不是這次選的就不去');
  assert.equal(tableName('稿子_紅色_初翻_1230-0442.xlsx', ''), '稿子_紅色', '沒有顏色的稿件只去階段和時間');
  assert.equal(tableName('稿子_統一_1230-0442.XLSX', ''), '稿子');
  assert.equal(tableName('_初翻_1230-0442.xlsx', ''), '_初翻_1230-0442', '去完什麼都不剩時保留原名');
  assert.equal(tableName('稿子_初翻_20261230.xlsx', '紅色'), '稿子_初翻_20261230', '不是這個形式的不動');
  assert.equal(tableName('稿子_紅色_初翻_週報_2026-12-30.xlsx', '紅色'), '稿子_紅色_初翻_週報_2026-12-30');
});

test('checker: 不用翻的原文（光標經過就算譯文）和成對的省略號、破折號', () => {
  const { passThrough, checkFormat } = globalThis.BC.checker;
  for (const ok of ['「……！」', '……', '…………', '（——）', '？！', '～♪', '【女主名】？', '「【女主姓】【女主名】……」', '「……」\n\u3000（……）', '——']) assert.equal(passThrough(ok), true, ok);
  for (const no of ['', '\u3000', '…', '………', '—', '———', '――', '「…あ」', '「はい」', '。', '、', '『』', '!', '?', '~', '【女主】', '【女主名', '「……」a', '... ']) assert.equal(passThrough(no), false, JSON.stringify(no));
  const odd = (zh) => checkFormat('あ', zh, {}).filter((x) => /成對/.test(x));
  assert.deepEqual(odd('好……吧——嗯'), []);
  assert.deepEqual(odd('好…吧'), ['省略號要成對出現（……）：有 1 處是奇數個']);
  assert.deepEqual(odd('好………吧…'), ['省略號要成對出現（……）：有 2 處是奇數個']);
  assert.deepEqual(odd('好—吧……'), ['破折號要成對出現（——）：有 1 處是奇數個']);
  assert.deepEqual(odd('好―吧'), [], '日文破折號不歸這一條管（錯詞庫另外會標）');
  assert.deepEqual(odd('…—'), ['省略號要成對出現（……）：有 1 處是奇數個', '破折號要成對出現（——）：有 1 處是奇數個']);
});

test('管理頁列出的顏色和工具認得的顏色一致', () => {
  const ui = fs.readFileSync(path.join(__dirname, '..', 'js', 'ui.js'), 'utf8');
  const page = fs.readFileSync(path.join(__dirname, '..', '..', 'frontend', 'croky.html'), 'utf8');
  const colors = [...ui.match(/const ROW_COLORS = \{([\s\S]*?)\};/)[1].matchAll(/([\u3400-\u9fff]+): \['(#[0-9a-f]{6})'/g)].map((m) => [m[1], m[2]]);
  const alias = [...ui.match(/const COLOR_ALIAS = \{(.*?)\};/)[1].matchAll(/([\u3400-\u9fff]+): '([\u3400-\u9fff]+)'/g)].map((m) => [m[1], m[2]]);
  assert.ok(colors.length >= 15 && alias.length >= 3, '沒有從 ui.js 讀到顏色表');
  const shown = [...page.matchAll(/class="tool-color" data-name="([^"]+)" data-color="([^"]+)"><i style="background:([^"]+)"><\/i>([^<]+)</g)];
  assert.deepEqual(shown.map((m) => [m[1], m[2]]), colors, '管理頁的顏色名稱、色值要和 ui.js 的 ROW_COLORS 一樣');
  assert.ok(shown.every((m) => m[2] === m[3] && m[1] === m[4]), '色塊和文字要和標的名字、色值一致');
  assert.deepEqual([...page.matchAll(/class="tool-alias" data-alias="([^"]+)" data-name="([^"]+)">([^<]+)</g)].map((m) => [m[1], m[2], m[3]]), alias.map(([a, n]) => [a, n, a + '＝' + n]), '別名要和 ui.js 的 COLOR_ALIAS 一樣');
});

test('multi: 複製出去的純文字能按 Excel 的寫法讀回來', () => {
  require('../js/multi.js');
  const { toPlain, toHtml, parsePlain } = globalThis.BC.multi;
  const cells = ['一', '第一行\n第二行', '有"引號"', '有\t製表符', '', '「」　全角空格'];
  assert.deepEqual(parsePlain(toPlain(cells)).map((r) => r[0]), cells);
  assert.deepEqual(parsePlain('a\tb\r\n"c\nd"\te\r\n'), [['a', 'b'], ['c\nd', 'e']]);
  assert.deepEqual(parsePlain('中間有"引號"不算\n'), [['中間有"引號"不算']]);
  assert.deepEqual(parsePlain(''), []);
  assert.equal(toHtml(['a<b>&', '甲\n乙']), '<table><tbody><tr><td style="white-space:pre-wrap">a&lt;b&gt;&amp;</td></tr><tr><td style="white-space:pre-wrap">甲<br>乙</td></tr></tbody></table>');
});
