// 主程序：稿件的打開與保存、詞庫的加載與定期更新、導出。
// 保存分兩層：修改先寫進瀏覽器內的備份（IndexedDB，離開格子或停止輸入幾秒後），
// 磁盤上的進度文件（CSV）每隔幾分鐘寫一次，Ctrl+S、導出前、切換稿件前立刻寫。
// 進度文件和備份內容不一致、又無法判斷誰是對的時，一律詢問使用者，不自動覆蓋。
(function (BC) {
  'use strict';
  const { h, toast, guard, download, fmtTime, fmtWhen, stamp } = BC.ui;
  const X = BC.xlsx, ck = BC.checker, store = BC.store, disk = BC.disk, wd = BC.workdir;
  const UPDATE_MS = BC.config.updateMs;   // 詞庫多久檢查一次更新
  const SAVE_DELAY = BC.config.saveDelayMs;   // 還停在格子裡時，停止輸入多久後寫入瀏覽器備份
  const DISK_MS = BC.config.diskMs;           // 有修改還沒存進進度文件時，最多隔多久寫一次
  const RETRY_MS = 30 * 1000;         // 上一次沒寫成功時，隔多久再試
  const SNAP_MS = 30 * 60 * 1000;     // 定時留一個還原點
  const SNAP_KEEP = 6;                // 定時還原點留幾個
  const SNAP_KEEP_SAFE = 3;           // 換用進度文件、退回版本之前自動留的還原點另外留幾個，不和定時的搶名額

  // mtime：我們最後一次讀或寫進度文件後，文件的修改時間。寫入前若發現它變了，說明文件被別的程序改過
  // outside：進度文件不在目前的存檔文件夾裡；foreign：這個文件其實是另一份稿件的
  const newDisk = (handle, granted) => ({ handle: handle || null, granted: !!granted, ready: false, rev: -1, time: 0, error: '', mtime: 0, outside: false, foreign: false });
  const S = {
    proj: null, rows: [], C: null, T: null, tm: null, active: null,
    filter: 'all', speaker: '', fja: '', fzh: '', ffile: '', fcolor: '', affected: null,   // 各項篩選條件
    errDict: null, errMeta: { time: 0 }, terms: null,
    mine: [], mineConflicts: null,     // 自己登記的術語，以及其中和統一表譯名不同的
    find: null, dups: null,            // 查找欄的狀態（find.js 設）、重複句分組（grid.js 設）
    tmStamp: 0,                        // 加一就讓各行記著的相似句結果作廢
    lastPull: 0, pullError: false, denied: false,   // 上次取詞庫的時間、打開時沒取到、後台不認這個項目
    deniedAsks: 0,   // 後台連續幾次不認這個項目
    checkUrl: '',    // 稿檢頁的地址（後台給的；沒給就沒有頂欄上的入口）
    // quiet：後台更新詞庫期間為 true，refreshChecks 只重新標色、不重新套用篩選（見 autoUpdate）。
    // 它是跨 await 的全局旗標：這段期間別處觸發的 refreshChecks（例如使用者改本地術語）同樣不會重新套用篩選，這是已知情況
    quiet: false,
    snapMark: '', snapSafe: false,     // 上一個還原點的「稿件 id:內容指紋」，以及它是不是保命還原點
    disk: newDisk(null, false),
    onEdit, onCommit, onLock: () => syncFilterOptions(), onFilter: () => applyFilter(), onGhost: () => guard(toggleGhost)(),
  };
  const EMPTY_ERR = { err: {}, warn: {}, repeat: [], transhint: {} };
  // 後台不認這個項目或密鑰（或表格沒寫對）時只說這一句：不解釋原因，不讓人猜
  const DENIED = '項目非法，請聯絡負責人。';
  const OFFLINE = '連不上，請稍後再試。';
  const NOT_BACKED_UP = '⚠ 譯文沒能保存。請不要關閉頁面，並聯絡負責人。';
  const errText = (e) => (e && e.message) || String(e);
  const dirty = new Set();
  let saveTimer = 0, barTimer = 0, diskTimer = 0, diskRun = null, diskPending = false, releaseLock = null;
  let flushChain = Promise.resolve(), uiLocks = 0;
  let backupFailed = false;   // 最近一次寫瀏覽器備份失敗：此時備份比界面上的內容舊

  // 一行要保存的內容：r 表格裡的行號；ja 原文；zh 目前的譯文；zh0 導入時的譯文（校對、回看時用來比對差異）；v1 初翻、v2 校對、v3 回看留檔（導入時的內容）；
  // note 備註、note0 導入時的備註；lock 鎖定；tag 標籤；dup 重複標記；file 路線；ref 參考譯文；color 顏色；seen 看過
  const plain = (row) => ({ r: row.r, ja: row.ja, zh: row.zh, zh0: row.zh0, v1: row.v1, v2: row.v2, v3: row.v3, note: row.note, note0: row.note0, lock: !!row.lock, tag: row.tag, dup: row.dup, file: row.file, ref: row.ref, color: row.color, seen: !!row.seen });
  const record = (pid) => (row) => Object.assign({ pid, i: row.i }, plain(row));
  const str = (v) => (v == null ? '' : String(v));
  // 每一行都記著自己屬於哪份稿件，保存時據此核對，不會寫進別的稿件
  const runtime = (pid) => (r, i) => ({ pid, i, r: r.r, ja: str(r.ja), zh: str(r.zh), zh0: str(r.zh0), v1: str(r.v1), v2: str(r.v2), v3: str(r.v3), note: str(r.note), note0: str(r.note0), lock: !!r.lock, tag: str(r.tag), dup: str(r.dup), file: str(r.file), ref: str(r.ref), color: str(r.color), seen: !!r.seen });

  /** 加載、同步期間鎖住表格（鼠標和鍵盤都不能操作），避免在數據替換的瞬間打字 */
  function lockUi(on) {
    uiLocks = Math.max(0, uiLocks + (on ? 1 : -1));
    if (on && document.activeElement && document.activeElement.blur) document.activeElement.blur();
    document.body.classList.toggle('loading', uiLocks > 0);
    paintBlocker();   // 解鎖後如果進度文件還不能寫，說明框要跟著出來
  }

  const MISSING = '找不到進度文件，它可能被刪除、改名或移走了';
  const canWrite = () => !!(S.proj && S.disk.handle && S.disk.granted && S.disk.ready);
  /** 進度文件還不能寫（沒有文件、沒有許可、核對沒通過）：這時不能翻譯，否則譯文只會留在瀏覽器裡 */
  const blocked = () => !!S.proj && !canWrite();
  function paintBlocker() {
    const d = S.disk, on = blocked() && uiLocks === 0;
    let text = '', btn = '';
    if (on && !d.handle) { text = '這份稿件還沒有存進存檔文件夾，存好之後才能接著翻。'; btn = '存進存檔文件夾'; }
    else if (on && !d.granted) { text = '要先允許工具寫入存檔文件夾，才能接著翻。重開瀏覽器後需要再允許一次。'; btn = '允許'; }
    else if (on && d.error) { text = '進度文件需要先處理：' + d.error; btn = '處理'; }
    const box = document.getElementById('blocker');
    box.hidden = !text;
    document.getElementById('blocker-text').textContent = text;
    document.getElementById('blocker-btn').textContent = btn;
    const work = document.getElementById('work');
    if (blocked() && !work.inert && work.contains(document.activeElement)) document.activeElement.blur();
    work.inert = uiLocks > 0 || blocked();
  }

  /** 譯文內容的指紋：用來判斷進度文件和備份是否相同、有沒有被別的程序改過 */
  function contentHash(rows) {
    let v = 2166136261;
    const mix = (s) => {
      for (let i = 0; i < s.length; i++) v = Math.imul(v ^ s.charCodeAt(i), 16777619) >>> 0;
      v = Math.imul(v ^ 0x1f, 16777619) >>> 0;
    };
    // 「看過」（校對、回看的進度記錄）不算進去：它不是稿件的內容。算進去的話，兩邊只是各自多看了幾行，
    // 就會被當成「兩邊都改過」而彈出詢問，使用者選錯一邊會把另一邊真正的修改蓋掉。它另外按「兩邊合起來」處理（見 syncDisk）。
    // 這個算法必須和 1.0 完全一樣：瀏覽器裡存著 1.0 算出來的比對基準
    for (const r of rows) { mix(String(r.r)); mix(str(r.zh)); mix(str(r.note)); mix(r.lock ? '1' : ''); mix(str(r.ref)); }
    return rows.length + ':' + v.toString(16);
  }

  // ---------- 保存 ----------
  const needsWrite = () => canWrite() && (diskTimer !== 0 || S.disk.rev !== (S.proj.rev || 0) || !!S.disk.error);

  function paintSaved() {
    const el = document.getElementById('saved');
    paintBlocker();
    if (!S.proj) { el.textContent = ''; return; }
    const d = S.disk;
    let text, level = '';
    if (!disk.supported) { text = '⚠ ' + BC.ui.UNSUPPORTED; level = 'warn'; }
    else if (!d.handle) { text = '⚠ 還沒有存進存檔文件夾，點此保存'; level = 'warn'; }
    else if (!d.granted) { text = '⚠ 還不能保存，點此允許寫入「' + d.handle.name + '」'; level = 'warn'; }
    else if (!d.ready && d.error) { text = '✖ 進度文件有問題，點此處理'; level = 'bad'; }
    else if (!d.ready) { text = '正在核對進度文件… ' + d.handle.name; }
    else if (d.error) { text = '✖ 沒保存成功，點此重試'; level = 'bad'; }
    else if (diskRun) { text = '保存中… ' + d.handle.name; }
    else if (dirty.size || diskTimer || d.rev !== (S.proj.rev || 0)) { text = '● 有修改未保存到文件' + (d.time ? '（上次 ' + fmtWhen(d.time) + '）' : '') + '　Ctrl+S 保存'; level = 'pending'; }
    else { text = '✔ 已保存 ' + d.handle.name + '　' + fmtWhen(d.time); level = 'ok'; }
    if (d.handle && d.outside) text += '（不在存檔文件夾裡）';
    el.textContent = text;
    el.className = 'saved ' + level;
    // 懸浮提示跟著狀態走：字太長被截掉時，完整的內容在這裡看得到
    el.title = level === 'ok' ? '已經存進進度文件。點擊可以立即再存一次（Ctrl+S）' : level === 'pending' ? '點擊立即保存（Ctrl+S）' : text;
  }

  const fileData = () => ({ rev: S.proj.rev || 0, savedAt: Date.now(), project: S.proj, rows: S.rows.map(plain) });
  const putFileState = (pid, hash, time) => store.put('kv', { hash, time }, 'fileState:' + pid);

  /** 寫入瀏覽器備份。同一時間只跑一個；成功才遞增版本號，並排程寫入進度文件。 */
  function flush() {
    clearTimeout(saveTimer);
    saveTimer = 0;
    flushChain = flushChain.then(doFlush, doFlush);
    return flushChain;
  }
  async function doFlush() {
    if (!dirty.size || !S.proj) return;
    const proj = S.proj;
    const rows = [...dirty].filter((r) => r.pid === proj.id);
    dirty.clear();
    if (!rows.length) return;
    const rev = (proj.rev || 0) + 1;
    try {
      await store.saveRows(Object.assign({}, proj, { rev }), rows.map(record(proj.id)));
      proj.rev = rev;
      backupFailed = false;
    } catch (e) {
      backupFailed = true;
      if (S.proj === proj) rows.forEach((r) => dirty.add(r));
      console.error('瀏覽器備份寫入失敗', e);
      toast('⚠ 臨時備份沒寫成。請按 Ctrl+S，先不要關閉頁面，並聯絡負責人。', 'error');
      return;
    }
    if (S.proj === proj) scheduleDisk();
  }

  /** 把目前稿件寫進進度文件。同一時間只跑一個寫入，期間有新修改就在結束後再寫一次。 */
  function writeDisk() {
    clearTimeout(diskTimer);
    diskTimer = 0;
    if (!canWrite()) { paintSaved(); return Promise.resolve(); }
    if (diskRun) { diskPending = true; return diskRun; }
    const d = S.disk, proj = S.proj;
    diskRun = (async () => {
      do {
        diskPending = false;
        await flush();            // 先確保備份是最新的，進度文件不會比備份新
        for (let k = 0; k < 2 && dirty.size && !backupFailed; k++) await flush();   // 寫備份的當口又打了字：再補一次
        if (S.disk !== d || S.proj !== proj || !canWrite()) break;
        // 上面寫備份時順帶排了下一次寫文件，而這一次就會把那些內容寫進去：取消它，免得寫完還顯示「未保存」
        clearTimeout(diskTimer); diskTimer = 0;
        const data = fileData();
        const behind = backupFailed;   // 備份沒寫成：文件會比備份新
        try {
          // 寫入前確認文件沒有被別的程序（Excel、雲端同步等）改過；改過就停下來重新核對，不覆蓋
          if (d.mtime && (await disk.mtime(d.handle)) !== d.mtime) {
            d.ready = false;
            setTimeout(() => { if (S.disk === d) syncDisk().catch((e) => toast(BC.ui.explain(e), 'error', true)); }, 0);
            break;
          }
          await disk.write(d.handle, data);
          d.mtime = await disk.mtime(d.handle);
          d.rev = data.rev; d.time = data.savedAt; d.error = '';
          // 正常情況把這次寫入的內容記為比對基準。備份沒寫成時不記：
          // 否則下次打開會判成「只有瀏覽器這邊改過」，拿較舊的備份去蓋掉文件。不記基準，下次內容不同時就會先詢問
          if (behind) await store.del('kv', 'fileState:' + proj.id);
          else await putFileState(proj.id, contentHash(data.rows), data.savedAt);
        } catch (e) {
          const first = !d.error;
          if (e && e.name === 'NotAllowedError') d.granted = false;
          if (e && e.name === 'NotFoundError') {
            // 翻譯途中文件被刪除、改名或移走：重試也沒用，停下來讓使用者處理，不能讓譯文只留在瀏覽器裡
            d.ready = false; d.error = MISSING;
            toast(backupFailed ? NOT_BACKED_UP : MISSING + '。剛才的譯文還在這台電腦裡的備份中，請點表格中間的「處理」。', 'error');
            break;
          }
          d.error = BC.ui.explain(e);
          console.warn('寫進度文件失敗', e);
          // 按實際情況說：備份也沒寫成時，譯文哪裡都沒有；許可被收回時不會自動重試，要使用者點「允許」
          if (first) toast(backupFailed ? NOT_BACKED_UP
            : e && e.name === 'QuotaExceededError' ? '⚠ 沒能寫進進度文件：磁盤空間不足，請聯絡負責人。顯示「已保存」前不要關閉頁面。'
            : !d.granted ? '⚠ 沒能寫進進度文件。請點表格中間的「允許」；顯示「已保存」前不要關閉頁面。'
              : '⚠ 沒能寫進進度文件，譯文暫時只在瀏覽器裡。請關掉正開著它的 Excel，工具會自動重試。顯示「已保存」前不要關閉頁面。', 'error');
          break;
        }
      } while (diskPending && S.disk === d);
    })().finally(() => { diskRun = null; diskPending = false; paintSaved(); });
    paintSaved();
    return diskRun;
  }
  /** 排一次寫入進度文件。已經排了就不往後推：持續輸入時也保證每隔 DISK_MS 寫一次。 */
  function scheduleDisk() {
    if (!canWrite()) { clearTimeout(diskTimer); diskTimer = 0; }
    else if (!diskTimer) diskTimer = setTimeout(writeDisk, DISK_MS);
    paintSaved();
  }

  /** 立刻把所有未保存的修改寫完（Ctrl+S、切換稿件、導出前、關閉頁面前、寫入失敗後的重試都用這個） */
  async function saveNow() {
    await flush();
    if (needsWrite() || diskRun) await writeDisk();
    paintSaved();
  }
  const pendingSave = () => dirty.size > 0 || needsWrite() || !!diskRun;

  let findTimer = 0;
  function onEdit(row) {
    dirty.add(row);
    // 查找欄開著時，稿件改了要跟著重數（稍等一下再數，免得每打一個字都數一遍）
    if (BC.find.isOpen()) { clearTimeout(findTimer); findTimer = setTimeout(() => BC.find.sync(), 300); }
    scheduleDisk();   // 寫文件的倒計時從第一處修改算起（裡面會順帶刷新保存狀態）
    if (!saveTimer) saveTimer = setTimeout(flush, SAVE_DELAY);   // 已經排了就不往後推：一直打字也每隔 SAVE_DELAY 寫一次備份
    clearTimeout(barTimer);
    barTimer = setTimeout(updateBar, 300);
  }

  /** 離開格子且內容有變：記一條修改記錄，並立刻寫進瀏覽器備份 */
  function onCommit(row, oldValue) {
    flush();
    store.addHistory({ pid: row.pid, i: row.i, t: Date.now(), zh: oldValue }).catch((e) => console.error('歷史紀錄寫入失敗', e));
  }

  /** 整份稿件重新存一次（加載參考譯文等大量變更後使用） */
  async function saveAllRows() {
    for (const row of S.rows) dirty.add(row);
    await saveNow();
  }
  /** 稿件設置變更後保存 */
  async function saveProject() {
    const rev = (S.proj.rev || 0) + 1;
    await store.put('projects', Object.assign({}, S.proj, { rev }));
    S.proj.rev = rev;
    scheduleDisk();
  }

  // ---------- 定時保存與還原點 ----------
  /** 每 30 秒看一次：上次沒寫成功的再試；正常排著隊等寫入的不提前寫 */
  function retrySave() {
    if (!S.proj) return;
    if (dirty.size && !saveTimer) flush();   // 瀏覽器備份上次沒寫成
    if (!canWrite()) return;
    if (S.disk.error) saveNow().catch((e) => console.error('定時保存失敗', e));
    else if (S.disk.rev !== (S.proj.rev || 0) && !diskTimer && !diskRun) scheduleDisk();
  }

  /** 組一筆還原點紀錄：t 是時間，safe 表示保命還原點 */
  const snapRecord = (proj, rows, t, safe) => ({ pid: proj.id, t, done: rows.filter((r) => r.zh).length, zh: rows.map((r) => str(r.zh)), note: rows.map((r) => str(r.note)), lock: rows.map((r) => !!r.lock), safe });

  /** 留一個還原點；內容和上一個相同就不重複留。safe=true 表示保命還原點（大改動之前留的），這時留不成會拋錯。 */
  async function snapshot(safe) {
    if (!S.proj) return;
    const proj = S.proj, mark = proj.id + ':' + contentHash(S.rows);
    // 內容沒變就不重複留。但大改動之前要的是「保命」還原點：上一個若只是定時留的（很快會被擠掉），仍要再留一個
    if (S.snapMark === mark && (safe !== true || S.snapSafe)) return;
    try {
      await store.addSnapshot(snapRecord(proj, S.rows, Date.now(), safe === true), SNAP_KEEP, SNAP_KEEP_SAFE);
      S.snapMark = mark;
      S.snapSafe = safe === true;
    } catch (e) {
      console.error('還原點寫入失敗', e);
      if (safe === true) throw new Error('沒能留下還原點，已取消操作。請聯絡負責人。');
    }
  }

  /** 整批改了譯文之後：舊的相似句結果和整批貼入的撤銷作廢，全部行重查一遍（重複句的標記要看其他行，不能只重畫改動的行），再保存 */
  function recheckAndSave() {
    BC.grid.bumpTm();
    BC.multi.invalidate();
    BC.grid.recheckAll();
    return saveNow();
  }

  /** 退回到某個還原點：先替目前狀態留一個還原點（留不成就不做），再套用 */
  async function restoreSnapshot(snap) {
    if (snap.pid !== S.proj.id || snap.zh.length !== S.rows.length) throw new Error('這個還原點和目前的稿件對不上，無法還原');
    lockUi(true);
    try {
      await saveNow();
      await snapshot(true);
      let n = 0;
      S.rows.forEach((row, i) => {
        const zh = str(snap.zh[i]);
        const note = snap.note ? str(snap.note[i]) : row.note;   // 舊的還原點沒有記備註、鎖定，這兩項保持不變
        const lock = snap.lock ? !!snap.lock[i] : !!row.lock;
        if (zh === row.zh && note === row.note && lock === !!row.lock) return;
        if (zh !== row.zh) row.seen = false;   // 譯文退回了別的內容：這一行等於沒看過，不能還打著勾
        row.zh = zh;
        row.note = note;
        row.lock = lock;
        BC.grid.syncTm(row);
        dirty.add(row);
        n++;
      });
      await recheckAndSave();
      applyFilter(); updateBar();
      return n;
    } finally { lockUi(false); }
  }

  // ---------- 進度文件 ----------
  /** 改用進度文件的內容。先替目前狀態留還原點，留不成就不做。 */
  async function adoptFile(data) {
    await snapshot(true);
    const proj = S.proj, rev = (proj.rev || 0) + 1;
    // 進度文件裡沒有的列（舊版文件，或在 Excel 裡被刪掉）沿用目前的內容，不當成被清空
    const has = new Set(data.fields || []);
    const keep = ['zh0', 'v1', 'v2', 'v3', 'note', 'note0', 'lock', 'tag', 'dup', 'file', 'ref', 'color'].filter((f) => !has.has(f));
    const rows = data.rows.map((r, i) => {
      const merged = Object.assign({}, r);
      for (const f of keep) merged[f] = S.rows[i][f];
      // 「看過」：文件裡記著看過的算看過；這台電腦上看過的，只有譯文沒被換掉的行才繼續算——別處改過的譯文，這邊其實還沒看過
      merged.seen = (has.has('seen') && !!r.seen) || (!!S.rows[i].seen && str(r.zh) === S.rows[i].zh);
      return runtime(proj.id)(merged, i);
    });
    await store.replaceRows(Object.assign({}, proj, { rev }), rows.map(record(proj.id)));
    proj.rev = rev;
    S.rows = rows;
    remount();
  }

  /** 把進度文件裡的內容留成一個保命還原點（要用別的內容蓋掉它之前） */
  async function snapshotOfFile(proj, rows) {
    await store.addSnapshot(snapRecord(proj, rows, Date.now() + 1, true), SNAP_KEEP, SNAP_KEEP_SAFE);
    S.snapMark = '';   // 多了一個保命點，舊的可能被擠掉：下次要留還原點時不能再當作「已經留過」
  }

  /**
   * 要覆蓋一個進度文件之前，先保住它原本的內容，任何一步失敗就拋錯（調用方不覆蓋）：
   * 讀得懂而且行數對得上，就留成還原點；讀不懂或對不上（還原點放不下），就在存檔文件夾裡原樣另存一份。
   * 文件已經不在或是空的，就沒有東西要保。返回一句說明，告訴使用者原本的內容放在哪。
   */
  async function keepBeforeOverwrite(handle, proj) {
    let file;
    try { file = await handle.getFile(); } catch (e) { if (e && e.name === 'NotFoundError') return ''; throw e; }
    if (!file.size) return '';
    let data = null;
    try { data = await disk.read(handle); } catch (e) { /* 讀不懂：data 仍是 null */ }
    // 還原點是按行存的：行號和原文都對得上才放得進去
    const fits = data && data.rows.length === S.rows.length && data.rows.every((r, i) => r.r === S.rows[i].r && r.ja === S.rows[i].ja);
    if (fits) { await snapshotOfFile(proj, data.rows); return '文件原本的內容已留在還原點裡'; }
    if (!wd.ready()) throw new Error('沒能備份原來的文件，所以沒有覆蓋。請先選好存檔文件夾。');
    const copy = await wd.saveCopy(handle.name.replace(/\.csv$/i, '') + '_覆蓋前_' + stamp() + '.csv', await file.arrayBuffer());
    return '文件原本的內容已另存為「' + copy + '」';
  }

  /** 進度文件和瀏覽器備份都改過、無法自動判斷時，請使用者決定 */
  function askDiverged(data, why) {
    const DIFF_SHOW = 8;
    const differ = data.rows.map((r, i) => ({ r, mine: S.rows[i] })).filter(({ r, mine }) => str(r.zh) !== mine.zh || str(r.note) !== mine.note || !!r.lock !== !!mine.lock);
    // 兩邊各截一段來看；差異在後面時從第一個不同的字附近開始截，不然兩行看起來一模一樣
    const flat = (t) => str(t).replace(/\n/g, '⏎');
    const cutAt = (t, from) => { const one = flat(t); if (one === '') return '（空）'; const s = Math.max(0, from - 12); return (s ? '…' : '') + one.slice(s, s + 40) + (one.length > s + 40 ? '…' : ''); };
    const firstDiff = (x, y) => { const p = flat(x), q = flat(y); let k = 0; while (k < p.length && k < q.length && p[k] === q[k]) k++; return k; };
    const what = ({ r, mine }) => (str(r.zh) !== mine.zh ? ['譯文', mine.zh, r.zh] : str(r.note) !== mine.note ? ['備註', mine.note, r.note] : ['鎖定', mine.lock ? '已鎖定' : '未鎖定', r.lock ? '已鎖定' : '未鎖定']);
    const list = h('div', { class: 'diff-list' }, differ.slice(0, DIFF_SHOW).map((d) => {
      const [kind, here, there] = what(d);
      return h('div', { class: 'diff-item' }, h('b', null, '行號 ' + d.mine.r + '　' + kind), h('div', null, '這台電腦裡的備份：' + cutAt(here, firstDiff(here, there))), h('div', null, '進度文件：' + cutAt(there, firstDiff(here, there))));
    }));
    const reason = why === 'older' ? '這個文件比上次保存的舊，請看下面的差異再決定。'
      : why === 'outside' ? '這個文件在工具之外被改過（例如用 Excel 打開後保存）。Excel 可能會改壞一些內容，請看下面的差異再決定。'
        : '可能的原因：從別台電腦帶回來、打開的是較早的備份，或上次關閉前最後幾分鐘的修改還沒存進文件（這種情況這台電腦裡的備份較新）。';
    return new Promise((resolve) => {
      const body = h('div', { class: 'form' },
        h('div', null, '進度文件「' + S.disk.handle.name + '」和這台電腦裡的備份不一樣，共有 ' + differ.length + ' 行不同。'),
        h('div', { class: 'muted' }, reason + '進度文件最後由本工具保存的時間：' + fmtTime(data.savedAt) + '。'),
        list,
        differ.length > DIFF_SHOW ? h('div', { class: 'muted' }, '還有 ' + (differ.length - DIFF_SHOW) + ' 行不同，這裡只列前 ' + DIFF_SHOW + ' 行。') : null,
        h('div', { class: 'muted' }, '不論選哪一邊，另一邊的內容都會留在還原點裡，選錯了可以退回。暫時不想決定可以直接關閉，工具在你決定前不會寫入這個文件。'));
      const d = BC.ui.dialog('進度文件和這台電腦裡的備份不同', body, [
        { text: '用這台電腦的備份（覆蓋進度文件）', onclick: (close) => { resolve('local'); close(); } },
        { text: '用進度文件的內容', onclick: (close) => { resolve('file'); close(); } }]);
      d.el.addEventListener('close', () => resolve(null));
    });
  }

  /** 進度文件和備份核對通過：記下文件狀態，並把這份內容記為比對基準 */
  function markSynced(d, proj, hash, savedAt) {
    d.ready = true; d.rev = proj.rev || 0; d.time = savedAt || Date.now();
    return putFileState(proj.id, hash, d.time);
  }

  /** 讓進度文件和瀏覽器備份對齊。完成前不會寫入進度文件；有疑問時停下來等使用者處理。 */
  async function syncDisk() {
    const d = S.disk, proj = S.proj;
    if (!proj || !d.handle || !d.granted) { paintSaved(); return; }
    const stale = () => S.disk !== d || S.proj !== proj;
    d.ready = false; d.error = ''; d.foreign = false;
    paintSaved();
    lockUi(true);
    try {
      await flush();
      let data;
      try { data = await disk.read(d.handle); d.mtime = await disk.mtime(d.handle); }
      catch (e) { if (!stale()) d.error = e && e.name === 'NotFoundError' ? MISSING : BC.ui.explain(e); return; }
      if (stale()) return;
      if (!data) { d.ready = true; await writeDisk(); return; }
      if (data.project.id !== proj.id) { d.error = '這個文件屬於另一份稿件「' + str(data.project.name) + '」'; d.foreign = true; return; }
      if (data.rows.length !== S.rows.length || data.rows.some((r, i) => r.r !== S.rows[i].r || r.ja !== S.rows[i].ja)) {
        d.error = '進度文件的行號或原文和這份稿件對不上，文件可能被改動過';
        return;
      }
      const fileHash = contentHash(data.rows), localHash = contentHash(S.rows);
      if (fileHash === localHash) {
        // 內容一樣；「看過」的記錄可能不一樣（另一台電腦上多看了幾行，或這邊看了還沒寫進文件）：兩邊合起來，誰看過都算看過
        let gained = false, behind = false;
        S.rows.forEach((row, i) => {
          const inFile = !!data.rows[i].seen;
          if (inFile && !row.seen) { row.seen = true; dirty.add(row); BC.grid.refreshRow(row); gained = true; }
          else if (row.seen && !inFile) behind = true;
        });
        await markSynced(d, proj, fileHash, data.savedAt);
        if (gained) { await flush(); updateBar(); }
        if (gained || behind) scheduleDisk();   // 文件裡的記錄不全：照常的節奏補寫一次
        return;
      }
      const base = (await store.get('kv', 'fileState:' + proj.id)) || {};
      if (stale()) return;
      let use = base.hash === fileHash ? 'local' : base.hash === localHash ? 'file' : null;   // 只有一邊動過時用動過的那邊
      // 只有文件變了，也不一定能直接用：工具每次保存都會更新文件裡的保存時間，
      // 時間沒有變新，說明它不是被本工具改的（Excel 會把 = + - @ 開頭的內容改壞），或者是被換成了舊的版本
      let why = '';
      if (use === 'file' && base.time && !(data.savedAt > base.time)) { why = data.savedAt < base.time ? 'older' : 'outside'; use = null; }
      const asked = !use;
      if (!use) use = await askDiverged(data, why);
      if (stale()) return;
      if (!use) { d.error = '進度文件和這台電腦裡的備份不同，還沒決定用哪一份'; return; }
      if (use === 'file') {
        await adoptFile(data);
        await markSynced(d, proj, fileHash, data.savedAt);
        if (!asked) toast('進度文件在別處被修改過（' + fmtTime(data.savedAt) + ' 保存），已加載進度文件的內容；原本的內容留在還原點裡');
      } else {
        if (asked) {
          await snapshot(true);
          // 使用者選了用瀏覽器裡的內容：進度文件原本的內容也留一個還原點，選錯了還能退回
          await snapshotOfFile(proj, data.rows);
        }
        d.ready = true;
        await writeDisk();
      }
    } catch (e) {
      if (!stale()) d.error = BC.ui.explain(e);
      throw e;
    } finally { lockUi(false); paintSaved(); }
  }

  /** 要當新進度文件的位置如果已經有內容（例如另一份稿件的文件），不能拿來當新的進度文件，避免覆蓋 */
  async function assertFreshFile(handle) {
    let has = false;
    try { has = (await (await handle.getFile()).text()).trim() !== ''; } catch (e) { has = false; }
    if (has) throw new Error('「' + handle.name + '」已經有內容了。為避免覆蓋，請另外取一個文件名。');
  }

  /** 存檔文件夾還不能用時，請使用者選擇或允許（要由點擊觸發）。返回是否可用。 */
  async function ensureWorkDir() {
    if (wd.ready()) return true;
    const ok = wd.state().has ? await wd.grant() : await wd.choose();
    paintWelcome().catch((e) => console.error(e));
    if (ok && S.proj) await syncMine(S.proj);   // 術語文件裡的現在才讀得到
    return ok;
  }

  /** 替還沒有進度文件的稿件在存檔文件夾裡建立一個 */
  async function attachNew() {
    if (!(await ensureWorkDir())) return;
    // 文件夾裡已經有同名的進度文件（屬於別的稿件）：換一個帶序號的名字，不去動它
    const name = await wd.freeName(S.proj.name);
    const handle = await wd.csv(name, true);
    await assertFreshFile(handle);
    const buf = await store.get('files', S.proj.id);
    if (buf) wd.saveSource(name, buf).catch((e) => console.error('表格副本寫入失敗', e));
    await store.put('kv', handle, 'fileHandle:' + S.proj.id);
    await store.del('kv', 'fileState:' + S.proj.id);
    S.disk = newDisk(handle, true);
    await syncDisk();
  }

  /** 把進度不在存檔文件夾裡（或進度文件已經不能用）的稿件，用這台電腦裡的備份在存檔文件夾另存一份，然後打開。
   *  force=true：使用者已經明確選擇用備份，不再比對原來的文件。 */
  let moving = false;
  async function moveIntoWorkDir(id, force) {
    if (moving) return;
    if (!wd.ready()) throw new Error('請先選擇或允許使用存檔文件夾');
    moving = true;
    lockUi(true);
    const same = !!(S.proj && S.proj.id === id);
    let held = null, detached = false, handle;
    try {
      if (S.proj) await saveNow();
      if (same && dirty.size) throw new Error('這份稿件還有修改沒有存好，請稍後再試');
      // 先拿到這份稿件的鎖：別的標籤頁正開著它時不能動，否則兩邊會各寫各的
      held = same ? null : await lockProject(id);
      const proj = await store.get('projects', id);
      if (!proj) throw new Error('找不到這份稿件');
      const rows = (await store.rows(id)).map(runtime(id));
      // 原來的進度文件如果還讀得到、內容又和備份不同，不能悄悄用備份頂替它
      const before = await store.get('kv', 'fileHandle:' + id);
      if (before && force !== true) {
        let other = null;
        await disk.permission(before, true);   // 重開瀏覽器後要再允許一次才讀得到
        try { other = await disk.read(before); }
        catch (e) {
          // 文件已經不在：只能用備份。其他原因（沒有許可、被別的程序佔用、內容讀不懂）不能當成沒有這個文件，要問過才用備份
          if (!(e && e.name === 'NotFoundError')) console.error('讀不到原來的進度文件', e);
          if (!(e && e.name === 'NotFoundError') && !confirm('讀不到這份稿件原來的進度文件「' + before.name + '」，沒法確認它和這台電腦裡的備份是不是一樣。\n如果那個文件比較新，請按「取消」，把它複製進存檔文件夾，再從「我的稿件」打開。\n\n仍然只用這台電腦裡的備份另存嗎？')) throw new Error('已取消，沒有另存');
        }
        if (other && other.project.id === id && contentHash(other.rows.map(runtime(id))) !== contentHash(rows)) {
          throw new Error('這份稿件原來的進度文件「' + before.name + '」和這台電腦裡的備份不一樣，不能直接另存。請把那個文件複製進存檔文件夾，再從「我的稿件」打開它，工具會問你用哪一份。');
        }
      }
      // 正開著的話先和原來的文件脫開，這期間不會再有東西寫進去
      if (same) { clearTimeout(diskTimer); diskTimer = 0; S.disk = newDisk(null, false); detached = true; paintSaved(); }
      const name = await wd.freeName(proj.name);
      handle = await wd.csv(name, true);
      await assertFreshFile(handle);
      const savedAt = Date.now();
      await disk.write(handle, { rev: proj.rev || 0, savedAt, project: proj, rows: rows.map(plain) });
      // 文件寫好之後才改指向；並把剛寫的內容記為比對基準，打開時不會再詢問
      await store.put('kv', handle, 'fileHandle:' + id);
      await putFileState(id, contentHash(rows), savedAt);
      const buf = await store.get('files', id);
      if (buf) await wd.saveSource(name, buf).catch((e) => console.error('表格副本寫入失敗', e));
    } catch (e) {
      if (held) held();
      if (detached) await openProject(id).catch((err) => console.error(err));   // 沒成功：回到原來的狀態
      throw e;
    } finally { moving = false; lockUi(false); }
    await openProject(id, held);
    toast('已把這份稿件存進存檔文件夾：' + handle.name);
  }

  /** 進度文件有問題時讓使用者選擇處理方式 */
  function fixDisk() {
    const d = S.disk;
    BC.ui.dialog('進度文件需要處理', h('div', { class: 'form' },
      h('div', null, '「' + d.handle.name + '」：' + d.error),
      // 備份沒寫成時，不能說「備份是你上次翻到的內容」
      backupFailed ? h('div', { class: 'export-warn' }, NOT_BACKED_UP)
        : h('div', { class: 'muted' }, '在你處理之前不能繼續翻譯，工具也不會寫入這個文件。這台電腦裡另有一份備份，是你上次翻到的內容。')), [
      { text: '用備份在存檔文件夾另存一份', onclick: async (close) => { close(); await moveIntoWorkDir(S.proj.id, true); } },
      // 這個文件是另一份稿件的：不提供覆蓋，免得把那份稿件蓋掉
      d.foreign ? null : { text: '用目前的內容覆蓋這個文件', onclick: async (close) => {
        if (!confirm('確定用目前界面上的內容覆蓋「' + d.handle.name + '」嗎？文件原本的內容會被替換。')) return;
        close();
        if (S.disk !== d) return;
        const proj = S.proj;
        // 先保住文件原本的內容和目前的內容，保不住就不覆蓋
        const kept = await keepBeforeOverwrite(d.handle, proj);
        await snapshot(true);
        if (S.disk !== d || S.proj !== proj) return;
        await store.del('kv', 'fileState:' + proj.id);
        d.mtime = 0;   // 文件途中被改過：不清掉的話，寫入前的比對會一直把它擋回來
        d.ready = true; d.error = '';
        await writeDisk();
        if (kept && !S.disk.error) toast('已覆蓋。' + kept);
      } },
      { text: '重新檢查', primary: true, onclick: async (close) => { close(); await syncDisk(); } }].filter(Boolean));
  }

  /** 點擊保存狀態：沒有進度文件就建立，沒有權限就請求，有問題就處理，失敗就重試 */
  async function attachOrGrant() {
    if (!S.proj || !disk.supported) return;
    const d = S.disk;
    if (!d.handle) return attachNew();
    if (!d.granted) {
      // 進度文件在存檔文件夾裡：對整個文件夾請求一次許可，之後其他稿件就不用再點
      if (await wd.owns(d.handle)) { if (await wd.grant()) await syncMine(S.proj); paintWelcome().catch((e) => console.error(e)); }
      d.granted = await disk.permission(d.handle, true);
      if (d.granted) await syncDisk(); else paintSaved();
      if (d.granted) checkRelease().catch((e) => console.error('檢查工具版本時出錯', e));   // 進度文件能寫了：這時才輪到「必須更新」的窗口
      return;
    }
    if (!d.ready) { if (d.error) fixDisk(); return; }
    await saveNow();
  }

  /** 打開某個進度文件：這台電腦有這份稿件就接著用，沒有就照文件建立 */
  async function openFromHandle(handle) {
    const data = await disk.read(handle);
    if (!data) throw new Error('這個進度文件是空的');
    await saveNow();
    const id = data.project.id;
    const same = S.proj && S.proj.id === id;
    const held = same ? null : await lockProject(id);
    try {
      // 選的是不是這份稿件一直在用的那個文件。是的話沿用比對基準：文件沒被別處改過時，瀏覽器裡較新的內容會自動補進去
      const known = await store.get('kv', 'fileHandle:' + id);
      const sameFile = !!(known && known.isSameEntry && (await known.isSameEntry(handle).catch(() => false)));
      await store.put('kv', handle, 'fileHandle:' + id);
      if (!(await store.get('projects', id))) {
        // 這台電腦沒有這份稿件：照進度文件建立，並把文件目前的內容記為比對基準。
        // 之後核對時（授權寫入可能是更晚的事）據此分得清是哪一邊改過
        const rows = data.rows.map(runtime(id));
        await store.replaceRows(Object.assign({}, data.project, { rev: data.rev || 0 }), rows.map(record(id)));
        await putFileState(id, contentHash(rows), data.savedAt || Date.now());
      } else if (!sameFile) {
        await store.del('kv', 'fileState:' + id);   // 已有這份稿件、選的是另一個文件（例如某個備份）：不沿用舊的比對基準，內容和備份不同時一律詢問
      }
    } catch (e) { if (held) held(); throw e; }
    await openProject(id, held);
  }

  // ---------- 詞庫 ----------
  // 工具本身不帶任何項目設置和詞庫，都以雲後台為準：
  // 錯詞庫全組共用；項目的標籤和術語用 info 頁簽裡的「項目」「密鑰」去取。取到後保存在本機，定期更新。
  const api = (path) => BC.config.apiBase.replace(/\/+$/, '') + '/' + path;
  /** 某個項目在雲後台的地址；who 帶 project 和 code，tail 是後面的子路徑（可省略） */
  const projectUrl = (who, tail) => api('tool/project/' + encodeURIComponent(who.project) + '/' + encodeURIComponent(who.code) + (tail ? '/' + tail : ''));
  const remote = () => (S.proj && S.proj.remote && S.proj.remote.project && S.proj.remote.code ? S.proj.remote : null);
  // 項目的標籤來自雲後台（和術語一起取回、一起緩存）；舊版稿件裡存的標籤只在還沒取到時暫用
  const projectTags = () => (S.terms && Array.isArray(S.terms.tags) ? S.terms.tags : (S.proj && S.proj.tags) || []);

  /**
   * 查錯詞庫時用哪些項目標籤。統一階段查的是終稿：項目標籤 X 在錯詞庫裡有對應的 fin_X 時，用 fin_X 代替它
   * （fin_ 開頭的是給終稿用的那一套條目），其餘項目標籤照舊
   */
  function dictTags() {
    const tags = projectTags();
    if (!S.proj || S.proj.stage !== 'unify' || !S.errDict) return tags;
    const have = new Set();
    for (const entry of Object.values(S.errDict.err || {})) if (entry && Array.isArray(entry.tags)) for (const t of entry.tags) have.add(t);
    return tags.map((t) => (have.has('fin_' + t) ? 'fin_' + t : t));
  }
  function compileDicts() {
    S.C = ck.compile(S.errDict || EMPTY_ERR, dictTags());
    // 統一術語後面接上自己登記的（只有自己看得到）；和統一表譯名不同的會帶上說明
    const unified = S.terms ? S.terms.list : [];
    S.mineConflicts = BC.myterms.reconcile(S.mine || [], unified).conflicts;
    const all = unified.concat(BC.myterms.asTerms(S.mine, S.mineConflicts));
    S.T = all.length ? ck.compileTerms(all) : null;
  }

  // ---------- 自己登記的術語 ----------
  // 按項目存在存檔文件夾的術語文件裡（本地術語_<項目>.json；同一個項目的幾份稿件共用），換電腦時跟著文件夾走。
  // 瀏覽器裡（kv 的 myTerms:…）只暫存還沒寫進文件的改動，寫成功就清掉；平時是空的。
  // 1.2 及更早全存在瀏覽器裡：1.3 起第一次讀到時併進文件，寫成功後才清。
  // 沒有填項目的舊稿件沒有術語文件，仍舊只存在瀏覽器裡（跟著稿件走）。
  const mineKeyOf = (proj) => 'myTerms:' + (proj.remote && proj.remote.project ? 'p:' + proj.remote.project : 'm:' + proj.id);
  const mineFileOf = (proj) => (proj.remote && proj.remote.project ? wd.termsName(proj.remote.project) : null);
  const BAD_COPY = '_讀不出來';
  // 每個項目這次打開以來最後一次確定的完整清單：術語文件暫時讀不了時拿它墊底，不能讓清單縮成只剩瀏覽器裡暫存的那幾條
  const mineKnown = new Map();
  const mineWarned = new Set();
  const MINE_WARN = {
    read: '讀不到本地術語文件，目前的清單可能不完整。',
    bad: '本地術語文件讀不出來，目前的清單可能不完整。請聯絡負責人。',
    newer: '本地術語文件是新版工具寫的，請先更新工具。',
    write: '本地術語沒能寫進存檔文件夾，先留在這台電腦裡。',
  };
  /** 術語文件讀寫出了問題：同一種只提示一次，恢復正常之後再出問題會再提示 */
  function warnMine(kind, e) {
    console.error('本地術語文件：' + MINE_WARN[kind], e);
    if (mineWarned.has(kind)) return;
    mineWarned.add(kind);
    toast(MINE_WARN[kind], 'error');
  }
  const mineSig = (list) => JSON.stringify(BC.myterms.alive(list).map((t) => [t.ja, t.zh]));
  /**
   * 某個項目目前的清單：術語文件裡的，加上網盤留下的衝突副本、瀏覽器裡還沒寫進文件的。
   * file 為 null 表示這次用不了術語文件（沒有項目、存檔文件夾還不能用、或文件讀不了）：用最後一次確定的清單加瀏覽器裡的。
   * bad 不為空表示文件在、但內容讀不出來（newer：是更新的版本寫的；empty：是空的——
   * 工具從不寫空文件，空的多半是網盤正在替換它、或上次沒寫成留下的空殼，不能當成「沒有術語」）
   */
  async function readMine(proj) {
    const M = BC.myterms, key = mineKeyOf(proj), file = mineFileOf(proj);
    const pend = (await store.get('kv', key)) || [];
    const known = mineKnown.get(key) || [];
    const offline = () => ({ list: known.length ? M.merge(known, pend) : pend, pend, file: null, text: null, bad: null, copies: [] });
    if (!file || !wd.ready()) return offline();
    const project = proj.remote.project;
    let text, found;
    try { text = await wd.readText(file); found = await wd.termsCopies(project); }
    catch (e) { warnMine('read', e); return offline(); }
    let inFile = [], bad = null;
    if (text != null && !text.trim()) bad = { text, empty: true };
    else if (text != null) {
      try { inFile = M.fromFile(text); }
      catch (e) { console.error('本地術語文件的內容讀不出來', e); bad = { text, newer: !!e.newer }; }
    }
    // 文件讀不出來，或者剛才還在、現在沒有了（網盤正在替換它）：拿最後一次確定的清單墊底
    let list = (bad || text == null) && known.length ? M.merge(known, inFile) : inFile;
    // 衝突副本：確實是這個項目的才併進來（項目名可能是另一個項目名的開頭）；以前另存的壞文件、讀不出來的不算
    const copies = [];
    for (const c of found) {
      if (c.name.includes(BAD_COPY)) continue;
      try { const got = M.readFile(c.text); if (got.project !== project) continue; list = M.merge(list, got.items); copies.push(c.name); }
      catch (e) { console.error('本地術語的副本讀不出來，沒有併入：' + c.name, e); }
    }
    if (pend.length) list = M.merge(list, pend);
    return { list, pend, file, text, bad, copies };
  }
  /**
   * 改動某個項目的清單：先讀出最新的，在它上面改，再寫回術語文件，整個過程加鎖。
   * 同一個項目的兩份稿件開在兩個標籤頁時，才不會各拿各的舊清單互相蓋掉。
   * 寫不進文件時改動留在瀏覽器裡，下次能寫時再併進去。
   * byUser：這次是使用者自己登記、修改、刪除（不是重新讀一遍、記提交狀態、和統一表核對這些工具自己做的事）
   */
  const MINE_RETRY = 3;
  async function changeMineOf(proj, fn, byUser) {
    const key = mineKeyOf(proj);
    const run = async () => {
      for (let attempt = 0; ; attempt++) {
        const cur = await readMine(proj);
        const next = fn(cur.list);
        let inFile = false, moved = false;
        // 文件讀不出來時：更新的版本寫的一律不碰；其餘的只在使用者自己改了清單時才重寫（先原樣另存一份）。
        // 工具自己做的事不動它：網盤還沒同步完的文件過一會兒可能自己就好了，這時重寫會把好的那份蓋掉
        const hold = cur.bad && (cur.bad.newer || !byUser);
        if (hold && !cur.bad.empty) warnMine(cur.bad.newer ? 'newer' : 'bad', new Error('沒有重寫'));
        if (cur.file && !hold) {
          try {
            const text = BC.myterms.toFile(next, proj.remote.project);
            // 內容沒變不重寫；一條都沒有、文件也還不存在時不建空文件
            const write = !(text === cur.text || (!next.length && cur.text == null));
            // 寫之前再讀一次：從讀到現在，文件被網盤換成了別的電腦的新版本，就照新的重新合併，不能拿舊的蓋掉它。
            // 最多重來 MINE_RETRY 次；再讀和寫之間的那一瞬間瀏覽器沒有辦法守住
            if (write && attempt < MINE_RETRY && (await wd.readText(cur.file)) !== cur.text) moved = true;
            else {
              if (cur.bad && !cur.bad.empty) {
                const copy = await wd.saveCopy(cur.file.replace(/\.json$/, '') + BAD_COPY + '.json', new TextEncoder().encode(cur.bad.text));
                toast('本地術語文件讀不出來，已另存為「' + copy + '」。', 'error');
              }
              if (write) await wd.writeText(cur.file, text);
              inFile = true;
              mineWarned.clear();
            }
          } catch (e) { warnMine('write', e); }
        }
        // 重來之前把這一輪讀到的記下：下一輪要是正好讀不到文件（網盤還在換），拿它墊底，這一輪讀到的別人的詞條才不會丟
        if (moved) { mineKnown.set(key, cur.list); continue; }
        if (inFile) {
          if (cur.pend.length) await store.del('kv', key);
          // 副本的內容已經在主文件裡了：刪掉，免得每次都重新合併一遍。刪不掉不要緊，下次再試
          for (const name of cur.copies) { try { await wd.removeFile(name); } catch (e) { console.error('本地術語的副本沒能刪掉：' + name, e); } }
        } else if (next !== cur.pend) await store.put('kv', next, key);   // 沒有改動、本來就只在瀏覽器裡的不用重存
        mineKnown.set(key, next);
        if (S.proj === proj) {
          const was = mineSig(S.mine);
          S.mine = next;
          if (mineSig(next) !== was) refreshChecks();   // 別的標籤頁、別的電腦改過：原文裡的標示和右側面板要跟著變
        }
        return next;
      }
    };
    return navigator.locks ? navigator.locks.request('babacat-mine-' + key, run) : run();
  }
  /** 重新讀一遍（別的標籤頁、別的電腦可能改過），順便把瀏覽器裡還沒寫進文件的併進去 */
  const syncMine = (proj) => changeMineOf(proj, (list) => list);
  async function setMine(fn) {
    await changeMineOf(S.proj, fn, true);   // 清單有變化時裡面會重新檢查
    pushMine();   // 提交給雲後台；不等它，提交不成也不影響使用，下次更新詞庫時再試
  }
  const mineAdd = (ja, zh, row) => setMine((list) => BC.myterms.add(list, { ja, zh, by: S.proj.color || '', row: row ? row.r : 0, src: row ? row.ja : '' }));
  const mineUpdate = (id, zh) => setMine((list) => BC.myterms.update(list, id, zh));
  const mineRemove = (id) => setMine((list) => BC.myterms.remove(list, id));
  /** 統一術語表裡已經有了同樣的詞和譯名：本地這條不需要了。返回去掉的條數 */
  async function dropAdopted() {
    const unified = S.terms ? S.terms.list : [];
    if (!BC.myterms.reconcile(S.mine || [], unified).dropped) return 0;
    let dropped = 0;
    await changeMineOf(S.proj, (list) => { const r = BC.myterms.reconcile(list, unified); dropped = r.dropped; return r.list; });
    return dropped;
  }
  /**
   * 把還沒提交的登記（新增、改動、刪除）送給雲後台。只送術語本身、顏色、時間和所在那一行的原文。
   * 一次最多送 BATCH 條，多的分幾次；某一批沒被收下（例如項目滿了）也接著送後面的
   */
  let pushing = null, pushAgain = false;
  function pushMine() {
    // 同一時間只跑一輪。跑的時候又有新的改動：這一輪結束後再跑一輪，不然新的改動要等到下次更新詞庫才送
    if (pushing) { pushAgain = true; return pushing; }
    pushing = (async () => {
      do { pushAgain = false; await doPushMine(); } while (pushAgain && S.proj);
    })().finally(() => { pushing = null; });
    return pushing;
  }
  async function doPushMine() {
    const who = remote(), proj = S.proj;
    if (!who) return;
    const url = projectUrl(who, 'myterms');
    try {
      const todo = BC.myterms.unsent(await syncMine(proj));
      for (let at = 0; at < todo.length; at += BC.myterms.BATCH) {
        const items = todo.slice(at, at + BC.myterms.BATCH);
        // 送出之前先記下「送過」：萬一對方收到了而回覆沒回來，之後刪除時仍會告訴雲後台
        await changeMineOf(proj, (list) => BC.myterms.markTried(list, items));
        // 用 text/plain 送，瀏覽器不會先發一次預檢請求；內容仍是 JSON
        // 最多等 20 秒：服務器接了連接卻不回應時，不能讓「更新詞庫」和之後的提交一直卡著
        const ctl = new AbortController(), timer = setTimeout(() => ctl.abort(), 20000);
        const res = await fetch(url, {
          method: 'POST', headers: { 'Content-Type': 'text/plain;charset=UTF-8' }, signal: ctl.signal,
          body: JSON.stringify({ color: proj.color || '', items: items.map((t) => ({ id: t.id, ja: t.ja, zh: t.zh, by: t.by, t: t.t, row: t.row, src: t.src, del: !!t.del })) }),
        });
        let got;
        try {
          if (!res.ok) throw new Error('服務器返回 ' + res.status);
          got = new Set(((await res.json()).ids || []).map(String));
        } finally { clearTimeout(timer); }
        if (S.proj !== proj) return;
        await changeMineOf(proj, (list) => BC.myterms.markSent(list, items.filter((t) => got.has(t.id))));
      }
    } catch (e) { console.warn('自己登記的術語暫時沒能提交，下次更新詞庫時再試', e); }
  }

  function validErrDict(d) {
    const table = (v) => !!v && typeof v === 'object' && !Array.isArray(v);
    if (!table(d) || !table(d.err) || !table(d.warn)) throw new Error('取得的內容不是錯詞庫的格式（需要 err、warn 等列）');
    ck.compile(d, []);   // 能正常編譯才算有效，壞掉的詞庫不會被存下來
    return d;
  }

  async function setErrDict(dict) {
    const proj = S.proj;
    validErrDict(dict);
    S.errDict = dict;
    S.errMeta = { time: Date.now() };
    await store.put('kv', { dict, time: S.errMeta.time }, 'err:' + proj.id);
    refreshChecks();
  }

  /** 術語更新：保存、找出受影響的行、全部重查 */
  async function setTerms(list, meta) {
    const old = new Map((S.terms ? ck.compileTerms(S.terms.list).terms : []).map((t) => [t.ja, t.zh.join('|')]));
    const changed = ck.compileTerms(list).terms.filter((t) => old.get(t.ja) !== t.zh.join('|'));
    S.terms = Object.assign({ list, time: Date.now() }, meta);
    await store.put('kv', S.terms, 'terms:' + S.proj.id);
    let affected = null;
    if (old.size && changed.length) {
      affected = new Set();
      for (const row of S.rows) {
        if (!row.zh) continue;
        const jaClean = ck.clean(row.ja);
        if (changed.some((t) => jaClean.indexOf(t.key) >= 0)) affected.add(row.i);
      }
    }
    if (affected && affected.size) S.affected = affected;   // 這次沒有變動時，保留上一次列出的受影響行
    refreshChecks();
    return { count: list.length, changed: old.size ? changed.length : 0, affected: affected ? affected.size : 0 };
  }

  function refreshChecks() {
    if (!S.proj) return;
    compileDicts();
    BC.grid.recheckAll();
    syncFilterOptions();
    if (!S.quiet) applyFilter();   // 後台更新期間不重套篩選（S.quiet 的說明見 S 的聲明處）
    updateBar();
  }

  async function fetchBytes(url, wait) {
    // 超過 wait（默認 20 秒）就放棄這一次，不讓請求一直掛著
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), wait || 20000);
    try {
      // no-cache：每次都問後台，但帶上手上那一份的指紋，後台說沒變就直接用手上的，不重新傳一遍
      const res = await fetch(url, { cache: 'no-cache', signal: ctl.signal });
      // 404 = 後台不認這個項目或密鑰：在錯誤對象上打標記（denied），不靠訊息裡的字樣判斷
      if (res.status === 404) throw Object.assign(new Error(DENIED), { denied: true });
      if (!res.ok) throw Object.assign(new Error(OFFLINE), { offline: true, raw: '服務器返回 ' + res.status });
      return await res.arrayBuffer();
    } catch (e) {
      if (e && (e.denied || e.offline)) throw e;
      throw Object.assign(new Error(OFFLINE), { offline: true, raw: errText(e) });
    } finally { clearTimeout(timer); }
  }

  /** 向雲後台取一份 JSON；wait 同 fetchBytes */
  const fetchJson = async (url, wait) => JSON.parse(new TextDecoder('utf-8').decode(await fetchBytes(url, wait)));

  /**
   * 導入前問一次雲後台：表格 info 頁簽裡的項目和密鑰認不認。
   * 只有雲後台明確說不認（404）才返回 true；連不上、超時、服務器出錯都當作「不知道」，照常導入（沒網也要能開工）。
   * 不先問的話，密鑰寫錯的表格照樣能導入，之後術語永遠取不到、重試也沒用，重新導入又會被「已經導入過」擋住
   */
  async function accessDenied(info) {
    if (!info || !info.project || !info.code) return false;
    try { await fetchBytes(projectUrl(info), 8000); return false; }
    catch (e) { return !!(e && e.denied); }
  }

  /**
   * 向雲後台獲取最新的錯詞庫，以及這個項目的標籤和術語。失敗不拋錯，記在返回值裡：
   * failed 是給 console 的原因；denied＝項目非法；broken＝取回的東西不能用（不是單純連不上）
   */
  async function updateSources() {
    const out = { terms: null, err: false, failed: [], denied: false, broken: false };
    const fail = (what, e) => {
      out.failed.push(what + '：' + ((e && e.raw) || errText(e)));
      if (e && e.denied) out.denied = true; else if (!(e && e.offline)) out.broken = true;
    };
    if (!S.proj) return out;
    const proj = S.proj, who = remote();
    // 錯詞庫和術語一樣要項目和密鑰才取得到（不對外公開）
    if (!who) fail('錯詞庫', Object.assign(new Error('這份稿件沒有項目和密鑰'), { denied: true }));
    else {
      try {
        const dict = await fetchJson(projectUrl(who, 'errdict'));
        if (S.proj === proj) {
          // 內容沒變就只記下檢查時間，不重查全部行（否則正在打字的行可能被篩選掉、焦點跑掉）
          // 手上有內容、取回來的卻是空的：多半是雲後台出了故障，不能拿空的蓋掉好的（標記會全部消失）
          const size = (d) => (d && d.err && d.warn ? Object.keys(d.err).length + Object.keys(d.warn).length : 0);
          if (size(S.errDict) && !size(dict)) throw new Error('取回的錯詞庫是空的，沒有採用');
          if (S.errDict && JSON.stringify(dict) === JSON.stringify(S.errDict)) S.errMeta.time = Date.now();
          else { await setErrDict(dict); out.err = true; }
        }
      } catch (e) { fail('錯詞庫', e); }
      try {
        const data = await fetchJson(projectUrl(who));
        if (S.proj === proj) setCheckUrl(data.checkUrl);
        const list = BC.dicts.termsFromJson(data.terms);
        const tags = Array.isArray(data.tags) ? data.tags.map(String) : [];
        if (S.proj === proj) {
          if (S.terms && (S.terms.list || []).length && !list.length) throw new Error('取回的術語表是空的，沒有採用');
          const same = S.terms && JSON.stringify(list) === JSON.stringify(S.terms.list) && JSON.stringify(tags) === JSON.stringify(S.terms.tags || null);
          if (same) S.terms.time = Date.now();
          else out.terms = await setTerms(list, { tags });
        }
      } catch (e) { fail('術語', e); }
      if (S.proj === proj) {
        // 先把還沒提交的改動送出去，再核對統一表：統一表不管這次有沒有變都核對一遍
        await syncMine(proj);   // 別的標籤頁、別的電腦可能剛改過
        await pushMine();
        const adopted = S.proj === proj ? await dropAdopted() : 0;
        if (adopted) { refreshChecks(); toast('有 ' + adopted + ' 條本地術語已收進術語表，已自動移除'); }
      }
    }
    S.lastPull = Date.now();
    if (out.failed.length) console.error('詞庫更新失敗', out.failed.join('；'));
    // 項目非法的狀態：後台明確不認時記下，全部取到了才撤銷（之後只是連不上的話，維持原狀）
    if (S.proj === proj && (out.denied || !out.failed.length)) {
      S.denied = out.denied;
      S.deniedAsks = out.denied ? S.deniedAsks + 1 : 0;
      if (out.denied) setCheckUrl('');   // 之前認、現在不認了：去稿檢的入口也收起來
    }
    return out;
  }
  /** 詞庫沒更新成功時給使用者看的那句話 */
  const updateFailText = (r) => (r.denied ? DENIED : r.broken ? '詞庫沒能更新，請聯絡負責人。' : '⚠ 詞庫沒能更新，請稍後再試。');

  const termToast = (r) => '術語已更新：' + r.count + ' 條' + (r.changed ? '，其中 ' + r.changed + ' 條有變動' : '') + (r.affected ? '，影響已翻譯的 ' + r.affected + ' 行（可用篩選「術語有變動」查看）' : '');

  /** 頂欄上去稿檢的入口：後台給了地址才有（後台返回的內容不輕信，只認 http 開頭的字符串） */
  function setCheckUrl(url) {
    S.checkUrl = typeof url === 'string' && /^https?:\/\//.test(url) ? url : '';
    document.getElementById('btn-check').hidden = !S.checkUrl;
  }
  // 後台不認這個項目時，隔多久再問：逐步拉長，這幾次問完還是不認，就回到平常的間隔
  const DENIED_RETRY_MS = [10, 30, 60].map((min) => min * 60 * 1000);
  /**
   * 在後台獲取最新的詞庫，不打斷正在進行的操作。
   * onOpen=true：加載稿件時的那一次，失敗要提示使用者、可以手動重試。
   * 其餘是定期更新：失敗就安靜地等下一個間隔，繼續用手上的版本。
   */
  let autoBusy = 0;   // 正在跑的自動更新有幾輪
  async function autoUpdate(onOpen) {
    if (!S.proj) return;
    // 後台說不認這個項目時，隔得短一些再問：萬一只是後台偶然出了一次錯，正常的項目不能在「項目非法」上卡四個小時。
    // 界面上仍然不給重試（那是負責人定的），只是工具自己在後面多問幾次；真的不認就一直是這句
    const gap = DENIED_RETRY_MS[S.deniedAsks - 1] || UPDATE_MS;
    // 定期的那種：上一輪還沒回來就不再發一輪（切走又切回頁簽時會碰上），不然被拒的次數會多算
    if (onOpen !== true && (autoBusy || (S.lastPull && Date.now() - S.lastPull < gap))) return;
    const proj = S.proj;
    // 後台更新：詞庫變了只重新標色，不重新套用篩選，免得正在打字的行被篩掉。
    // 旗標要到下面整個更新（含多次等待網絡和文件）結束才放下，期間任何地方調用 refreshChecks 都受它影響
    S.quiet = true;
    let r;
    autoBusy++;
    try { r = await updateSources(); } catch (e) { console.error('詞庫更新失敗', e); r = { failed: [errText(e)], broken: true }; } finally { S.quiet = false; autoBusy--; }
    if (S.proj !== proj) return;
    if (!r.failed.length) S.pullError = false;
    else if (onOpen === true) S.pullError = true;
    if (r.terms && r.terms.changed) toast(termToast(r.terms));
    updateBar();
    checkRelease().catch((e) => console.error('檢查工具版本時出錯', e));   // 順便看工具本身有沒有新版，出錯不影響這裡
  }

  /** 「更新詞庫」按鈕 */
  async function updateNow() {
    const r = await updateSources();
    // 失敗時拋錯並保留底部的提示
    if (r.failed.length) { updateBar(); throw new Error(updateFailText(r)); }
    S.pullError = false;
    toast(r.terms ? termToast(r.terms) : r.err ? '錯詞庫已更新' : '已是最新，內容沒有變化');
    updateBar();
  }

  /** 把表格裡 info 頁簽的內容套用到目前的稿件（譯文不受影響），並重新向雲後台獲取 */
  async function applyWorkbookConfig(cfg) {
    const proj = S.proj;
    proj.remote = { project: cfg.info.project, code: cfg.info.code };
    await syncMine(proj);   // 項目可能換了：自己登記的術語是按項目存的，要重新讀
    proj.limit = cfg.info.limit;
    proj.lineLimit = cfg.info.lineLimit;
    proj.sameLines = cfg.info.sameLines;
    await saveProject();
    refreshChecks();
    S.lastPull = 0;
    const r = await updateSources();
    if (r.failed.length) throw new Error(updateFailText(r));
    return r.terms;
  }

  /** 收到新版的派發表格時，只更新設置和詞庫 */
  async function updateFromWorkbook() {
    const file = await BC.ui.pickFile('.xlsx');
    if (!file) return false;
    const proj = S.proj;
    const cfg = await BC.dicts.loadWorkbookConfig(await X.open(await file.arrayBuffer()));
    if (!cfg.hasInfo) throw new Error('這份表格裡沒有 info 頁簽，無法從中更新詞庫和設置');
    if (cfg.info.invalid) throw new Error('info 頁簽的格式不合法：' + cfg.info.invalid);
    if (S.proj !== proj) return false;
    const r = await applyWorkbookConfig(cfg);
    toast('已從「' + file.name + '」更新設置' + (r ? '；' + termToast(r) : ''));
    updateBar();
    return true;
  }

  // ---------- 打開稿件 ----------
  function buildTm(tms) {
    const tm = BC.tm.create();
    for (const t of tms) for (const [ja, zh] of t.pairs) tm.add(ja, zh, t.name);
    for (const row of S.rows) row.tmEntry = tm.add(row.ja, row.zh, '本稿 第 ' + row.r + ' 行', row.i);
    S.tm = tm;
  }
  async function reloadTm() {
    const proj = S.proj;
    // 相似句只在自己這份稿件的行裡找。另外導入的記憶庫只在功能開放時使用。
    // 以前的版本會把同一張表裡別的顏色的譯文存成一份「本文件其他部分」（id 以 p 開頭）：現在不用了，遇到就刪掉
    const all = await store.all('tms');
    for (const t of all) if (t.id[0] === 'p') store.del('tms', t.id).catch((e) => console.error('舊的參考數據沒能刪掉', e));
    if (!BC.config.features.memory) return [];   // 開關關著：remount 裡用本稿建的那一份就是全部，不必再建
    const tms = all.filter((t) => t.id[0] !== 'p');
    if (S.proj !== proj) return tms;
    buildTm(tms);
    BC.grid.bumpTm();   // 記憶庫變了，之前查到的相似句作廢
    if (S.active) BC.panel.render(S.active);
    return tms;
  }

  function remount() {
    S.active = null;
    buildTm([]);     // 先用本稿的內容建好，導入的記憶庫隨後加載
    compileDicts();
    BC.grid.mount(S);
    BC.panel.render(null);
    reloadTm().catch((e) => { console.error('記憶庫加載失敗', e); if (BC.config.features.memory) toast('出錯了，請聯絡負責人。', 'error'); });
    syncFilterOptions();
    applyFilter();
    updateBar();
  }

  /** 同一份稿件同一時間只允許一個標籤頁打開，避免兩邊互相覆蓋。返回釋放鎖的函數。 */
  async function lockProject(id) {
    if (!navigator.locks) return () => {};
    let release;
    const held = new Promise((resolve) => { release = resolve; });
    const got = await new Promise((resolve) => {
      navigator.locks.request('babacat-project-' + id, { ifAvailable: true }, (lock) => { resolve(!!lock); return lock ? held : undefined; })
        .catch(() => resolve(true));
    });
    if (!got) throw new Error('這份稿件已經在另一個標籤頁打開。為避免互相覆蓋，請到那個標籤頁繼續，或先把它關掉。');
    return release;
  }

  async function openProject(id, heldLock) {
    lockUi(true);
    try {
      try {
        await saveNow();
        if (dirty.size) throw new Error('目前稿件還有修改沒有存好，已取消切換。請先確認上方的保存狀態。');
        // 進度文件沒寫成（被 Excel 開著、被別處改過等）：切走之後不會再重試，最後的修改只會留在這台電腦的瀏覽器裡
        const d = S.disk;
        if (S.proj && S.proj.id !== id && d.handle && d.granted && (d.error || !d.ready || d.rev !== (S.proj.rev || 0)) &&
          !confirm('「' + S.proj.name + '」最後的修改還沒有寫進進度文件。\n現在切換的話，這些修改只留在這台電腦裡的備份中，下次在這裡打開這份稿件時才會補寫進文件。\n\n仍然要切換嗎？')) throw new Error('已取消切換');
      } catch (e) { if (heldLock) heldLock(); throw e; }   // 還沒接手就失敗：把帶進來的鎖放掉，否則這份稿件之後打不開
      const same = S.proj && S.proj.id === id;
      const release = same ? null : heldLock || (await lockProject(id));
      let proj, recs, terms, mine, errRec, handle, granted;
      try {
        proj = await store.get('projects', id);
        if (!proj) throw new Error('找不到這份稿件');
        recs = await store.rows(id);
        terms = (await store.get('kv', 'terms:' + id)) || null;
        mine = await syncMine(proj);
        errRec = (await store.get('kv', 'err:' + id)) || null;
        handle = (disk.supported && (await store.get('kv', 'fileHandle:' + id))) || null;
        granted = handle ? await disk.permission(handle, false) : false;
      } catch (e) { if (release) release(); throw e; }
      if (release) { if (releaseLock) releaseLock(); releaseLock = release; }
      // 以下同步完成，中間沒有等待，界面和數據不會對不上
      clearTimeout(diskTimer); diskTimer = 0;
      dirty.clear();
      S.proj = proj;
      S.rows = recs.map(runtime(id));
      S.affected = null; resetFilters(); S.snapMark = '';
      BC.find.close();
      S.terms = terms;
      S.mine = mine;
      S.errDict = errRec ? errRec.dict : null;
      S.errMeta = { time: errRec ? errRec.time : 0 };
      S.lastPull = 0;
      S.pullError = false;
      S.denied = false;
      S.deniedAsks = 0;
      setCheckUrl('');
      S.disk = newDisk(handle, granted);
      document.body.classList.add('has-proj');
      document.getElementById('proj-name').textContent = proj.name;
      const badge = document.getElementById('stage-badge');
      badge.textContent = STAGE_NAME[proj.stage] || '初翻';
      badge.className = 'badge st-' + (STAGE_NAME[proj.stage] ? proj.stage : 'first');   // 四個階段四種顏色，和稿件列表裡的牌子一致
      badge.hidden = false;
      document.getElementById('filter').value = 'all';
      fillSpeakers();
      remount();
      paintSaved();
    } finally { lockUi(false); }
    await store.put('kv', id, 'last');
    try { sessionStorage.setItem(TAB_PROJ, id); } catch (e) { /* 記不下來只是刷新後回不到這一份，不影響使用 */ }
    await markOutside(false);
    if (S.disk.granted) await syncDisk();
    if (S.proj && S.proj.id === id) restorePlace(S.proj);
    autoUpdate(true);
  }

  // ---------- 記住翻到哪了 ----------
  // 一份稿件幾千行、要做很多天：記下最後所在的行，下次打開回到那裡，不用自己記行號。只記在這台電腦的瀏覽器裡
  const placeKey = (proj) => 'babacat-at:' + proj.id;
  const TAB_PROJ = 'babacat-tab-proj';   // 這個標籤頁開著的是哪份稿件（只記在這個標籤頁裡）
  function keepPlace() {
    if (!S.proj || !S.active) return;
    try { localStorage.setItem(placeKey(S.proj), String(S.active.r)); } catch (e) { /* 記不下來不影響使用 */ }
  }
  function restorePlace(proj) {
    if (S.proj !== proj) return;
    let r = 0;
    try { r = +localStorage.getItem(placeKey(proj)) || 0; } catch (e) { r = 0; }
    const row = r ? S.rows.find((x) => x.r === r) : null;
    if (!row || row.i === 0 || row.el.hidden) return;
    BC.grid.showRow(row);
    toast('已回到上次的位置：行號 ' + row.r);
  }

  // 「統一」是負責人最後做的一步，一般組員看不到：只有表格的「回看留檔」列有內容時，導入時才有這個選項
  const STAGE_NAME = BC.dicts.STAGE_NAME;
  /** 階段的小牌子：頁面左上角、「我的稿件」、首頁列表都用它，顏色跟著階段走 */
  const stageBadge = (stage) => { const st = STAGE_NAME[stage] ? stage : 'first'; return h('span', { class: 'badge st-' + st }, STAGE_NAME[st]); };

  /** 標籤下拉選單：列出這份稿件裡出現的標籤（多半是話者）和行數 */
  function fillSpeakers() {
    const sel = document.getElementById('speaker');
    const counts = new Map();
    for (const row of S.rows) if (row.tag) counts.set(row.tag, (counts.get(row.tag) || 0) + 1);
    sel.textContent = '';
    sel.append(h('option', { value: '' }, '全部標籤'));
    for (const [name, n] of [...counts].sort((x, y) => y[1] - x[1])) sel.append(h('option', { value: name }, name + '（' + n + '）'));
    sel.value = '';
    sel.hidden = counts.size === 0;
  }

  function syncFilterOptions() {
    const stage = S.proj.stage || 'first';
    const show = { affected: !!S.affected, locked: S.rows.some((r) => r.lock), proofChanged: stage !== 'first', reviewChanged: BC.dicts.lateStage(stage), unifyChanged: stage === 'unify' };
    for (const name in show) document.querySelector('#filter option[value=' + name + ']').hidden = !show[name];
    document.getElementById('btn-weekly').hidden = stage === 'unify';   // 統一階段沒有週報
    document.getElementById('btn-next-unseen').hidden = !BC.dicts.countsSeen(stage);   // 「未看」只在校對、回看階段有
    // 抄作業、貼答案的行不做成篩選（一大段裡會夾著沒標的行，篩出來讀不通），改成「跳到下一處」
    for (const kind of ['copy', 'paste']) document.getElementById('btn-next-' + kind).hidden = !S.rows.some((r) => BC.dicts.rowMark(r).kind === kind);
    document.querySelector('#filter option[value=affected]').textContent = '術語有變動' + (S.affected ? '（' + S.affected.size + '）' : '');
    if (show[S.filter] === false) { S.filter = 'all'; document.getElementById('filter').value = 'all'; applyFilter(); }
  }

  // ---------- 顯示原文的開關、譯文的查找替換 ----------
  async function toggleGhost() {
    S.proj.ghost = !S.proj.ghost;
    BC.grid.repaintGhost();
    await saveProject();
  }

  /** 譯文裡有幾處 find（只看目前篩選顯示出來的行）。鎖定的行單獨數，替換時不動 */
  function countInZh(find) {
    const out = { cells: 0, hits: 0, locked: 0 };
    if (!find) return out;
    for (const row of S.rows) {
      if (row.el.hidden) continue;
      const k = row.zh.split(find).length - 1;
      if (!k) continue;
      if (row.lock) out.locked++; else { out.cells++; out.hits += k; }
    }
    return out;
  }
  /** 把目前篩選顯示出來的行裡，譯文中的 find 全部換成 to。先留還原點（留不成就不做）；鎖定的行不動；每個改動的格子都記一條修改記錄 */
  async function replaceInZh(find, to) {
    if (!find) throw new Error('請先輸入要查找的字');
    if (BC.ui.tableLocked()) throw new Error(BC.ui.LOCKED_TEXT);
    lockUi(true);
    try {
      await saveNow();
      await snapshot(true);
      const out = { cells: 0, hits: 0, locked: 0 }, now = Date.now(), olds = [];
      for (const row of S.rows) {
        if (row.el.hidden) continue;
        const parts = row.zh.split(find);
        if (parts.length < 2) continue;
        if (row.lock) { out.locked++; continue; }
        olds.push({ pid: row.pid, i: row.i, t: now, zh: row.zh });
        row.zh = parts.join(to);
        BC.grid.syncTm(row);
        dirty.add(row);
        out.cells++; out.hits += parts.length - 1;
      }
      if (!out.cells) return out;
      await recheckAndSave();
      for (const rec of olds) store.addHistory(rec).catch((e) => console.error('歷史紀錄寫入失敗', e));
      applyFilter(); updateBar();
      return out;
    } finally { lockUi(false); }
  }

  // ---------- 跳到指定的行 ----------
  const closeGoto = () => { document.getElementById('goto-pop').hidden = true; document.getElementById('btn-goto').classList.remove('on'); };
  function openGoto() {
    if (!S.proj) return;
    const pop = document.getElementById('goto-pop'), box = document.getElementById('goto-row');
    pop.hidden = false;
    document.getElementById('btn-goto').classList.add('on');
    box.value = '';
    box.focus();
  }
  /** 按表格裡的行號跳過去，不藏別的行（那一行被篩選藏著時，會先清掉篩選） */
  function gotoRow(text) {
    const n = +String(text).replace(/[０-９]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) - 0xfee0)).trim();
    if (!Number.isInteger(n) || n < 1) { toast('請輸入行號（表格左邊那一列的數字）', 'error'); return false; }
    const row = S.rows.find((r) => r.r === n);
    if (!row) { toast('這份稿件裡沒有第 ' + n + ' 行（可能是別人負責的行）', 'error'); return false; }
    jumpTo(row.i);
    return true;
  }
  function bindGoto() {
    const pop = document.getElementById('goto-pop'), box = document.getElementById('goto-row'), btn = document.getElementById('btn-goto');
    btn.addEventListener('click', () => (pop.hidden ? openGoto() : closeGoto()));
    box.addEventListener('keydown', (ev) => {
      const { key: pressed } = ev;
      if (pressed === 'Enter') { ev.preventDefault(); if (gotoRow(box.value)) closeGoto(); else box.select(); }
      if (pressed === 'Escape') { ev.preventDefault(); closeGoto(); btn.focus(); }
    });
    document.addEventListener('mousedown', (ev) => { if (!pop.hidden && !ev.target.closest('.jump-row')) closeGoto(); });
  }

  /** 跳到下一處標了抄作業／貼答案的地方。連著的幾行算一處，跳到這一處的第一行；到底了從頭再找 */
  function jumpMark(kind) {
    const R = S.rows, n = R.length, is = (i) => BC.dicts.rowMark(R[i]).kind === kind;
    const from = S.active ? S.active.i : -1;
    for (let k = 1; k <= n; k++) {
      const i = (from + k) % n;
      if (is(i) && (i === 0 || !is(i - 1))) { jumpTo(i); return; }
    }
    toast('沒有別處了');
  }
  /**
   * 從目前這一行往下找下一個符合 isWanted 的行並跳過去；到底了從頭再找。
   * 只在看得見的行裡找：正按標籤或文字篩著的時候，不會為了跳過去把篩選清掉。
   * 找不到時提示：篩選之外還有符合的用 hiddenText(行數)，完全沒有用 noneText
   */
  function jumpNext(isWanted, noneText, hiddenText) {
    const R = S.rows, n = R.length, from = S.active ? S.active.i : -1;
    let hidden = 0;
    for (let k = 1; k <= n; k++) {
      const row = R[(from + k) % n];
      if (!isWanted(row)) continue;
      if (row.el.hidden) { hidden++; continue; }
      jumpTo(row.i); return;
    }
    toast(hidden ? hiddenText(hidden) : noneText);
  }
  /** 跳到下一個還沒翻譯的格子（不算初翻、校對階段可以不處理的抄作業行） */
  function jumpTodo() {
    jumpNext((row) => { const st = BC.grid.status(row); return !st.done && !st.skip; },
      '沒有未翻譯的行了', (n) => '目前篩選出來的行裡沒有未翻譯的了（篩選之外還有 ' + n + ' 行）');
  }
  /** 校對、回看階段：跳到下一個還沒看過的行（在一格裡待過再離開才算看過） */
  function jumpUnseen() {
    jumpNext((row) => !row.seen && !BC.grid.status(row).skip,
      '所有行都看過了', (n) => '目前篩選出來的行都看過了（篩選之外還有 ' + n + ' 行沒看）');
  }

  /** 跳到某一行；如果它被目前的篩選隱藏了，先清掉篩選 */
  function jumpTo(i) {
    const row = S.rows[i];
    if (!row) return;
    if (row.el.hidden) {
      clearFilters();
    }
    BC.grid.focusRow(row, true);
    row.el.scrollIntoView({ block: 'center' });
  }

  function applyFilter() {
    if (!S.proj) return;
    const shown = BC.grid.applyFilter();
    paintShown(shown);
    paintFilters();
    BC.find.sync();   // 看得見的行變了：查找欄開著的話重數
  }
  /** 現在篩的是什麼，寫成一句話 */
  function filterWords() {
    const sel = document.getElementById('filter'), cut = (t) => (t.length > 12 ? t.slice(0, 12) + '…' : t);
    return [
      S.filter !== 'all' ? sel.options[sel.selectedIndex].textContent.replace(/（\d+）$/, '') : '',
      S.ffile ? 'file「' + cut(S.ffile) + '」' : '',
      S.fcolor ? '顏色「' + S.fcolor + '」' : '',
      S.speaker ? '標籤「' + S.speaker + '」' : '',
      S.fja ? '原文含「' + cut(S.fja) + '」' : '',
      S.fzh ? '譯文含「' + cut(S.fzh) + '」' : '',
    ].filter(Boolean);
  }
  /** 狀態欄上寫明正在篩什麼、顯示多少行，並給一個清除鈕；一行都沒有時在表格裡說明，不留一片空白 */
  function paintShown(shown) {
    const el = document.getElementById('shown'), words = filterWords();
    el.textContent = '';
    if (words.length) el.append('只看：' + words.join('、') + '，顯示 ' + shown + ' 行', h('button', { type: 'button', class: 'link', id: 'btn-clear-filters', onclick: clearFilters, title: '清除所有篩選，顯示全部行' }, '清除篩選'));
    const empty = document.getElementById('grid-empty');
    empty.hidden = !(words.length && shown === 0);
  }
  /** 列頭和進度欄的「有提示」按鈕上標出哪些篩選正在生效 */
  function paintFilters() {
    const mark = (id, on, text) => { const el = document.getElementById(id); if (!el) return; el.classList.toggle('on', on); el.title = text; };
    const sel = document.getElementById('filter');
    mark('hf-tag', !!S.speaker, S.speaker ? '只看標籤：' + S.speaker : '按標籤篩選');
    mark('hf-state', S.filter !== 'all', S.filter !== 'all' ? '只看：' + sel.options[sel.selectedIndex].textContent : '按狀態篩選');
    paintIssueButton();   // 進度欄的「有提示 N」跟著篩選走，不管是從哪裡改的
  }
  /** 按目前的篩選設「有提示」按鈕的樣式和說明（按鈕還沒建出來時不做事） */
  function paintIssueButton() {
    const el = document.getElementById('btn-issues');
    if (!el) return;
    const on = S.filter === 'issue';
    el.classList.toggle('on', on);
    el.title = on ? '正在只看有提示的行，再點一下恢復' : '只看有提示的行';
  }
  /** 只清篩選條件的狀態，下拉框和表格由調用方處理 */
  function resetFilters() {
    S.filter = 'all'; S.speaker = ''; S.fja = ''; S.fzh = ''; S.ffile = ''; S.fcolor = '';
  }
  function clearFilters() {
    resetFilters();
    document.getElementById('filter').value = 'all';
    document.getElementById('speaker').value = '';
    applyFilter();
  }

  function updateBar() {
    if (!S.proj) return;
    const st = BC.grid.stats();
    // 校對、回看階段的格子一開始就填著上一稿，按「有沒有內容」算一打開就是 100%：這兩個階段改按「看過」算
    const bySeen = BC.dicts.countsSeen(S.proj.stage);
    const got = bySeen ? st.seen : st.done;
    const pct = st.total ? Math.floor((got / st.total) * 100) : 0;
    // 「有提示 N」可以點：點一下只看這些行，再點一下恢復
    const issueBtn = h('button', { type: 'button', class: 'link', id: 'btn-issues',
      onclick: () => { S.filter = S.filter === 'issue' ? 'all' : 'issue'; document.getElementById('filter').value = S.filter; applyFilter(); updateBar(); } }, '有提示 ' + st.issue);
    document.getElementById('progress').replaceChildren((bySeen ? '已看 ' : '已譯 ') + got + ' / ' + st.total + '（' + pct + '%）　', issueBtn, st.skip ? '　抄作業行 ' + st.skip + '（回看時處理）' : '');
    paintIssueButton();   // 按鈕是剛建的，放進頁面後設上狀態
    document.getElementById('meter-fill').style.width = (st.total ? (got / st.total) * 100 : 0) + '%';
    // 狀態篩選的下拉裡，按原因分開的各項帶上行數；一行都沒有的不列出來（正選著的那一項除外）
    for (const opt of document.querySelectorAll('#filter option[data-name]')) {
      const n = st.by[opt.value] || 0;
      opt.textContent = opt.dataset.name + '（' + n + '）';
      opt.hidden = n === 0 && S.filter !== opt.value;
    }
    for (const g of document.querySelectorAll('#filter optgroup')) g.hidden = [...g.children].every((o) => o.hidden);
    const t = S.terms;
    const foot = document.getElementById('dict-info');
    const ver = toolVersion();
    const have = '術語 ' + (t ? t.list.length + ' 條' : '未獲取') + '　錯詞庫 ' + (S.errDict ? S.errDict.version || '' : '未獲取') + (ver ? '　工具版本 ' + ver : '');
    const when = [t ? '術語：' + fmtTime(t.time) + ' 獲取' : '', S.errDict ? '錯詞庫：' + fmtTime(S.errMeta.time) + ' 獲取' : '', ver ? '打包 ' + BC.config.built : ''].filter(Boolean).join('　');
    // 項目非法：只說這一句，不能點，也沒有懸浮說明。只是沒更新成功：可以點擊重試，手上有舊版的詞庫照常使用
    foot.textContent = S.denied ? '⚠ ' + DENIED : S.pullError ? '⚠ 詞庫沒能更新，點此重試。' : have;
    foot.title = S.denied || S.pullError ? '' : when;
    foot.classList.toggle('retry', !S.denied && !!S.pullError);
  }

  // ---------- 工具本身的新版本 ----------
  // 版本號是「1.0」這樣的兩段數字。雲後台給兩個數：latest 目前發佈的最新版；min 最低可用版本（平時是空的）。
  // 比 latest 舊：掛一條可以關掉的提示，照常能用。比 min 還舊：必須更新，彈出關不掉的窗口，不能再改稿。
  // 連不上雲後台、後台還沒發佈過任何版本：什麼都不做，照常使用（和「沒網也要能開工」一致）
  const verNum = (v) => { const m = /^(\d{1,4})\.(\d{1,4})$/.exec(String(v == null ? '' : v)); return m ? [+m[1], +m[2]] : null; };
  const verLess = (a, b) => { const x = verNum(a), y = verNum(b); return !!x && !!y && (x[0] < y[0] || (x[0] === y[0] && x[1] < y[1])); };
  const toolVersion = () => (verNum(BC.config.version) ? BC.config.version : '');
  const releaseUrl = (tail) => { const who = remote(); return who ? projectUrl(who, tail) : ''; };
  let releaseSeen = '', forcedDlg = null, forcedSave = null;   // releaseSeen：這次打開頁面後已經關掉過提示的版本；forcedSave：必須更新的窗口開著時，它的「保存並顯示結果」
  let releaseBusy = false;
  async function checkRelease() {
    const cur = toolVersion(), url = releaseUrl('release');
    if (!cur || !url || forcedDlg || releaseBusy) return;
    releaseBusy = true;   // 打開稿件和切回窗口可能同時各查一次：同一時間只跑一個，不會彈出兩個窗口
    try {
      let info;
      try { info = await fetchJson(url, 8000); }
      catch (e) { console.warn('沒能查到工具的最新版本', e.raw || errText(e)); return; }
      if (!info || typeof info !== 'object') return;
      // 後台返回的內容不能輕信：只認字符串，別的類型一律當作沒有
      const text = (v, max) => (typeof v === 'string' ? v.slice(0, max) : '');
      const latest = verNum(text(info.latest, 16)) ? info.latest : '', min = text(info.min, 16);
      const rel = latest && verLess(cur, latest) ? { version: latest, date: text(info.date, 10), notes: text(info.notes, 200) } : null;
      // 進度文件還不能寫（剛打開頁面、還沒點「允許」）時不彈必須更新的窗口：它會蓋住「允許」按鈕，
      // 上次沒寫進文件的修改就再也寫不進去了。這時本來也不能翻譯；等允許之後再查一次（在 attachOrGrant 裡拿到寫入許可之後）
      if (verLess(cur, min) && !blocked()) { await forceUpdate(latest); return; }
      paintRelease(rel);
    } finally { releaseBusy = false; }
  }
  // ---- 原地更新 ----
  // 瀏覽器的「下載」不能覆蓋已有的文件，每更新一次電腦上就多一個帶版本號的文件，舊的還能打開、快捷方式也指著舊的。
  // 所以改成讓使用者選中正在用的那個工具文件，把新版直接寫進去，重新載入後就是新版，文件名和位置都不變。
  // 第一次要手動選一下（網頁知道自己的地址，但不能憑它去讀寫文件），選過之後記住，以後點一下就行。
  //
  // 幾條不能破的規矩（都是複審時實測出來的教訓）：
  // 1. 選文件用「打開」窗口，不用「保存」窗口：保存窗口在選定已有文件的那一刻就把它清空了，選錯了文件、或之後寫入失敗，原文件就沒了。
  // 2. 只往「本來就是這個工具」的文件裡寫：先讀開頭確認，不是就拒絕，一個字都不動它。
  // 3. 申請寫入許可必須緊跟在使用者的點擊之後（瀏覽器只認幾秒）：所以先要許可、再下載，不能反過來。
  // 4. 寫進去的必須是比現在新的、完整的那一版；重新載入前要確認手上的修改都存好了；
  //    重新載入後發現還是舊版，說明寫進的不是正在用的這個文件，要告訴使用者並忘掉那個文件。
  const TOOL_FILE = 'toolFile', UPDATED_KEY = 'babacat-updated-to';
  const TOOL_TYPES = [{ description: '霸霸譯稿台（HTML）', accept: { 'text/html': ['.html', '.htm'] } }];
  const TOOL_META = /<meta name="babacat-version" content="(\d{1,4}\.\d{1,4})\|(\d{4}-\d{2}-\d{2})">/;
  /** 一段文件內容是哪一版的工具：{ version, built }；不是工具返回 null */
  const toolInfo = (bytes) => { const m = TOOL_META.exec(new TextDecoder('utf-8').decode(bytes.slice(0, 8192))); return m ? { version: m[1], built: m[2] } : null; };
  const headOf = async (handle) => new Uint8Array(await (await handle.getFile()).slice(0, 8192).arrayBuffer());
  /** 這個頁面自己的文件名（file:// 打開時才有意義） */
  const ownName = () => { try { const n = decodeURIComponent(location.pathname.split('/').pop() || ''); return /\.html?$/i.test(n) ? n : ''; } catch (e) { return ''; } };
  /**
   * 這個頁面自己在電腦上的完整位置，寫成資源管理器裡看到的樣子（file:// 打開時才有）。
   * 只能寫出來給人看、給人複製：Windows 的選擇窗口可以在文件名一欄貼上完整位置再回車
   */
  function ownPath() {
    if (location.protocol !== 'file:' || !ownName()) return '';
    let p;
    try { p = decodeURIComponent(location.pathname); } catch (e) { return ''; }
    if (/^\/[A-Za-z]:\//.test(p)) return p.slice(1).replace(/\//g, '\\');               // file:///E:/a/b.html → E:\a\b.html
    if (location.host) return '\\\\' + location.host + p.replace(/\//g, '\\');           // 網絡位置
    return p;
  }
  /** 選擇窗口的起始位置：只能是幾個固定的系統文件夾，或一個已經拿到許可的文件夾；認得準才指定，認不準就不指定 */
  async function pickStart() {
    const m = /^[A-Za-z]:\\Users\\[^\\]+\\(?:OneDrive[^\\]*\\)?(Desktop|桌面|Downloads|下載|下载|Documents|文檔|文档)\\/i.exec(ownPath());
    if (m) return /desktop|桌面/i.test(m[1]) ? 'desktop' : /downloads|下載|下载/i.test(m[1]) ? 'downloads' : 'documents';
    // 工具就放在存檔文件夾裡的話（裡面有同名的工具文件），從存檔文件夾開始
    const dir = wd.handle();
    if (dir && ownName()) {
      try { if (toolInfo(await headOf(await dir.getFileHandle(ownName())))) return dir; } catch (e) { /* 不在那裡 */ }
    }
    return undefined;
  }
  async function copyText(text) {
    try { await navigator.clipboard.writeText(text); return true; } catch (e) { /* 換老辦法 */ }
    // 模態窗口外面的東西是不能選中的：臨時的輸入框要放在最上面那個打開的窗口裡
    const host = [...document.querySelectorAll('dialog[open]')].pop() || document.body;
    const ta = h('textarea', { style: 'position:fixed;left:-9999px;top:0' });
    ta.value = text;
    host.append(ta);
    ta.focus(); ta.select();
    let ok = false;
    try { ok = document.execCommand('copy') && document.activeElement === ta; } catch (e) { ok = false; }
    ta.remove();
    return ok;
  }
  /** 這個文件是不是「正在用的這一個」：名字和這個頁面一樣（知道自己名字時），而且裡面的版本和打包日期也和這個頁面一樣 */
  async function sameAsRunning(handle) {
    if (ownName() && handle.name !== ownName()) return false;
    const info = toolInfo(await headOf(handle));
    return !!info && info.version === BC.config.version && info.built === BC.config.built;
  }
  /**
   * 記住的那個工具文件還能不能直接寫。必須在點擊之後立刻調用（裡面要申請寫入許可）。
   * 返回 { handle } 可以寫；{ why } 不能寫的原因（'none' 沒記過，'denied' 沒拿到許可，'changed' 已經不是正在用的這一個了）
   */
  async function rememberedTool() {
    let handle;
    try { handle = await store.get('kv', TOOL_FILE); } catch (e) { return { why: 'none' }; }
    if (!handle || !handle.createWritable) return { why: 'none' };
    try { if ((await handle.requestPermission({ mode: 'readwrite' })) !== 'granted') return { why: 'denied' }; }
    catch (e) { return { why: 'denied' }; }
    try { return (await sameAsRunning(handle)) ? { handle } : { why: 'changed' }; } catch (e) { return { why: 'changed' }; }
  }
  /** 把新版寫進文件。有許可、文件已存在時，瀏覽器是先寫臨時文件、關閉時才替換，寫到一半出錯原文件不變 */
  const writeTool = (handle, bytes) => wd.writeSafely(handle, () => bytes);
  /**
   * 更新紀錄：不打包在工具裡，打開「更新紀錄」頁簽時向雲後台取。返回 { latest, newer, items: [{ version, date, notes: [..] }] }，新的在上；
   * latest 是已發佈的最新版本號，newer 表示它比現在用的新。
   * 沒有開著帶項目和密鑰的稿件時取不了（返回 null）；連不上、後台不認時拋出錯誤
   */
  async function changelog() {
    const url = releaseUrl('changelog');
    if (!url) return null;
    const got = await fetchJson(url, 8000);
    // 後台返回的內容不能輕信：只留認得的樣子，數量和長度都設上限
    const rows = got && Array.isArray(got.items) ? got.items.slice(0, 300) : [];
    const latest = got && typeof got.latest === 'string' && verNum(got.latest) ? got.latest : '';
    const items = rows.filter((r) => r && typeof r === 'object' && typeof r.version === 'string' && verNum(r.version) && Array.isArray(r.notes))
      .map((r) => ({ version: r.version, date: typeof r.date === 'string' ? r.date.slice(0, 10) : '', notes: r.notes.filter((n) => typeof n === 'string' && n.trim()).slice(0, 30).map((n) => n.slice(0, 300)) }))
      .filter((r) => r.notes.length)
      .sort((x, y) => (verLess(x.version, y.version) ? 1 : verLess(y.version, x.version) ? -1 : 0));   // 新的在上
    return { latest, newer: !!latest && verLess(toolVersion(), latest), items };
  }

  /** 取得發佈的那一版，並確認它能用：確實是這個工具、完整、就是提示的那一版、比現在的新 */
  async function fetchRelease(version) {
    const url = releaseUrl('download');
    if (!url) throw new Error(DENIED);
    // 不管哪一步不行，使用者看到的都是同一句；原因寫進 console
    const give = (why) => { console.error(why); return new Error('沒能下載新版，請稍後再試，或聯絡負責人。'); };
    let bytes;
    try { bytes = await fetchBytes(url, 60000); }
    catch (e) { throw give('沒能下載新版：' + (e && e.denied ? '雲後台上找不到這一版（404）' : (e && e.raw) || errText(e))); }
    const info = toolInfo(bytes);
    if (!info) throw give('下載到的不是工具文件，沒有保存');
    if (!/<\/html>\s*$/.test(new TextDecoder('utf-8').decode(bytes.slice(-64)))) throw give('下載到的工具文件不完整，沒有保存');
    if ((version && info.version !== version) || (toolVersion() && !verLess(toolVersion(), info.version))) throw give('下載到的是 ' + info.version + '，不是要更新的那一版，沒有保存');
    return { bytes, version: info.version };
  }
  /** 重新載入會丟掉還沒存好的東西：先存，確實存好了才載入。沒存好就不載入，返回 false */
  async function reloadSaved() {
    try { await saveNow(); } catch (e) { console.error(e); }
    // 進度文件已經允許寫入、卻還沒核對好（比如保存途中發現它被別的程序改過）：這時也不能載入，和強制更新窗口的判定一致
    if (S.proj && (pendingSave() || backupFailed || S.disk.error || (S.disk.granted && !S.disk.ready))) return false;
    location.reload();
    return true;
  }
  /** 寫好了：記下要更新到哪一版（重新載入後核對），然後提示重新載入 */
  function updatedDialog(handle, version) {
    try { sessionStorage.setItem(UPDATED_KEY, version); } catch (e) { /* 記不下來只是少一次核對 */ }
    const same = handle.name === ownName();
    const body = h('div', { class: 'form', id: 'tool-updated' }, h('div', null, same ? '點「重新加載」就是新版。' : '新版已寫進「' + handle.name + '」，請關掉這個頁面，改用它。'));
    const reload = async () => {
      if (!(await reloadSaved())) body.append(h('div', { class: 'forced-warn', id: 'tool-unsaved' }, '還有修改沒保存，先不要重新加載。請點右上角的 ×（不要關瀏覽器），等上方顯示「已保存」後按 F5。'));
    };
    BC.ui.dialog('已更新到 ' + version, body, same ? [{ text: '重新加載', primary: true, onclick: reload }] : [{ text: '知道了', primary: true, onclick: (close) => close() }]);
  }
  /**
   * 重新載入之後核對：剛才說更新到某一版，現在這個頁面還是舊的，說明新版寫進的不是正在用的這個文件
   * （比如選了別處一份同名的）。告訴使用者，並忘掉那個文件，下次重新選
   */
  async function checkUpdated() {
    let want = '';
    try { want = sessionStorage.getItem(UPDATED_KEY) || ''; sessionStorage.removeItem(UPDATED_KEY); } catch (e) { return; }
    if (!want || !toolVersion() || !verLess(toolVersion(), want)) return;
    try { await store.del('kv', TOOL_FILE); } catch (e) { console.warn(errText(e)); }
    BC.ui.dialog('沒有更新成功', h('div', { class: 'form', id: 'tool-wrong-file' },
      h('div', null, '剛才新版寫進的不是你正在用的這個文件，所以現在還是 ' + toolVersion() + '。'),
      h('div', { class: 'muted' }, '請再點一次「更新」，選中正在用的這一個' + (ownPath() ? '：' + ownPath() : '') + '。')),
    [{ text: '知道了', primary: true, onclick: (close) => close() }]);
  }
  let updating = false;
  /** 「更新」按鈕。從鏈接打開：重新載入就是新版。打開工具文件：能原地更新就原地更新，否則交給瀏覽器下載成一個新文件 */
  async function downloadRelease(version) {
    if (updating) return;   // 下載要幾秒：連點只算一次
    updating = true;
    if (BC.config.linked) {
      // 從存好到新頁面出來可能隔幾秒（頁面要向服務器取）：這段時間擋住界面，不然接著打的字存不下
      lockUi(true);
      let leaving = false;
      try {
        // 先確認取得到頁面：斷網或服務器出問題時重新載入，手上還能用的工具會變成瀏覽器的錯誤頁
        let reachable = false;
        try { reachable = (await fetch(location.href, { cache: 'no-cache', signal: AbortSignal.timeout(8000) })).ok; } catch (e) { console.warn('更新前取不到頁面', errText(e)); }
        if (!reachable) { toast('現在連不上服務器，沒有更新。工具可以照常使用，請稍後再試。', 'error', true); return; }
        leaving = await reloadSaved();
        if (leaving) return;
        // 沒存好。必須更新的窗口開著：讓它重新核對、保存並照實顯示（還是存不好會給「重試保存」），存好了就接著載入；否則提示一句
        if (forcedSave) { await forcedSave(); leaving = await reloadSaved(); }
        else toast('還有修改沒保存，沒有更新。等上方顯示「已保存」後再點一次。', 'error', true);
      } finally { if (!leaving) { lockUi(false); updating = false; } }
      return;
    }
    const btns = [...document.querySelectorAll('#btn-release-get, #btn-forced-get, #btn-log-get')], texts = btns.map((x) => x.textContent);
    const busy = (on) => btns.forEach((x, k) => { if (x.isConnected) { x.disabled = on; x.textContent = on ? '下載中…' : texts[k]; } });
    try {
      if (!window.showOpenFilePicker) {
        busy(true);
        const got = await fetchRelease(version);
        download(got.bytes, '霸霸譯稿台_' + got.version + '.html', 'text/html');
        toast('新版存好後，請關掉這個頁面，改用新文件。');
        return;
      }
      // 以前選過：趁點擊還新鮮，先把寫入許可要到手，再去下載
      const known = await rememberedTool();
      busy(true);
      const got = await fetchRelease(version);
      if (known.handle) {
        try { await writeTool(known.handle, got.bytes); updatedDialog(known.handle, got.version); return; }
        catch (e) { console.warn('寫不進上次選的工具文件，改為重新選擇', errText(e)); }
      }
      await pickTool(got, known.why);
    } finally { updating = false; busy(false); }
  }
  /** 第一次（或上次選的文件用不了了）：說清楚要選哪個，使用者點了再彈出選擇窗口。說明要短（用戶 2026-12-30） */
  async function pickTool(got, why) {
    const name = ownName() || '霸霸譯稿台.html', full = ownPath();
    const startIn = await pickStart();   // 先算好：按鈕點下去之後要馬上彈選擇窗口，中間不能再等別的
    const copy = h('button', { type: 'button', class: 'mini', id: 'btn-tool-copy' }, '複製');
    copy.addEventListener('click', guard(async () => { copy.textContent = (await copyText(full)) ? '已複製' : '複製不了，請手動選'; }));
    const note = h('div', { class: 'forced-warn', id: 'tool-pick-note', hidden: true });
    const say = (text) => { note.textContent = text; note.hidden = !text; };
    if (why === 'denied') say('上次選的工具文件這次沒有拿到寫入許可，請重新選一次。');
    BC.ui.dialog('更新工具', h('div', { class: 'form', id: 'tool-pick' },
      h('div', null, '請選中你正在用的工具文件' + (full ? '' : '「' + name + '」') + '；瀏覽器問能不能保存修改時，請點允許。只需要這一次。'),
      full ? h('div', { class: 'tool-path' }, h('code', null, full), copy) : null,
      full ? h('div', { class: 'muted' }, '可以把它貼進選擇窗口的文件名一欄。') : null,
      note),
    [{ text: '選擇文件並更新', primary: true, onclick: async (close) => {
      say('');
      const opts = { id: 'babacat-tool', types: TOOL_TYPES, excludeAcceptAllOption: true, multiple: false };
      if (startIn) opts.startIn = startIn;
      let handle;
      try { [handle] = await window.showOpenFilePicker(opts); }
      catch (e) { if (e && e.name === 'AbortError') return; throw e; }   // 在選擇窗口裡點了取消：留在這個對話框
      // 只往本來就是這個工具的文件裡寫；不是的話一個字都不動它
      let info = null;
      try { info = toolInfo(await headOf(handle)); } catch (e) { info = null; }
      if (!info) { say('「' + handle.name + '」不是譯稿台的工具文件，沒有改動它。請重新選。'); return; }
      let allowed = false;
      try { allowed = (await handle.requestPermission({ mode: 'readwrite' })) === 'granted'; } catch (e) { allowed = false; }
      if (!allowed) { say('沒有寫入許可。請再點一次，並點「允許」。'); return; }
      try { await writeTool(handle, got.bytes); }
      catch (e) { console.error('寫不進工具文件', e); say('沒能寫進「' + handle.name + '」，原來的文件沒有變。請關掉正在使用它的程序後再試。'); return; }
      try { await store.put('kv', handle, TOOL_FILE); } catch (e) { console.warn('沒能記住工具文件的位置', errText(e)); }
      close();
      updatedDialog(handle, got.version);
    } }]);
  }
  function paintRelease(rel) {
    const bar = document.getElementById('release-bar');
    bar.textContent = '';
    bar.hidden = !rel || releaseSeen === rel.version;
    if (bar.hidden) return;
    bar.append(h('b', null, '工具有新版 ' + rel.version + (rel.date ? '（' + rel.date + '）' : '')),
      rel.notes ? h('span', { class: 'rb-notes', title: rel.notes }, rel.notes) : null,
      h('button', { type: 'button', class: 'mini', id: 'btn-release-get', onclick: guard(() => downloadRelease(rel.version)) }, '更新'),
      h('button', { type: 'button', class: 'x', title: '先不更新（下次打開還會提示）', onclick: () => { releaseSeen = rel.version; bar.hidden = true; } }, '×'));
  }
  /**
   * 這一版太舊、必須更新：擋住整個界面（窗口關不掉，表格不能再改），並把手上的進度存好。
   * 「現有進度已保存」只在真的存好之後才寫：寫瀏覽器備份或寫進度文件失敗時（例如文件正被 Excel 打開），
   * 改成說明還沒存好、先別關頁面，並給一個「重試保存」。使用者照著「已保存」關了頁面卻丟了字，是最壞的結果
   */
  async function forceUpdate(latest) {
    if (forcedDlg) return;
    const body = h('div', { class: 'dlg-body' });
    const retry = h('button', { type: 'button', id: 'btn-forced-save' }, '重試保存');
    const get = h('button', { type: 'button', class: 'primary', id: 'btn-forced-get', onclick: guard(() => downloadRelease(latest)) }, '更新' + (latest ? '到 ' + latest : ''));
    forcedDlg = h('dialog', { class: 'dlg forced', id: 'forced-update' }, h('div', { class: 'dlg-head' }, h('b', null, '需要更新工具')), body, h('div', { class: 'dlg-foot' }, retry, get));
    forcedDlg.addEventListener('cancel', (ev) => ev.preventDefault());
    // 連按 Esc 時瀏覽器會直接關掉對話框：關掉就立刻再打開
    forcedDlg.addEventListener('close', () => { if (forcedDlg.isConnected) forcedDlg.showModal(); });
    const paint = (state) => {
      body.textContent = '';
      body.append(h('div', null, '當前版本過舊，必須更新才能繼續使用。'),
        state === 'saving' ? h('div', { class: 'muted' }, '※正在保存現有進度…')
          : state === 'ok' ? h('div', { class: 'muted', id: 'forced-saved' }, '※現有進度已保存，更新後使用同一存檔文件夾即可繼續。')
            : h('div', { class: 'forced-warn', id: 'forced-unsaved' }, '※還有修改沒保存。請先不要關閉頁面：關掉正開著進度文件的 Excel，再點「重試保存」。還不行請聯絡負責人。'));
      retry.hidden = state !== 'bad';
    };
    const save = async () => {
      paint('saving');
      // 進度文件還沒核對好（比如上一次保存時發現它被別的程序改過）：光再存一次沒有用，要先重新核對
      if (S.disk.granted && !S.disk.ready) { try { await syncDisk(); } catch (e) { console.error('強制更新前核對進度文件失敗', e); } }
      try { await saveNow(); } catch (e) { console.error('強制更新前保存失敗', e); }
      // ready=false：保存途中發現進度文件被別的程序改過，停下來沒寫。這時不能說「已保存」
      paint(!pendingSave() && !backupFailed && !S.disk.error && S.disk.ready ? 'ok' : 'bad');
    };
    retry.addEventListener('click', guard(save));
    forcedSave = save;
    // 先讓正在編輯的格子失去焦點，它的內容才會收進稿件；再擋住界面、保存
    if (document.activeElement && document.activeElement.blur) document.activeElement.blur();
    document.body.append(forcedDlg);
    forcedDlg.showModal();
    await save();
  }

  // ---------- 導出 ----------
  // 以前導入的稿件，表格名裡可能還帶著上一手導出時加的後綴：這裡再去一次
  const baseName = () => BC.dicts.tableName(S.proj.fileName, S.proj.color || '');

  /**
   * 導出週報：一份乾淨的表格，只有自己這部分的行（稿件裡本來就只有自己顏色的行）。
   * 列是 file、標籤、原文，後面是各階段的譯文：初翻階段 1 列，校對 2 列，回看 3 列。沒翻的行留空（抄作業的行寫「【待統一】」）。
   * 週報會交給組外的人，所以不帶行號、備註、重複標記、顏色，也沒有公式和 info 頁簽（用戶 2026-12-30 定的）。
   * 統一階段沒有週報。
   */
  async function exportWeekly() {
    const proj = S.proj, stage = proj.stage || 'first';
    if (stage === 'unify') throw new Error('統一階段沒有週報');
    // 週報是交給組外人員的，只該有自己這部分。稿件是按「全部」導入的（小表格可以這樣選）而表格裡有幾種顏色時，先問清楚
    const colors = [...new Set(S.rows.map((r) => r.color).filter(Boolean))];
    if (colors.length > 1 && !confirm('這份稿件裡有 ' + colors.length + ' 種顏色的行（' + colors.slice(0, 6).join('、') + (colors.length > 6 ? '…' : '') + '），週報會把它們全部導出。\n\n仍然要導出嗎？')) return;
    await flush();   // 正在輸入的那一格先收進來
    // 前面階段的譯文：優先用留檔列；留檔是空的（上一階段不是用工具做的）就用導入時「繁中翻譯」裡的內容，那正是上一階段交來的稿
    const cols = stage === 'first' ? [['初翻', (r) => r.zh]]
      : stage === 'proof' ? [['初翻', (r) => r.v1 || r.zh0], ['校對', (r) => r.zh]]
        : [['初翻', (r) => r.v1], ['校對', (r) => r.v2 || r.zh0], ['回看', (r) => r.zh]];
    const table = [['file', '標籤', '原文'].concat(cols.map((c) => c[0]))];
    // 抄作業的行（標了「回看去抄作業」）還沒有譯文時，週報裡寫「【待統一】」，看的人才知道這不是漏翻（用戶 2026-12-30 定的）：
    // 每個階段都這樣，每一個空著的譯文列都寫；只看有沒有標記和格子空不空，不看鎖沒鎖。譯者解鎖後自己翻了的照實導出。
    // 只寫在週報文件裡，稿件和交稿的表格不受影響
    const PENDING = '【待統一】';
    for (const row of S.rows) {
      const blank = BC.dicts.rowMark(row).kind === 'copy' ? PENDING : '';
      table.push([row.file, row.tag, row.ja].concat(cols.map((c) => c[1](row) || blank)));
    }
    const out = await X.build(table, '週報', [14, 12, 46].concat(cols.map(() => 46)));
    const name = [baseName(), proj.color || '', STAGE_NAME[stage], '週報', new Date().toISOString().slice(0, 10)].filter(Boolean).join('_') + '.xlsx';
    download(out, wd.safeName(name), 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    toast('已生成週報：' + (table.length - 1) + ' 行，' + cols.length + ' 列譯文。請在瀏覽器的下載或保存窗口裡把它存好。');
  }

  async function exportXlsx() {
    await saveNow();
    // 從這裡起只用這一刻的稿件：下面有好幾處要等，期間 S.proj、S.rows 即使被換掉也不會寫串
    const proj = S.proj, rows = S.rows;
    const cols = proj.cols, stage = proj.stage || 'first';
    // 打開原表格並核對是不是導入時的那一份；不是就拋錯
    const check = async (bytes) => {
      const book = await X.open(bytes);
      if (!book.sheets[proj.sheetIdx]) throw new Error('導入時的表格裡找不到工作表「' + proj.sheetName + '」，已取消導出');
      // 稿件每一行的原文都要和原文件同一行相同，避免寫進別的文件或錯位
      const cells = new Map((await X.readSheet(book, proj.sheetIdx)).map((r) => [r.r, r.c]));
      const bad = rows.filter((r) => ((cells.get(r.r) || [])[cols.ja] || '') !== r.ja).length;
      if (bad) throw new Error('表格裡有 ' + bad + ' 行的原文和稿件不同，看起來不是導入時的表格，已取消導出');
      // 列的位置要和導入時一樣（按表頭名稱重新認一次）。不一樣說明選到的是改過結構的表格，寫進去會錯列
      // 表頭取法和導入時一樣：第一個有內容的行。只核對導入時認到的列（會被寫入的列）；
      // 導入時沒有的列（例如舊稿件沒有備註列）不寫也不核對，免得認列規則一改，舊稿件就導不出
      const sheetRows = [...cells.keys()].sort((x, y) => x - y);
      const now = BC.dicts.detectCols(cells.get(sheetRows[0]) || []);
      const moved = ['ja', 'zh', 'proof', 'first', 'note'].filter((k) => cols[k] != null && cols[k] >= 0 && cols[k] !== now[k]);
      if (moved.length) { console.error('列的位置和導入時不一樣：' + moved.join('、')); throw new Error('表格的列和導入時不一樣，沒有導出。請選擇導入時的表格。'); }
      return { wb: book, orig: cells };
    };
    // 原表格從哪裡來：這台電腦的瀏覽器裡 → 存檔文件夾裡的副本 → 都沒有才請使用者選
    let buf = await store.get('files', proj.id);
    let src = null, fetched = false;
    if (!buf) {
      const named = S.disk.handle ? wd.draftName(S.disk.handle.name) : '';
      for (const name of [named, proj.name]) {
        const copy = !src && name ? await wd.readSource(name) : null;
        if (!copy) continue;
        try { src = await check(copy); buf = copy; fetched = true; } catch (e) { console.warn('存檔文件夾裡的表格副本對不上', e); }
      }
    }
    if (!buf) {
      // 前面讀文件可能已經花了幾秒，瀏覽器不再把它算作「剛點過」；所以用一個按鈕讓使用者再點一下來選文件
      const f = await new Promise((resolve) => {
        const dlg = BC.ui.dialog('找不到導入時的表格', h('div', { class: 'form' }, h('div', null, '這台電腦和存檔文件夾裡都沒有導入時的表格的副本。請選擇導入時的表格。')), [
          { text: '選擇 Excel', primary: true, onclick: async (close) => { const picked = await BC.ui.pickFile('.xlsx'); resolve(picked); close(); } }]);
        dlg.el.addEventListener('close', () => resolve(null));
      });
      if (!f) return;
      buf = await f.arrayBuffer();
      fetched = true;
    }
    if (!src) src = await check(buf);
    if (fetched) await store.put('files', buf, proj.id);
    const { wb, orig } = src;
    const byCol = new Map();
    const skippedRows = new Set();   // 表格裡被別人改過、沒有覆蓋的行
    const cell = (row, col) => (orig.get(row.r) || [])[col] || '';
    const put = (col, row, text) => {
      if (col == null || col < 0 || text === cell(row, col)) return;
      if (!byCol.has(col)) byCol.set(col, new Map());
      byCol.get(col).set(row.r, text);
    };
    for (const row of rows) {
      // 譯文、備註：只寫這份稿件裡改過的格（和導入時不同的）。沒改過的不寫：選到的表格如果是別人後來更新過的版本，
      // 那些格裡是別人的新內容，不能用導入時的舊值蓋回去。
      // 改過的格，如果表格裡那一格既不是導入時的內容、也不是現在要寫的內容，說明別人也改了它：不覆蓋，最後提示
      const own = (col, was, text) => {
        if (text === was) return true;
        const cur = cell(row, col);
        if (cur !== was && cur !== text) { skippedRows.add(row.r); return false; }
        put(col, row, text);
        return true;
      };
      const zhOk = own(cols.zh, row.zh0, row.zh);
      own(cols.note, row.note0, row.note);
      // 留檔：把這個階段的結果一併貼好。譯文是空的不寫，避免蓋掉原有的留檔。和譯文、備註一樣不能蓋掉別人的內容：
      // 譯文那一格被別人改過（上面已跳過）時，留檔也不寫；
      // 這一行沒改過：只在留檔格是空的、而且表格裡的譯文還是導入時那樣時才補；
      // 這一行改過：留檔格裡若既不是空的、也不是導入時的留檔或譯文、也不是現在要寫的，說明別人動過，不覆蓋並計數
      const edited = row.zh !== row.zh0;
      const stash = (col, was) => {
        if (row.zh === '' || !(col >= 0) || !zhOk) return;
        const cur = cell(row, col);
        if (cur === row.zh) return;
        if (!edited) { if (cur === '' && cell(row, cols.zh) === row.zh) put(col, row, row.zh); return; }
        if (cur !== '' && cur !== str(was) && cur !== row.zh0) { skippedRows.add(row.r); return; }
        put(col, row, row.zh);
      };
      if (stage === 'first') stash(cols.first, row.v1);
      if (stage === 'proof') {
        stash(cols.proof, row.v2);
        // 初翻留檔是空的（初翻不是用工具做的）：用導入時的譯文補上。表格裡的譯文已經不是導入時那樣（別人更新過）就不補
        if (row.zh0 !== '' && cols.first >= 0 && cell(row, cols.first) === '' && (cell(row, cols.zh) === row.zh0 || (edited && zhOk))) put(cols.first, row, row.zh0);
      }
    }
    const skipped = [...skippedRows].sort((x, y) => x - y);
    const cells = [...byCol.values()].reduce((n, m) => n + m.size, 0);
    if (!cells) { exportResult({ skipped }); return; }
    const formulas = [];   // 表格裡是公式的格：跳過不寫，其餘照常導出
    const out = await X.patchCols(wb, proj.sheetIdx, byCol, formulas);
    // 文件名帶上顏色：幾個人交上來的才分得出是誰的（和週報的文件名同一個順序）。
    // 稿件沒有顏色（表格沒有顏色列、按「全部」導入、統一階段）時不寫這一段
    const name = wd.safeName([BC.dicts.tableName(proj.fileName, proj.color || ''), stage === 'unify' ? '' : proj.color || '', STAGE_NAME[stage] || '初翻', stamp()].filter(Boolean).join('_')) + '.xlsx';
    download(out, name, 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    const missing = [];
    if (stage === 'first' && !(cols.first >= 0)) missing.push('初翻留檔');
    if (stage === 'proof' && !(cols.proof >= 0)) missing.push('校對留檔');
    if (!(cols.note >= 0) && rows.some((r) => r.note !== '')) missing.push('備註');
    exportResult({ name, written: cells - formulas.length, skipped, formulas, missing });
  }

  /** 導出的結果：用要手動關閉的對話框告知（文件名、沒寫的格子在哪幾行），不用幾秒就消失的提示 */
  function exportResult(res) {
    const SHOW = 60;
    const rowsText = (list) => list.slice(0, SHOW).join('、') + (list.length > SHOW ? ' 等，共 ' + list.length + ' 行' : '');
    const lines = [];
    if (res.name) {
      // 文件是交給瀏覽器去保存的，之後存到了哪、存成了沒有，工具並不知道：只說「已生成」，不替瀏覽器說它在下載文件夾
      lines.push(h('div', null, '已生成「' + res.name + '」，寫回 ' + res.written + ' 格。導入時的表格沒有改動。'));
      lines.push(h('div', { class: 'muted' }, '瀏覽器會把它存到下載文件夾，或者彈出窗口讓你選位置。保存好之後，請把它交給負責人。'));
    } else {
      lines.push(h('div', null, res.skipped.length ? '沒有寫出任何格子，也沒有生成文件。' : '內容和導入時的表格相同，沒有需要寫回的格子，沒有生成文件。'));
    }
    if (res.skipped.length) lines.push(h('div', { class: 'export-warn' }, h('b', null, '有 ' + res.skipped.length + ' 行沒有覆蓋：'), '表格裡這些行已經被改成別的內容（可能是別人更新過），請人工核對。', h('div', null, '行號：' + rowsText(res.skipped))));
    if (res.formulas && res.formulas.length) lines.push(h('div', { class: 'export-warn' }, h('b', null, '有 ' + res.formulas.length + ' 格是公式，沒有寫：'), h('div', null, res.formulas.slice(0, SHOW).join('、') + (res.formulas.length > SHOW ? ' 等' : ''))));
    if (res.missing && res.missing.length) lines.push(h('div', { class: 'export-warn' }, '表格裡沒有「' + res.missing.join('」「') + '」列，這部分沒有寫出。'));
    BC.ui.dialog(res.name ? '已生成導出文件' : '沒有導出', h('div', { class: 'form', id: 'export-result' }, lines), [{ text: '知道了', primary: true, onclick: (close) => close() }]);
  }

  async function exportTmx() {
    const pairs = S.rows.filter((r) => r.zh && r.ja).map((r) => [r.ja, r.zh]);
    if (!pairs.length) { toast('還沒有已翻譯的行'); return; }
    download(BC.dicts.buildTmx(pairs, 'ja-JP', 'zh-HK'), baseName() + '_' + stamp() + '.tmx', 'application/xml');
    toast('已導出 TMX：' + pairs.length + ' 句，可在 Trados 的記憶庫導入');
  }

  // ---------- 首頁與存檔文件夾 ----------
  /** 存檔文件夾裡有哪些稿件，以及這台電腦裡還有哪些稿件沒有對應的文件。
   *  unread：文件夾裡有讀不出來的文件（被佔用、被另存成別的格式），此時「沒有對應文件」的判斷不一定準 */
  async function listDrafts() {
    const inDir = await wd.list();
    const seen = new Set();
    let unread = 0;
    for (const it of inDir) {
      try { it.who = await disk.peek(it.handle); } catch (e) { it.who = null; }
      if (!it.who) { unread++; continue; }
      it.twin = seen.has(it.who.id);
      seen.add(it.who.id);
    }
    const old = (await store.all('projects')).sort((a, b) => b.created - a.created).filter((p) => !seen.has(p.id));
    return { inDir, old, unread };
  }

  /** 首頁：還沒選存檔文件夾時只有「選擇」這一步；選好後才出現導入和稿件列表 */
  let welcomeRun = 0;
  async function paintWelcome() {
    const run = ++welcomeRun;   // 同時觸發兩次時只讓最後一次畫列表，免得重複
    const st = wd.state();
    const el = (id) => document.getElementById(id);
    el('btn-workdir').hidden = !st.supported || st.granted;
    el('btn-workdir-text').textContent = st.has ? '繼續使用存檔文件夾「' + st.name + '」' : '選擇存檔文件夾';
    el('wd-hint').hidden = st.has;
    if (!st.supported) el('wd-hint').textContent = BC.ui.UNSUPPORTED;
    el('wd-line').hidden = !st.has;
    el('wd-name').textContent = st.granted ? '存檔文件夾：' + st.name : '';
    el('btn-import2').hidden = !st.granted;
    const box = el('wd-list');
    box.replaceChildren();
    box.hidden = true;
    if (!st.granted) return;
    let items = [], old = [];
    el('wd-old').hidden = true;
    try { const all = await listDrafts(); items = all.inDir.filter((it) => it.who); old = all.old; }
    catch (e) { console.error('讀取存檔文件夾失敗', e); toast('讀不到存檔文件夾，請改用別的文件夾。', 'error', true); return; }
    if (!wd.ready() || run !== welcomeRun) return;
    // 舊版導入、進度還沒存進存檔文件夾的稿件：給一個入口，免得以為不見了
    el('wd-old-text').textContent = old.length ? '另有 ' + old.length + ' 份以前導入的稿件，還沒存進存檔文件夾' : '';
    el('wd-old').hidden = !old.length;
    for (const it of items) {
      box.append(h('button', { class: 'wd-item', title: it.fileName, onclick: guard(() => openFromHandle(it.handle)) },
        h('span', null, h('b', null, it.name), stageBadge(it.who.stage)), h('span', { class: 'muted' }, '上次保存 ' + fmtTime(it.modified))));
    }
    box.hidden = !items.length;
  }

  /** 存檔文件夾剛選好或剛獲得許可：正開著的稿件如果在等寫入許可，順便接上 */
  async function afterWorkDir() {
    const d = S.disk;
    if (S.proj && d.handle && !d.granted) {
      d.granted = await disk.permission(d.handle, false);
      if (d.granted) await syncDisk();
    }
    // 存檔文件夾剛能用：術語文件裡的現在才讀得到
    if (S.proj) await syncMine(S.proj);
    await markOutside(true);
    await paintWelcome();
  }

  /** 正開著的稿件，進度文件在不在目前的存檔文件夾裡。不在的話在保存狀態上標出來，免得以為它跟著文件夾走 */
  async function markOutside(tell) {
    const d = S.disk;
    if (!S.proj || !d.handle || !wd.state().has) return;
    const outside = !(await wd.owns(d.handle));
    if (S.disk !== d) return;
    d.outside = outside;
    paintSaved();
    if (outside && tell) toast('注意：正在翻的這份稿件，進度文件「' + d.handle.name + '」不在現在的存檔文件夾裡，仍然存在原來的位置。要讓它跟著存檔文件夾走，請把它和對應的「…_原表.xlsx」複製進存檔文件夾，再從「我的稿件」打開。', 'error');
  }

  /** 換一個存檔文件夾：先把手上的修改存好 */
  async function changeWorkDir() {
    if (S.proj) await saveNow();
    const ok = await wd.choose();
    if (ok) mineKnown.clear();   // 換了文件夾：不把原來那個文件夾裡的本地術語帶過去
    if (ok) await afterWorkDir(); else await paintWelcome();
    return ok;
  }

  // ---------- 啟動 ----------
  async function boot() {
    BC.grid.init();
    BC.multi.init(S);
    BC.panel.init(S);
    BC.find.init(S, { countInZh, replaceInZh });
    try { await store.open(); } catch (e) {
      console.error('瀏覽器的本機保存無法使用', e);
      toast(e && e.blocked ? e.message : '⚠ 這個瀏覽器現在不能保存，請不要在這裡翻譯，並聯絡負責人。', 'error', true);
      return;
    }
    if (navigator.storage && navigator.storage.persist) navigator.storage.persist().catch(() => {});

    const D = BC.dialogs;
    const on = (id, fn) => document.getElementById(id).addEventListener('click', guard(fn));
    on('btn-import2', () => D.importWizard());
    on('btn-workdir', async () => { if (await ensureWorkDir()) await afterWorkDir(); });
    on('blocker-btn', attachOrGrant);
    on('btn-wd-old', () => D.projects());
    on('btn-wd-change', changeWorkDir);
    on('btn-wd-sync', () => D.syncGuide());
    on('btn-wd-sync0', () => D.syncGuide());
    await wd.load();
    await paintWelcome();
    on('btn-projects', () => D.projects());
    on('btn-check', () => { const who = remote(); if (who && S.checkUrl) window.open(S.checkUrl + '?project=' + encodeURIComponent(who.project), '_blank', 'noopener'); });
    on('btn-dicts', () => D.dicts());
    on('btn-tm', () => D.tm());
    document.getElementById('btn-tm').hidden = !BC.config.features.memory;
    on('btn-ref', () => D.reference());
    document.getElementById('btn-ref').hidden = !BC.config.features.reference;
    // 點「導出」直接寫回 Excel。稿件大時要幾秒，期間擋住整個界面：
    // 不然這時切換稿件或接著打字，導出的文件會和稿件對不上
    on('btn-export', async () => {
      if (BC.config.features.memory) { D.exportMenu(); return; }
      // 還沒做完就導出：先問一句。只在有未翻譯的行或紅色的錯誤時才問
      // 校對、回看階段另外看有沒有還沒看過的行
      const st = BC.grid.stats(), todo = st.total - st.done;
      const unseen = BC.dicts.countsSeen(S.proj.stage) ? st.total - st.seen : 0;
      if ((todo || unseen || st.by.errAll) && !confirm('這份稿件' + [todo ? '還有 ' + todo + ' 行沒有翻譯' : '', unseen ? '還有 ' + unseen + ' 行沒看過' : '', st.by.errAll ? '有 ' + st.by.errAll + ' 行帶紅色的錯誤' : ''].filter(Boolean).join('，') + '。\n仍然要導出嗎？' + (todo || unseen ? '（進度欄「跳到」裡的' : '') + [todo ? '「↓未翻譯」' : '', unseen ? '「↓未看」' : ''].join('') + (todo || unseen ? '可以跳到這些行）' : ''))) return;
      const done = BC.ui.busy('正在導出…');
      try { await exportXlsx(); } finally { done(); }
    });
    on('btn-weekly', async () => { const done = BC.ui.busy('正在導出週報…'); try { await exportWeekly(); } finally { done(); } });
    on('btn-help', () => D.help());
    on('saved', attachOrGrant);
    on('dict-info', async () => { if (S.proj && S.pullError && !S.denied) await updateNow(); });
    // 外觀：三套可切換，記在這台電腦上
    const THEMES = ['b', 'a', 'c'];
    const setTheme = (t) => { document.body.dataset.theme = THEMES.includes(t) ? t : 'b'; try { localStorage.setItem('babacat-theme', document.body.dataset.theme); } catch (e) { /* 不能保存也不影響使用 */ } };
    try { setTheme(localStorage.getItem('babacat-theme') || 'b'); } catch (e) { setTheme('b'); }
    on('btn-theme', () => setTheme(THEMES[(THEMES.indexOf(document.body.dataset.theme) + 1) % THEMES.length]));
    document.getElementById('filter').addEventListener('change', (ev) => { S.filter = ev.target.value; applyFilter(); });
    document.getElementById('speaker').addEventListener('change', (ev) => { S.speaker = ev.target.value; applyFilter(); });
    on('btn-find', () => { if (S.proj) BC.find.toggle(); });
    bindGoto();
    on('btn-empty-clear', clearFilters);
    on('btn-next-todo', () => { if (S.proj) jumpTodo(); });
    on('btn-next-unseen', () => { if (S.proj) jumpUnseen(); });
    on('btn-next-copy', () => { if (S.proj) jumpMark('copy'); });
    on('btn-next-paste', () => { if (S.proj) jumpMark('paste'); });
    // Ctrl+S：和 Trados 一樣可以隨時手動保存；Ctrl+F：查找；Ctrl+H：替換；Ctrl+G：跳到行
    document.addEventListener('keydown', guard(async (ev) => {
      const { key: pressed, ctrlKey, metaKey } = ev;
      const letter = String(pressed).toLowerCase();
      if (!(ctrlKey || metaKey) || !S.proj) return;
      if (letter === 'f' || letter === 'h') { ev.preventDefault(); if (!document.querySelector('dialog[open]')) BC.find.open(letter === 'h'); return; }
      if (letter === 'g') { ev.preventDefault(); if (!document.querySelector('dialog[open]')) openGoto(); return; }
      if (letter !== 's') return;
      ev.preventDefault();
      const d = S.disk;
      if (disk.supported && (!d.handle || !d.granted || !d.ready)) { await flush(); await attachOrGrant(); }
      else await saveNow();
      const now = S.disk;
      if (now.ready && !now.error && !pendingSave()) toast('已保存：' + now.handle.name);
    }));
    // 還有修改沒存進進度文件就要關頁面：瀏覽器會先問一次（和 Trados 關閉時問是否保存一樣），同時開始寫文件
    window.addEventListener('beforeunload', (ev) => {
      if (!pendingSave()) return;
      saveNow().catch((e) => console.error(e));
      ev.preventDefault();
      ev.returnValue = '';
    });
    // 切到後台或頁面即將關閉：立刻把手上的修改寫進瀏覽器備份（關頁面的瞬間來不及寫文件，靠這一份接住）
    document.addEventListener('visibilitychange', () => { if (document.hidden) flush(); else autoUpdate(); });
    window.addEventListener('pagehide', () => { flush(); });
    // 每分鐘看一下距離上次獲取是否已滿間隔（只是本機判斷，不發請求）；電腦休眠後醒來也能及時補上
    setInterval(autoUpdate, 60 * 1000);
    setInterval(() => { retrySave(); paintSaved(); }, RETRY_MS);   // 順便讓「幾分鐘前」跟著走
    // 記住最後所在的行（等表格自己先把「目前這一行」設好再讀）
    document.getElementById('grid').addEventListener('focusin', () => setTimeout(keepPlace, 0));
    setInterval(() => snapshot(false), SNAP_MS);

    // 自動接著上次的稿件；進度還沒存成本地文件的（舊版導入的）不自動打開，要先在稿件列表裡存進存檔文件夾。
    // 「上次的稿件」先看這個標籤頁自己開過的那一份（刷新後回到自己的稿件）；全新的標籤頁才看整個瀏覽器最後打開的那一份。
    // 以前只看後者：兩個標籤頁各開一份時，刷新其中一個，它會去搶另一個標籤頁正開著的稿件，被鎖攔下並報錯。
    // 要自動打開的那一份正被別的標籤頁開著時，安靜地停在首頁——使用者並沒有要求打開它，不該報錯
    checkUpdated().catch((e) => console.error('核對更新結果時出錯', e));
    const usable = async (id) => !!id && !!(await store.get('projects', id)) && !!(await store.get('kv', 'fileHandle:' + id));
    let mine = '';
    try { mine = sessionStorage.getItem(TAB_PROJ) || ''; } catch (e) { mine = ''; }
    const pick = (await usable(mine)) ? mine : await store.get('kv', 'last');
    if (!(await usable(pick))) return;
    let held;
    try { held = await lockProject(pick); } catch (e) { return; }
    await openProject(pick, held);
  }

  BC.app = {
    S, openProject, openFromHandle, moveIntoWorkDir, listDrafts, ensureWorkDir, afterWorkDir, changeWorkDir, lockProject, saveAllRows, reloadTm, applyFilter, updateBar,
    updateNow, updateFromWorkbook, remote, jumpTo, STAGE_NAME, checkRelease, changelog, toolVersion, contentHash, syncDisk, downloadRelease, checkUpdated,
    exportXlsx, exportTmx, accessDenied, DENIED, stageBadge, restoreSnapshot, snapshot, countInZh, replaceInZh, mineAdd, mineUpdate, mineRemove,
  };
  document.addEventListener('DOMContentLoaded', guard(boot));
})(globalThis.BC = globalThis.BC || {});
