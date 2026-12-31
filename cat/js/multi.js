// 多行操作：用鼠標選中連續的幾行、把這些行的譯文複製出去、把從表格複製來的一列貼進連續的幾行（抄作業用），
// 以及頂欄的「撤銷」「前進」按鈕。只動譯文列，不碰原文。
// 表格本身（畫行、單格的輸入和撤銷）在 grid.js；這裡要改譯文時一律經過 BC.grid.putZh。
(function (BC) {
  'use strict';
  let S = null, gridEl = null, undoBtn = null, redoBtn = null;
  let sel = null;          // 選中的範圍 { a, b }：S.rows 的下標，a 是起點。中間被篩選藏起來的行不算
  let marked = [];         // 目前標著選中樣式的行
  let dragging = false;    // 正按著鼠標在行號列上拖
  let batch = null;        // 最近一次多行粘貼 { items: [{ row, before, after }], done }：done=true 可以整批撤銷，false 可以整批重做
  let forcedType = '';     // 正由按鈕執行撤銷或重做時是 historyUndo / historyRedo（見 forced）
  let forcedTa = null;     // 這次按鈕撤銷、重做應該落在哪個輸入框上

  // ---------- 剪貼板的格式（不依賴頁面，Node 裡也能測） ----------
  /** 一列格子寫成表格軟件認得的純文字：一格一行；格子裡有換行、製表符或引號時用引號包起來（Excel 的寫法） */
  const toPlain = (cells) => cells.map((t) => (/["\t\r\n]/.test(t) ? '"' + t.replace(/"/g, '""') + '"' : t)).join('\r\n');
  const esc = (t) => t.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  /** 同一列格子寫成 HTML 表格：在線表格和 Excel 粘貼時靠它分格，格子裡的換行不會錯位 */
  const toHtml = (cells) => '<table><tbody>' + cells.map((t) => '<tr><td style="white-space:pre-wrap">' + esc(t).replace(/\r?\n/g, '<br>') + '</td></tr>').join('') + '</tbody></table>';
  /** 按 Excel 的寫法把純文字拆成行和格（引號包著的格子裡可以有換行，"" 是一個引號）。返回二維數組 */
  function parsePlain(text) {
    const rows = [];
    let row = [], cell = '', i = 0, quoted = false, started = false;
    const src = String(text || '');
    const endCell = () => { row.push(cell); cell = ''; started = false; };
    while (i < src.length) {
      const ch = src[i];
      if (quoted) {
        if (ch === '"' && src[i + 1] === '"') { cell += '"'; i += 2; continue; }
        if (ch === '"') { quoted = false; i++; continue; }
        cell += ch; i++; continue;
      }
      if (ch === '"' && !started) { quoted = true; started = true; i++; continue; }
      if (ch === '\t') { endCell(); i++; continue; }
      if (ch === '\r' || ch === '\n') {
        endCell(); rows.push(row); row = [];
        i += ch === '\r' && src[i + 1] === '\n' ? 2 : 1;
        continue;
      }
      cell += ch; started = true; i++;
    }
    if (started || cell !== '' || row.length) { endCell(); rows.push(row); }
    return rows;
  }

  /** HTML 表格裡一格的文字：<br> 和分段是換行，其餘照原樣 */
  function cellText(td) {
    let out = '';
    const walk = (node) => {
      for (const n of node.childNodes) {
        if (n.nodeType === 3) out += n.nodeValue.replace(/[ \t]*[\r\n]+[ \t]*/g, ' ').replace(/\u00a0/g, ' ');
        else if (n.nodeType !== 1) continue;
        else if (n.tagName === 'BR') out += '\n';
        else {
          const block = /^(DIV|P|LI)$/.test(n.tagName);
          if (block && out !== '' && !out.endsWith('\n')) out += '\n';
          walk(n);
        }
      }
    };
    walk(td);
    // 排版過的 HTML 會在格子內容的前後留空白，空格子也常寫成一個 <br>：去掉首尾的半角空白和換行（全角空格是譯文的縮進，留著）
    return out.replace(/^[ \t\n]+|[ \t\n]+$/g, '');
  }
  const squash = (t) => t.replace(/\s+/g, '');
  const EXCEL = /urn:schemas-microsoft-com:office:excel/i;
  /**
   * 剪貼板裡是不是從表格複製來的多格內容。是：返回 { cells }（一列，從上到下）或 { wide: true }（不止一列）；不是：返回 null，照平常的粘貼處理。
   * 只認帶 HTML 表格的（Excel、WPS、在線表格、本工具複製出來的都帶）：光有純文字時分不清是多格還是一格裡的多行。
   * 在線表格的純文字不給多行的格子加引號，所以格子的內容以 HTML 為準；Excel 的 HTML 會把長句折行，改用它寫法嚴格的純文字。
   */
  function cellsFrom(html, plain) {
    if (!html || !/<table[\s>]/i.test(html)) return null;
    const table = new DOMParser().parseFromString(html, 'text/html').querySelector('table');
    if (!table) return null;
    const trs = [...table.rows];
    if (trs.length < 2 && !(trs[0] && trs[0].cells.length > 1)) return null;
    if (trs.some((tr) => tr.cells.length > 1 || [...tr.cells].some((td) => td.colSpan > 1))) return { wide: true };
    let cells = trs.map((tr) => (tr.cells[0] ? cellText(tr.cells[0]) : ''));
    if (EXCEL.test(html)) {
      const rows = parsePlain(plain);
      // 逐格核對：去掉空白後和 HTML 裡的一樣才用純文字的（開頭本來就是引號的格子，純文字的讀法可能把引號吃掉）
      if (rows.length === trs.length && rows.every((r) => r.length === 1)) cells = cells.map((t, k) => (squash(rows[k][0]) === squash(t) ? rows[k][0] : t));
    }
    return { cells: cells.map((t) => t.replace(/\r\n?/g, '\n')) };
  }

  /** 表格被鎖住（進度文件有問題、正在還原或替換）時不能改譯文，和查找替換一樣 */
  const blocked = () => { const work = document.getElementById('work'); return !S || !S.rows || !S.proj || !!(work && work.inert) || !!document.querySelector('dialog[open]'); };

  // ---------- 選中多行 ----------
  const shown = (row) => !row.el.hidden;
  const rowOfEl = (t) => { const el = t && t.closest && t.closest('#grid .row'); return el && S && S.rows ? S.rows[+el.dataset.i] : null; };
  function picked() {
    if (!sel || !S || !S.rows) return [];
    return S.rows.slice(Math.min(sel.a, sel.b), Math.max(sel.a, sel.b) + 1).filter(shown);
  }
  function paintSel() {
    const now = picked(), keep = new Set(now);
    for (const row of marked) if (!keep.has(row)) row.el.classList.remove('sel');
    for (const row of now) row.el.classList.add('sel');
    marked = now;
  }
  function setSel(a, b) { sel = { a, b }; paintSel(); }
  function inView(row) {
    const a = row.el.getBoundingClientRect(), b = gridEl.getBoundingClientRect();
    return a.bottom > b.top && a.top < b.bottom;
  }
  /** 光標用鍵盤挪到了選中範圍以外的行：範圍作廢，免得之後的複製、粘貼落在早就離開的地方 */
  function onFocusIn(ev) {
    if (!sel) return;
    const row = rowOfEl(ev.target);
    if (row && !picked().includes(row)) clearSel();
  }
  function clearSel() { if (!sel && !marked.length) return; sel = null; paintSel(); }

  function onMouseDown(ev) {
    if (!S || !S.rows || ev.button !== 0) return;
    const row = rowOfEl(ev.target);
    if (!row) { if (ev.target !== gridEl && !(ev.target.closest && ev.target.closest('#bar .hist'))) clearSel(); return; }   // 拖表格的滾動條、點撤銷按鈕不取消選中
    // 按住 Shift 點另一行：從目前這一行（或已選範圍的起點）選到點的那一行。光標留在原來的格子裡，不挪過去
    const from = sel ? S.rows[sel.a] : S.active;
    if (ev.shiftKey && from && from !== row) {
      ev.preventDefault();
      ev.stopPropagation();   // 不讓表格把這一下當成「點進這一格」
      BC.pick.close();
      setSel(from.i, row.i);
      return;
    }
    if (ev.shiftKey) return;   // 在同一格裡按住 Shift 點：是選這一格裡的字
    clearSel();
    // 在行號上按下：可以往上或往下拖著選
    if (ev.target.closest('.c-no')) { dragging = true; sel = { a: row.i, b: row.i }; }
  }
  function onMouseOver(ev) {
    if (!dragging || !sel) return;
    const row = rowOfEl(ev.target);
    if (row && row.i !== sel.b) { setSel(sel.a, row.i); const s = window.getSelection(); if (s) s.removeAllRanges(); }
  }
  function onMouseUp() {
    if (!dragging) return;
    dragging = false;
    if (sel && sel.a === sel.b) clearSel();   // 只是點了一下行號，不算選中
  }

  // ---------- 複製 ----------
  const inOtherBox = (t) => !!(t && t.closest && t.closest('input, textarea, select, [contenteditable]') && !t.closest('#grid'));
  function onCopy(ev) {
    const rows = picked();
    if (rows.length < 2 || inOtherBox(ev.target) || document.querySelector('dialog[open]')) return;
    const cells = rows.map((r) => r.zh);
    ev.preventDefault();
    ev.clipboardData.setData('text/plain', toPlain(cells));
    ev.clipboardData.setData('text/html', toHtml(cells));
    const gap = gapOf(rows);
    BC.ui.toast('已複製 ' + rows.length + ' 行譯文。' + (gap ? '注意行號不連續：' + gap + '。' : ''));
  }

  // ---------- 粘貼 ----------
  function onPaste(ev) {
    if (blocked() || inOtherBox(ev.target)) return;
    const data = ev.clipboardData;
    const got = data ? cellsFrom(data.getData('text/html'), data.getData('text/plain')) : null;
    if (!got) return;   // 不是多格：照平常的方式貼進這一格
    // 起點：有選中的範圍就是它的第一行；否則是光標所在的行；光標不在表格裡時用目前這一行，但它得在畫面上，不然不知道會貼到哪
    const first = picked()[0] || rowOfEl(ev.target) || (S.active && shown(S.active) && inView(S.active) ? S.active : null);
    ev.preventDefault();
    if (!first) { BC.ui.toast('請先點一下要開始貼的那一行。', 'error'); return; }
    if (got.wide) { BC.ui.toast('一次只能貼一列譯文。', 'error'); return; }
    BC.ui.guard(() => pasteCells(first, got.cells))();
  }
  /** 這幾行的行號有沒有斷開（中間有別人的行、空行，或被篩選藏起來的行）。有：返回第一處的說明；沒有：返回 '' */
  function gapOf(rows) {
    for (let k = 1; k < rows.length; k++) if (rows[k].r !== rows[k - 1].r + 1) return '第 ' + rows[k - 1].r + ' 行之後是第 ' + rows[k].r + ' 行';
    return '';
  }
  /** 從 first 這一行開始，往下一行貼一格（只算目前看得到的行）。空的格子不貼；內容和現有譯文一樣的不算改動 */
  async function pasteCells(first, cells) {
    const targets = [];
    for (let i = first.i; i < S.rows.length && targets.length < cells.length; i++) if (shown(S.rows[i])) targets.push(S.rows[i]);
    const left = cells.length - targets.length;
    const items = [];
    targets.forEach((row, k) => { if (cells[k] !== '' && cells[k] !== row.zh) items.push({ row, before: row.zh, after: cells[k] }); });
    const tail = left > 0 ? '表格只剩 ' + targets.length + ' 行，後面的 ' + left + ' 格沒有貼。' : '';
    if (!items.length) { BC.ui.toast('和現在的譯文一樣，沒有改動。' + tail); return; }
    const over = items.filter((x) => x.before !== '').length, locked = items.filter((x) => x.row.lock).length;
    const gap = gapOf(targets);
    if (over || locked || gap) {
      const lines = ['從第 ' + first.r + ' 行開始貼入，會改動 ' + items.length + ' 行。'];
      if (over) lines.push('其中 ' + over + ' 行已有譯文，會被蓋掉。');
      if (locked) lines.push('其中 ' + locked + ' 行是鎖定的，也會被改寫。');
      if (gap) lines.push('這一段的行號不連續（' + gap + '），請確認沒有貼錯位。');
      const locks = items.map((x) => !!x.row.lock);
      if (!(await confirm('貼入多行譯文', lines, '貼入'))) return;
      // 等使用者確認的這段時間裡稿件可能變了（進度文件被別處改過而重新載入等）：核對每一行還是原來那一行、內容和鎖定都沒變，
      // 免得照舊內容記下「貼之前的樣子」，或寫到已經換掉的行上
      if (blocked() || items.some((x, k) => S.rows[x.row.i] !== x.row || x.row.zh !== x.before || !!x.row.lock !== locks[k])) { BC.ui.toast('稿件剛才變了，請再貼一次。', 'error'); return; }
    }
    for (const x of items) BC.grid.putZh(x.row, x.after);
    batch = { items, done: true };
    setSel(targets[0].i, targets[targets.length - 1].i);
    sync();
    BC.ui.toast('已貼入 ' + items.length + ' 行，按 Ctrl+Z 或上方的撤銷可以整批撤回。' + tail);
  }
  function confirm(title, lines, yes) {
    return new Promise((resolve) => {
      let answered = false;
      const done = (value, close) => { answered = true; close(); resolve(value); };
      const d = BC.ui.dialog(title, BC.ui.h('div', { id: 'multi-confirm' }, lines.map((t) => BC.ui.h('p', null, t))), [
        { text: '取消', onclick: (close) => done(false, close) },
        { text: yes, primary: true, onclick: (close) => done(true, close) },
      ]);
      d.el.addEventListener('close', () => { if (!answered) resolve(false); });
    });
  }

  // ---------- 撤銷、前進 ----------
  const focusedRow = () => (S && S.active && S.active.focused && S.active.ta && document.activeElement === S.active.ta ? S.active : null);
  /** 整批撤銷或重做最近一次多行粘貼。期間被改過的行不動（正常情況下一有別的修改，這一批就作廢了） */
  function runBatch(undo) {
    if (!batch || batch.done !== undo || blocked()) return false;
    let n = 0;
    for (const x of batch.items) {
      const from = undo ? x.after : x.before, to = undo ? x.before : x.after;
      if (x.row.zh === from) { BC.grid.putZh(x.row, to); n++; }
    }
    batch.done = !undo;
    sync();
    BC.ui.toast(undo ? '已撤回剛才貼入的 ' + n + ' 行。' : '已重新貼入 ' + n + ' 行。');
    return true;
  }
  /** 按鈕的撤銷、前進：有剛貼入的一批就整批處理，否則和在這一格裡按 Ctrl+Z、Ctrl+Y 一樣 */
  function step(undo) {
    if (blocked() || runBatch(undo)) return;
    const row = focusedRow();
    if (!row || row.lock) return;
    const ta = row.ta, before = ta.value;
    if (undo) {
      if (before === row.startValue) { BC.ui.toast('這一格沒有可以撤銷的修改了。要找回以前的譯文，用右側的「歷史版本」'); return; }
      row.undone = (row.undone || 0) + 1;
    } else {
      if (!(row.undone > 0)) return;
      row.undone--;
    }
    // 瀏覽器的撤銷紀錄是整頁共用的，而且由程序發起的撤銷攔不住（鍵盤的 Ctrl+Z 可以攔，見 grid.js）：
    // 做完發現這一格沒變，就是落到了別的輸入框上，馬上反著做一次把那裡還原
    let did = false;
    forcedType = undo ? 'historyUndo' : 'historyRedo';
    forcedTa = ta;
    try {
      did = document.execCommand(undo ? 'undo' : 'redo');
      if (did && ta.value === before) { forcedTa = null; document.execCommand(undo ? 'redo' : 'undo'); }
    } catch (_) { /* 做不了就當沒按 */ } finally { forcedType = ''; forcedTa = null; }
    if (ta.value === before) {
      row.undone = Math.max(0, row.undone + (undo ? -1 : 1));   // 這一格沒有可做的那一步：數字退回去
      if (document.activeElement !== ta) ta.focus();
      if (undo) BC.ui.toast('這一格沒有可以撤銷的修改了。要找回以前的譯文，用右側的「歷史版本」');
    }
    sync();
  }
  /** 正由按鈕執行撤銷或重做時返回這次輸入該算哪一種；表格的輸入處理靠它認出這不是打字 */
  const forced = () => forcedType;
  /** 按鈕的撤銷、重做期間，這個輸入框是不是不該被動到的（見 step） */
  const stray = (target) => !!forcedType && target !== forcedTa;
  /** 按鈕能不能點：跟著光標所在的格子和剛貼入的那一批走 */
  function sync() {
    if (!undoBtn) return;
    const row = focusedRow();
    undoBtn.disabled = !((batch && batch.done) || (row && !row.lock && row.ta.value !== row.startValue));
    redoBtn.disabled = !((batch && !batch.done) || (row && !row.lock && row.undone > 0));
  }

  /** 表格裡有了別的修改：剛貼入的那一批不能再整批撤銷，選中的範圍也取消 */
  function touched() {
    batch = null;
    clearSel();
  }
  /** 譯文格裡的按鍵先問這裡，返回 true 表示已經用掉 */
  function onKey(ev) {
    const { key: pressed, ctrlKey, altKey, shiftKey, metaKey } = ev;
    if (pressed === 'Escape' && sel && !ev.isComposing) { ev.preventDefault(); clearSel(); return true; }
    if (!ctrlKey || altKey || metaKey || ev.isComposing) return false;
    const k = String(pressed).toLowerCase();
    const undo = k === 'z' && !shiftKey, redo = k === 'y' || (k === 'z' && shiftKey);
    if ((undo && batch && batch.done) || (redo && batch && !batch.done)) { ev.preventDefault(); runBatch(undo); return true; }
    return false;
  }
  /** 光標不在任何輸入框裡時（例如剛用鼠標選了幾行），Ctrl+Z、Ctrl+Y 也能撤銷、重做剛貼入的那一批 */
  function onDocKey(ev) {
    if (!S || !S.rows || (!batch && !sel) || ev.defaultPrevented) return;
    if (ev.target && ev.target.closest && ev.target.closest('input, textarea, select, dialog')) return;
    onKey(ev);
  }

  /** 換了稿件，或篩選變了：選中的範圍作廢（裡面的行可能已經看不到）；換稿件時剛貼入的那一批也作廢 */
  function reset(state, keepBatch) {
    if (state) S = state;
    sel = null; marked = []; dragging = false;
    if (!keepBatch) batch = null;
    if (S && S.rows) for (const row of S.rows) if (row.el) row.el.classList.remove('sel');
    sync();
  }

  function init(state) {
    S = state;
    gridEl = document.getElementById('grid');
    undoBtn = document.getElementById('btn-undo');
    redoBtn = document.getElementById('btn-redo');
    // 比表格自己的處理先拿到鼠標按下：按住 Shift 點另一行時要攔住，光標不能挪過去
    window.addEventListener('mousedown', onMouseDown, true);
    gridEl.addEventListener('mouseover', onMouseOver);
    gridEl.addEventListener('focusin', onFocusIn);
    window.addEventListener('mouseup', onMouseUp, true);
    document.addEventListener('copy', onCopy, true);
    document.addEventListener('paste', onPaste, true);
    document.addEventListener('keydown', onDocKey);
    for (const [btn, undo] of [[undoBtn, true], [redoBtn, false]]) {
      btn.addEventListener('mousedown', (ev) => ev.preventDefault());   // 點按鈕不能把光標從格子裡帶走：撤銷是對著光標所在的格子做的
      btn.addEventListener('click', BC.ui.guard(() => step(undo)));
    }
    sync();
  }

  BC.multi = { init, reset, sync, touched, onKey, forced, stray, picked, toPlain, toHtml, parsePlain, cellsFrom };
})(typeof globalThis !== 'undefined' ? (globalThis.BC = globalThis.BC || {}) : this);
