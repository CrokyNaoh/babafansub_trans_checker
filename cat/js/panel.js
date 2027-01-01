// 右側面板：目前這一行的提示、備註、相同原文的其他行、術語、相似句、參考譯文、歷史版本。
(function (BC) {
  'use strict';
  const { h } = BC.ui;
  const ck = BC.checker;
  let S = null, el = null, seq = 0;

  const section = (title, ...kids) => h('section', null, h('h4', null, title), kids);
  const pct = (score) => Math.floor(score * 100) + '%';
  // 面板上的按鈕按下時不搶走譯文格的焦點，光標位置才不會跑掉
  const keepFocus = { onmousedown: (ev) => ev.preventDefault() };
  const btn = (cls, text, onclick, title) => h('button', Object.assign({ class: cls, onclick, title }, keepFocus), text);

  function termList(row) {
    const { terms, trans } = row.jr;
    // 選中原文裡的一個詞再點，就把它帶進登記框
    const addBtn = btn('mini', '新增本地術語', () => {
      // 選中的字可以跨行：術語比對時不看換行和全角空格，所以帶進去的也去掉
      const sel = BC.checker.clean(String(getSelection() || '')).trim();
      BC.dialogs.addTerm(row, sel && BC.checker.clean(row.ja).includes(sel) ? sel : '');
    }, '把這一行裡遇到的詞加成自己的本地術語（先選中原文裡的詞再點，會自動帶進去）');
    return section(['術語', addBtn],
      terms.map((t) => h('div', { class: 'term' + (t.used === false ? ' miss' : '') },
        h('span', { class: 'term-ja', lang: 'ja' }, t.ja),
        h('span', { class: 'term-zh' }, t.zh.map((z, k) => [k ? ' / ' : '', btn('link', z, () => BC.grid.insertAtCaret(row, z), '插入到光標位置（用鍵盤選：Ctrl+Shift+L）'), t.mineZh.includes(z) ? BC.ui.mineMark() : null])),
        t.note ? h('span', { class: 'note' }, t.note) : null,
        t.used === false ? h('span', { class: 'flag' }, '術語沒照用') : null
      )),
      trans.map((t) => h('div', { class: 'term trans' }, h('span', { class: 'term-ja', lang: 'ja' }, t.word), h('span', { class: 'term-zh' }, t.desc), h('span', { class: 'note' }, '易塞翻詞')))
    );
  }

  function issueList(row) {
    const seen = new Set();
    const items = [];
    for (const m of row.zm) {
      if (m.type !== 'err' || seen.has(m.word)) continue;
      seen.add(m.word);
      items.push(h('div', { class: 'issue err' }, m.tip,
        row.lock ? null : m.choices.map((c) => btn('mini', '改為「' + c + '」', () => BC.grid.fixAll(row, m.word, c)))));
    }
    if (row.zm.some((m) => m.type === 'kana')) items.push(h('div', { class: 'issue err' }, '殘留假名'));
    for (const f of row.fmt) items.push(h('div', { class: 'issue fmt' }, f));
    for (const f of row.codeErr) items.push(h('div', { class: 'issue fmt' }, f));
    return items.length ? section('檢查', items) : null;
  }

  const DUP_KINDS = 8, DUP_ROWS = 6, TODO_ROWS = 10;   // 最多列幾種譯文；一張卡片上最多列幾個行號；沒翻譯的最多列幾個行號
  /**
   * 「原文相同的其他行」按譯文歸組：一種譯文一組（以前一行一張卡片，八行同樣的譯文就是八張一樣的卡片）。
   * 返回 { kinds: [{ zh, rows, differs, same }], todo: [沒翻譯的行], total }。譯文和這一行不同的排前面，其餘按在稿件裡出現的先後
   */
  function dupGroups(row) {
    const others = BC.grid.dupOthers(row).slice().sort((x, y) => x.i - y.i);
    const map = new Map(), todo = [];
    for (const o of others) {
      if (o.zh === '') { todo.push(o); continue; }
      if (!map.has(o.zh)) map.set(o.zh, { zh: o.zh, rows: [], same: o.zh === row.zh, differs: row.zh !== '' && !BC.grid.sameZh(o.zh, row.zh) });
      map.get(o.zh).rows.push(o);
    }
    const kinds = [...map.values()].sort((x, y) => y.differs - x.differs || x.rows[0].i - y.rows[0].i).slice(0, DUP_KINDS);
    return { kinds, todo, total: others.length };
  }
  /**
   * Ctrl+數字 能套用的譯文，按面板上從上到下的順序：先是「原文相同的其他行」裡帶「套用」按鈕的各組，接著是相似句。
   * 一張帶按鈕的卡片一個號，從 1 連續排；相似句的譯文和前面某一組相同時沿用那個號。結果寫進 row.picks（按鍵時從這裡取），同時返回。
   * groups 是 dupGroups(row) 的結果。
   * 以前只有相似句有快捷鍵，原文完全相同、最該直接套用的反而只能用鼠標點
   */
  function assignPicks(row, groups) {
    const list = [];
    const add = (zh) => { if (zh && !list.includes(zh)) list.push(zh); };
    if (!row.lock) {
      for (const g of groups.kinds) if (!g.same) add(g.zh);
      if (row.hits && row.hitStamp === S.tmStamp) for (const hit of row.hits) add(hit.zh);
    }
    row.picks = list;
    return list;
  }
  /** 「套用」按鈕：前九個把快捷鍵直接寫在按鈕上，使用者不用另外去記有這個快捷鍵 */
  function applyBtn(row, zh, picks) {
    const n = picks.indexOf(zh) + 1;
    return n >= 1 && n <= 9 ? btn('mini', ['套用', h('kbd', null, 'Ctrl+' + n)], () => BC.grid.setZh(row, zh), 'Ctrl+' + n) : btn('mini', '套用', () => BC.grid.setZh(row, zh));
  }
  /** 「第 3、4、9 行」：每個行號都能點，點了跳過去；太多時只列前幾個，後面寫還有幾行 */
  function rowLinks(rows, max) {
    const out = ['第 '];
    rows.slice(0, max).forEach((o, k) => { if (k) out.push('、'); out.push(btn('link', String(o.r), () => BC.app.jumpTo(o.i), '跳到第 ' + o.r + ' 行')); });
    out.push(' 行');
    if (rows.length > max) out.push(' 等 ' + rows.length + ' 行');
    return out;
  }
  function dupList(row, groups) {
    const picks = assignPicks(row, groups);
    if (!groups.total) return null;
    const cards = groups.kinds.map((g) => {
      // 原文不是一字不差（差在換行、全角空格、控制碼、注音讀音）時把它也列出來，免得不知道為什麼算相同
      const odd = g.rows.find((o) => o.ja !== row.ja);
      return h('div', { class: 'sim' + (g.differs ? ' conflict' : '') },
        h('div', { class: 'sim-head' }, h('b', { class: g.differs ? '' : 'full' }, g.differs ? '譯文不同' : row.zh === '' ? '已翻譯' : '譯文相同'),
          h('span', { class: 'dup-rows' }, rowLinks(g.rows, DUP_ROWS)),
          !g.same && !row.lock ? applyBtn(row, g.zh, picks) : null),
        odd ? h('div', { class: 'sim-ja', lang: 'ja' }, odd.ja) : null,
        h('div', { class: 'sim-zh' }, g.zh));
    });
    // 沒翻譯的行不一張張展開：合成一行小字放在最後
    const todo = groups.todo.length ? h('div', { class: 'dup-todo' }, '未翻譯 ' + groups.todo.length + ' 行：', rowLinks(groups.todo, TODO_ROWS)) : null;
    return section('原文相同的其他行（共 ' + groups.total + ' 行）', cards, todo);
  }

  function noteBox(row) {
    const box = h('textarea', { class: 'note-box', rows: '2', placeholder: '備註、疑問（導出時會寫進表格的備註列，負責人和搭檔都看得到）', 'aria-label': '備註' });
    const mk = BC.dicts.rowMark(row);
    box.value = mk.rest;
    box.addEventListener('input', () => BC.grid.setNote(row, box.value));
    return section('備註', mk.kind ? h('div', { class: 'mark-chip' }, BC.ui.icon(mk.kind === 'copy' ? 'copy' : 'paste'), BC.dicts.MARK_TITLE[mk.kind]) : null, box);
  }

  function similar(row, groups) {
    const box = h('div', { class: 'sim-box' });
    const show = (hits, dups) => {
      box.textContent = '';
      const picks = assignPicks(row, dups);
      if (!hits.length) { box.append(h('div', { class: 'muted' }, '沒有相似度 60% 以上的句子')); return; }
      hits.forEach((hit) => {
        box.append(h('div', { class: 'sim' },
          h('div', { class: 'sim-head' }, h('b', { class: hit.score === 1 ? 'full' : '' }, pct(hit.score)),
            hit.row != null ? btn('link', hit.src, () => BC.app.jumpTo(hit.row), '跳到這一行') : h('span', { class: 'muted' }, hit.src),
            row.lock ? null : applyBtn(row, hit.zh, picks)),
          h('div', { class: 'sim-ja', lang: 'ja' }, hit.score === 1 ? hit.ja : BC.tm.diff(row.ja, hit.ja).map((p) => (p.diff ? h('mark', null, p.text) : p.text))),
          h('div', { class: 'sim-zh' }, hit.zh)
        ));
      });
    };
    // 這一行自己打字時，查詢結果不會變，直接用上次的，不必每按一鍵都重查
    if (row.hits && row.hitStamp === S.tmStamp) { show(row.hits, groups); return section('相似句', box); }
    box.append(h('div', { class: 'muted' }, '查詢中…'));
    const my = ++seq;
    setTimeout(() => {
      if (my !== seq) return;
      row.hits = S.tm.query(row.ja, { min: 0.6, limit: 6, skip: (e) => e === row.tmEntry || (e.row != null && S.rows[e.row] && S.rows[e.row].dk === row.dk && row.dk !== '') });   // 已經列在「相同原文」裡的不重複列
      row.hitStamp = S.tmStamp;
      show(row.hits, dupGroups(row));   // 查到時已經隔了一拍，分組重新算
    }, 0);
    return section('相似句', box);
  }

  function history(row) {
    const box = h('div');
    const show = BC.ui.guard(async () => {
      const list = (await BC.store.history(S.proj.id, row.i)).reverse().slice(0, 15);
      box.textContent = '';
      if (!list.length) { box.append(h('div', { class: 'muted' }, '這一行還沒有歷史版本')); return; }
      for (const rec of list) {
        box.append(h('div', { class: 'hist' },
          h('div', { class: 'sim-head' }, h('span', { class: 'muted' }, BC.ui.fmtTime(rec.t)), row.lock ? null : btn('mini', '還原', () => BC.grid.setZh(row, rec.zh))),
          h('div', { class: 'sim-zh' }, rec.zh || '（空白）')));
      }
    });
    return section('歷史版本', btn('link', '顯示歷史版本', show), box);
  }

  /**
   * 統一階段：選中一行時列出各階段的稿（初翻、校對、回看、現在）。每一稿相對前一稿改動的字有底色，
   * 和前一稿一樣的只寫「和××相同」。初翻的上方寫這一行的負責顏色（單獨一行，不佔稿子的寬度）。
   */
  function versions(row) {
    if ((S.proj.stage || 'first') !== 'unify') return null;
    const list = [['初翻', row.v1], ['校對', row.v2], ['回看', row.v3], ['現在', row.zh]];
    const lines = list.map(([name, text], k) => {
      const prev = k ? list[k - 1] : null;
      const body = h('div', { class: 'ver-text' });
      if (text === '') { body.classList.add('muted'); body.textContent = k === 3 ? '（空白）' : '（沒有' + name + '稿）'; }
      else if (prev && prev[1] === text) { body.classList.add('muted'); body.textContent = '和' + prev[0] + '相同'; }
      else if (prev && prev[1] !== '') {
        for (const seg of BC.tm.diff(prev[1], text)) {
          body.append(seg.diff ? h('span', { class: k === 3 ? 'hl-review' : 'hl-proof' }, seg.text) : seg.text);
        }
      } else body.textContent = text;
      return h('div', { class: 'ver' + (k === 3 ? ' now' : '') }, h('span', { class: 'old-label' }, name), body);
    });
    return section('各階段的稿', row.color ? h('div', { class: 'ver-by' }, BC.ui.colorChip(row.color)) : null, lines);
  }

  function render(row) {
    if (!el) return;
    // 正在寫備註時，別處引起的重畫不能打斷輸入：重畫後把焦點放回備註框
    const old = row && document.activeElement && document.activeElement.classList.contains('note-box') ? document.activeElement : null;
    const caret = old ? [old.selectionStart, old.selectionEnd] : null;
    const scroll = el.scrollTop;
    el.textContent = '';
    if (!row) { el.append(h('div', { class: 'muted pad' }, '點擊任一行開始')); return; }
    const groups = dupGroups(row);
    const mk = BC.dicts.rowMark(row);
    // 認出了派發標記、但它不佔在備註第一行：標記來自「重複標記」列（備註區的標籤已經表示了），
    // 或導入時備註裡的那行標記現在不在最前面了。這兩種情況不另列「重複標記」
    const markNotInNote = !!mk.kind && !mk.head;
    const m = ck.measure(row.zh), mj = ck.measure(row.ja);
    const limit = S.proj.limit, lineLimit = S.proj.lineLimit;
    const parts = [
      h('div', { class: 'p-head' }, h('b', null, '第 ' + row.r + ' 行'), row.tag ? BC.grid.tagPill(row.tag) : null, row.file ? h('span', { class: 'muted' }, row.file) : null),
      // 最長一行的字數 × 行數；超過上限時譯文那一行變紅，具體超了什麼在下面的提示裡
      h('div', { class: 'p-meta' }, '原文：' + mj.maxLine + '字×' + mj.lines + '行'),
      h('div', { class: 'p-meta' + ((limit && m.total > limit) || (lineLimit && m.maxLine > lineLimit) ? ' over' : '') }, '譯文：' + m.maxLine + '字×' + m.lines + '行'),
      h('div', { class: 'p-actions' },
        // 叫「直接採用原文」比「複製原文到譯文」好懂；不做強調——漢字一樣的詞也要求譯者刪掉重打，這個按鈕不是鼓勵用的（用戶 2026-12-30）
        row.lock ? null : btn('mini', '直接採用原文', () => BC.grid.setZh(row, row.ja), 'Ctrl+Insert'),
        // 前面帶鎖的圖標，和中間列裡鎖定的那個圖標對得上
        btn('mini', [BC.ui.icon('lock'), row.lock ? '解鎖這一行' : '鎖定這一行'], () => BC.grid.toggleLock(row), 'Ctrl+L')),
      row.lock ? h('div', { class: 'lock-note' }, '已鎖定，按 Ctrl+L 解鎖。') : null,
      versions(row),
      issueList(row),
      // 長度固定的放前面（備註、歷史版本、術語），會很長的列表（相同原文的其他行、相似句）放後面
      noteBox(row),
      history(row),
      termList(row),
      row.dup && !markNotInNote ? section('重複標記', h('div', { class: 'sim-zh' }, row.dup)) : null,
      row.ref ? section('參考譯文', h('div', { class: 'sim' },
        h('div', { class: 'sim-head' }, h('span', { class: 'muted' }, '僅供參考'), row.lock ? null : btn('mini', '套用', () => BC.grid.setZh(row, row.ref))),
        h('div', { class: 'sim-zh' }, row.ref))) : null,
      dupList(row, groups),
      similar(row, groups),
    ];
    el.append(...parts.filter(Boolean));
    el.scrollTop = scroll;
    if (caret) { const box = el.querySelector('.note-box'); if (box) { box.focus(); box.setSelectionRange(caret[0], caret[1]); } }
  }

  BC.panel = { init(state) { S = state; el = document.getElementById('panel'); render(null); }, render };
})(globalThis.BC = globalThis.BC || {});
