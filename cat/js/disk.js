// 進度文件：把譯文存成磁盤上的 CSV（Excel / WPS 可直接打開），瀏覽器內的數據只當備份。
// 需要 Chrome / Edge 的 File System Access API；寫入時瀏覽器會先寫暫存文件再替換，不會留下寫到一半的文件。
(function (BC) {
  'use strict';
  const TYPES = [{ description: '霸霸譯稿台進度文件（CSV）', accept: { 'text/csv': ['.csv'] } }];
  // 表頭名稱 → 行的屬性。讀取時按表頭名稱對應，所以列的先後順序可以變，舊版少幾列也讀得進來。
  const COLS = [
    ['行號', 'r'], ['路線', 'file'], ['標籤', 'tag'], ['重複標記', 'dup'], ['原文', 'ja'], ['譯文', 'zh'], ['備註', 'note'],
    ['導入時譯文', 'zh0'], ['回看留檔', 'v3'], ['校對留檔', 'v2'], ['初翻留檔', 'v1'], ['鎖定', 'lock'], ['導入時備註', 'note0'], ['參考譯文', 'ref'], ['顏色', 'color'], ['看過', 'seen'],
  ];
  const TEXT = ['file', 'tag', 'dup', 'ja', 'zh', 'note', 'zh0', 'v3', 'v2', 'v1', 'note0', 'ref', 'color'];
  const META = 'BabaCAT:';
  const supported = typeof window !== 'undefined' && !!window.showSaveFilePicker && !!window.showOpenFilePicker && BC.zip.supported;
  const cancelled = (e) => e && e.name === 'AbortError';

  const quote = (v) => '"' + String(v == null ? '' : v).replace(/"/g, '""') + '"';

  /** 稿件 → CSV 文字。稿件設置放在表頭最後一格，其餘就是普通的表格。 */
  function toCsv(data) {
    // 已譯和總行數的算法和界面上的進度一致：標了「回看去抄作業」的行，在初翻和校對階段不算
    const review = ['review', 'unify'].includes(data.project && data.project.stage);
    const counted = data.rows.filter((r) => review || BC.dicts.rowMark(r).kind !== 'copy');
    const meta = META + JSON.stringify({ format: 3, rev: data.rev || 0, savedAt: data.savedAt, done: counted.filter((r) => r.zh).length, seen: counted.filter((r) => r.seen).length, total: counted.length, project: data.project });
    const lines = [COLS.map((c) => c[0]).concat(meta).map(quote).join(',')];
    for (const row of data.rows) lines.push(COLS.map(([, f]) => quote(f === 'lock' || f === 'seen' ? (row[f] ? '是' : '') : row[f])).join(','));
    return '\ufeff' + lines.join('\r\n') + '\r\n';
  }

  /** 標準 CSV 解析：支持引號內的逗號、換行與 "" */
  function parseCsv(text) {
    if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
    const rows = [];
    let row = [], cell = '', i = 0, quoted = false, started = false;
    const endCell = () => { row.push(cell); cell = ''; started = false; };
    const endRow = () => { endCell(); rows.push(row); row = []; };
    while (i < text.length) {
      const ch = text[i];
      if (quoted) {
        if (ch === '"') {
          if (text[i + 1] === '"') { cell += '"'; i += 2; continue; }
          quoted = false; i++; continue;
        }
        cell += ch; i++; continue;
      }
      if (ch === '"' && !started) { quoted = true; started = true; i++; continue; }
      if (ch === ',') { endCell(); i++; continue; }
      if (ch === '\r' && text[i + 1] === '\n') { endRow(); i += 2; continue; }
      if (ch === '\n' || ch === '\r') { endRow(); i++; continue; }
      cell += ch; started = true; i++;
    }
    if (cell !== '' || row.length) endRow();
    return rows;
  }

  /** 進度文件讀不出來：使用者只看到一句，具體原因寫進 console */
  const damaged = (why) => { console.warn(why); return new Error('進度文件壞了（可能被別的程序改過），請聯絡負責人。'); };

  /** CSV 文字 → 稿件。不是本工具存的文件時拋錯。 */
  function fromCsv(text) {
    const table = parseCsv(text);
    const head = table[0] || [];
    const metaCell = head.find((c) => c.slice(0, META.length) === META);
    if (!metaCell) throw new Error('這不是譯稿台的進度文件。');
    let meta;
    try { meta = JSON.parse(metaCell.slice(META.length)); } catch (e) { throw damaged('進度文件的設置損壞，無法讀取'); }
    if (!meta || !meta.project || !meta.project.id) throw damaged('進度文件的設置不完整，無法讀取');
    const at = {};
    for (const [name, f] of COLS) at[f] = head.indexOf(name);
    if (at.ja < 0) at.ja = head.indexOf('日' + '文');   // 舊版進度文件的表頭
    if (at.tag < 0) at.tag = head.indexOf('話者');        // 這一列以前叫「話者」
    for (const f of ['r', 'ja', 'zh']) if (at[f] < 0) throw damaged('進度文件缺少必要的列');
    const rows = [];
    for (const line of table.slice(1)) {
      if (line.every((v) => v === '')) continue;   // Excel 保存時可能在結尾補上整列空白
      const rec = {};
      for (const [, f] of COLS) rec[f] = at[f] >= 0 && line[at[f]] != null ? line[at[f]] : '';
      rec.r = +rec.r;
      if (!Number.isInteger(rec.r) || rec.r < 1) throw damaged('進度文件第 ' + (rows.length + 2) + ' 行的行號不正確');
      for (const f of TEXT) rec[f] = rec[f].replace(/\r\n?/g, '\n');
      rec.lock = rec.lock !== '';
      rec.seen = rec.seen !== '';
      rows.push(rec);
    }
    // fields：這份文件實際有哪些列。缺的列（舊版文件，或在 Excel 裡被刪掉）讀進來是空的，調用方不能把它當成「內容被清空」
    const fields = COLS.map((c) => c[1]).filter((f) => at[f] >= 0);
    return { app: 'BabaCAT', rev: meta.rev || 0, savedAt: meta.savedAt || 0, project: meta.project, rows, fields };
  }

  /** 讓使用者選擇新進度文件的存放位置；取消時返回 null */
  async function create(suggestedName) {
    try { return await window.showSaveFilePicker({ suggestedName, types: TYPES }); }
    catch (e) { if (cancelled(e)) return null; throw e; }
  }

  /** 讓使用者選擇既有的進度文件；取消時返回 null */
  async function pick() {
    try { const [handle] = await window.showOpenFilePicker({ types: TYPES }); return handle; }
    catch (e) { if (cancelled(e)) return null; throw e; }
  }

  /** 是否有讀寫權限。ask=true 時會跳出瀏覽器的授權詢問（必須由使用者的點擊觸發）。 */
  async function permission(handle, ask) {
    const opts = { mode: 'readwrite' };
    try {
      if ((await handle.queryPermission(opts)) === 'granted') return true;
      return ask ? (await handle.requestPermission(opts)) === 'granted' : false;
    } catch (e) { return false; }
  }

  async function write(handle, data) {
    const w = await handle.createWritable();
    try {
      await w.write(toCsv(data));
      await w.close();
    } catch (e) {
      try { await w.abort(); } catch (_) { /* 已關閉 */ }
      throw e;
    }
  }

  /** 文件最後被修改的時間，用來發現它是否被別的程序改過 */
  const mtime = async (handle) => (await handle.getFile()).lastModified;

  /** 讀取進度文件。空文件（剛建立）返回 null；格式不對時拋錯。 */
  async function read(handle) {
    const bytes = await (await handle.getFile()).arrayBuffer();
    let text;
    try { text = new TextDecoder('utf-8', { fatal: true }).decode(bytes); }
    catch (e) { throw damaged('進度文件不是 UTF-8 編碼'); }
    return text.trim() ? fromCsv(text) : null;
  }

  /** 只讀文件開頭，取出這是哪一份稿件（列表用，不必把整個文件讀完）。不是本工具的文件返回 null。 */
  async function peek(handle) {
    const file = await handle.getFile();
    const bytes = await file.slice(0, 262144).arrayBuffer();
    const head = (parseCsv(new TextDecoder('utf-8').decode(bytes))[0]) || [];
    const metaCell = head.find((c) => c.slice(0, META.length) === META);
    if (!metaCell) return null;
    try { const meta = JSON.parse(metaCell.slice(META.length)); return meta && meta.project && meta.project.id ? { id: meta.project.id, name: meta.project.name, savedAt: meta.savedAt || 0, done: meta.done, seen: meta.seen, total: meta.total, stage: meta.project.stage || 'first' } : null; }
    catch (e) { return null; }
  }

  BC.disk = { supported, create, pick, permission, write, read, peek, mtime, toCsv, fromCsv, parseCsv };
})(globalThis.BC = globalThis.BC || {});
