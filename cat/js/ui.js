// 界面用的小工具：建立元素、提示訊息、對話框、下載。
(function (BC) {
  'use strict';

  function h(tag, attrs, ...kids) {
    const el = document.createElement(tag);
    for (const k in attrs || {}) {
      const v = attrs[k];
      if (v == null || v === false) continue;
      if (k === 'class') el.className = v;
      else if (k === 'dataset') Object.assign(el.dataset, v);
      else if (k === 'value') el.value = v;
      else if (k.slice(0, 2) === 'on') el.addEventListener(k.slice(2), v);
      else el.setAttribute(k, v === true ? '' : v);
    }
    for (const kid of kids.flat(Infinity)) if (kid != null && kid !== false) el.append(kid);
    return el;
  }

  // 表格「顏色」列裡寫的是顏色的名字（每個作品用到的不一樣），這裡照名字給色值：[一般外觀, 暗色外觀]。
  // 暗色外觀裡幾個很深的顏色另外調亮，不然在深色底上看不見。認不出的名字不猜顏色，畫成灰色斜紋。
  // 色值是用戶 2026-12-30 看示意圖定的：三種藍、三種綠要互相分得開，墨藍和墨綠不能都壓到接近黑色
  const ROW_COLORS = {
    紅色: ['#d9534f', '#e0605c'], 暗紅: ['#8f2b2b', '#a83d3d'], 粉色: ['#f29ac0', '#f29ac0'], 橙色: ['#f08a24', '#f08a24'], 黃色: ['#e6c100', '#e6c100'],
    米色: ['#d8c9a3', '#d8c9a3'], 棕色: ['#8b5a2b', '#a87240'], 淺綠: ['#b9efa8', '#b9efa8'], 深綠: ['#5cc474', '#5cc474'], 墨綠: ['#1b6e3b', '#259152'],
    天藍: ['#8ad6f7', '#8ad6f7'], 正藍: ['#2f7fe0', '#3f8cea'], 墨藍: ['#243c94', '#4a66c4'], 紫色: ['#8e5bd0', '#9d6fdc'], 灰色: ['#9aa1ab', '#9aa1ab'],
  };
  const COLOR_ALIAS = { 正紅: '紅色', 藏青: '墨藍', 淺藍: '天藍' };   // 同一個顏色的另一種叫法
  /**
   * 給元素標上某個顏色名的顏色：認得的設好兩套色值（CSS 按外觀取用），認不出的加 unknown 類。
   * 會給元素加上 rc 類，樣式在 app.css。空名字不標。
   */
  function tint(el, name) {
    const key = String(name || '').trim();
    if (!key) return el;
    const pair = ROW_COLORS[COLOR_ALIAS[key] || key];
    el.classList.add('rc');
    if (pair) { el.style.setProperty('--rc-l', pair[0]); el.style.setProperty('--rc-d', pair[1]); } else el.classList.add('unknown');
    return el;
  }
  /** 小色塊加顏色名 */
  const colorChip = (name) => h('span', { class: 'color-chip' }, tint(h('i', { class: 'csw' }), name), name);

  /** 內嵌的矢量圖標（定義在頁面的 <svg> 裡），不依賴外部文件或表情符號字體 */
  function icon(name) {
    const NS = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(NS, 'svg');
    svg.setAttribute('class', 'i');
    svg.setAttribute('aria-hidden', 'true');
    const use = document.createElementNS(NS, 'use');
    use.setAttribute('href', '#i-' + name);
    svg.append(use);
    return svg;
  }

  /** 提示要顯示在哪：有對話框開著時放進最上面那個對話框裡，不然會被對話框和它的遮罩壓在下面、也點不到 */
  function toastHost() {
    const open = [...document.querySelectorAll('dialog[open]')].filter((d) => d.matches(':modal'));
    return open[open.length - 1] || document.body;
  }
  function seatToasts() {
    const box = document.getElementById('toasts'), host = toastHost();
    if (box && box.parentNode !== host) host.append(box);
    return box;
  }
  const TOAST_MAX = 4, TOAST_LONG = 30;
  // keep=true（只對錯誤提示有用）：不管多短都留著等人關
  function toast(msg, type, keep) {
    const box = seatToasts(), text = String(msg);
    for (const old of [...box.children]) if (old.dataset.text === text) old.remove();   // 同一句不疊著出現
    const el = h('div', { class: 'toast ' + (type || 'info'), dataset: { text } }, type === 'error' ? icon('alert') : null, h('span', null, text));
    // 長的錯誤說明幾秒鐘讀不完、要找人處理的不能錯過：留著，等使用者自己關
    const sticky = type === 'error' && (keep === true || text.length >= TOAST_LONG || text.includes('負責人'));
    if (type === 'error') el.append(h('button', { type: 'button', class: 'toast-x', title: '關閉', 'aria-label': '關閉這條提示', onclick: () => el.remove() }, '×'));
    if (sticky) el.classList.add('sticky');
    box.append(el);
    // 太多時先拿掉會自己消失的；留著等人關的錯誤說明不能被後來的普通提示擠掉
    // 剛放進去的這一條不能被擠掉：以前滿屏都是要手動關的錯誤時，新來的短提示會把自己擠掉，等於沒顯示
    while (box.children.length > TOAST_MAX) ([...box.children].find((t) => t !== el && !t.classList.contains('sticky')) || box.firstElementChild).remove();
    if (!sticky) setTimeout(() => el.remove(), type === 'error' ? 9000 : 4000);
  }

  // 瀏覽器和程序自己拋出的英文訊息不給使用者看，按種類換成下面的說法；工具自己寫的中文訊息照原樣
  const OWN_TEXT = /[\u3400-\u9fff]/;
  const RAW_TEXT = [
    [(name, msg) => /Failed to fetch|NetworkError|aborted a request/i.test(msg) || name === 'NetworkError', '連不上，請稍後再試。'],   // AbortError 不算在這裡：寫文件被瀏覽器中止也是它，說成連不上會讓人找錯方向
    [(name, msg) => name === 'SecurityError' || /user activation|user gesture/i.test(msg), '請再點一次。'],
    [(name) => name === 'NotAllowedError', '沒有寫入許可，請點「允許」。'],
    [(name) => name === 'NotFoundError', '找不到文件，可能被移走或改名了。'],
    [(name) => ['NoModificationAllowedError', 'InvalidStateError', 'NotReadableError'].includes(name), '文件正被別的程序使用，請關掉 Excel 後再試。'],
    [(name) => name === 'QuotaExceededError', '磁盤空間不足，請聯絡負責人。'],
  ];
  const isOwnText = (e) => OWN_TEXT.test((e && e.message) || String(e));
  /** 例外要給使用者看的那句話。換掉原文時，把原文寫進 console，方便排查 */
  function explain(e) {
    const msg = (e && e.message) || String(e);
    if (isOwnText(e)) return msg;
    console.error(e);
    const hit = RAW_TEXT.find(([test]) => test((e && e.name) || '', msg));
    return hit ? hit[1] : '出錯了，請聯絡負責人。';
  }

  /** 把例外轉成界面上的錯誤提示，避免靜默失敗 */
  function guard(fn) {
    return async (...args) => {
      // 換過說法的系統錯誤很短，多半和存文件有關：留著，不自己消失
      try { return await fn(...args); } catch (e) { toast(explain(e), 'error', !isOwnText(e)); console.error(e); }
    };
  }

  function download(data, filename, mime) {
    const url = URL.createObjectURL(new Blob([data], { type: mime || 'application/octet-stream' }));
    const a = h('a', { href: url, download: filename });
    document.body.append(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 30000);
  }

  const pad = (n) => String(n).padStart(2, '0');
  /** 一律以 UTC 顯示 */
  function fmtTime(ts) {
    if (!ts) return '—';
    const d = new Date(ts);
    return pad(d.getUTCMonth() + 1) + '-' + pad(d.getUTCDate()) + ' ' + pad(d.getUTCHours()) + ':' + pad(d.getUTCMinutes()) + ' UTC';
  }
  /** 多久以前（給人看的）：時間本身一律寫 UTC，但組員電腦上的鐘多半不是 UTC，光看時刻容易以為沒存上 */
  function ago(ts) {
    if (!ts) return '';
    const min = Math.floor((Date.now() - ts) / 60000);
    if (min < 1) return '剛剛';
    if (min < 60) return min + ' 分鐘前';
    if (min < 1440) return Math.floor(min / 60) + ' 小時前';
    return Math.floor(min / 1440) + ' 天前';
  }
  /** 「3 分鐘前（12-29 08:01 UTC）」 */
  const fmtWhen = (ts) => (ts ? ago(ts) + '（' + fmtTime(ts) + '）' : '—');
  function stamp() {
    const d = new Date();
    return pad(d.getUTCMonth() + 1) + pad(d.getUTCDate()) + '-' + pad(d.getUTCHours()) + pad(d.getUTCMinutes());
  }

  /** 打開對話框。buttons: [{ text, primary, onclick(close) }]；返回 { el, close } */
  function dialog(title, body, buttons) {
    const dlg = h('dialog', { class: 'dlg' });
    const close = () => { dlg.close(); seatToasts(); dlg.remove(); };   // 提示若放在這個對話框裡，先挪出來再拿掉對話框
    dlg.append(
      h('div', { class: 'dlg-head' }, h('b', null, title), h('button', { class: 'x', title: '關閉', onclick: close }, '×')),
      h('div', { class: 'dlg-body' }, body),
      h('div', { class: 'dlg-foot' }, (buttons || []).map((b) => h('button', { class: b.primary ? 'primary' : '', onclick: guard(() => b.onclick(close)) }, b.text)))
    );
    // 按 Esc 和點 × 走同一條路：否則對話框被直接拿掉，等著「關閉」的地方永遠等不到
    dlg.addEventListener('cancel', (ev) => { ev.preventDefault(); close(); });
    document.body.append(dlg);
    dlg.showModal();
    seatToasts();   // 還沒消失的提示跟著挪到這個對話框上面，不被遮罩壓暗
    return { el: dlg, close };
  }

  /** 要花幾秒的操作期間擋住整個界面：不能點、不能打字、不能切換稿件。返回結束函數。 */
  function busy(text) {
    const dlg = h('dialog', { class: 'dlg busy' }, h('div', { class: 'dlg-body' }, text));
    let done = false;
    dlg.addEventListener('cancel', (ev) => ev.preventDefault());
    // 瀏覽器在連按 Esc 時會不理會上面的攔截、直接關掉對話框：關掉就立刻再打開
    dlg.addEventListener('close', () => { if (!done && dlg.isConnected) dlg.showModal(); });
    document.body.append(dlg);
    dlg.showModal();
    return () => { done = true; dlg.close(); seatToasts(); dlg.remove(); };
  }

  function pickFile(accept) {
    return new Promise((resolve) => {
      const input = h('input', { type: 'file', accept });
      input.addEventListener('change', () => resolve(input.files[0] || null));
      input.addEventListener('cancel', () => resolve(null));
      input.click();
    });
  }

  /** 輸入框裡的字變了就做 fn；輸入法選字期間的拼音不算，選定或取消的那一刻（Chrome 在那之後沒有輸入事件）再做 */
  function onTyped(box, fn) {
    box.addEventListener('input', (ev) => { if (!ev.isComposing) fn(); });
    box.addEventListener('compositionend', fn);
  }

  const UNSUPPORTED = '這個瀏覽器不能用，請改用新版本的 Chrome 或 Edge 打開。';
  /** 表格是不是被擋住了（中間有要先處理的提示）：這時不能修改譯文 */
  const tableLocked = () => { const work = document.getElementById('work'); return !!(work && work.inert); };
  const LOCKED_TEXT = '現在不能修改譯文，請先處理表格中間的提示';
  // 個人設置：記在這個瀏覽器裡，只有開和關兩種。讀寫不了（瀏覽器禁用了存儲）就當作關著
  const prefKey = (name) => 'babacat-pref-' + name;
  const pref = (name) => { try { return localStorage.getItem(prefKey(name)) === '1'; } catch (e) { return false; } };
  const setPref = (name, on) => { try { if (on) localStorage.setItem(prefKey(name), '1'); else localStorage.removeItem(prefKey(name)); } catch (e) { console.warn('設置沒存下來', e); } };
  /** 本地術語的翻譯旁邊的小三角 */
  const mineMark = () => h('i', { class: 'mine-mark', title: '本地術語' });

  BC.ui = { pref, setPref, h, icon, tint, colorChip, toast, guard, explain, download, fmtTime, fmtWhen, stamp, dialog, busy, pickFile, onTyped, UNSUPPORTED, tableLocked, LOCKED_TEXT, mineMark };
})(globalThis.BC = globalThis.BC || {});
