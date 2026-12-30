// 本機相似句：二元組倒排索引找候選，再用編輯距離算相似度。全部在瀏覽器記憶體裡，不經過服務器。
(function (BC) {
  'use strict';
  // 比相似度之前的清理：控制碼去掉、注音標記只留本體（和「相同原文」的算法一致），再去掉空白和各種括號
  const norm = (s) => (BC.checker ? BC.checker.plain(s) : s).replace(/[\s\u3000「」『』【】（）()]/g, '');

  function levenshtein(a, b) {
    if (a === b) return 0;
    if (!a.length) return b.length;
    if (!b.length) return a.length;
    let prev = new Uint16Array(b.length + 1), cur = new Uint16Array(b.length + 1);
    for (let j = 0; j <= b.length; j++) prev[j] = j;
    for (let i = 1; i <= a.length; i++) {
      cur[0] = i;
      const ca = a.charCodeAt(i - 1);
      for (let j = 1; j <= b.length; j++) {
        const cost = ca === b.charCodeAt(j - 1) ? 0 : 1;
        const v = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + cost);
        cur[j] = v;
      }
      const t = prev; prev = cur; cur = t;
    }
    return prev[b.length];
  }
  const similarity = (a, b) => 1 - levenshtein(a, b) / Math.max(a.length, b.length, 1);

  function create() {
    const entries = [];           // { n, ja, zh, src, row }
    const exact = new Map();      // n -> [entry 下標]
    const grams = new Map();      // 二元組 -> [entry 下標]

    function add(ja, zh, src, row) {
      const n = norm(ja || '');
      if (!n) return null;
      const e = { n, ja, zh: zh || '', src: src || '', row: row == null ? null : row };
      const id = entries.push(e) - 1;
      if (!exact.has(n)) exact.set(n, []);
      exact.get(n).push(id);
      if (exact.get(n).length === 1) {
        const seen = new Set();
        for (let i = 0; i + 1 < n.length; i++) {
          const g = n.substr(i, 2);
          if (seen.has(g)) continue;
          seen.add(g);
          let list = grams.get(g);
          if (!list) grams.set(g, (list = []));
          list.push(id);
        }
      }
      return e;
    }

    /** 找相似句。opts: { min 最低相似度, limit 筆數, skip(entry) 要排除的條目 } */
    function query(ja, opts) {
      const min = (opts && opts.min) || 0.6, limit = (opts && opts.limit) || 5;
      const skip = (opts && opts.skip) || (() => false);
      const q = norm(ja || '');
      if (!q) return [];
      const usable = (e) => e.zh && !skip(e);
      const result = [];
      const seenText = new Set();
      const push = (score, e) => {
        const k = e.n + '\u0001' + e.zh;
        if (seenText.has(k)) return;
        seenText.add(k);
        result.push({ score, ja: e.ja, zh: e.zh, src: e.src, row: e.row });
      };
      for (const id of exact.get(q) || []) if (usable(entries[id])) push(1, entries[id]);
      if (q.length >= 4) {
        const qg = new Set();
        for (let i = 0; i + 1 < q.length; i++) qg.add(q.substr(i, 2));
        const counts = new Map();
        const lists = [...qg].map((g) => grams.get(g)).filter(Boolean).sort((a, b) => a.length - b.length);
        for (const list of lists) {
          if (list.length > 20000 && counts.size > 200) continue;
          for (const id of list) counts.set(id, (counts.get(id) || 0) + 1);
        }
        const cand = [];
        for (const [id, c] of counts) {
          const n = entries[id].n;
          if (n === q) continue;
          const dice = (2 * c) / (qg.size + Math.max(1, n.length - 1));
          if (dice >= min * 0.6) cand.push([dice, id]);
        }
        cand.sort((a, b) => b[0] - a[0]);
        for (const [, id] of cand.slice(0, 40)) {
          const score = similarity(q, entries[id].n);
          if (score < min) continue;
          for (const same of exact.get(entries[id].n)) if (usable(entries[same])) push(score, entries[same]);
        }
      }
      result.sort((a, b) => b.score - a.score);
      return result.slice(0, limit);
    }

    return { add, query, get size() { return entries.length; } };
  }

  /**
   * 從 a 改成 b，改了哪幾處。每一處是 { s, e, old }：b 裡第 s 到 e 個位置（UTF-16 下標，可能是空的）換掉了 a 裡的 old（可能是空的）。
   * old 是空的＝純粹加了字；s === e＝純粹刪了字；兩個都不空＝把 old 換成了別的。
   * 和 diff 一樣按「字」比；太長的句子不比，返回空（調用方就不標刪除的位置）
   */
  function changes(a, b) {
    if (a === b || a.length > 400 || b.length > 400) return [];
    const A = Array.from(a), B = Array.from(b);
    const m = A.length, n = B.length;
    const dp = Array.from({ length: m + 1 }, () => new Uint16Array(n + 1));
    for (let i = m - 1; i >= 0; i--) for (let j = n - 1; j >= 0; j--) {
      dp[i][j] = A[i] === B[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
    }
    const out = [];
    let i = 0, j = 0, pos = 0, cur = null;
    const open = () => { if (!cur) cur = { s: pos, e: pos, old: '' }; return cur; };
    const close = () => { if (cur) { out.push(cur); cur = null; } };
    while (i < m || j < n) {
      if (i < m && j < n && A[i] === B[j]) { close(); pos += B[j].length; i++; j++; }
      else if (i < m && (j >= n || dp[i + 1][j] >= dp[i][j + 1])) { open().old += A[i]; i++; }
      else { open(); pos += B[j].length; cur.e = pos; j++; }
    }
    close();
    return out;
  }

  /** 標出 b 相對於 a 不同的字：返回 b 的片段 [{ text, diff }] */
  function diff(a, b) {
    if (a.length > 400 || b.length > 400) return [{ text: b, diff: a !== b }];
    // 按「字」比，不按 UTF-16 的單位比：罕用漢字、表情佔兩個單位，拆開比會把一個字劈成兩半，顯示成亂碼
    a = Array.from(a); b = Array.from(b);
    const m = a.length, n = b.length;
    const dp = Array.from({ length: m + 1 }, () => new Uint16Array(n + 1));
    for (let i = m - 1; i >= 0; i--) for (let j = n - 1; j >= 0; j--) {
      dp[i][j] = a[i] === b[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
    }
    const out = [];
    const put = (ch, d) => {
      const last = out[out.length - 1];
      if (last && last.diff === d) last.text += ch; else out.push({ text: ch, diff: d });
    };
    let i = 0, j = 0;
    while (j < n) {
      if (i < m && a[i] === b[j]) { put(b[j], false); i++; j++; }
      else if (i < m && dp[i + 1][j] >= dp[i][j + 1]) i++;
      else { put(b[j], true); j++; }
    }
    return out;
  }

  BC.tm = { create, norm, similarity, diff, changes };
})(typeof globalThis !== 'undefined' ? (globalThis.BC = globalThis.BC || {}) : this);
