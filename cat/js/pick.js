// 光標處的選擇列表：列出這一格原文命中的術語，用鍵盤或鼠標選一個（和 Trados 的 Ctrl+Shift+L 相同）。
// 只負責顯示和選擇；列什麼、選了之後做什麼由調用方決定。
(function (BC) {
  'use strict';
  const { h } = BC.ui;
  const MODIFIERS = ['Shift', 'Control', 'Alt', 'Meta'];
  let el = null, items = [], cur = 0, onPick = null;

  const isOpen = () => !!el && !el.hidden;

  function close() {
    if (!el) return;
    el.hidden = true;
    el.textContent = '';
    items = [];
    onPick = null;
  }

  function choose(i) {
    const item = items[i], fn = onPick;
    close();
    if (item && fn) fn(item, i);
  }

  function mark(i) {
    cur = i;
    [...el.children].forEach((node, k) => {
      node.classList.toggle('on', k === cur);
      node.setAttribute('aria-selected', k === cur ? 'true' : 'false');
    });
    const node = el.children[cur];
    if (node.offsetTop < el.scrollTop) el.scrollTop = node.offsetTop;
    else if (node.offsetTop + node.offsetHeight > el.scrollTop + el.clientHeight) el.scrollTop = node.offsetTop + node.offsetHeight - el.clientHeight;
  }

  function create() {
    el = h('div', { id: 'pick', role: 'listbox', 'aria-label': '這一格的術語', hidden: true });
    document.body.append(el);
    // 點列表以外的地方就關掉；點列表本身時不搶走譯文格的焦點
    document.addEventListener('mousedown', (ev) => {
      if (!isOpen()) return;
      if (el.contains(ev.target)) ev.preventDefault();
      else close();
    }, true);
    window.addEventListener('resize', close);
  }

  /** list：[{ ja, zh }]；at：光標的位置 { left, top, bottom }；pick(item, i)：選定後調用；start：一打開先停在第幾項（默認第一項） */
  function open(list, at, pick, start) {
    if (!el) create();
    close();
    if (!list.length) return;
    items = list.slice();
    onPick = pick;
    items.forEach((item, i) => {
      const node = h('div', { class: 'pick-item', role: 'option' },
        h('span', { class: 'pick-ja', lang: 'ja' }, item.ja), h('span', { class: 'pick-zh' }, item.zh, item.mine ? h('i', { class: 'mine-mark', title: '本地術語' }) : null));
      node.addEventListener('mousemove', () => { if (cur !== i) mark(i); });
      node.addEventListener('click', () => choose(i));
      el.append(node);
    });
    el.hidden = false;
    el.style.left = '0px';
    el.style.top = '0px';
    const w = el.offsetWidth, ht = el.offsetHeight;
    let y = at.bottom + 2;
    if (y + ht > window.innerHeight - 8) y = Math.max(8, at.top - ht - 2);
    el.style.left = Math.max(8, Math.min(at.left, window.innerWidth - w - 8)) + 'px';
    el.style.top = y + 'px';
    el.scrollTop = 0;
    mark(start > 0 && start < items.length ? start : 0);
  }

  /**
   * 列表開著時先由它處理按鍵，返回 true 表示這個鍵已經用掉。
   * ↑↓ 選擇，Enter 或 Tab 插入，Esc 關閉；按其他鍵（繼續打字、帶 Ctrl 的快捷鍵）就關掉列表，按鍵照常生效。
   */
  function onKey(ev) {
    if (!isOpen()) return false;
    const { key: pressed, ctrlKey, altKey, metaKey, shiftKey } = ev;
    if (MODIFIERS.includes(pressed)) return false;
    const plain = !ctrlKey && !altKey && !metaKey && !shiftKey && !ev.isComposing;
    if (plain && pressed === 'ArrowDown') mark((cur + 1) % items.length);
    else if (plain && pressed === 'ArrowUp') mark((cur + items.length - 1) % items.length);
    else if (plain && (pressed === 'Enter' || pressed === 'Tab')) choose(cur);
    else if (plain && pressed === 'Escape') close();
    else { close(); return false; }
    ev.preventDefault();
    ev.stopPropagation();
    return true;
  }

  BC.pick = { open, close, onKey, isOpen };
})(globalThis.BC = globalThis.BC || {});
