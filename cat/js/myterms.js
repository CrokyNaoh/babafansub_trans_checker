// 自己登記的術語：翻譯時遇到、統一術語表裡還沒有的詞。
// 只有登記的人自己看得到、用得上；同時提交給雲後台，由負責人決定要不要收進統一術語表。
// 收進去之後，下次取到統一術語表時，本地這一條會自動去掉。
(function (BC) {
  'use strict';
  const MAX_JA = 60, MAX_ZH = 60, MAX_SRC = 200;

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
   * 刪除。從來沒有往雲後台送過的直接拿掉；送過的（哪怕不知道送沒送到）先記成「已刪」，等告訴了雲後台再拿掉，
   * 否則雲後台那邊會留下一條這邊已經不存在、再也刪不掉的登記
   */
  function remove(list, id) {
    return list.filter((t) => !(t.id === id && !t.everSent)).map((t) => (t.id === id ? Object.assign({}, t, { del: true, t: Date.now(), sent: false }) : t));
  }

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
    return alive(list).map((t) => ({ ja: t.ja, zh: t.zh, alt: [], mine: true, note: conflicts && conflicts.has(t.id) ? '「' + t.zh + '」是本地術語，和統一表不同' : '' }));
  }

  /** 要提交給雲後台的部分 */
  const unsent = (list) => (list || []).filter((t) => !t.sent);
  /** 送出之前先記下「送過」：即使之後沒收到回覆，也當作雲後台可能已經有這一條 */
  const markTried = (list, items) => { const ids = new Set(items.map((t) => t.id)); return list.map((t) => (ids.has(t.id) && !t.everSent ? Object.assign({}, t, { everSent: true }) : t)); };
  /** 一次請求最多送多少條（雲後台的上限） */
  const BATCH = 50;
  /**
   * 提交成功之後：標成已提交，已刪的拿掉。sentItems 是當時送出去的那幾條；
   * 送出去之後又被改過的（時間不同）不算，留到下次再提交
   */
  function markSent(list, sentItems) {
    const done = new Map(sentItems.map((t) => [t.id, t.t]));
    const hit = (t) => done.has(t.id) && done.get(t.id) === t.t;
    return list.filter((t) => !(t.del && hit(t))).map((t) => (hit(t) ? Object.assign({}, t, { sent: true, everSent: true }) : t));
  }

  BC.myterms = { alive, add, update, remove, reconcile, asTerms, unsent, markTried, markSent, BATCH, MAX_JA, MAX_ZH };
})(globalThis.BC = globalThis.BC || {});
