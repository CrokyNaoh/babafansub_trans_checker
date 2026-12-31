// 詞庫與記憶庫的解析：術語表（xlsx）、TMX、列自動辨識。
(function (BC) {
  'use strict';
  const X = BC.xlsx;

  const NAMES = {
    ja: ['日本語原文', 'ja', '原文', '日文', '日本語'],
    zh: ['繁中翻譯', 'zh-hk', 'zh-tw', 'zh', '譯法', '譯文', '中文', '繁中'],
    color: ['顏色', '颜色', '負責人'],
    tag: ['標籤', '话者', '話者', '角色'],
    dup: ['重複標記'],
    file: ['file', '路線', '文件'],
    review: ['回看留檔'],
    proof: ['校對留檔'],
    first: ['初翻留檔'],
    note: ['備註', '备注', 'note'],
    alt: ['其他可接受的譯法', '其他譯法', 'alt'],
  };
  const find = (header, key) => {
    const low = header.map((v) => String(v || '').trim().toLowerCase());
    for (const name of NAMES[key]) { const i = low.indexOf(name.toLowerCase()); if (i >= 0) return i; }
    return -1;
  };

  // 派發時標在備註（舊表格是「重複標記」列）最前面的固定標記。只認這幾句原文，別的寫法都當普通備註
  const MARKS = { copy: ['回看階段請去統一表抄作業', '回看去抄作業'], paste: ['回看階段請把你的翻譯貼到統一表', '回看去貼答案'] };
  const MARK_TITLE = { copy: '回看時去統一表抄作業，初翻和校對可以不處理', paste: '回看時把這一行的譯文貼到統一表' };
  const markKind = (line) => {
    const s = String(line || '').trim().replace(/^【(.*)】$/, '$1').trim();
    return MARKS.copy.includes(s) ? 'copy' : MARKS.paste.includes(s) ? 'paste' : '';
  };
  /**
   * 這一行的派發標記。優先看備註的第一行，其次看舊表格的「重複標記」列。
   * 只認導入時就在那裡的標記（note0）：使用者自己在備註裡打出同樣的句子不算，否則邊打字邊被當成標記會重複寫入。
   * 返回 { kind: 'copy'|'paste'|'', head: 佔著備註第一行的標記原文（沒有或不在備註裡時是空的）, rest: 使用者自己寫的備註 }
   */
  function rowMark(row) {
    const note = String(row.note || ''), first = String(row.note0 || '').split('\n')[0];
    const kind = markKind(first);
    if (!kind) return { kind: markKind(row.dup), head: '', rest: note };
    // 標記那一行還在不在目前的備註最前面（正常都在；從別處改過進度文件時可能不在，那就整格算使用者的）
    const has = note === first || note.startsWith(first + '\n');
    return { kind, head: has ? first : '', rest: has ? note.slice(first.length + 1) : note };
  }
  /**
   * 標籤列寫著「話者」或「保留原文」的行（帶不帶【】都認，只認繁體）：譯文派發時已經填好，不用譯者動，導入時默認鎖定。
   * 話者行的原文是說話的人名；保留原文的行照原文留著
   */
  const isFixedTag = (tag) => /^(【(話者|保留原文)】|話者|保留原文)$/.test(String(tag == null ? '' : tag).trim());
  /** 把使用者寫的備註和原有的標記拼回一格 */
  const withMark = (row, text) => { const m = rowMark(row); return m.head ? m.head + (text ? '\n' + text : '') : text; };

  /**
   * 依表頭名稱找列。原文、譯文找不到名稱時退回約定的固定位置（E 原文、F 譯文、B 顏色、C 標籤、D 重複標記、A 路線）；
   * 校對留檔、初翻留檔、備註只按名稱認，找不到就是 -1，絕不猜位置（猜錯會把內容寫進別的列）。
   */
  function detectCols(header) {
    const byName = {};
    for (const k of ['ja', 'zh', 'color', 'tag', 'dup', 'file', 'review', 'proof', 'first', 'note']) byName[k] = find(header, k);
    // 現在的派發表格只有一列備註，就是 D 列（表頭寫「備註」或沿用「重複標記」都可以）：派發的標記和大家寫的備註都在這裡。
    // 舊表格兩列都有時照舊：「重複標記」只讀，「備註」可寫
    if (byName.note < 0 && byName.dup >= 0) { byName.note = byName.dup; byName.dup = -1; }
    const extra = { review: byName.review, proof: byName.proof, first: byName.first, note: byName.note };
    if (byName.ja >= 0 && byName.zh >= 0) return Object.assign(byName, { named: true });
    if (header.length <= 3) return Object.assign({ ja: 0, zh: 1, color: -1, tag: -1, dup: -1, file: -1 }, extra, { named: false });
    return Object.assign({ ja: 4, zh: 5, color: 1, tag: 2, dup: 3, file: 0 }, extra, { named: false });
  }

  /** 術語表的行 → [{ ja, zh, alt[], note }]。有表頭就按表頭，沒有就當作 A 原文、B 譯法。 */
  function parseTermRows(rows) {
    if (!rows.length) return [];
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

  async function parseTermFile(buf) {
    const wb = await X.open(buf);
    if (!wb.sheets.length) throw new Error('術語表裡沒有工作表');
    const list = parseTermRows(await X.readSheet(wb, 0));
    if (!list.length) throw new Error('術語表的第一個工作表裡沒有讀到術語（需要「原文、譯法」兩列）');
    return list;
  }

  const stripTags = (s) => X.unescapeXml(s.replace(/<(bpt|ept|ph|it|ut)\b[^>]*>[\s\S]*?<\/\1>/g, '').replace(/<[^>]+>/g, '')).replace(/\r\n?/g, '\n');
  /** TMX → [[原文, 譯文]]。來源語言取 ja 開頭的那一段，否則取第一段。 */
  function parseTmx(text) {
    const pairs = [];
    const reTu = /<tu\b[^>]*>([\s\S]*?)<\/tu>/g;
    const reTuv = /<tuv\b([^>]*)>[\s\S]*?<seg>([\s\S]*?)<\/seg>[\s\S]*?<\/tuv>/g;
    let m;
    while ((m = reTu.exec(text))) {
      const tuvs = [];
      let v;
      reTuv.lastIndex = 0;
      while ((v = reTuv.exec(m[1]))) tuvs.push({ lang: ((/lang\s*=\s*"([^"]*)"/.exec(v[1]) || [])[1] || '').toLowerCase(), text: stripTags(v[2]) });
      if (tuvs.length < 2) continue;
      const src = tuvs.find((t) => t.lang.slice(0, 2) === 'ja') || tuvs[0];
      const tgt = tuvs.find((t) => t !== src);
      if (src.text && tgt.text) pairs.push([src.text, tgt.text]);
    }
    return pairs;
  }

  function buildTmx(pairs, srcLang, tgtLang) {
    const esc = (s) => X.escapeText(s);
    const body = pairs.map(([ja, zh]) =>
      '<tu><tuv xml:lang="' + srcLang + '"><seg>' + esc(ja) + '</seg></tuv><tuv xml:lang="' + tgtLang + '"><seg>' + esc(zh) + '</seg></tuv></tu>'
    ).join('\n');
    return '<?xml version="1.0" encoding="utf-8"?>\n<tmx version="1.4"><header creationtool="BabaCAT" creationtoolversion="0.1" datatype="plaintext" segtype="paragraph" adminlang="en-US" srclang="' +
      srcLang + '" o-tmf="BabaCAT"/>\n<body>\n' + body + '\n</body></tmx>\n';
  }

  // ---------- 派發表格裡的 info 頁簽 ----------
  // 工具本身不帶任何項目設置和詞庫。info 頁簽（兩列：名稱、內容）說明「這份稿件屬於哪個項目」：
  // 項目、密鑰。工具拿這兩樣去雲後台獲取該項目的標籤和術語。
  // 跟著文件走的檢查規則也寫在這裡，都可以不寫：單行字數上限、單格字數上限、行數是否要和原文一致。
  /** 容許寫成「75字」或全角數字；讀不出數字就是不限 */
  const toNumber = (v) => {
    const digits = v.replace(/[０-９]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) - 0xfee0)).match(/\d+/);
    return digits ? +digits[0] : 0;
  };
  // 「行數一致」只認這四種寫法（不分大小寫），別的一律當作不檢查
  const toYes = (v) => /^(y|yes|true|1)$/i.test(v);

  // info 頁簽的格式是固定的：A 列依次是這五行，不多不少；B 列是值，可以空著（空著就按缺省：不限、不檢查）
  const INFO_ROWS = [['project', '項目'], ['code', '密鑰'], ['lineLimit', '單行字數上限'], ['limit', '單格字數上限'], ['sameLines', '行數一致']];
  const INFO_FORMAT = 'A 列應依次是：' + INFO_ROWS.map((r) => r[1]).join('、') + '（五行都要有；項目和密鑰必填，其餘三行的值可以空著）';

  /**
   * 解析 info 頁簽。格式不合法時 invalid 說明哪裡不對，這樣的文件不予加載。
   * rows：readSheet 的結果（只含有內容的行）
   */
  function parseInfo(rows) {
    const out = { project: '', code: '', limit: 0, lineLimit: 0, sameLines: false, invalid: '' };
    const names = rows.map((row) => String(row.c[0] == null ? '' : row.c[0]).trim());
    const want = INFO_ROWS.map((r) => r[1]);
    const missing = want.filter((n) => !names.includes(n));
    const extra = names.filter((n) => !want.includes(n));
    if (missing.length) out.invalid = '缺少這幾行：' + missing.join('、');
    else if (extra.length) out.invalid = '多了不認識的行：' + extra.map((n) => n || '（A 列是空的）').join('、');
    else if (names.join('|') !== want.join('|')) out.invalid = '行的順序不對或有重複';
    if (out.invalid) { out.invalid += '。' + INFO_FORMAT; return out; }
    INFO_ROWS.forEach(([field], k) => {
      const v = String(rows[k].c[1] == null ? '' : rows[k].c[1]).trim();
      if (!v) return;
      if (field === 'limit' || field === 'lineLimit') out[field] = toNumber(v);
      else if (field === 'sameLines') out[field] = toYes(v);
      else out[field] = v;
    });
    return out;
  }

  /** 雲後台返回的術語（{ word: [...] } 或直接是清單）→ 工具用的清單 */
  function termsFromJson(data) {
    const list = Array.isArray(data) ? data : data && data.word;
    if (!Array.isArray(list)) throw new Error('術語的格式不對');
    return list.filter((t) => t && t.ja && t.zh).map((t) => ({ ja: String(t.ja), zh: String(t.zh), alt: Array.isArray(t.alt) ? t.alt.map(String) : [], note: t.note ? String(t.note) : '' }));
  }

  /**
   * 讀出表格的結構：info 頁簽的設置，以及哪些頁簽是待翻譯的。
   * 表格裡只認兩種頁簽：info，和表頭符合標準（有「日本語原文」「繁中翻譯」這類列名）的待翻譯頁簽。
   * 其他頁簽（可能是誤加的、格式不符合標準的）一律不處理。
   * 返回 { hasInfo, info, warnings, sheets: [{ idx, name, rows }], ignored: [頁簽名] }
   */
  async function loadWorkbookConfig(wb) {
    const at = wb.sheets.findIndex((s) => s.name.trim().toLowerCase() === 'info');
    const info = parseInfo(at >= 0 ? await X.readSheet(wb, at) : []);
    const warnings = [];
    const sheets = [], ignored = [];
    for (let idx = 0; idx < wb.sheets.length; idx++) {
      if (idx === at) continue;
      const sheet = wb.sheets[idx];
      const rows = sheet.hidden ? [] : await X.readSheet(wb, idx);
      const cols = rows.length ? detectCols(rows[0].c) : null;
      if (cols && cols.named) sheets.push({ idx, name: sheet.name, rows });
      else ignored.push(sheet.name);
    }
    return { hasInfo: at >= 0, info, warnings, sheets, ignored };
  }

  /**
   * 表格名：文件名去掉擴展名，再去掉結尾由本工具導出時加的後綴。
   * 導出的文件會直接交給下一個人再導入（初翻 → 校對 → 回看），不去掉的話每過一手文件名就長一段。
   * 認的形式是結尾的「_階段_時間」（時間是四位數字-四位數字），前面可以有「_顏色」；疊了幾層去幾層；
   * 最後面若還有瀏覽器給重名下載加的「 (1)」也一併去掉（只在它前面確實是本工具的後綴時）。
   * 顏色那一段只在它正好等於 color（這次導入選的顏色）時才去，免得誤刪表格名本身的內容。不符合這個形式的名字原樣返回
   */
  function tableName(fileName, color) {
    const base = String(fileName || '').replace(/\.xlsx$/i, '');
    const SUFFIX = /^(.*)_(?:初翻|校對|回看|統一)_\d{4}-\d{4}$/;
    let name = base.replace(/^(.*_(?:初翻|校對|回看|統一)_\d{4}-\d{4})\s*\(\d+\)$/, '$1');
    for (let m = SUFFIX.exec(name); m; m = SUFFIX.exec(name)) {
      name = m[1];
      if (color && name.endsWith('_' + color)) name = name.slice(0, -(color.length + 1));
    }
    return name.trim() || base;
  }

  BC.dicts = { tableName, rowMark, withMark, isFixedTag, MARK_TITLE, detectCols, parseTermRows, parseTermFile, parseTmx, buildTmx, parseInfo, termsFromJson, loadWorkbookConfig, INFO_ROWS };
})(typeof globalThis !== 'undefined' ? (globalThis.BC = globalThis.BC || {}) : this);
