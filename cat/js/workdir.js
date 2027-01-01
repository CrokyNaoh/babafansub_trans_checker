// 存檔文件夾：使用者第一次使用時選一次，之後每份稿件的進度（CSV）和導入時的表格副本都自動存在這裡，自己登記的術語
// （本地術語文件）也存在這裡。打開工具時從這裡列出稿件。稿件以文件夾裡的文件為準，瀏覽器裡的只是備份。
(function (BC) {
  'use strict';
  const KEY = 'workDir';
  const CSV = '_譯文.csv';      // 進度文件：<稿件名>_譯文.csv
  const SRC = '_原表.xlsx';     // 導入時的表格副本：<稿件名>_原表.xlsx（導出時用）
  /** 由進度文件的文件名取稿件名；不是進度文件的名字返回空字串 */
  const draftName = (fileName) => (fileName.endsWith(CSV) ? fileName.slice(0, -CSV.length) : '');
  const TERMS = '本地術語_';    // 自己登記的術語：本地術語_<項目>.json（同一個項目的幾份稿件共用）
  const supported = typeof window !== 'undefined' && !!window.showDirectoryPicker && BC.zip.supported;
  const cancelled = (e) => e && e.name === 'AbortError';
  const RW = { mode: 'readwrite' };
  let dir = null, granted = false;

  /** 文件名裡不能出現的字符換成底線 */
  const safeName = (name) => String(name).replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_').replace(/[. ]+$/, '');

  /** 某個句柄（文件或文件夾）是否有讀寫許可。ask=true 時會跳出瀏覽器的授權詢問（必須由使用者的點擊觸發） */
  async function permission(handle, ask) {
    try {
      if ((await handle.queryPermission(RW)) === 'granted') return true;
      return ask ? (await handle.requestPermission(RW)) === 'granted' : false;
    } catch (e) { return false; }
  }
  const allowed = async (ask) => !!dir && permission(dir, ask);

  /** 讀出上次選的文件夾（重開瀏覽器後可能還要再點一次允許） */
  async function load() {
    try { dir = (supported && (await BC.store.get('kv', KEY))) || null; } catch (e) { dir = null; }
    granted = await allowed(false);
    return state();
  }

  /** 讓使用者選擇存檔文件夾；取消時返回 false。必須由點擊觸發。 */
  async function choose() {
    let picked;
    try { picked = await window.showDirectoryPicker({ id: 'babacat', mode: 'readwrite' }); }
    catch (e) { if (cancelled(e)) return false; throw e; }
    // 確實拿到讀寫許可之後才換過去；沒拿到就維持原來的文件夾
    if (!(await permission(picked, true))) return false;
    await BC.store.put('kv', picked, KEY);
    dir = picked;
    granted = true;
    return true;
  }

  /** 對已經選過的文件夾重新請求讀寫許可。必須由點擊觸發。 */
  async function grant() {
    granted = await allowed(true);
    return granted;
  }

  const state = () => ({ supported, has: !!dir, granted: ready(), name: dir ? dir.name : '' });
  const ready = () => !!dir && granted;
  const need = () => { if (!ready()) throw new Error('存檔文件夾還沒有準備好，請先在首頁選擇或允許使用存檔文件夾'); };

  /** 文件夾裡的稿件（按最後保存時間，新的在前） */
  async function list() {
    need();
    const out = [];
    for await (const [name, entry] of dir.entries()) {
      if (entry.kind !== 'file' || !name.endsWith(CSV)) continue;
      let modified = 0, size = 0;
      try { const f = await entry.getFile(); modified = f.lastModified; size = f.size; } catch (e) { continue; }
      if (size) out.push({ name: draftName(name), fileName: name, handle: entry, modified });
    }
    return out.sort((a, b) => b.modified - a.modified);
  }

  const csvName = (name) => safeName(name) + CSV;
  const srcName = (name) => safeName(name) + SRC;

  /** 某份稿件的進度文件。create=false 時不存在返回 null。 */
  async function csv(name, create) {
    need();
    try { return await dir.getFileHandle(csvName(name), { create: !!create }); }
    catch (e) { if (!create && e && e.name === 'NotFoundError') return null; throw e; }
  }

  /** 進度文件是否已經存在而且有內容 */
  async function used(name) {
    const handle = await csv(name, false);
    if (!handle) return false;
    return (await handle.getFile()).size > 0;
  }

  /** 覆寫整個文件，寫到一半出錯就放棄、拋出原來的錯誤。content 是返回內容（字符串或字節）的函數：打開寫入流之後才取 */
  async function writeSafely(handle, content) {
    const w = await handle.createWritable();
    try { await w.write(content()); await w.close(); }
    catch (e) { try { await w.abort(); } catch (_) { /* 已關閉 */ } throw e; }
  }
  async function writeBytes(fileName, buf) {
    const handle = await dir.getFileHandle(fileName, { create: true });
    await writeSafely(handle, () => buf);
  }
  const sameBytes = (a, b) => { const x = new Uint8Array(a), y = new Uint8Array(b); if (x.length !== y.length) return false; for (let i = 0; i < x.length; i++) if (x[i] !== y[i]) return false; return true; };

  /** 把導入的表格存一份副本，之後導出時不用再去找原來的文件。
   *  同名的副本已經存在而且內容不同（以前導入過另一版表格）：先把舊的另存成帶時間的名字，不直接蓋掉。 */
  async function saveSource(name, buf) {
    need();
    const old = await readSource(name);
    if (old && old.byteLength) {
      if (sameBytes(old, buf)) return;
      await writeBytes(safeName(name) + SRC.replace(/\.xlsx$/, '_' + BC.ui.stamp() + '.xlsx'), old);
    }
    await writeBytes(srcName(name), buf);
  }

  /** 在存檔文件夾裡原樣存一份文件（覆蓋進度文件之前用來保住它原本的內容） */
  async function saveCopy(fileName, buf) {
    need();
    // 同名的已經存在就換一個名字，不能把更早保住的那一份蓋掉
    const dot = fileName.lastIndexOf('.');
    const base = dot > 0 ? fileName.slice(0, dot) : fileName, ext = dot > 0 ? fileName.slice(dot) : '';
    for (let k = 1; k < 100; k++) {
      const name = k === 1 ? fileName : base + '_' + k + ext;
      try { await dir.getFileHandle(name); }
      catch (e) { if (!(e && e.name === 'NotFoundError')) throw e; await writeBytes(name, buf); return name; }
    }
    throw new Error('存檔文件夾裡同名的文件太多了，請先整理一下');
  }

  /** 找一個還沒被用掉的稿件名（文件夾裡已有同名進度文件時在後面加序號） */
  async function freeName(name) {
    if (!(await used(name))) return name;
    for (let k = 2; k < 100; k++) if (!(await used(name + '_' + k))) return name + '_' + k;
    throw new Error('存檔文件夾裡同名的稿件太多了，請先整理一下');
  }

  /** 讀出表格副本；沒有時返回 null */
  async function readSource(name) {
    if (!ready()) return null;
    try { return await (await (await dir.getFileHandle(srcName(name))).getFile()).arrayBuffer(); }
    catch (e) { return null; }
  }

  const termsName = (project) => TERMS + safeName(project) + '.json';
  const textOf = async (fileHandle) => new TextDecoder('utf-8').decode(await (await fileHandle.getFile()).arrayBuffer());
  /** 讀出文件夾裡某個文件的文字；沒有這個文件時返回 null，讀不了（被佔用、沒有許可）時報錯 */
  async function readText(fileName) {
    need();
    let handle;
    try { handle = await dir.getFileHandle(fileName); }
    catch (e) { if (e && e.name === 'NotFoundError') return null; throw e; }
    return textOf(handle);
  }
  /** 把文字寫進文件夾裡的某個文件（沒有就新建，有就整個換掉） */
  async function writeText(fileName, text) {
    need();
    await writeBytes(fileName, new TextEncoder().encode(text));
  }

  /**
   * 同一個項目的術語文件的衝突副本：兩台電腦在同步完成之前都寫過時，網盤會把其中一份改名留下，
   * 名字是原名後面緊跟「-電腦名」（本地術語_項目名-電腦名.json）。只認這一種：
   * 使用者自己複製的備份（「 - 複製」「 (1)」，原名後面有空格）不算，不能動。
   * 返回 [{ name, text }]；是不是同一個項目由調用方看文件裡寫的項目（項目名可能是另一個項目名的開頭）
   */
  async function termsCopies(project) {
    need();
    const main = termsName(project), head = main.slice(0, -'.json'.length) + '-', out = [];
    for await (const [name, entry] of dir.entries()) {
      if (entry.kind !== 'file' || !name.startsWith(head) || !name.endsWith('.json') || /[\s()（）]/.test(name.slice(head.length))) continue;
      try { out.push({ name, text: await textOf(entry) }); } catch (e) { /* 這一份現在讀不了：下次再說 */ }
    }
    return out;
  }
  /** 刪掉文件夾裡的某個文件（本來就沒有的不算錯） */
  async function removeFile(fileName) {
    need();
    try { await dir.removeEntry(fileName); } catch (e) { if (!(e && e.name === 'NotFoundError')) throw e; }
  }

  /** 某個文件是不是直接放在存檔文件夾裡（子文件夾裡的不算：列表不會列出它們） */
  async function owns(handle) {
    if (!dir || !handle) return false;
    try { const where = await dir.resolve(handle); return !!where && where.length === 1; } catch (e) { return false; }
  }

  /** 存檔文件夾的句柄（已經允許使用時才給）：給選擇文件的窗口當起始位置用 */
  const handle = () => (ready() ? dir : null);

  BC.workdir = { writeSafely, permission, draftName, handle, supported, load, choose, grant, state, ready, list, csv, used, freeName, saveSource, readSource, saveCopy, owns, csvName, srcName, safeName, termsName, termsCopies, readText, writeText, removeFile };
})(globalThis.BC = globalThis.BC || {});
