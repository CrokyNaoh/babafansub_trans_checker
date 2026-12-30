// xlsx 讀取與「只改指定列」的回寫。不依賴第三方函數庫。
// 回寫時只替換目標單元格的 XML，其餘條目原樣搬運，樣式、公式、其他工作表都不變。
(function (BC) {
  'use strict';
  const dec = new TextDecoder('utf-8');
  const enc = new TextEncoder();
  const NS = '(?:[A-Za-z_][\\w.-]*:)?';
  const ENT = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };

  function unescapeXml(s) {
    if (s.indexOf('&') >= 0) {
      s = s.replace(/&(#x[0-9a-fA-F]+|#\d+|amp|lt|gt|quot|apos);/g, (m, e) => {
        if (e[0] !== '#') return ENT[e];
        const code = e[1] === 'x' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
        return String.fromCodePoint(code);
      });
    }
    if (s.indexOf('_x') >= 0) {
      s = s.replace(/_x([0-9A-Fa-f]{4})_/g, (m, h) => String.fromCharCode(parseInt(h, 16)));
    }
    return s;
  }

  const normNewline = (s) => (s.indexOf('\r') >= 0 ? s.replace(/\r\n?/g, '\n') : s);

  function escapeText(s) {
    return s
      .replace(/_x([0-9A-Fa-f]{4})_/g, '_x005F_x$1_')
      .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\uFFFE\uFFFF]/g, '')
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/\r/g, '_x000D_');
  }
  const escapeAttr = (s) => escapeText(s).replace(/"/g, '&quot;');

  const attrCache = new Map();
  function attr(attrs, name) {
    let re = attrCache.get(name);
    if (!re) { re = new RegExp('(?:^|\\s)' + name + '\\s*=\\s*"([^"]*)"'); attrCache.set(name, re); }
    const m = re.exec(attrs);
    return m ? m[1] : null;
  }

  const RE_RPH = new RegExp('<' + NS + 'rPh\\b[\\s\\S]*?</' + NS + 'rPh>', 'g');
  const RE_T = new RegExp('<' + NS + 't\\b[^>]*?(?:/>|>([\\s\\S]*?)</' + NS + 't>)', 'g');
  /** 取出 <si> 或 <is> 內的文字（略過注音 rPh） */
  function siText(xml) {
    if (xml.indexOf('rPh') >= 0) xml = xml.replace(RE_RPH, '');
    let out = '';
    RE_T.lastIndex = 0;
    let m;
    while ((m = RE_T.exec(xml))) if (m[1]) out += m[1];
    return normNewline(unescapeXml(out));
  }

  function colIndex(letters) {
    let n = 0;
    for (let i = 0; i < letters.length; i++) n = n * 26 + (letters.charCodeAt(i) - 64);
    return n - 1;
  }
  function colName(idx) {
    let s = '';
    for (let n = idx + 1; n > 0; n = Math.floor((n - 1) / 26)) s = String.fromCharCode(65 + ((n - 1) % 26)) + s;
    return s;
  }

  async function open(buf) {
    const zip = BC.zip.read(buf);
    const text = async (name) => { const b = await zip.get(name); return b ? dec.decode(b) : null; };
    const wbXml = await text('xl/workbook.xml');
    if (!wbXml) { console.warn('找不到工作簿內容'); throw new Error('這個文件打不開，請確認是完好的 .xlsx 文件。'); }
    const relsXml = (await text('xl/_rels/workbook.xml.rels')) || '';
    const rels = {};
    relsXml.replace(/<Relationship\b([^>]*?)\/?>/g, (m, a) => {
      rels[attr(a, 'Id')] = { target: attr(a, 'Target') || '', type: attr(a, 'Type') || '' };
      return m;
    });
    const resolve = (t) => (t[0] === '/' ? t.slice(1) : 'xl/' + t);
    const sheets = [];
    wbXml.replace(new RegExp('<' + NS + 'sheet\\b([^>]*?)/?>', 'g'), (m, a) => {
      const rid = (/(?:^|\s)[\w.-]+:id\s*=\s*"([^"]*)"/.exec(a) || [])[1];
      const rel = rels[rid];
      if (rel) sheets.push({ name: unescapeXml(attr(a, 'name') || ''), path: resolve(rel.target), hidden: !!attr(a, 'state') });
      return m;
    });
    let sstPath = 'xl/sharedStrings.xml';
    for (const id in rels) if (/\/sharedStrings$/.test(rels[id].type)) sstPath = resolve(rels[id].target);
    let sst = null;
    async function sharedStrings() {
      if (sst) return sst;
      sst = [];
      const xml = await text(sstPath);
      if (xml) {
        const re = new RegExp('<' + NS + 'si\\b[^>]*?(?:/>|>([\\s\\S]*?)</' + NS + 'si>)', 'g');
        let m;
        while ((m = re.exec(xml))) sst.push(m[1] ? siText(m[1]) : '');
      }
      return sst;
    }
    return { zip, text, sheets, sharedStrings, wbXml };
  }

  const reRow = () => new RegExp('<' + NS + 'row\\b([^>]*?)(?:/>|>([\\s\\S]*?)</' + NS + 'row>)', 'g');
  const reCell = () => new RegExp('<' + NS + 'c\\b([^>]*?)(?:/>|>([\\s\\S]*?)</' + NS + 'c>)', 'g');
  const RE_V = new RegExp('<' + NS + 'v\\b[^>]*>([\\s\\S]*?)</' + NS + 'v>');
  const RE_F = new RegExp('<' + NS + 'f\\b[^>]*>([\\s\\S]*?)</' + NS + 'f>');
  const RE_IS = new RegExp('<' + NS + 'is\\b[^>]*>([\\s\\S]*?)</' + NS + 'is>');

  /** 讀一個工作表。返回 [{ r: Excel 行號, c: [各列文字] }]，只含有內容的行。 */
  async function readSheet(wb, sheetIdx, opts) {
    const maxCols = (opts && opts.maxCols) || 60;
    const xml = await wb.text(wb.sheets[sheetIdx].path);
    if (xml == null) { console.warn('找不到工作表內容'); throw new Error('這個文件打不開，請確認是完好的 .xlsx 文件。'); }
    const sst = await wb.sharedStrings();
    const rows = [];
    const rowRe = reRow(), cellRe = reCell();
    let m, rn = 0;
    while ((m = rowRe.exec(xml))) {
      const ra = attr(m[1], 'r');
      rn = ra ? +ra : rn + 1;
      if (!m[2]) continue;
      const cells = [];
      let cm, ci = -1, any = false;
      cellRe.lastIndex = 0;
      while ((cm = cellRe.exec(m[2]))) {
        const ref = attr(cm[1], 'r');
        ci = ref ? colIndex(ref.replace(/\d+/g, '')) : ci + 1;
        if (ci >= maxCols || cm[2] == null) continue;
        const t = attr(cm[1], 't');
        let val = '';
        if (t === 'inlineStr') {
          const im = RE_IS.exec(cm[2]);
          val = im ? siText(im[1]) : '';
        } else {
          const vm = RE_V.exec(cm[2]);
          if (!vm || vm[1] === '') {
            // 沒有快取值的公式（例如「=F2」的重複標記）：保留公式文字供顯示
            const fm = RE_F.exec(cm[2]);
            if (fm && fm[1] && fm[1].length < 40) val = '=' + unescapeXml(fm[1]);
          } else {
            if (t === 's') val = sst[+vm[1]] || '';
            else if (t === 'b') val = vm[1] === '1' ? 'TRUE' : 'FALSE';
            else val = normNewline(unescapeXml(vm[1]));
          }
        }
        if (val !== '') { cells[ci] = val; any = true; }
      }
      if (any) {
        for (let i = 0; i < cells.length; i++) if (cells[i] === undefined) cells[i] = '';
        rows.push({ r: rn, c: cells });
      }
    }
    return rows;
  }

  function newCell(pfx, ref, style, text) {
    const s = style != null ? ' s="' + style + '"' : '';
    if (text === '') return '<' + pfx + 'c r="' + ref + '"' + s + '/>';
    return '<' + pfx + 'c r="' + ref + '"' + s + ' t="inlineStr"><' + pfx + 'is><' + pfx +
      't xml:space="preserve">' + escapeText(text) + '</' + pfx + 't></' + pfx + 'is></' + pfx + 'c>';
  }

  // 公式格：一般的 <f>…</f>，以及共享公式從屬格那種沒有內容的 <f t="shared" si="0"/>
  const RE_HAS_F = new RegExp('<' + NS + 'f\\b[^>]*/?>');
  function patchRow(whole, attrs, inner, rn, col, text, pfx, skipped) {
    const ref = colName(col) + rn;
    if (inner == null) return '<' + pfx + 'row' + attrs + '>' + newCell(pfx, ref, null, text) + '</' + pfx + 'row>';
    const cellRe = reCell();
    let cm, ci = -1, insertAt = -1;
    while ((cm = cellRe.exec(inner))) {
      const r = attr(cm[1], 'r');
      ci = r ? colIndex(r.replace(/\d+/g, '')) : ci + 1;
      if (ci === col) {
        if (cm[2] && RE_HAS_F.test(cm[2])) {
          // 公式格不能換成文字。調用方要了清單就跳過並記下，否則整個取消
          if (!skipped) throw new Error('第 ' + rn + ' 行 ' + colName(col) + ' 列是公式，為避免破壞表格已取消導出');
          skipped.push(ref);
          return whole;
        }
        const cell = newCell(pfx, ref, attr(cm[1], 's'), text);
        inner = inner.slice(0, cm.index) + cell + inner.slice(cm.index + cm[0].length);
        insertAt = -2;
        break;
      }
      if (ci > col) { insertAt = cm.index; break; }
    }
    if (insertAt !== -2) {
      const cell = newCell(pfx, ref, null, text);
      inner = insertAt >= 0 ? inner.slice(0, insertAt) + cell + inner.slice(insertAt) : inner + cell;
    }
    const open = whole.slice(0, whole.indexOf('>') + 1);
    return open + inner + '</' + pfx + 'row>';
  }

  function forceRecalc(wbXml) {
    const pfx = (/<([A-Za-z_][\w.-]*:)?workbook\b/.exec(wbXml) || [])[1] || '';
    const reCalc = new RegExp('<' + pfx + 'calcPr\\b([^>]*?)(/?)>');
    const m = reCalc.exec(wbXml);
    if (m) {
      const attrs = m[1].replace(/\s+fullCalcOnLoad\s*=\s*"[^"]*"/, '');
      return wbXml.replace(reCalc, '<' + pfx + 'calcPr' + attrs + ' fullCalcOnLoad="1"' + m[2] + '>');
    }
    const tag = '<' + pfx + 'calcPr fullCalcOnLoad="1"/>';
    for (const after of ['</' + pfx + 'definedNames>', '</' + pfx + 'externalReferences>', '</' + pfx + 'sheets>']) {
      const i = wbXml.indexOf(after);
      if (i >= 0) return wbXml.slice(0, i + after.length) + tag + wbXml.slice(i + after.length);
    }
    return wbXml;
  }

  /**
   * 回寫：把多列的更新寫進指定工作表，返回新的 xlsx 字節。
   * byCol：Map（列下標 → Map（Excel 行號 → 文字））。找不到對應行時拋錯，不會悄悄略過。
   */
  /** skipped：給一個數組時，遇到公式格就跳過不寫，並把格子名（如 D12）放進去；不給則遇到公式就拋錯 */
  async function patchCols(wb, sheetIdx, byCol, skipped) {
    const path = wb.sheets[sheetIdx].path;
    const xml = await wb.text(path);
    const pfx = (/<([A-Za-z_][\w.-]*:)?worksheet\b/.exec(xml) || [])[1] || '';
    const cols = [...byCol.keys()].sort((x, y) => x - y);
    const wanted = new Set();
    for (const col of cols) for (const rn of byCol.get(col).keys()) wanted.add(rn);
    const rowRe = reRow();
    const out = [];
    let m, last = 0, rn = 0, done = 0;
    while ((m = rowRe.exec(xml))) {
      const ra = attr(m[1], 'r');
      rn = ra ? +ra : rn + 1;
      if (!wanted.has(rn)) continue;
      let whole = m[0];
      for (const col of cols) {
        const updates = byCol.get(col);
        if (!updates.has(rn)) continue;
        const parts = reRow().exec(whole);
        whole = patchRow(whole, parts[1], parts[2], rn, col, updates.get(rn), pfx, skipped);
      }
      out.push(xml.slice(last, m.index), whole);
      last = rowRe.lastIndex;
      done++;
    }
    if (done !== wanted.size) throw new Error('有 ' + (wanted.size - done) + ' 行在導入時的表格裡找不到，已取消導出');
    out.push(xml.slice(last));
    const newSheet = enc.encode(out.join(''));
    const newWb = enc.encode(forceRecalc(wb.wbXml));
    const items = wb.zip.entries.map((e) => {
      if (e.name === path) return { name: e.name, data: newSheet };
      if (e.name === 'xl/workbook.xml') return { name: e.name, data: newWb };
      return { name: e.name, rawEntry: e, rawBytes: wb.zip.raw(e.name) };
    });
    return BC.zip.write(items);
  }
  /** 只寫回一列（updates：Map（Excel 行號 → 文字）） */
  const patch = (wb, sheetIdx, col, updates) => patchCols(wb, sheetIdx, new Map([[col, updates]]));

  /**
   * 在現有工作簿後面加上新的工作表（文字單元格），其餘內容原樣保留。返回新的 xlsx 字節。
   * sheets: [{ name, rows: string[][] }]。用來在派發的表格裡附上 info、術語、錯詞庫等頁簽。
   */
  async function addSheets(wb, sheets) {
    const pfx = (/<([A-Za-z_][\w.-]*:)?workbook\b/.exec(wb.wbXml) || [])[1] || '';
    const ridAttr = (/<[^>]*\bsheet\b[^>]*?\s([\w.-]+:id)\s*=/.exec(wb.wbXml) || [])[1] || 'r:id';
    let wbXml = wb.wbXml;
    let rels = await wb.text('xl/_rels/workbook.xml.rels');
    let types = await wb.text('[Content_Types].xml');
    if (!rels || !types || wbXml.indexOf('</' + pfx + 'sheets>') < 0) throw new Error('這個工作簿的結構不標準，無法加入工作表');
    const nums = (re, text) => { const out = []; let m; while ((m = re.exec(text))) out.push(+m[1]); return out; };
    let nextSheetId = Math.max(0, ...nums(/sheetId="(\d+)"/g, wbXml)) + 1;
    let nextRid = Math.max(0, ...nums(/Id="rId(\d+)"/g, rels)) + 1;
    const used = new Set(wb.zip.entries.map((e) => e.name));
    const names = new Set(wb.sheets.map((s) => s.name.toLowerCase()));
    const added = [];
    let n = 1;
    for (const s of sheets) {
      if (names.has(s.name.toLowerCase())) throw new Error('工作簿裡已經有名為「' + s.name + '」的工作表');
      names.add(s.name.toLowerCase());
      while (used.has('xl/worksheets/sheet' + n + '.xml')) n++;
      const path = 'xl/worksheets/sheet' + n + '.xml';
      used.add(path);
      const rid = 'rId' + nextRid++;
      wbXml = wbXml.replace('</' + pfx + 'sheets>', '<' + pfx + 'sheet name="' + escapeAttr(s.name) + '" sheetId="' + nextSheetId++ + '" ' + ridAttr + '="' + rid + '"/></' + pfx + 'sheets>');
      rels = rels.replace('</Relationships>', '<Relationship Id="' + rid + '" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet' + n + '.xml"/></Relationships>');
      types = types.replace('</Types>', '<Override PartName="/' + path + '" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/></Types>');
      const body = s.rows.map((cells, r) => '<row r="' + (r + 1) + '">' + cells.map((v, c) => (v == null || v === '' ? '' : newCell('', colName(c) + (r + 1), null, String(v)))).join('') + '</row>').join('');
      added.push({ name: path, data: enc.encode('<?xml version="1.0" encoding="UTF-8" standalone="yes"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>' + body + '</sheetData></worksheet>') });
    }
    const replaced = { 'xl/workbook.xml': wbXml, 'xl/_rels/workbook.xml.rels': rels, '[Content_Types].xml': types };
    const items = wb.zip.entries.map((e) => (replaced[e.name] != null ? { name: e.name, data: enc.encode(replaced[e.name]) } : { name: e.name, rawEntry: e, rawBytes: wb.zip.raw(e.name) }));
    return BC.zip.write(items.concat(added));
  }

  /** 從零產生一份簡單的 xlsx（文字單元格、自動換行）。rows: string[][] */
  /** widths：各列的寬度（字符數）；不給就用派發表格那一套（file 窄、原文和譯文寬） */
  async function build(rows, sheetName, widths) {
    const cols = widths && widths.length
      ? widths.map((w, k) => '<col min="' + (k + 1) + '" max="' + (k + 1) + '" width="' + (+w || 10) + '" customWidth="1"/>').join('')
      : '<col min="1" max="1" width="10" customWidth="1"/><col min="2" max="4" width="14" customWidth="1"/><col min="5" max="9" width="46" customWidth="1"/>';
    const body = rows.map((cells, r) =>
      '<row r="' + (r + 1) + '">' + cells.map((v, c) => newCell('', colName(c) + (r + 1), 1, v == null ? '' : String(v))).join('') + '</row>'
    ).join('');
    const X = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>';
    const main = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main';
    const rel = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
    const pkg = 'http://schemas.openxmlformats.org/package/2006';
    const files = {
      '[Content_Types].xml': X + '<Types xmlns="' + pkg + '/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/><Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/></Types>',
      '_rels/.rels': X + '<Relationships xmlns="' + pkg + '/relationships"><Relationship Id="rId1" Type="' + rel + '/officeDocument" Target="xl/workbook.xml"/></Relationships>',
      'xl/workbook.xml': X + '<workbook xmlns="' + main + '" xmlns:r="' + rel + '"><sheets><sheet name="' + escapeAttr(sheetName || 'Sheet1') + '" sheetId="1" r:id="rId1"/></sheets></workbook>',
      'xl/_rels/workbook.xml.rels': X + '<Relationships xmlns="' + pkg + '/relationships"><Relationship Id="rId1" Type="' + rel + '/worksheet" Target="worksheets/sheet1.xml"/><Relationship Id="rId2" Type="' + rel + '/styles" Target="styles.xml"/></Relationships>',
      'xl/styles.xml': X + '<styleSheet xmlns="' + main + '"><fonts count="1"><font><sz val="11"/><name val="Microsoft JhengHei"/></font></fonts><fills count="2"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill></fills><borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders><cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs><cellXfs count="2"><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/><xf numFmtId="49" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1" applyAlignment="1"><alignment vertical="top" wrapText="1"/></xf></cellXfs></styleSheet>',
      'xl/worksheets/sheet1.xml': X + '<worksheet xmlns="' + main + '"><cols>' + cols + '</cols><sheetData>' + body + '</sheetData></worksheet>',
    };
    return BC.zip.write(Object.keys(files).map((name) => ({ name, data: enc.encode(files[name]) })));
  }

  BC.xlsx = { open, readSheet, patch, patchCols, addSheets, build, colName, colIndex, escapeText, unescapeXml };
})(typeof globalThis !== 'undefined' ? (globalThis.BC = globalThis.BC || {}) : this);
