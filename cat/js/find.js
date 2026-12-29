// 查找和替換：進度欄下面展開的一行。
// 查找是「跳到下一處」，不藏任何行，和篩選完全分開；只在看得見的行裡找（被篩選藏起來的行不找、不換）。
// 範圍可以是原文、譯文、備註；只有譯文能替換。鎖定的格子查找時照樣停在上面，替換時跳過。
(function (BC) {
  'use strict';
  let S, A, bar, inFind, inTo, cnt, note, btnOne, btnAll, timer = 0;
  let hits = [];   // 目前看得見的行裡的全部命中：[{ i: 第幾行, s: 在那一格文字裡的位置 }]
  const $ = (id) => document.getElementById(id);
  const text = (row, scope) => (scope === 'note' ? BC.dicts.rowMark(row).rest : row[scope]);
  const isOpen = () => !!bar && !bar.hidden;
  /** 表格被鎖住（進度文件要先處理、正在加載等）時不能改譯文：查找照常，替換不行 */
  const blocked = () => { if (!$('work').inert) return false; BC.ui.toast('現在不能修改譯文，請先處理表格中間的提示', 'error'); return true; };

  /** 重新數一遍命中的地方（稿件內容、篩選、要找的字變了都要重數） */
  function collect() {
    const f = S.find;
    hits = [];
    if (!f.q) return;
    for (const row of S.rows) {
      if (row.el.hidden) continue;
      const t = text(row, f.scope);
      for (let p = t.indexOf(f.q); p >= 0; p = t.indexOf(f.q, p + f.q.length)) hits.push({ i: row.i, s: p });
    }
  }
  const at = () => (S.find.cur ? hits.findIndex((x) => x.i === S.find.cur.i && x.s === S.find.cur.s) : -1);

  function paint() {
    const f = S.find, canReplace = f.scope === 'zh', k = at();
    for (const b of bar.querySelectorAll('[data-scope]')) b.classList.toggle('on', b.dataset.scope === f.scope);
    cnt.textContent = !f.q ? '' : !hits.length ? '沒有找到' : k < 0 ? '共 ' + hits.length + ' 處' : '第 ' + (k + 1) + ' 處，共 ' + hits.length + ' 處';
    cnt.classList.toggle('none', !!f.q && !hits.length);
    inTo.disabled = !canReplace;
    inTo.placeholder = canReplace ? '' : '只有譯文可以替換';
    btnOne.disabled = btnAll.disabled = !canReplace || !hits.length;
    const hidden = S.rows.reduce((n, r) => n + (r.el.hidden ? 1 : 0), 0);
    note.hidden = !hidden;
    note.textContent = hidden ? '只在篩選出的 ' + (S.rows.length - hidden) + ' 行裡' : '';
    BC.grid.repaintFind();
  }

  /** 要找的字或範圍變了：重數，先不跳 */
  function refresh() {
    clearTimeout(timer);
    S.find.q = inFind.value;
    S.find.cur = null;
    collect();
    paint();
  }

  /** 跳到下一處（dir = 1）或上一處（dir = -1）。從目前所在的行往後找；到頭了繞回去 */
  function step(dir) {
    refresh0();
    if (!hits.length) { paint(); return; }
    let k = at();
    if (k < 0) {
      // 還沒有停在哪一處：從目前這一行開始找
      const from = S.active ? S.active.i : -1;
      k = dir > 0 ? hits.findIndex((x) => x.i >= from) : hits.map((x) => x.i <= from).lastIndexOf(true);
      if (k < 0) k = dir > 0 ? 0 : hits.length - 1;
    } else k = (k + dir + hits.length) % hits.length;
    S.find.cur = hits[k];
    BC.grid.showRow(S.rows[hits[k].i]);
    paint();
  }
  /** 稿件可能在上一次數完之後被改過：跳之前靜靜重數一遍，目前停的那一處不在了就算沒有 */
  function refresh0() {
    clearTimeout(timer);
    S.find.q = inFind.value;
    collect();
    if (at() < 0) S.find.cur = null;
  }

  /** 把目前停在的這一處換掉，然後跳到下一處。還沒停在哪一處時，先跳到第一處讓人看一眼 */
  function replaceOne() {
    if (blocked()) return;
    refresh0();
    const f = S.find, k = at();
    if (f.scope !== 'zh' || !hits.length) { paint(); return; }
    if (k < 0) { step(1); return; }
    const row = S.rows[f.cur.i];
    if (row.lock) { BC.ui.toast('第 ' + row.r + ' 行已鎖定，這一處沒有改'); step(1); return; }
    const to = inTo.value, was = f.cur;
    BC.grid.replaceRange(row, was.s, was.s + f.q.length, to);
    inFind.focus();
    // 換完之後從剛才的位置接著往後找（換進去的字裡即使又包含要找的字，也不再回頭換它）
    collect();
    const next = hits.find((x) => x.i > was.i || (x.i === was.i && x.s >= was.s + to.length));
    f.cur = next || hits[0] || null;
    if (f.cur) BC.grid.showRow(S.rows[f.cur.i]);
    paint();
  }

  async function replaceAll() {
    if (blocked()) return;
    refresh0();
    const f = S.find;
    if (f.scope !== 'zh' || !hits.length) { paint(); return; }
    const c = A.countInZh(f.q, true);
    if (!c.cells) { BC.ui.toast('找到的都在鎖定的格子裡，沒有可以替換的', 'error'); return; }
    if (!confirm('把「' + f.q + '」換成「' + inTo.value + '」，會改 ' + c.cells + ' 個格子' + (c.locked ? '（另有 ' + c.locked + ' 個鎖定的格子不改）' : '') + '。確定嗎？')) return;
    const done = await A.replaceInZh(f.q, inTo.value, true);
    BC.ui.toast('已替換 ' + done.hits + ' 處（' + done.cells + ' 個格子）' + (done.locked ? '；' + done.locked + ' 個鎖定的格子沒有改' : '') + '。改錯了可以退回：我的稿件 → 退回較早的版本。');
    f.cur = null;
    collect();
    paint();
    inFind.focus();
  }

  /** replace=true（Ctrl+H）：切到譯文，光標直接放進「替換為」 */
  function open(replace) {
    if (!S.proj) return;
    bar.hidden = false;
    $('btn-find').classList.add('on');
    if (replace === true) S.find.scope = 'zh';
    inFind.focus();
    inFind.select();
    refresh();
    if (replace === true && inFind.value) inTo.focus();
  }
  /** 收起查找欄。toCell=true（按 Esc、點 ×）：把光標放進剛才停在的那一處，接著就能改，不用再拿鼠標去點 */
  function close(toCell) {
    if (!isOpen()) return;
    clearTimeout(timer);   // 剛打完字、還在等著去查的那一次也取消，不然欄收起了高亮又畫出來
    const at = toCell === true && S.find.scope === 'zh' ? S.find.cur : null, len = S.find.q.length;
    bar.hidden = true;
    $('btn-find').classList.remove('on');
    S.find.q = '';
    S.find.cur = null;
    hits = [];
    BC.grid.repaintFind();
    const row = at && S.rows[at.i];
    if (row && !row.el.hidden) {
      BC.grid.focusRow(row, false);
      if (row.ta.value === row.zh) row.ta.setSelectionRange(at.s, Math.min(at.s + len, row.zh.length));
    }
  }
  const toggle = () => (isOpen() ? close() : open());
  /** 篩選、稿件內容變了：查找欄開著的話跟著重數 */
  function sync() { if (isOpen()) { refresh0(); paint(); } }

  function init(state, app) {
    S = state; A = app;
    S.find = { scope: 'zh', q: '', cur: null };
    bar = $('findbar'); inFind = $('find-q'); inTo = $('find-to'); cnt = $('find-count'); note = $('find-note'); btnOne = $('find-one'); btnAll = $('find-all');
    for (const b of bar.querySelectorAll('[data-scope]')) b.addEventListener('click', () => { S.find.scope = b.dataset.scope; refresh(); inFind.focus(); });
    inFind.addEventListener('input', () => { clearTimeout(timer); timer = setTimeout(refresh, 200); });
    const keys = (ev) => {
      const { code, shiftKey } = ev;
      const pressed = code === 'Escape' ? 'Escape' : code === 'Enter' || code === 'NumpadEnter' ? 'Enter' : '';
      if (ev.isComposing) return;
      if (pressed === 'Enter') { ev.preventDefault(); step(shiftKey ? -1 : 1); }
      if (pressed === 'Escape') { ev.preventDefault(); close(true); }
    };
    // 掛在整條查找欄上：焦點在按鈕上時 Esc 也能收起；Enter 只在兩個輸入框裡當「下一處」用（按鈕上的 Enter 是點那個按鈕）
    bar.addEventListener('keydown', (ev) => { if (ev.target === inFind || ev.target === inTo || ev.code === 'Escape') keys(ev); });
    $('find-prev').addEventListener('click', () => step(-1));
    $('find-next').addEventListener('click', () => step(1));
    btnOne.addEventListener('click', BC.ui.guard(async () => replaceOne()));
    btnAll.addEventListener('click', BC.ui.guard(replaceAll));
    $('find-close').addEventListener('click', () => close(true));
  }

  BC.find = { init, open, close, toggle, sync, isOpen };
})(globalThis.BC = globalThis.BC || {});
