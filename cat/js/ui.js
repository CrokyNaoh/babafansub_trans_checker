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
  function toast(msg, type) {
    const box = seatToasts(), text = String(msg);
    for (const old of [...box.children]) if (old.dataset.text === text) old.remove();   // 同一句不疊著出現
    const el = h('div', { class: 'toast ' + (type || 'info'), dataset: { text } }, h('span', null, text));
    // 長的錯誤說明幾秒鐘讀不完：留著，等使用者自己關
    const sticky = type === 'error' && text.length >= TOAST_LONG;
    if (type === 'error') el.append(h('button', { type: 'button', class: 'toast-x', title: '關閉', 'aria-label': '關閉這條提示', onclick: () => el.remove() }, '×'));
    if (sticky) el.classList.add('sticky');
    box.append(el);
    // 太多時先拿掉會自己消失的；留著等人關的錯誤說明不能被後來的普通提示擠掉
    while (box.children.length > TOAST_MAX) (box.querySelector('.toast:not(.sticky)') || box.firstElementChild).remove();
    if (!sticky) setTimeout(() => el.remove(), type === 'error' ? 9000 : 4000);
  }

  /** 把例外轉成界面上的錯誤提示，避免靜默失敗 */
  function guard(fn) {
    return async (...args) => {
      try { return await fn(...args); } catch (e) { toast((e && e.message) || String(e), 'error'); console.error(e); }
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

  BC.ui = { h, icon, toast, guard, download, fmtTime, fmtWhen, ago, stamp, dialog, busy, pickFile };
})(globalThis.BC = globalThis.BC || {});
