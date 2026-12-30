// 本機保存（IndexedDB）。所有稿件、詞庫、記憶庫都只存在使用者自己的瀏覽器裡。
(function (BC) {
  'use strict';
  const DB_NAME = 'babacat', DB_VERSION = 1;
  let dbp = null;

  function open() {
    if (dbp) return dbp;
    dbp = new Promise((resolve, reject) => {
      const req = indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = () => {
        const db = req.result;
        db.createObjectStore('projects', { keyPath: 'id' });
        db.createObjectStore('rows', { keyPath: ['pid', 'i'] });
        db.createObjectStore('files');
        db.createObjectStore('tms', { keyPath: 'id' });
        db.createObjectStore('kv');
        db.createObjectStore('hist', { autoIncrement: true }).createIndex('row', ['pid', 'i']);
        db.createObjectStore('snaps', { keyPath: 'id', autoIncrement: true }).createIndex('pid', 'pid');
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => { console.error('無法打開本機保存', req.error); reject(new Error('無法打開本機保存')); };
      req.onblocked = () => reject(Object.assign(new Error('請關掉其他開著譯稿台的頁面，再刷新。'), { blocked: true }));
    });
    return dbp;
  }

  const wrap = (req) => new Promise((res, rej) => { req.onsuccess = () => res(req.result); req.onerror = () => rej(req.error); });

  /** commitNow：寫入的請求都發出後立刻提交，不等瀏覽器自動提交；頁面正要關閉時能少丟一點 */
  async function tx(stores, mode, fn, commitNow) {
    const db = await open();
    return new Promise((resolve, reject) => {
      const t = db.transaction(stores, mode);
      let result;
      t.oncomplete = () => resolve(result);
      t.onerror = () => reject(t.error || new Error('沒能保存，請聯絡負責人。'));
      t.onabort = () => reject(t.error || new Error('磁盤空間不足，請聯絡負責人。'));
      let ran;
      try { ran = fn(...[].concat(stores).map((s) => t.objectStore(s))); } catch (e) { ran = Promise.reject(e); }
      if (commitNow && t.commit && !(ran && typeof ran.then === 'function')) { try { t.commit(); } catch (_) { /* 已結束或已出錯，交給下面的事件處理 */ } }
      Promise.resolve(ran).then((r) => { result = r; }, (e) => { try { t.abort(); } catch (_) { /* 已結束 */ } reject(e); });
    });
  }

  const range = (pid) => IDBKeyRange.bound([pid, 0], [pid, Number.MAX_SAFE_INTEGER]);

  BC.store = {
    open,
    get: (store, key) => tx(store, 'readonly', (s) => wrap(s.get(key))),
    all: (store) => tx(store, 'readonly', (s) => wrap(s.getAll())),
    put: (store, value, key) => tx(store, 'readwrite', (s) => wrap(key === undefined ? s.put(value) : s.put(value, key))),
    del: (store, key) => tx(store, 'readwrite', (s) => wrap(s.delete(key))),
    rows: (pid) => tx('rows', 'readonly', (s) => wrap(s.getAll(range(pid)))),
    putRows: (rows) => tx('rows', 'readwrite', (s) => { for (const r of rows) s.put(r); }),
    /** 稿件資訊和被修改的行一起寫入，要嘛都成功要嘛都不變 */
    saveRows: (proj, rows) => tx(['projects', 'rows'], 'readwrite', (p, r) => { p.put(proj); for (const x of rows) r.put(x); }, true),
    /** 用新的內容整份替換某稿件的行 */
    replaceRows: (proj, rows) => tx(['projects', 'rows'], 'readwrite', (p, r) => { p.put(proj); r.delete(range(proj.id)); for (const x of rows) r.put(x); }),
    /** 建立稿件：資訊、原文件、所有行、附帶記憶庫在同一個交易裡完成，中途失敗不會留下不完整的稿件 */
    createProject: (proj, buf, rows, tm) => tx(['projects', 'rows', 'files', 'tms'], 'readwrite', (p, r, f, t) => {
      p.put(proj); f.put(buf, proj.id);
      for (const x of rows) r.put(x);
      if (tm) t.put(tm);
    }),
    history: (pid, i) => tx('hist', 'readonly', (s) => wrap(s.index('row').getAll(IDBKeyRange.only([pid, i])))),
    addHistory: (rec) => tx('hist', 'readwrite', (s) => wrap(s.add(rec))),
    snapshots: (pid) => tx('snaps', 'readonly', (s) => wrap(s.index('pid').getAll(IDBKeyRange.only(pid)))),
    /** 新增還原點。定時留的只保留最近 keep 個；帶 safe 標記的（大改動之前自動留的）另外保留最近 keepSafe 個 */
    addSnapshot: (rec, keep, keepSafe) => tx('snaps', 'readwrite', (s) => {
      s.add(rec);
      const timed = [], safe = [];
      const req = s.index('pid').openCursor(IDBKeyRange.only(rec.pid));
      req.onsuccess = () => {
        const c = req.result;
        if (c) { (c.value.safe ? safe : timed).push(c.primaryKey); c.continue(); return; }
        for (const id of timed.slice(0, Math.max(0, timed.length - keep))) s.delete(id);
        for (const id of safe.slice(0, Math.max(0, safe.length - (keepSafe || keep)))) s.delete(id);
      };
    }),
    async deleteProject(pid) {
      await tx(['projects', 'rows', 'files', 'kv', 'hist', 'tms', 'snaps'], 'readwrite', (p, r, f, kv, h, tms, snaps) => {
        const sc = snaps.index('pid').openCursor(IDBKeyRange.only(pid));
        sc.onsuccess = () => { const c = sc.result; if (c) { c.delete(); c.continue(); } };
        p.delete(pid); r.delete(range(pid)); f.delete(pid); tms.delete('p' + pid);
        kv.delete('terms:' + pid); kv.delete('err:' + pid); kv.delete('fileHandle:' + pid); kv.delete('fileState:' + pid);
        const cur = h.index('row').openCursor(IDBKeyRange.bound([pid, 0], [pid, Number.MAX_SAFE_INTEGER]));
        cur.onsuccess = () => { const c = cur.result; if (c) { c.delete(); c.continue(); } };
      });
    },
  };
})(typeof globalThis !== 'undefined' ? (globalThis.BC = globalThis.BC || {}) : this);
