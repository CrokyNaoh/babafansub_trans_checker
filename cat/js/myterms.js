// 自己登記的術語：翻譯時遇到、統一術語表裡還沒有的詞。
// 只有登記的人自己看得到、用得上；同時提交給雲後台，由負責人決定要不要收進統一術語表。
// 收進去之後，下次取到統一術語表時，本地這一條會自動去掉。
// 清單存在存檔文件夾的術語文件裡（讀寫在 app.js），所以同一份清單可能在兩台電腦上各自被改：
// 刪除不能直接拿掉，要留下「已刪」的記號（del），合併時才不會被另一台電腦上的舊內容帶回來。
(function (BC) {
  'use strict';
  const MAX_JA = 60, MAX_ZH = 60, MAX_SRC = 200;
  const FORMAT = 1;   // 術語文件的格式版本

  // 按字截斷，不按編碼單位：表情符號、擴展區漢字佔兩個單位，攔腰截會留下半個字
  const clip = (s, n) => Array.from(String(s == null ? '' : s).trim()).slice(0, n).join('');
  // 術語裡不能有換行：比對時原文和譯文的換行都會先去掉，帶換行的術語永遠對不上
  const term = (s, n) => clip(String(s == null ? '' : s).replace(/[\r\n]+/g, ''), n);
  const newId = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 8);

  /** 還有效的（沒有被自己刪掉的）條目 */
  const alive = (list) => (list || []).filter((t) => !t.del);

  /** 新增一條；同一個原文詞已經登記過就改它的譯名。返回新的清單（不改動傳入的清單） */
  function add(list, entry) {
    const ja = term(entry.ja, MAX_JA), zh = term(entry.zh, MAX_ZH);
    if (!ja) throw new Error('請填原文裡的詞');
    if (!zh) throw new Error('請填翻譯');
    const had = alive(list).find((t) => t.ja === ja);
    if (had) return update(list, had.id, zh);
    return (list || []).concat({ id: newId(), ja, zh, by: clip(entry.by, 20), t: entry.t || Date.now(), row: entry.row || 0, src: clip(entry.src, MAX_SRC), sent: false });
  }

  /** 改譯名。改過的要重新提交 */
  function update(list, id, zh) {
    const v = term(zh, MAX_ZH);
    if (!v) throw new Error('請填翻譯');
    return list.map((t) => (t.id === id && t.zh !== v ? Object.assign({}, t, { zh: v, t: Date.now(), sent: false }) : t));
  }

  /**
   * 刪除：記成「已刪」，不拿掉，並且要再告訴雲後台一次。
   * 不看這台電腦有沒有送過：另一台電腦可能已經送過了，而雲後台收到一條它沒有的刪除也不會出錯
   */
  function remove(list, id) {
    return list.map((t) => (t.id === id && !t.del ? Object.assign({}, t, { del: true, t: Date.now(), sent: false }) : t));
  }

  /**
   * 兩份清單合成一份（術語文件裡的，和這台電腦上還沒寫進文件的）。不改動傳入的清單。
   * 同一條（編號相同）留改得晚的；時間一樣時已刪的優先，再其次是已經送達的。只要有一邊往雲後台送過，就算送過。
   * 兩台電腦各自登記了同一個詞（編號不同）：留改得晚的那條，另一條記成已刪。
   */
  function merge(a, b, now) {
    const at = (t) => Number(t.t) || 0;
    const newer = (x, y) => (at(x) !== at(y) ? (at(x) > at(y) ? x : y) : !!x.del !== !!y.del ? (x.del ? x : y) : x.sent || !y.sent ? x : y);
    const byId = new Map();
    for (const t of (a || []).concat(b || [])) {
      const had = byId.get(t.id);
      if (!had) { byId.set(t.id, t); continue; }
      const win = newer(had, t);
      byId.set(t.id, !win.everSent && (had.everSent || t.everSent) ? Object.assign({}, win, { everSent: true }) : win);
    }
    const all = Array.from(byId.values()), keep = new Map();
    for (const t of all) { if (t.del) continue; const k = keep.get(t.ja); if (!k || at(t) > at(k)) keep.set(t.ja, t); }
    return all.map((t) => (!t.del && keep.get(t.ja) !== t ? Object.assign({}, t, { del: true, t: now || Date.now(), sent: false }) : t));
  }

  /** 術語文件裡的一條：只留認得的欄位，內容不合格（沒有編號、原文或翻譯）的不要 */
  function clean(t) {
    if (!t || typeof t !== 'object' || typeof t.id !== 'string' || !t.id) return null;
    const ja = term(t.ja, MAX_JA), zh = term(t.zh, MAX_ZH);
    if (!ja || !zh) return null;
    const out = { id: t.id, ja, zh, by: clip(t.by, 20), t: Number(t.t) || 0, row: Number(t.row) || 0, src: clip(t.src, MAX_SRC), sent: !!t.sent, everSent: !!t.everSent };
    if (t.del) out.del = true;
    return out;
  }
  /**
   * 術語文件的內容 → { project, items }。不是這種文件就報錯（調用方不能把讀不出來當成「沒有術語」）；
   * 比這一版更新的格式也報錯（帶 newer 標記）：照舊格式寫回去會把認不得的內容弄丟
   */
  function readFile(text) {
    const data = JSON.parse(text);
    if (!data || typeof data !== 'object' || !Array.isArray(data.items)) throw new Error('不是本地術語文件');
    if (Number(data.format) > FORMAT) throw Object.assign(new Error('本地術語文件是更新的版本寫的'), { newer: true });
    return { project: String(data.project || ''), items: data.items.map(clean).filter(Boolean) };
  }
  const fromFile = (text) => readFile(text).items;
  /** 清單 → 術語文件的內容 */
  const toFile = (list, project) => JSON.stringify({ format: FORMAT, project: String(project || ''), items: (list || []).map(clean).filter(Boolean) }, null, 1);

  /**
   * 和統一術語表核對。
   * 統一表裡已經有同一個詞、同一個譯名（主譯名或其他可接受的譯法）：本地這條不需要了，去掉。
   * 同一個詞、譯名不同：留著，並標成「和統一表不同」。
   * 返回 { list: 新清單, dropped: 去掉的條數, conflicts: Map(id → 統一表的譯名[]) }
   */
  function reconcile(list, unified) {
    const byJa = new Map();
    for (const t of unified || []) {
      const ja = (t.ja || '').trim();
      if (!ja) continue;
      if (!byJa.has(ja)) byJa.set(ja, []);
      for (const z of [t.zh, ...(t.alt || [])]) { const v = (z || '').trim(); if (v && !byJa.get(ja).includes(v)) byJa.get(ja).push(v); }
    }
    const conflicts = new Map();
    let dropped = 0;
    const out = [];
    for (const t of list || []) {
      const theirs = byJa.get(t.ja);
      // 送過、之後又改了還沒送出去的先留著：等這次修改告訴了雲後台再去掉，不然那邊會一直停在舊的譯名
      const pending = t.everSent && !t.sent;
      if (!t.del && !pending && theirs && theirs.includes(t.zh)) { dropped++; continue; }
      // 統一表裡有這個詞、而且沒有這個翻譯，才算「和統一表不同」（翻譯相同但還等著提交的那些不算）
      if (!t.del && theirs && !theirs.includes(t.zh)) conflicts.set(t.id, theirs);
      out.push(t);
    }
    return { list: out, dropped, conflicts };
  }

  /** 給術語檢查用的格式：接在統一術語後面一起編譯 */
  function asTerms(list, conflicts) {
    return alive(list).map((t) => ({ ja: t.ja, zh: t.zh, alt: [], mine: true, note: conflicts && conflicts.has(t.id) ? '「' + t.zh + '」是本地術語，和術語表不同' : '' }));
  }

  /** 要提交給雲後台的部分 */
  const unsent = (list) => (list || []).filter((t) => !t.sent);
  /** 送出之前先記下「送過」：即使之後沒收到回覆，也當作雲後台可能已經有這一條 */
  const markTried = (list, items) => { const ids = new Set(items.map((t) => t.id)); return list.map((t) => (ids.has(t.id) && !t.everSent ? Object.assign({}, t, { everSent: true }) : t)); };
  /** 一次請求最多送多少條（雲後台的上限） */
  const BATCH = 50;
  /**
   * 提交成功之後：標成已提交（已刪的也只是標上，記號要留著）。sentItems 是當時送出去的那幾條；
   * 送出去之後又被改過的（時間不同）不算，留到下次再提交
   */
  function markSent(list, sentItems) {
    const done = new Map(sentItems.map((t) => [t.id, t.t]));
    const hit = (t) => done.has(t.id) && done.get(t.id) === t.t;
    return list.map((t) => (hit(t) ? Object.assign({}, t, { sent: true, everSent: true }) : t));
  }

  BC.myterms = { alive, add, update, remove, merge, readFile, fromFile, toFile, reconcile, asTerms, unsent, markTried, markSent, BATCH, MAX_JA, MAX_ZH };
})(globalThis.BC = globalThis.BC || {});
