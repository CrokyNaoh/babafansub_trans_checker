// 各個對話框：導入精靈、稿件清單、詞庫、記憶庫、參考譯文、導出、說明。
(function (BC) {
  'use strict';
  const { h, toast, guard, fmtTime, dialog, pickFile } = BC.ui;
  const X = BC.xlsx, store = BC.store;
  const ALL = '\u0000all';
  const ALL_MAX = 1000;   // 整份表格不到這麼多行，導入時才提供「全部」
  const field = (label, control, hint) => h('label', { class: 'field' }, h('span', null, label), control, hint ? h('small', null, hint) : null);

  function colSelect(header, value, allowNone) {
    const n = Math.max(header.length, value + 1, 2);
    const sel = h('select', null, allowNone ? h('option', { value: '-1' }, '（沒有這一列）') : null);
    for (let i = 0; i < n; i++) sel.append(h('option', { value: String(i) }, X.colName(i) + '　' + (header[i] || '').slice(0, 20)));
    sel.value = String(value);
    return sel;
  }

  // ---------- 導入 ----------
  // 項目設置、術語、錯詞庫都來自表格的 info 頁簽，使用者只需要選自己的顏色。
  async function importWizard() {
    // 存檔文件夾要先準備好：進度和表格副本都存在那裡
    const wd = BC.workdir;
    if (!wd.supported) throw new Error('這個瀏覽器不能用，請改用新版本的 Chrome 或 Edge 打開。');
    if (!wd.ready()) {
      if (await BC.app.ensureWorkDir()) { await BC.app.afterWorkDir(); toast('存檔文件夾已就緒，請再點一次「導入 Excel」'); }
      return;
    }
    const file = await pickFile('.xlsx');
    if (!file) return;
    const buf = await file.arrayBuffer();
    const wb = await X.open(buf);
    const cfg = await BC.dicts.loadWorkbookConfig(wb);
    // 派發的表格格式是固定的：必須有 info 頁簽，裡面該有的行都要有（項目和密鑰必填，其餘的值可以空著）
    // 不告訴使用者哪裡不對（不讓人猜），原因只寫進 console
    const refuse = (why) => { console.error(why); throw new Error(BC.app.DENIED); };
    if (!cfg.hasInfo) refuse('這份表格沒有 info 頁簽');
    if (cfg.info.invalid) refuse('info 頁簽的格式不合法：' + cfg.info.invalid);
    // 項目和密鑰是必填的：沒有它們取不到術語和錯詞庫，這份表格也就不是給這個工具用的
    if (!cfg.info.project || !cfg.info.code) refuse('info 頁簽沒有填' + [!cfg.info.project ? '項目' : '', !cfg.info.code ? '密鑰' : ''].filter(Boolean).join('和') + '，不能加載');
    // 只認表頭符合標準的待翻譯頁簽；其他頁簽不處理，也不列出來
    const content = cfg.sheets.map((x) => x.idx);
    if (!content.length) throw new Error('這個文件裡沒有符合標準格式的待翻譯頁簽（表頭需要有「日本語原文」和「繁中翻譯」）');
    let sheetIdx = content[0];
    let rows = [], header = [], cols = null, chosen, loading = false;
    const base = file.name.replace(/\.xlsx$/i, '');
    const selSheet = h('select', null, content.map((i) => h('option', { value: String(i) }, wb.sheets[i].name)));
    const colBox = h('div', { class: 'cols' });
    const chips = h('div', { class: 'chips' });
    const info = h('div', { class: 'muted' });
    let selJa, selZh, selColor;

    function renderColors() {
      chips.textContent = '';
      chosen = undefined;
      const ci = +selColor.value, ji = +selJa.value;
      hasColors = false; allBtn = null;
      // 統一用的表格：就是要看所有顏色的行，不用選
      if (unifyTable) { chosen = ALL; info.textContent = ''; return; }
      if (ci < 0) { chosen = ALL; info.textContent = '這份表格沒有分配顏色，將加載全部 ' + rows.slice(1).filter((r) => r.c[ji]).length + ' 行'; return; }
      const counts = new Map();
      for (const r of rows.slice(1)) if (r.c[ji]) counts.set(r.c[ci] || '', (counts.get(r.c[ci] || '') || 0) + 1);
      const pick = (value, btn) => {
        chosen = value;
        for (const b of chips.children) b.classList.toggle('on', b === btn);
        info.textContent = '';
      };
      for (const [name, n] of counts) {
        // 按鈕上帶這個顏色的小色塊（名字認不出的是灰色斜紋），找自己的顏色不用逐個讀字
        const b = h('button', { type: 'button', class: 'chip-btn' }, name ? BC.ui.tint(h('i', { class: 'csw' }), name) : null, (name || '（未分配）') + ' ' + n + ' 行');
        b.addEventListener('click', () => pick(name, b));
        chips.append(b);
      }
      // 「全部」只在整份不到一千行的小表格裡提供：大表格一個人不會翻全部，一次加載幾萬行也很慢
      const total = [...counts.values()].reduce((n, v) => n + v, 0);
      allBtn = null;
      allSmall = total < ALL_MAX;
      hasColors = true;
      info.textContent = '請點擊自己負責的顏色';
      syncAll();
    }
    let allBtn = null, allSmall = false, hasColors = false;
    /** 「全部」這個選項要不要出現：該出現時才建出來，不該出現時拿掉（正選著它就取消） */
    function syncAll() {
      if (!hasColors) return;
      const want = allSmall;
      if (want && !allBtn) {
        const b = h('button', { type: 'button', class: 'chip-btn' }, '全部');
        b.addEventListener('click', () => { chosen = ALL; for (const x of chips.children) x.classList.toggle('on', x === b); info.textContent = ''; });
        allBtn = b;
        chips.append(b);
      } else if (!want && allBtn) {
        allBtn.remove(); allBtn = null;
        if (chosen === ALL) { chosen = undefined; info.textContent = '請點擊自己負責的顏色'; }
      }
    }

    // 階段：不設默認值，必須自己選
    let stage = null, ghost = false;
    const STAGES = [['first', '初翻'], ['proof', '校對'], ['review', '回看']];
    const stageChips = h('div', { class: 'chips' });
    const ghostBox = h('div', { class: 'field', hidden: true });
    // 統一用的表格（有「回看留檔」列、而且裡面已經有內容，也就是回看稿已經匯總進來）：
    // 階段只能是統一、顏色就是全部，都不用選，對話框裡也不列出來。這樣的表格也就不能被當成初翻、校對、回看導入。
    // 組員拿到的表格這一列是空的或根本沒有，走的是平常的流程，看不到「統一」這回事
    let unifyTable = false;
    const colorField = h('div', { class: 'field' }), stageField = h('div', { class: 'field' }), unifyLine = h('div', { class: 'field', id: 'unify-line', hidden: true });
    function detectUnify() {
      const at = (r, c) => (c >= 0 ? r.c[c] || '' : '');
      unifyTable = !!cols && cols.review >= 0 && rows.slice(1).some((r) => at(r, cols.review) !== '');
    }
    function renderStages() {
      if (unifyTable) stage = 'unify'; else if (stage === 'unify') stage = null;
      colorField.hidden = stageField.hidden = unifyTable;
      unifyLine.hidden = !unifyTable;
      if (unifyTable) {
        const ji = +selJa.value;
        unifyLine.textContent = '';
        unifyLine.append(h('span', null, '統一用的表格'), h('div', null, '全部顏色，共 ' + rows.slice(1).filter((r) => r.c[ji]).length + ' 行。'));
      }
      stageChips.textContent = '';
      for (const [value, label] of STAGES) {
        const b = h('button', { type: 'button', class: 'chip-btn' + (value === stage ? ' on' : '') }, label);
        b.addEventListener('click', () => {
          stage = value;
          for (const x of stageChips.children) x.classList.toggle('on', x === b);
          ghostBox.hidden = value !== 'first';
        });
        stageChips.append(b);
      }
      ghostBox.hidden = stage !== 'first';
    }

    async function loadSheet() {
      rows = cfg.sheets.find((x) => x.idx === sheetIdx).rows;
      header = rows.length ? rows[0].c : [];
      cols = BC.dicts.detectCols(header);
      selJa = colSelect(header, cols.ja);
      selZh = colSelect(header, cols.zh);
      selColor = colSelect(header, cols.color, true);
      for (const s of [selJa, selColor]) s.addEventListener('change', () => { renderColors(); renderStages(); });
      detectUnify();
      colBox.textContent = '';
      // 表頭符合約定時不需要使用者確認列，直接隱藏
      colBox.hidden = cols.named && cols.color >= 0;   // 顏色列認不出來時也要讓使用者自己指定
      colBox.append(h('div', { class: 'warn' }, cols.named ? '沒有認出顏色（分配）列，請在下面指定。' : '表頭和約定的名稱不同，請確認下面的列是否正確。'),
        field('原文列', selJa), field('譯文列', selZh), field('顏色（分配）列', selColor));
      renderColors();
      renderStages();
    }
    selSheet.value = String(sheetIdx);
    selSheet.addEventListener('change', guard(async () => {
      loading = true;
      try { sheetIdx = +selSheet.value; await loadSheet(); } finally { loading = false; }
    }));
    await loadSheet();

    const ghostChips = h('div', { class: 'chips' });
    for (const [value, label] of [[false, '留空'], [true, '顯示原文']]) {
      const b = h('button', { type: 'button', class: 'chip-btn' + (value === ghost ? ' on' : '') }, label);
      b.addEventListener('click', () => { ghost = value; for (const x of ghostChips.children) x.classList.toggle('on', x === b); });
      ghostChips.append(b);
    }
    ghostBox.append(h('span', null, '還沒翻譯的格子'), ghostChips, h('small', null, '灰色的原文改過才算譯文；只有標點的句子，光標經過就算。'));
    colorField.append(h('span', null, '我的顏色'), chips, info);
    stageField.append(h('span', null, '現在的階段'), stageChips);
    renderStages();

    let busy = false;
    const start = (useDisk) => async (close) => {
      if (busy) return;   // 連點兩次只處理一次
      busy = true;
      try { await begin(useDisk, close); } finally { busy = false; }
    };
    const begin = async (useDisk, close) => {
      if (loading) throw new Error('工作表還在讀取中，請稍候再按');
      const ja = +selJa.value, zh = +selZh.value, ci = +selColor.value;
      if (ja === zh) throw new Error('原文列和譯文列不能是同一列');
      if (chosen === undefined) throw new Error('請先點擊自己負責的顏色');
      if (!stage) throw new Error('請先選擇現在的階段');
      const stageName = BC.app.STAGE_NAME[stage];
      // 同一份表格裡有幾個工作表時，第一個以外的要把工作表名寫進稿件名：不然第二個工作表會被當成「已經導入過」
      const sheetPart = content.length > 1 && sheetIdx !== content[0] ? '・' + wb.sheets[sheetIdx].name.replace(/[\\/:*?"<>|]/g, '_') : '';
      // 拿來導入的常常是上一個人用本工具導出的文件：把文件名結尾那段導出時加的後綴去掉再當表格名，不然每過一手就長一段
      const table = BC.dicts.tableName(base, chosen === ALL ? '' : chosen);
      const name = (chosen === ALL ? table + sheetPart : table + sheetPart + '・' + (chosen || '未分配')) + '・' + stageName;
      let handle = null;
      if (useDisk) {
        // 存檔文件夾裡已經有這份稿件的進度（同一份表格、同樣的顏色和階段）：不能拿新的空稿去蓋掉它
        if (await wd.used(name)) throw new Error('這份已經導入過了，請在「我的稿件」裡打開。要重新開始請聯絡負責人。');
      }
      // 問雲後台的這幾秒擋住界面：不然這時改選別的顏色、階段，稿件名和裡面的內容會對不上
      let denied = false;
      const unblock = BC.ui.busy('正在導入…');
      try { denied = await BC.app.accessDenied(cfg.info); } finally { unblock(); }
      if (denied) { console.error('雲後台不認這份表格的項目或密鑰，沒有導入'); throw new Error(BC.app.DENIED); }
      const id = Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
      const list = [];
      const at = (r, c) => (c >= 0 ? r.c[c] || '' : '');
      for (const r of rows.slice(1)) {
        const j = at(r, ja), z = at(r, zh);
        if (j === '') continue;
        // 別的顏色的行一律不收：不存、也不拿來當相似句的參考。每個人只看得到自己負責的行
        if (chosen !== ALL && at(r, ci) !== chosen) continue;
        // 默認鎖定的規則每個階段都一樣（用戶 2026-12-31 定）：標籤列是「話者」或「保留原文」、而且已經填好內容的行。
        // 初翻階段別的行即使導入前就有內容也不鎖。還沒填內容的不鎖，要人來填。
        // 校對和回看按「看過」算進度，這種行直接算看過，不用光標一行行走過去
        const fixed = z !== '' && BC.dicts.isFixedTag(at(r, cols.tag));
        list.push({
          pid: id, i: list.length, r: r.r, ja: j, zh: z, zh0: z, v1: at(r, cols.first), v2: at(r, cols.proof), v3: at(r, cols.review), note: at(r, cols.note), note0: at(r, cols.note),
          // 只在這裡判定這一次，之後跟著稿件保存，不會重新判定
          // 標了「回看去抄作業」的行，初翻和校對階段可以不處理，也先鎖上（標記可能不齊，可以手動解鎖）
          lock: fixed || (stage !== 'review' && stage !== 'unify' && BC.dicts.rowMark({ note0: at(r, cols.note), dup: at(r, cols.dup) }).kind === 'copy'),
          seen: fixed && (stage === 'proof' || stage === 'review'),
          tag: at(r, cols.tag), dup: at(r, cols.dup), file: at(r, cols.file), ref: '', color: at(r, ci).trim(),
        });
      }
      if (!list.length) throw new Error('沒有符合條件的行，請確認列和顏色');
      if (useDisk) handle = await wd.csv(name, true);   // 到這裡才建文件：前面出錯不會留下空文件
      const now = Date.now();
      await store.createProject({
        id, name, fileName: table + '.xlsx', sheetIdx, sheetName: wb.sheets[sheetIdx].name,
        cols: { ja, zh, color: ci, tag: cols.tag, dup: cols.dup, file: cols.file, review: cols.review, proof: cols.proof, first: cols.first, note: cols.note },
        color: chosen === ALL ? null : chosen, stage, ghost: stage === 'first' && ghost,
        remote: { project: cfg.info.project, code: cfg.info.code }, limit: cfg.info.limit, lineLimit: cfg.info.lineLimit, sameLines: cfg.info.sameLines,
        rev: 0, created: now,
      }, buf, list, null);
      if (handle) {
        await store.put('kv', handle, 'fileHandle:' + id);
        // 表格存一份副本到存檔文件夾，之後導出不用再找原來的文件。存不成不影響翻譯，導出時會請使用者選
        try { await wd.saveSource(name, buf, BC.ui.stamp()); } catch (e) { console.error('表格副本寫入失敗', e); toast('表格副本沒存成，翻譯不受影響；導出時可能要再選一次原表格。', 'error'); }
      }
      close();
      await BC.app.openProject(id);
      const locked = list.filter((x) => x.lock).length;
      toast('已加載 ' + list.length + ' 行' + (locked ? '，其中 ' + locked + ' 行已鎖定' : '') + '。');
    };

    dialog(file.name, h('div', { class: 'form' },
      content.length > 1 ? field('工作表', selSheet) : null,
      colBox,
      colorField, stageField, unifyLine,
      ghostBox,
      cfg.warnings.map((w) => h('div', { class: 'warn' }, w)),
      h('div', { class: 'muted' }, '進度自動保存到存檔文件夾「' + wd.state().name + '」。裡面的文件請不要改名、刪除或用 Excel 修改。')
    ), [{ text: '開始翻譯', primary: true, onclick: start(true) }]);
  }

  // ---------- 稿件清單 ----------
  async function projects() {
    const A = BC.app, wd = BC.workdir, st = wd.state();
    const box = h('div', { class: 'list' });
    const d = dialog('我的稿件', box, [{ text: '導入新的 Excel', primary: true, onclick: async (close) => { close(); await importWizard(); } }]);
    const again = async () => { d.close(); await projects(); };
    const undoBtn = () => h('button', { onclick: guard(async () => { d.close(); await restorePoints(); }) }, '退回較早的版本');
    // 正開著的稿件沒有列在下面時（進度存在別的文件夾、文件夾還沒允許或讀不到）單獨列一行：退回較早的版本要一直有入口
    // 目前打開的那一份：不用牌子，整行左邊一條色條加淡底色，右側按鈕旁邊寫「目前打開」。階段另有自己的彩色牌子
    const nowText = () => h('span', { class: 'cur-text' }, h('i'), '目前打開');
    const lone = () => (A.S.proj ? h('div', { class: 'item cur' }, h('div', null, h('b', null, A.S.proj.name), A.stageBadge(A.S.proj.stage), h('div', { class: 'muted' }, '進度文件不在這個存檔文件夾裡，或還讀不到')), nowText(), undoBtn()) : '');
    // 第一行：存檔文件夾。所有稿件都存在這裡
    box.append(h('div', { class: 'wd-row' },
      h('span', null, st.has ? '存檔文件夾：' + st.name : '還沒有選擇存檔文件夾'),
      st.has && !st.granted ? h('button', { class: 'primary', onclick: guard(async () => { if (await wd.grant()) await A.afterWorkDir(); await again(); }) }, '允許使用') : null,
      h('button', { class: 'link', onclick: guard(async () => { await A.changeWorkDir(); await again(); }) }, st.has ? '改用別的文件夾' : '選擇'),
      // 稿件開著的時候看不到首頁，平時是從這裡換文件夾的：「換電腦接著翻」的入口這裡也要有
      st.has ? h('button', { class: 'link', id: 'btn-projects-sync', onclick: () => syncGuide() }, '換電腦接著翻？') : null));
    if (!st.granted) {
      box.append(lone(), h('div', { class: 'muted' }, st.has ? '重開瀏覽器後要再允許一次，之後稿件會列在這裡。' : '選好之後才能導入和打開稿件。'));
      return;
    }
    let all;
    try { all = await A.listDrafts(); }
    catch (e) { console.error('讀不到存檔文件夾', e); box.append(lone(), h('div', { class: 'warn' }, '讀不到存檔文件夾，請改用別的文件夾。')); return; }
    // 文件夾裡的稿件
    const openHandle = A.S.proj ? A.S.disk.handle : null;
    let listed = false;
    for (const it of all.inDir) {
      const who = it.who;
      let current = false;   // 正開著的就是這個文件（同一份稿件的另一個副本不算）
      try { current = !!(openHandle && who && (await openHandle.isSameEntry(it.handle))); } catch (e) { current = false; }
      if (current) listed = true;
      // 校對、回看階段的稿件按「看過」顯示進度（1.0 存的進度文件裡沒有這個數，仍顯示已譯）
      const bySeen = who && (who.stage === 'proof' || who.stage === 'review') && Number.isInteger(who.seen);
      const facts = [who && who.total ? (bySeen ? '已看 ' + who.seen : '已譯 ' + who.done) + ' / ' + who.total + ' 行' : '', '上次保存 ' + fmtTime(it.modified),
        it.twin ? '⚠ 這是上面某份稿件的副本' : '', who ? '' : '⚠ 讀不出來：可能正被別的程序開著，或不是譯稿台的進度文件'].filter(Boolean).join('　');
      box.append(h('div', { class: 'item' + (current ? ' cur' : '') },
        h('div', null, h('b', null, it.name), who ? A.stageBadge(who.stage) : null, h('div', { class: 'muted' }, facts)),
        current ? nowText() : null,
        current ? undoBtn() : null,
        who && !current ? h('button', { onclick: guard(async () => { d.close(); await A.openFromHandle(it.handle); }) }, '打開') : null));
    }
    if (!listed) box.firstElementChild.after(lone());
    if (!all.inDir.length) box.append(h('div', { class: 'muted' }, '存檔文件夾裡還沒有稿件'));
    // 以前導入、進度沒有存在存檔文件夾裡的稿件：存進來才能接著翻
    const old = all.old;
    if (!old.length) return;
    box.append(h('div', { class: 'sect' }, '以前導入、還沒存進存檔文件夾的稿件'));
    if (all.unread) box.append(h('div', { class: 'warn' }, '存檔文件夾裡有讀不出來的文件。下面的稿件有可能就是它，請先確認再另存或刪除。'));
    for (const p of old) {
      box.append(h('div', { class: 'item' },
        h('div', null, h('b', null, p.name), h('div', { class: 'muted' }, '導入於 ' + fmtTime(p.created))),
        h('button', { onclick: guard(async () => { d.close(); await A.moveIntoWorkDir(p.id); }) }, '存進存檔文件夾並打開'),
        h('button', { class: 'danger', onclick: guard(async () => {
          if (A.S.proj && A.S.proj.id === p.id) { toast('這份稿件正在打開中，請先打開別的稿件再刪除', 'error'); return; }
          if (!confirm('確定刪除「' + p.name + '」（' + fmtTime(p.created) + ' 導入）嗎？\n這份稿件還沒有存進存檔文件夾，刪除後它的譯文、歷史版本和較早的版本都無法恢復。\n存檔文件夾裡的其他稿件和導入時的表格不受影響。')) return;
          const release = await A.lockProject(p.id);
          try { await store.deleteProject(p.id); } finally { release(); }
          await again();
        }) }, '刪除')));
    }
  }

  // ---------- 詞庫 ----------
  // 只顯示目前的狀態。設置和詞庫都由派發的表格或指定的地址決定，這裡不能手動修改。
  async function dicts() {
    const A = BC.app, S = A.S;
    const line = (label, text) => h('div', { class: 'field' }, h('span', null, label), h('div', null, text));
    const t = S.terms, C = S.C;
    // 項目非法：只說這一句，不列任何內容，也不給更新
    if (S.denied || !A.remote()) { dialog('詞庫', h('div', { class: 'form' }, h('div', null, A.DENIED)), []); return; }
    dialog('詞庫', h('div', { class: 'form' },
      line('術語', t ? t.list.length + ' 條，' + fmtTime(t.time) + ' 獲取' : '尚未獲取'),
      line('我的本地術語', h('span', null, BC.myterms.alive(S.mine).length + ' 條　', h('button', { class: 'link', type: 'button', onclick: () => { document.querySelector('dialog[open] .dlg-head .x').click(); myTerms(); } }, '查看和修改'))),
      line('錯詞庫', S.errDict ? '版本 ' + (S.errDict.version || '—') + '：錯詞 ' + C.err.length + ' 條、易錯字 ' + C.warn.length + ' 組，' + fmtTime(S.errMeta.time) + ' 獲取' : '尚未獲取'),
      line('單行字數上限', S.proj.lineLimit ? S.proj.lineLimit + ' 字' : '不限'),
      line('單格字數上限', S.proj.limit ? S.proj.limit + ' 字' : '不限'),
      line('行數與原文一致', S.proj.sameLines ? '要檢查' : '不檢查'),
      h('small', null, '術語和錯詞庫會自動更新。' + (BC.config.features.updateInfo ? '收到新版表格時，可以用「從新版表格更新」只更新 info 的內容，譯文不受影響。' : ''))
    ), [
      BC.config.features.updateInfo ? { text: '從新版表格更新', onclick: async (close) => { if (await A.updateFromWorkbook()) close(); } } : null,
      { text: '立即更新', primary: true, onclick: async (close) => {
        // 更新時才發現項目非法：這個窗口裡的內容不該再顯示，關掉它
        try { await A.updateNow(); } catch (e) { if (S.denied) close(); throw e; }
        close();
      } }].filter(Boolean));
  }

  // ---------- 記憶庫 ----------
  async function pairsFromXlsx(file) {
    const wb = await X.open(await file.arrayBuffer());
    return new Promise((resolve, reject) => {
      const selSheet = h('select', null, wb.sheets.map((s, i) => h('option', { value: String(i) }, s.name)));
      const box = h('div', { class: 'cols' });
      let rows = [], selJa, selZh;
      const load = guard(async () => {
        rows = await X.readSheet(wb, +selSheet.value);
        const header = rows.length ? rows[0].c : [];
        const cols = BC.dicts.detectCols(header);
        selJa = colSelect(header, cols.ja); selZh = colSelect(header, cols.zh);
        box.textContent = '';
        box.append(field('原文列', selJa), field('譯文列', selZh), h('div', { class: 'muted' }, '共 ' + rows.length + ' 行'));
      });
      selSheet.addEventListener('change', load);
      load();
      const d = dialog('導入記憶庫：' + file.name, h('div', { class: 'form' }, field('工作表', selSheet), box), [{ text: '導入', primary: true, onclick: (close) => {
        const ja = +selJa.value, zh = +selZh.value;
        if (ja === zh) throw new Error('原文列和譯文列不能是同一列');
        const pairs = [];
        for (const r of rows.slice(1)) if (r.c[ja] && r.c[zh]) pairs.push([r.c[ja], r.c[zh]]);
        close();
        resolve(pairs);
      } }]);
      d.el.addEventListener('close', () => resolve(null));
      d.el.querySelector('.x').addEventListener('click', () => resolve(null));
      void reject;
    });
  }

  async function tm() {
    const A = BC.app;
    const box = h('div', { class: 'list' });
    const paint = async () => {
      const list = await A.reloadTm();
      box.textContent = '';
      if (!list.length) box.append(h('div', { class: 'muted' }, '還沒有導入記憶庫。已翻譯的行會自動成為相似句的來源。'));
      for (const t of list) {
        box.append(h('div', { class: 'item' }, h('div', null, h('b', null, t.name), h('div', { class: 'muted' }, t.pairs.length + ' 句　導入於 ' + fmtTime(t.time))),
          h('button', { class: 'danger', onclick: guard(async () => { if (!confirm('確定移除記憶庫「' + t.name + '」嗎？')) return; await store.del('tms', t.id); await paint(); }) }, '移除')));
      }
    };
    await paint();
    dialog('記憶庫（相似句的來源，只存在這台電腦）', h('div', { class: 'form' }, box,
      h('small', null, '可導入日中對照的 Excel，或 Trados 導出的 TMX。翻好的內容可用「導出 → TMX」帶回 Trados。')),
    [{ text: '導入 xlsx / tmx', primary: true, onclick: async () => {
      const file = await pickFile('.xlsx,.tmx');
      if (!file) return;
      const pairs = /\.tmx$/i.test(file.name) ? BC.dicts.parseTmx(await file.text()) : await pairsFromXlsx(file);
      if (!pairs) return;
      if (!pairs.length) throw new Error('沒有讀到任何日中對照的句子');
      await store.put('tms', { id: 't' + Date.now().toString(36), name: file.name, pairs, time: Date.now() });
      await paint();
      toast('已導入 ' + pairs.length + ' 句');
    } }]);
  }

  // ---------- 參考譯文 ----------
  async function reference() {
    const A = BC.app, S = A.S;
    const file = await pickFile('.xlsx');
    if (!file) return;
    const wb = await X.open(await file.arrayBuffer());
    const selSheet = h('select', null, wb.sheets.map((s, i) => h('option', { value: String(i) }, s.name)));
    selSheet.value = String(Math.min(S.proj.sheetIdx, wb.sheets.length - 1));
    const box = h('div', { class: 'cols' });
    let rows = [], selCol;
    const load = guard(async () => {
      rows = await X.readSheet(wb, +selSheet.value);
      selCol = colSelect(rows.length ? rows[0].c : [], S.proj.cols.zh);
      box.textContent = '';
      box.append(field('參考譯文所在的列', selCol));
    });
    selSheet.addEventListener('change', load);
    await load();
    dialog('加載參考譯文：' + file.name, h('div', { class: 'form' },
      h('div', { class: 'muted' }, '需要和目前稿件是同一份表格（行號相同）。只有原文完全相同的行才會帶入，參考譯文只顯示在右側，不會寫進譯文。'),
      field('工作表', selSheet), box), [{ text: '加載', primary: true, onclick: async (close) => {
      const col = +selCol.value, ja = S.proj.cols.ja;
      const byRow = new Map(rows.map((r) => [r.r, r]));
      let n = 0, mismatch = 0;
      for (const row of S.rows) {
        const src = byRow.get(row.r);
        if (!src || !src.c[col]) continue;
        if ((src.c[ja] || '') !== row.ja) { mismatch++; continue; }
        row.ref = src.c[col];
        n++;
      }
      if (!n) throw new Error('沒有任何一行對得上' + (mismatch ? '（' + mismatch + ' 行的原文不同）' : '') + '，請確認工作表和列');
      await A.saveAllRows();
      close();
      if (S.active) BC.panel.render(S.active);
      toast('已加載 ' + n + ' 行參考譯文' + (mismatch ? '；' + mismatch + ' 行原文不同，已略過' : ''));
    } }]);
  }

  // ---------- 自己登記的術語 ----------
  /** 登記一個詞。row：正在翻的那一行（記下出處）；word：預先填進去的原文詞 */
  function addTerm(row, word) {
    const A = BC.app, M = BC.myterms;
    const inJa = h('input', { type: 'text', id: 'mt-ja', lang: 'ja', maxlength: String(M.MAX_JA), autocomplete: 'off', spellcheck: 'false' });
    const inZh = h('input', { type: 'text', id: 'mt-zh', maxlength: String(M.MAX_ZH), autocomplete: 'off', spellcheck: 'false' });
    inJa.value = word || '';
    const had = () => M.alive(A.S.mine).find((t) => t.ja === inJa.value.trim());
    const info = h('div', { class: 'muted' });
    const hint = () => { const t = had(); info.textContent = t ? '這個詞已經是你的本地術語，翻譯是「' + t.zh + '」；保存會改成新的翻譯。' : ''; };
    inJa.addEventListener('input', hint);
    hint();
    dialog('新增本地術語', h('div', { class: 'form' },
      field('原文裡的詞', inJa), field('翻譯', inZh), info,
      row ? h('div', { class: 'muted' }, '出處：第 ' + row.r + ' 行') : null,
      h('div', { class: 'muted' }, '保存後立即生效，會發給負責人。', h('br'), '收進術語表後自動移除。')
    ), [
      { text: '我的本地術語', onclick: (close) => { close(); myTerms(); } },
      { text: '保存', primary: true, onclick: async (close) => {
        if (row && inJa.value.trim() && !BC.checker.clean(row.ja).includes(BC.checker.clean(inJa.value.trim())) && !confirm('這一行的原文裡沒有「' + inJa.value.trim() + '」，仍然要新增嗎？')) return;
        await A.mineAdd(inJa.value, inZh.value, row);
        close();
        toast('已新增本地術語：' + inJa.value.trim() + ' → ' + inZh.value.trim());
      } }]);
    (inJa.value ? inZh : inJa).focus();
  }

  /** 查看、修改、刪除自己登記的術語 */
  function myTerms() {
    const A = BC.app, M = BC.myterms;
    const box = h('div', { class: 'list', id: 'mt-list' });
    const paint = () => {
      const S = A.S, list = M.alive(S.mine).slice().sort((x, y) => y.t - x.t);
      box.textContent = '';
      if (!list.length) { box.append(h('div', { class: 'muted' }, '還沒有本地術語。翻譯時在右側「術語」旁點「新增本地術語」。')); return; }
      for (const t of list) {
        const theirs = S.mineConflicts && S.mineConflicts.get(t.id);
        const inZh = h('input', { type: 'text', maxlength: String(M.MAX_ZH), 'aria-label': t.ja + ' 的翻譯' });
        inZh.value = t.zh;
        const meta = h('div', { class: 'muted' }), clash = h('div', { class: 'warn' });
        const show = (e, their) => {
          meta.textContent = fmtTime(e.t) + (e.row ? '　第 ' + e.row + ' 行' : '');
          clash.hidden = !their;
          clash.textContent = their ? '術語表裡這個詞是：' + their.join(' / ') : '';
        };
        show(t, theirs);
        // 改完只更新這一行，不重建整個列表：重建會按時間重排、把光標弄丟，正要點的另一行按鈕也可能被換掉
        inZh.addEventListener('change', async () => {
          try {
            await A.mineUpdate(t.id, inZh.value);
            const now = M.alive(A.S.mine).find((x) => x.id === t.id);
            if (!now) { paint(); return; }   // 改成和統一表一樣：這一條已經自動移除
            inZh.value = now.zh;
            show(now, A.S.mineConflicts && A.S.mineConflicts.get(t.id));
          } catch (e) {
            const cur = M.alive(A.S.mine).find((x) => x.id === t.id);
            inZh.value = cur ? cur.zh : t.zh;   // 沒存成（例如改成了空的）：框裡放回實際存著的翻譯
            toast(BC.ui.explain(e), 'error');
          }
        });
        box.append(h('div', { class: 'item mt' },
          h('div', null, h('b', { lang: 'ja' }, t.ja), meta, clash),
          inZh,
          h('button', { class: 'danger', onclick: guard(async () => { const cur = M.alive(A.S.mine).find((x) => x.id === t.id) || t; if (!confirm('刪除「' + cur.ja + ' → ' + cur.zh + '」這條本地術語嗎？')) return; await A.mineRemove(t.id); paint(); }) }, '刪除')));
      }
    };
    paint();
    dialog('我的本地術語', h('div', null,
      h('div', { class: 'muted' }, '改完離開輸入框就保存。收進術語表後自動移除。'), box), []);
  }

  // ---------- 導出、說明 ----------
  /** 只有開放記憶庫時才有這個選單（Excel 和 TMX 二選一）；平時點「導出」直接寫回 Excel */
  function exportMenu() {
    const A = BC.app;
    const item = (title, desc, fn) => h('div', { class: 'item' }, h('div', null, h('b', null, title), h('div', { class: 'muted' }, desc)), h('button', { onclick: guard(fn) }, '執行'));
    dialog('導出', h('div', { class: 'list' },
      item('寫回 Excel（另存新文件）', '在原文件的副本上只改譯文列，其他列、公式、格式都不動。原文件不會被修改。', A.exportXlsx),
      item('TMX 記憶庫', '把已翻譯的行導出成 TMX，可導入 Trados 的記憶庫。', A.exportTmx)
    ), []);
  }

  async function restorePoints() {
    const A = BC.app;
    // 打開列表時不另外留還原點，免得把最舊的一個擠掉；目前的狀態單獨列在最上面
    const list = (await store.snapshots(A.S.proj.id)).sort((a, b) => b.t - a.t);
    const box = h('div', { class: 'list' });
    const d = dialog('退回較早的版本', box, []);
    box.append(h('div', { class: 'muted' }, '工具開著時每 30 分鐘留一個還原點，全部替換等大改動前也會留。只想找回某一行，用右側的「歷史版本」。'));
    // 每個還原點和現在差多少行：光看時間和已譯行數分不出該退到哪一個（校對、回看時已譯行數每個都一樣）
    const differs = (snap) => { let n = 0; A.S.rows.forEach((r, i) => { if (String(snap.zh[i] == null ? '' : snap.zh[i]) !== r.zh) n++; }); return n; };
    box.append(h('div', { class: 'item' }, h('div', null, h('b', null, '目前的狀態'), h('div', { class: 'muted' }, '已譯 ' + A.S.rows.filter((r) => r.zh).length + ' 行'))));
    if (!list.length) box.append(h('div', { class: 'muted' }, '還沒有還原點'));
    list.forEach((snap) => {
      box.append(h('div', { class: 'item' }, h('div', null, h('b', null, BC.ui.fmtWhen(snap.t)), h('div', { class: 'muted' }, '已譯 ' + snap.done + ' 行，' + (snap.zh.length === A.S.rows.length ? (differs(snap) ? '和現在有 ' + differs(snap) + ' 行譯文不同' : '譯文和現在相同') : '行數和現在對不上') + (snap.safe ? '（大改動前自動留的）' : ''))),
        h('button', { onclick: guard(async () => {
          if (!confirm('確定退回到 ' + fmtTime(snap.t) + ' 的狀態嗎？\n在那之後的修改會被替換；退回前會先替目前的狀態留一個還原點，可以再退回來。')) return;
          const n = await A.restoreSnapshot(snap);
          d.close();
          toast('已退回，共改動 ' + n + ' 行');
        }) }, '退回這個版本')));
    });
  }

  /**
   * 「換電腦接著翻」的說明。工具自己不做同步：進度都在存檔文件夾裡，使用者把這個文件夾放進會自動同步的網盤目錄即可。
   * 不寫死某一家網盤（有的組員用不了 OneDrive）。入口在首頁存檔文件夾那一行和使用說明裡
   */
  function syncGuide() {
    const li = (...t) => h('li', null, t);
    dialog('換電腦接著翻', h('div', { class: 'help', id: 'sync-guide' },
      h('p', null, '進度都保存在你選的存檔文件夾裡。把這個文件夾放進會自動同步的網盤目錄（OneDrive、堅果雲這類帶「同步文件夾」的網盤），另一台電腦上就能接著翻，不用拷文件。'),
      h('h4', null, '怎麼設（每台電腦做一次）'),
      h('ol', null,
        li('先關掉譯稿台的頁面。在網盤的同步目錄裡新建一個文件夾，把現在存檔文件夾裡的文件全部移進去（每份稿件是 …_譯文.csv 和 …_原表.xlsx 兩個，要成對移）。'),
        li('把這個文件夾設成一直保留在本機（OneDrive 是右鍵選「始終保留在此設備上」）。不設的話，網盤可能只在本機留一個空殼。'),
        li('回到譯稿台，點左上角的稿件名 →「改用別的文件夾」，選它並點允許；再在列表裡點「打開」你的稿件。'),
        li('另一台電腦：登錄同一個網盤賬號，等同步完成，同樣設成保留在本機，再打開譯稿台選同一個文件夾。')),
      h('h4', null, '平時要注意'),
      h('ul', null,
        li(h('b', null, '不要兩台電腦同時開著同一份稿件。')),
        li('換電腦之前先按 Ctrl+S，等網盤顯示同步完成，再關掉頁面；到另一台後也先等同步完成再打開。'),
        li('只適合同一個人的幾台電腦。不要幾個人共用同一個存檔文件夾，會互相覆蓋。'),
        li('進度文件（…_譯文.csv）不要直接發給別人。交稿用「導出」，交週報用「導出週報」。')),
      h('h4', null, '可能遇到'),
      h('ul', null,
        li('顯示「沒保存成功」：點一下重試；一直不行請聯絡負責人，先不要關閉頁面。'),
        li('打開稿件時問你用哪一份：看列出的差異，哪邊是你最後翻的就選哪邊。拿不準先不要選，截圖發給負責人。'),
        li('文件夾裡多出名字後面帶電腦名的文件：那是網盤的衝突副本，說明兩邊同時改過。不要刪，截圖問負責人。'))
    ), [{ text: '知道了', primary: true, onclick: (close) => close() }]);
  }

  function help() {
    const li = (...t) => h('li', null, t);
    const KEYS = [
      ['Enter／Shift+Enter', '下一行／上一行（和 Excel 一樣；Tab／Shift+Tab、Alt+↓／Alt+↑ 也可以）'],
      ['Alt+Enter', '格內換行'],
      ['Ctrl+Shift+L', '在光標處列出這一格的術語，↑↓ 選擇，Enter 或 Tab 插入，Esc 關閉；同一格裡再打開，先停在下一項'],
      ['Ctrl+1～9', '套用右側的譯文：「套用」按鈕上寫著是第幾個（原文相同的其他行、相似句）'],
      ['Ctrl+Insert', '直接採用原文（右側也有同名按鈕）'],
      ['Ctrl+L', '鎖定或解鎖這一行'],
      ['Ctrl+F／Ctrl+H', '查找和替換：Enter 下一處，Shift+Enter 上一處，Esc 收起並把光標放到找到的地方'],
      ['Ctrl+G', '跳到指定的行'],
      ['Ctrl+S', '立即保存'],
      ['Ctrl+Z／Ctrl+Y', '撤銷／前進：剛才在這一格裡的修改（離開過就用「歷史版本」），或剛貼入的多行。上方有同樣作用的按鈕'],
      ['按住 Shift 點另一行', '選中連續的幾行（也可以在行號上拖）。Ctrl+C 複製這幾行的譯文，Esc 取消'],
      ['Ctrl+V', '剪貼板裡是從表格複製的一列時：從這一行開始，往下一行貼一格'],
      ['連打兩個半角空格', '自動換成一個全角空格'],
      ['打中文引號 “ ” ‘ ’', '自動換成 「 」 『 』（英文引號、粘貼進來的不換）'],
      ['Ctrl+Enter', '在灰色原文的格子裡：直接採用原文，並到下一行（加 Shift 是到上一行）。其他格子裡只是到下一行'],
    ];
    const guide = h('div', { class: 'help', id: 'help-guide' },
      h('h4', null, '三步'),
      h('ul', null,
        li('導入：點左上角的稿件名（或首頁）導入負責人派發的 Excel，選自己負責的顏色和現在的階段。'),
        li('翻譯：在右邊一列填譯文，隨時可以關掉，下次打開會回到上次的位置。'),
        li('校對、回看：每一行看完按 Enter 到下一行，離開的那一行中間會打上勾，上方顯示「已看 多少 / 共多少行」；「跳到」裡的「↓未看」可以找到還沒看的行。'),
        li('交稿：點上方的「導出」，把生成的新 Excel 交給負責人。')),
      h('p', null, '有兩台電腦、想換著翻：', h('button', { type: 'button', class: 'link', id: 'btn-help-sync', onclick: () => syncGuide() }, '換電腦接著翻'), '。'),
      h('h4', null, '快捷鍵'),
      h('table', { class: 'keys' }, KEYS.map(([k, v]) => h('tr', null, h('th', null, k), h('td', null, v)))),
      h('h4', null, '顏色的意思'),
      h('ul', null,
        li(h('span', { class: 'mk mk-err' }, '紅字'), '：錯詞。鼠標移上去會顯示正確寫法，可一鍵修正。', h('span', { class: 'mk mk-kana' }, '紅色波浪線'), '：譯文裡殘留的假名。'),
        li(h('span', { class: 'mk mk-warn' }, '青綠色字'), '：易錯字、疊字。鼠標移上去顯示用法說明，由你判斷。'),
        li(h('span', { class: 'mk mk-term' }, '藍色底線'), '（原文）：術語。', h('span', { class: 'mk mk-termMiss' }, '橙色波浪線'), '：譯文沒有用術語的譯法。一個術語包在另一個更長的術語裡時，只提示長的那個。'),
        li(h('span', { class: 'mk mk-trans' }, '紫色虛線'), '（原文）：易塞翻詞。'),
        li('原文右邊狀態列的三角感歎號：這一行檢查出了問題，鼠標移上去逐條列出。紅色是錯誤：錯詞、殘留假名、格式或控制碼問題。藍色是提醒：術語沒照用、原文相同、譯文不同。兩種都有時顯示紅色，旁邊的數字是種類數。'),
        li('顏色只是界面顯示，不會寫進譯文，導出的 Excel 是純文字。')),
      h('h4', null, '三個階段'),
      h('ul', null,
        li('標籤是「話者」「保留原文」、已經填好的行，導入時會鎖定（行上有鎖的圖標），點它或按 Ctrl+L 解鎖後才能改；也可以自己鎖定。'),
        li('初翻：導出時自動把譯文貼進「初翻留檔」。'),
        li('校對：改過的格子有彩色外框，上方顯示初翻的譯文，改動的字有黃色底色。導出時自動貼好「校對留檔」。'),
        li('回看：多一列只讀的「校對稿」，顯示初翻到校對的改動；回看改過的字是綠色底色。'),
        li('篩選在列頭上：點「標籤」列頭選標籤，點原文右邊那一窄列的列頭選狀態（未翻譯、有提示、校對或回看改過的行等）。點「原文」「譯文」列頭可以只看包含某段字的行。生效時列頭會變色，列頭上的 × 清掉這一個篩選。'),
        li('初翻階段，譯文列頭右端的「空白格顯示原文」開關決定空白格是用灰色顯示原文還是留空；只是顯示，不會存成譯文（只有標點的句子，光標經過就直接成為譯文）。')),
      h('h4', null, '備註、重複句'),
      h('ul', null,
        li('派發時標了「回看去抄作業」的行：初翻和校對階段變灰、鎖定、不算進度，回看時再處理；「回看去貼答案」的行照常翻譯。標記可能不齊，以線上的統一表為準；誤標的可以解鎖後照常翻譯（進度仍按標記計算）。進度欄「跳到」裡的「抄作業」「貼答案」可以逐處跳過去看。'),
        li('抄作業：在統一表裡複製那一段譯文（只選譯文一列），回到這裡點這一段的第一行，按 Ctrl+V，會逐行往下貼。要蓋掉已有的譯文、改到鎖定的行時會先問；貼錯了按 Ctrl+Z 整批撤回。'),
        li('貼答案：點這一段的第一行，按住 Shift 點最後一行，Ctrl+C 複製，再貼到統一表的譯文列。'),
        li('備註寫在右側面板，行上會出現氣泡圖標；「查找替換」可以選在備註裡查找，篩選可以只看有備註的行。導出時寫進表格的「備註」列，負責人和搭檔都看得到。'),
        li('只想找回某一行以前的譯文：右側「歷史版本」裡點「顯示歷史版本」，可以逐條還原。'),
        li('原文相同、譯文不同時，原文右邊的狀態列會有藍色的三角感歎號，右側列出其他幾行，可以跳過去或套用。')),
      h('h4', null, '術語和錯詞庫'),
      h('ul', null, li('術語和錯詞庫會自動更新，不需要自己導入。'), li('想馬上獲取最新版：點上方的「詞庫」，再點「立即更新」。'), li('翻譯時遇到術語表裡沒有的詞：在右側「術語」旁點「新增本地術語」。保存後立即生效，會發給負責人；收進術語表後自動移除。本地術語的翻譯右上角有一個灰色小三角。')),
      h('h4', null, '數據存在哪裡'),
      h('ul', null, li('第一次使用時選一個存檔文件夾，之後每份稿件都自動存在那裡：進度文件（…_譯文.csv）、導入時的表格的副本（…_原表.xlsx）和本地術語（本地術語_….json）。請不要改名或刪除。'), li('進度每 5 分鐘自動存一次，也可以隨時按 Ctrl+S（要把這個文件拷走之前，先按一次）；界面上方會顯示存到哪個文件、什麼時候存的，還有沒有修改沒存進去。'), li('進度文件可以用 Excel 打開來看，但不要在 Excel 裡保存：Excel 會把一些內容改壞（例如「-」「=」開頭的句子）。翻譯時也不要同時用 Excel 開著它，否則工具寫不進去。'), li('兩次存文件之間的修改先記在這台電腦裡的備份，萬一瀏覽器意外關閉，下次打開會補進文件；另外工具開著時每 30 分鐘留一份可以退回的較早版本。'), li('重開瀏覽器後，可能要點一下「繼續使用存檔文件夾」或「允許」。'), li('換電腦時把整個存檔文件夾拷過去，在新電腦上選它就能接著翻；清除瀏覽器數據後也是重新選一次這個文件夾。歷史版本和較早的版本只存在原來那台電腦的瀏覽器裡，不會跟著走。'),
        li('導入時選錯了顏色或階段：先打開別的稿件（或導入正確的），把選錯那份的兩個文件移出存檔文件夾，再在「我的稿件」下面把它刪除。'), li('導入時的表格不會被修改；點「導出」會生成一份新的 Excel。'), li('大面積改錯了：點左上角的稿件名，點「退回較早的版本」。'))
    );
    // 兩個頁簽：使用說明、更新紀錄。更新紀錄不打包在工具裡，點到這個頁簽時才向雲後台取，這個窗口開著期間只取一次
    const log = h('div', { class: 'help', id: 'help-log', hidden: '' });
    let asked = false;
    const say = (text) => log.replaceChildren(h('p', null, text));
    const loadLog = async () => {
      if (asked) return;
      asked = true;
      say('正在取更新紀錄…');
      let got;
      try { got = await BC.app.changelog(); }
      catch (e) { console.warn('沒能取到更新紀錄', (e && e.raw) || e); asked = false; say(e && e.denied ? '項目非法，請聯絡負責人。' : '暫時取不到更新紀錄，請稍後再試。'); return; }
      if (got === null) { asked = false; say('打開帶項目和密鑰的稿件之後才能看更新紀錄。'); return; }
      const cur = BC.app.toolVersion();
      // 已發佈的最新版比現在用的新：在它那一條上給「立即更新」。更新紀錄裡還沒寫到它時，補一條只有版本號的
      const items = got.newer && !got.items.some((it) => it.version === got.latest) ? [{ version: got.latest, date: '', notes: [] }].concat(got.items) : got.items;
      if (!items.length) { say('還沒有更新紀錄。'); return; }
      log.replaceChildren(...items.map((it) => h('div', { class: 'log-ver' },
        h('h4', null, it.version + (it.date ? '（' + it.date + '）' : ''),
          it.version === cur ? h('span', { class: 'log-cur' }, '當前版本') : null,
          got.newer && it.version === got.latest ? h('button', { type: 'button', class: 'primary', id: 'btn-log-get', onclick: BC.ui.guard(() => BC.app.downloadRelease(got.latest)) }, '立即更新') : null),
        it.notes.length ? h('ul', null, it.notes.map((n) => li(n))) : null)));
    };
    const tabs = [['使用說明', guide, 'tab-help-guide'], ['更新紀錄', log, 'tab-help-log']].map(([text, pane, id]) => ({ pane, btn: h('button', { type: 'button', id }, text) }));
    const show = (tab) => {
      for (const t of tabs) { t.pane.hidden = t !== tab; t.btn.classList.toggle('on', t === tab); }
      if (tab.pane === log) loadLog();
    };
    for (const t of tabs) t.btn.onclick = () => show(t);
    show(tabs[0]);
    dialog('使用說明', h('div', null, h('div', { class: 'help-tabs' }, tabs.map((t) => t.btn)), guide, log), []);
  }

  BC.dialogs = { importWizard, projects, dicts, tm, reference, addTerm, myTerms, exportMenu, help, syncGuide };
})(globalThis.BC = globalThis.BC || {});
