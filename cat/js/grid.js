// 主表格：一格一格的編輯、標色、懸浮說明與一鍵修正；鎖定、備註標記、灰色原文、校對與回看的差異高亮。
// 譯文格是「底層上色文字 + 上層透明文字的 textarea」：顏色只是界面顯示，不會寫進譯文。
(function (BC) {
  'use strict';
  const { h } = BC.ui;
  const ck = BC.checker;
  // cut、cutEnd、swap：回看、統一階段標出「刪掉了什麼」的記號（見 cutMarks），不是檢查出來的問題，排在最後
  const PRIO = ['err', 'kana', 'rep', 'termMiss', 'warn', 'term', 'trans', 'code', 'ruby', 'swap', 'cut', 'cutEnd'];
  const CUT_CLASS = { cut: ' xcut', cutEnd: ' xcut-end', swap: ' xswap' };
  const isMarkup = (m) => m.type === 'code' || m.type === 'ruby';
  const TAIL = '\u200b';
  let S = null;          // 由 app 設置的共用狀態
  let gridEl, headEl, wrapEl, tipEl, io;
  const TIP_LINGER = 120;   // 有修正按鈕的說明：鼠標移開後留這麼久（毫秒），夠移到按鈕上
  let tipTimer = 0, tipId = '', tipBtns = false, tipBox = null;

  const stage = () => (S.proj && S.proj.stage) || 'first';
  /** 這一格是否以灰色顯示原文：開了「顯示原文」、譯文是空的、沒有鎖定。灰色原文只是顯示，不是內容。 */
  const ghostable = (row) => !!S.proj.ghost && row.zh === '' && !row.lock;

  /**
   * 從 a（對照稿）改成 b（現在的譯文）時刪掉、換掉了什麼，做成帶說明的標記（放進 row.zm，懸浮框就能顯示）。
   * 譯文格是底層顯示加透明輸入框、逐字對齊的，記號不能佔位置，所以都掛在現有的字上：
   *   換掉的（刪了又加）：標在換上去的那幾個字上（swap，紅色底線）；
   *   純粹刪掉的：標在刪除位置後面那個字的左邊緣（cut）；後面沒有字（句尾、行尾）就標在前面那個字的右邊緣（cutEnd）。
   * 換行符在畫面上沒有寬度，記號掛在它上面看不見也指不到，所以一律避開：改掛到同一行前面的字，沒有就掛到後面第一個字。
   * 整格刪空了沒有字可掛，不標（格子本身是空的，外框已經表示改過）
   */
  function cutMarks(a, b) {
    const out = [];
    if (b === '') return out;
    // 換行、空格在懸浮框裡看不見，換成看得見的記號
    const show = (t) => t.replace(/\n/g, '↵').replace(/\u3000/g, '□').replace(/ /g, '␣');
    const NL = '\n';
    /** p 這個位置上的字：[起, 止)；到了結尾或是換行返回 null */
    const at = (p) => (p >= b.length || b[p] === NL ? null : [p, p + String.fromCodePoint(b.codePointAt(p)).length]);
    /** 緊挨在 p 前面的那個字；p 在開頭或前面是換行返回 null */
    const before = (p) => {
      if (p <= 0) return null;
      const lo = p >= 2 && b.charCodeAt(p - 1) >= 0xdc00 && b.charCodeAt(p - 1) <= 0xdfff && b.charCodeAt(p - 2) >= 0xd800 && b.charCodeAt(p - 2) <= 0xdbff ? p - 2 : p - 1;
      return b[lo] === NL ? null : [lo, p];
    };
    const skipNl = (p) => { while (p < b.length && b[p] === NL) p++; return p; };
    const backNl = (p) => { while (p > 0 && b[p - 1] === NL) p--; return p; };
    const add = (r, type, tip) => out.push({ s: r[0], e: r[1], type, tip });
    for (const c of BC.tm.changes(a, b)) {
      if (!c.old) continue;   // 只是加了字：底色已經標出來了
      const put = b.slice(c.s, c.e), old = show(c.old);
      if (put.replace(/\n/g, '') !== '') { add([c.s, c.e], 'swap', '原來是：' + old); continue; }
      // 純粹刪掉，或換上去的只有換行
      const what = put ? '原來是：' + old + '（現在是換行）' : '';
      let r;
      if (!put && (r = at(c.s))) add(r, 'cut', '這裡刪掉了：' + old);
      else if ((r = before(c.s))) add(r, 'cutEnd', what || (c.s >= b.length ? '後面刪掉了：' : '這一行末尾刪掉了：') + old);
      else if ((r = at(skipNl(c.e)))) add(r, 'cut', what || '前面刪掉了：' + old);
      else if ((r = before(backNl(c.s)))) add(r, 'cutEnd', what || '後面刪掉了：' + old);
    }
    return out;
  }
  /** 兩版文字的差異 → 標在新版（b）上的區段 */
  function diffMarks(a, b) {
    const out = [];
    let p = 0;
    for (const seg of BC.tm.diff(a, b)) {
      if (seg.diff) out.push({ s: p, e: p + seg.text.length, type: 'chg' });
      p += seg.text.length;
    }
    return out;
  }

  /**
   * 這一行的上一稿，「改過」就是和它比：校對比初翻留檔，回看比校對留檔，統一比回看留檔。
   * 表格拿到手時往往已經改過一部分（先在 Excel 裡校對了幾百行再導入），和導入時的譯文比的話這些都看不出來。
   * 校對、回看時留檔是空的行（上一階段不是用工具做的），導入時的譯文就是上一稿
   */
  function baseOf(row) {
    const st = stage();
    return st === 'unify' ? row.v3 : (st === 'proof' ? row.v1 : row.v2) || row.zh0;
  }

  function recheck(row) {
    row.zm = ck.checkZh(row.zh, S.C);
    row.jr = ck.checkJa(row.ja, row.zh, S.C, S.T);
    row.fmt = ck.checkFormat(row.ja, row.zh, { limit: S.proj.limit, lineLimit: S.proj.lineLimit, sameLines: S.proj.sameLines });
    row.codeErr = ck.checkCodes(row.ja, row.zh);
    // 和上一稿（見 baseOf）不同就是「改過」。統一階段回看留檔是空的行沒有可比的東西，不算。
    // （導出時寫哪些格子仍然看「和導入時是否不同」，和這裡無關）
    const st = stage(), base = baseOf(row);
    row.changed = st !== 'first' && row.zh !== base && (st !== 'unify' || base !== '');
    row.dm = row.changed ? diffMarks(base, row.zh) : [];
    // 回看、統一階段：加的字有底色，但刪掉的字看不見——在刪除的位置留一個紅色小記號，鼠標放上去看刪了什麼
    if (row.changed && BC.dicts.lateStage(st)) row.zm = row.zm.concat(cutMarks(base, row.zh));
  }

  /**
   * 稿件裡原文相同的其他行。「相同」不看控制碼、換行和全角空格，注音標記只看本體（row.dk 是清理後的原文）；
   * 只差「」『』【】的不算相同，歸在相似句裡
   */
  const dupOthers = (row) => (S.dups.get(row.dk) || []).filter((i) => i !== row.i).map((i) => S.rows[i]);
  /** 兩句譯文算不算一樣：同樣不看控制碼、換行和全角空格（原文只差一個換行時，譯文的換行自然也不同） */
  const sameZh = (a, b) => a === b || ck.sameKey(a) === ck.sameKey(b);
  // 一大組相同原文互相比時，清理後的譯文每行只算一次（存在行上，譯文變了才重算）
  const zkOf = (r) => { if (r.zkSrc !== r.zh) { r.zk = ck.sameKey(r.zh); r.zkSrc = r.zh; } return r.zk; };
  /** 這一行的譯文變了：相同原文的其他行的狀態列（譯文是否一致）也要跟著重畫 */
  const paintDups = (row) => { for (const o of dupOthers(row)) if (o.rendered) paintStatus(o); };
  /** 相同原文、兩邊都翻了、譯文卻不一樣 */
  const dupConflict = (row) => row.zh !== '' && dupOthers(row).some((o) => o.zh !== '' && o.zh !== row.zh && zkOf(o) !== zkOf(row));

  function status(row) {
    if (!row.zm) recheck(row);
    const st = stage(), mk = BC.dicts.rowMark(row);
    return {
      mark: mk.kind,
      // 標了「回看去抄作業」的行，初翻和校對階段可以不處理：變灰、不算進度
      skip: mk.kind === 'copy' && !BC.dicts.lateStage(st),
      done: row.zh !== '',
      err: row.zm.some((m) => m.type === 'err' || m.type === 'kana'),
      word: row.zm.some((m) => m.type === 'err'),
      kana: row.zm.some((m) => m.type === 'kana'),
      fmt: row.fmt.length > 0,
      code: row.codeErr.length > 0,
      miss: row.jr.terms.some((t) => t.used === false),
      conflict: dupConflict(row),
      note: mk.rest.trim() !== '',   // 只算使用者自己寫的，派發的標記不算
      lock: !!row.lock,
      // 統一階段三個留檔都在：校對改過＝校對留檔和初翻留檔不同；回看改過＝回看留檔和校對留檔不同
      proofChanged: st === 'proof' ? row.changed : st === 'review' ? row.v1 !== '' && row.v1 !== baseOf(row) : st === 'unify' && row.v1 !== '' && row.v2 !== '' && row.v1 !== row.v2,
      reviewChanged: st === 'review' ? row.changed : st === 'unify' && row.v2 !== '' && row.v3 !== '' && row.v2 !== row.v3,
      unifyChanged: st === 'unify' && row.changed,
    };
  }

  // 紅色的錯誤（錯詞、殘留假名、格式、控制碼）和藍色的提醒（術語沒照用、相同原文譯文不一致）。
  // 鍵是狀態篩選下拉框的值（見 index.html 的 #filter），matches 和 stats 共用
  const PROBLEMS = {
    errAll: (st) => st.err || st.fmt || st.code,
    errWord: (st) => st.word,
    errKana: (st) => st.kana,
    errFmt: (st) => st.fmt,
    errCode: (st) => st.code,
    infoAll: (st) => st.miss || st.conflict,
    miss: (st) => st.miss,
    dup: (st) => st.conflict,
  };
  /** 有提示：紅色的錯誤或藍色的提醒 */
  const hasProblem = (st) => PROBLEMS.errAll(st) || PROBLEMS.infoAll(st);

  function matches(row) {
    if (S.speaker && row.tag !== S.speaker) return false;
    if (S.ffile && row.file !== S.ffile) return false;
    if (S.fcolor && row.color !== S.fcolor) return false;
    // 原文、譯文列頭上的篩選：包含這段字的行才顯示（和 Excel 的文字篩選一樣），可以和別的篩選疊加
    if (S.fja && row.ja.indexOf(S.fja) < 0) return false;
    if (S.fzh && row.zh.indexOf(S.fzh) < 0) return false;
    const f = S.filter;
    if (f === 'affected') { if (!(S.affected && S.affected.has(row.i))) return false; }
    else if (f !== 'all') {
      const st = status(row);
      if (f === 'todo' && (st.done || st.skip)) return false;
      if (f === 'done' && !st.done) return false;
      if (f === 'issue' && !hasProblem(st)) return false;
      // 按原因分開看
      if (Object.prototype.hasOwnProperty.call(PROBLEMS, f) && !PROBLEMS[f](st)) return false;
      if (f === 'note' && !st.note) return false;
      if (f === 'locked' && !st.lock) return false;
      if (f === 'proofChanged' && !st.proofChanged) return false;
      if (f === 'reviewChanged' && !st.reviewChanged) return false;
      if (f === 'unifyChanged' && !st.unifyChanged) return false;
    }
    return true;
  }

  /**
   * 把文字畫進元素。marks：檢查結果（決定文字顏色，可懸浮看說明）；extra：版本差異（螢光筆式底色，類名 hl）。
   * 兩者互不影響，可以疊在同一段文字上。
   */
  function paint(el, text, marks, tail, extra, hl) {
    el.textContent = '';
    const all = extra && extra.length ? marks.concat(extra) : marks;
    if (!all.length) { el.append(text + tail); return; }
    for (const seg of ck.segments(text.length, all)) {
      const t = text.slice(seg.s, seg.e);
      const ids = [];
      let best = PRIO.length, chg = '';
      for (const k of seg.marks) {
        if (k >= marks.length) { const c = all[k].cls || hl; if (!chg.includes(c)) chg += ' ' + c; continue; }
        ids.push(k);
        best = Math.min(best, PRIO.indexOf(marks[k].type));
        if (isMarkup(marks[k]) && !chg.includes(' cd')) chg += ' cd';   // 控制碼、注音外殼：淡化（和別的標記疊加時也淡）
        if (marks[k].type === 'code' && !chg.includes(' cdc')) chg += ' cdc';   // 控制碼另帶一個類：原文列裡它有虛線（可以點）
        const cut = CUT_CLASS[marks[k].type];   // 刪除記號和別的標記疊在同一個字上時也要畫出來
        if (cut && !chg.includes(cut)) chg += cut;
      }
      if (!ids.length && !chg) { el.append(t); continue; }
      const span = h('span', { class: (ids.length ? 'mk mk-' + PRIO[best] : '') + chg }, t);
      if (ids.length) span.dataset.m = ids.join(',');
      el.append(span);
    }
    if (tail) el.append(tail);
  }

  /** 只讀的舊版文字條：被新版刪掉或改掉的字加刪除標記 */
  function fillOld(el, label, oldText, newText) {
    el.textContent = '';
    el.append(h('span', { class: 'old-label' }, label));
    for (const seg of BC.tm.diff(newText, oldText)) el.append(seg.diff ? h('span', { class: 'del' }, seg.text) : seg.text);
  }

  /** 標籤（多半是話者）：同一個名字固定同一個顏色，方便一眼分辨 */
  function tagPill(tag) {
    let hash = 2166136261;
    for (const ch of tag) hash = Math.imul(hash ^ ch.codePointAt(0), 16777619) >>> 0;
    const len = [...tag].length;
    const el = h('span', { class: 'tag' + (len > 4 ? ' t5' : len === 4 ? ' t4' : ''), title: tag }, tag);
    el.style.setProperty('--hue', String(Math.round(((hash % 997) / 997) * 360)));
    return el;
  }

  function estimate(row) {
    const per = BC.dicts.lateStage(stage()) ? 16 : 24;
    const lines = (s) => s.split('\n').reduce((n, l) => n + Math.max(1, Math.ceil(l.length / per)), 0);
    return Math.max(lines(row.ja), lines(row.zh), 1) * 25 + 16;
  }

  /** 這一行檢查出的問題，按種類列出；level 是其中最高的級別 */
  function issues(row, st) {
    const list = [];
    if (st.word) list.push('錯詞');
    if (st.kana) list.push('殘留假名');
    for (const f of row.fmt) list.push(f);
    for (const f of row.codeErr) list.push(f);
    const errs = list.length;
    if (st.miss) list.push('術語沒照用');
    if (st.conflict) list.push('原文相同、譯文不同');
    // 術語沒照用和相同原文譯文不一致都只是提醒：很多時候是正常的，不和真正的錯誤搶注意力
    return { list, level: errs ? 'err' : 'info' };
  }

  const bySeen = () => BC.dicts.countsSeen(stage());
  /** 原文和譯文中間的狀態列：完成或鎖定、備註、各種提示 */
  function paintStatus(row) {
    if (!row.midEl) return;
    const st = status(row);
    row.el.classList.toggle('todo', !st.done);
    row.el.classList.toggle('locked', st.lock);
    row.el.classList.toggle('skip', st.skip);
    const el = row.midEl;
    el.textContent = '';
    // 四個固定的位置，從左到右：鎖或勾｜抄作業或貼答案｜備註｜檢查出的問題。沒有的位置空著：
    // 翻譯過程中圖標出現、消失時，別的圖標不會跟著挪，也不會折行把這一行撐高
    const found = issues(row, st);
    const slot = (node) => node || h('span', { class: 'ic' });
    el.append(
      slot(st.lock ? h('button', { class: 'ic p-lock', dataset: { act: 'lock' }, title: '已鎖定，點擊解鎖（Ctrl+L）', 'aria-label': '已鎖定，點擊解鎖' }, BC.ui.icon('lock'))
        // 勾的意思：初翻（和統一）是「已翻譯」；校對、回看階段每一格本來就有內容，勾表示「看過」，和進度欄的算法一致
        : (bySeen() ? row.seen : st.done) ? h('span', { class: 'ic p-done', title: bySeen() ? '看過了' : '已翻譯' }, BC.ui.icon('check')) : null),
      slot(st.mark ? h('span', { class: 'ic p-mark', title: BC.dicts.MARK_TITLE[st.mark] }, BC.ui.icon(st.mark === 'copy' ? 'copy' : 'paste')) : null),
      slot(st.note ? h('span', { class: 'ic p-note', title: BC.dicts.rowMark(row).rest }, BC.ui.icon('note')) : null),
      // 檢查出的問題收成一個三角感歎號：紅＝錯誤，藍＝提醒（術語沒照用、相同原文譯文不一致）；
      // 超過一種時顯示有幾種，鼠標移上去逐條列出
      slot(found.list.length ? h('span', { class: 'ic p-alert lv-' + found.level, title: found.list.join('\n') },
        BC.ui.icon('alert'), found.list.length > 1 ? h('b', null, String(found.list.length)) : null) : null));
  }

  /** q 在 text 裡不重疊地出現的所有位置 */
  function occurrences(text, q) {
    const out = [];
    for (let p = text.indexOf(q); p >= 0; p = text.indexOf(q, p + q.length)) out.push(p);
    return out;
  }
  /** 查找欄正在找的字在這一格裡的位置（只是加底色，不改字寬）。which：'ja' 或 'zh' */
  function findMarks(row, which) {
    const f = S.find;
    if (!f.q || f.scope !== which) return [];
    return occurrences(row[which], f.q).map((p) => ({ s: p, e: p + f.q.length, cls: f.cur && f.cur.i === row.i && f.cur.s === p ? 'find find-cur' : 'find' }));
  }
  const paintJa = (row) => paint(row.jaEl, row.ja, row.jr.marks, '', findMarks(row, 'ja'), '');

  /** 畫譯文格：空格在「顯示原文」時以灰色顯示原文；校對、回看、統一時標出和上一稿（見 baseOf）的差異 */
  function paintZh(row) {
    // 正在這一格裡、而且已經把原文刪掉或改掉時，不再把灰色原文畫在輸入框底下
    const ghost = ghostable(row) && (row.ghosting || !row.focused);
    row.zhWrap.classList.toggle('ghost', ghost);
    row.zhWrap.classList.toggle('changed', !!row.changed);
    // 灰色原文裡的控制碼、注音外殼也照樣淡化（只是顯示，不帶懸浮說明）
    if (ghost) paint(row.bd, row.ja, [], TAIL, ck.markupMarks(row.ja).map((m) => ({ s: m.s, e: m.e, cls: 'cd' })));
    else if (row.zh === '') paint(row.bd, '', [], TAIL);
    else paint(row.bd, row.zh, row.zm, TAIL, (row.dm || []).concat(findMarks(row, 'zh')), BC.dicts.lateStage(stage()) ? 'hl-review' : 'hl-proof');
    if (row.oldEl) {
      row.oldEl.hidden = !row.changed;
      if (row.changed) fillOld(row.oldEl, '初翻', baseOf(row), row.zh);
    }
  }

  /** 回看階段的「校對稿」列、統一階段的「回看稿」列：只讀，標出它相對上一稿的改動。內容在導入時就定了，只需要畫一次。 */
  function buildProof(row) {
    const el = h('div', { class: 'c-proof' });
    const text = h('div', { class: 'ptext' });
    // 對照稿是上一稿（回看：校對稿；統一：回看留檔），標出它相對再上一稿的改動
    const unify = stage() === 'unify';
    const cur = baseOf(row), was = unify ? row.v2 : row.v1;
    const dim = ck.markupMarks(cur).map((m) => ({ s: m.s, e: m.e, cls: 'cd' }));   // 對照稿裡的控制碼、注音外殼同樣淡化
    if (unify && cur === '' && was !== '') {
      // 這一行沒有回看稿（回看稿只匯總了一部分）：直說，不要顯示成「回看把整句刪了」
      el.append(h('div', { class: 'ptext muted' }, '（沒有回看稿）'));
    } else if (was !== '' && was !== cur) {
      const old = h('div', { class: 'old' });
      fillOld(old, unify ? '校對' : '初翻', was, cur);
      paint(text, cur, [], '', diffMarks(was, cur).concat(dim), 'hl-proof');
      el.classList.add('changed');
      el.append(old, text);
    } else {
      paint(text, cur, [], '', dim);
      el.append(text);
    }
    return el;
  }

  const unifyColor = (row) => (stage() === 'unify' ? row.color || '' : '');

  function renderRow(row) {
    if (row.rendered) return;
    row.rendered = true;
    if (!row.zm) recheck(row);
    row.midEl = h('div', { class: 'c-st' });
    row.jaEl = h('div', { class: 'c-ja', lang: 'ja' });
    row.bd = h('div', { class: 'bd' });
    row.ta = h('textarea', { spellcheck: 'false', rows: '1', 'aria-label': '第 ' + row.r + ' 行譯文' });
    row.ta.value = row.zh;
    row.ta.readOnly = !!row.lock;
    row.oldEl = stage() === 'proof' ? h('div', { class: 'old', hidden: true }) : null;
    row.zhWrap = h('div', { class: 'c-zh' }, row.oldEl, h('div', { class: 'edit' }, row.bd, row.ta));
    paintJa(row);
    paintZh(row);
    const cells = [
      // 統一階段各種顏色的行都在：行號左邊一條色條標出這一行是誰的（不佔位置，不影響行高）
      BC.ui.tint(h('div', { class: 'c-no' + (row.r > 9999 ? ' long' : ''), title: '第 ' + row.r + ' 行' + (unifyColor(row) ? '　' + row.color : '') }, String(row.r)), unifyColor(row)),   // 行號長時縮小字號，列不用留寬
      h('div', { class: 'c-who' }, row.tag ? tagPill(row.tag) : null),
      row.jaEl, row.midEl,
      BC.dicts.lateStage(stage()) ? buildProof(row) : null,
      row.zhWrap,
    ];
    row.el.append(...cells.filter(Boolean));
    row.el.style.minHeight = '';
    paintStatus(row);
  }

  function refreshRow(row) {
    recheck(row);
    if (!row.rendered) return;
    if (!row.ghosting && row.ta.value !== row.zh) row.ta.value = row.zh;
    row.ta.readOnly = !!row.lock;
    paintZh(row);
    paintJa(row);
    paintStatus(row);
  }

  // ---------- 灰色原文（只是顯示，改過或確認過才成為譯文） ----------
  /** 進入空格時，把原文放進輸入框供修改；此時它仍不算譯文 */
  function beginGhost(row) {
    if (row.ghosting || !ghostable(row)) return;
    row.ghosting = true;
    row.ghostSession = true;    // 這次進入時是空格：離開之前，內容只要又變回和原文一模一樣，就仍然算空的（除非手動改過，見 onInput）
    row.confirmed = false;
    row.touched = false;
    row.restored = false;
    row.ta.value = row.ja;
  }
  /** 離開這一格：沒有改動就恢復成空格 */
  function endGhost(row) {
    row.ghostSession = false;
    if (!row.ghosting) return;
    row.ghosting = false;
    row.ta.value = row.zh;
  }

  // ---------- 修改譯文 ----------
  const lockedToast = (row, type) => BC.ui.toast('第 ' + row.r + ' 行已鎖定，按 Ctrl+L 解鎖。', type);
  // 撤銷、重做只限「這一趟進入之後」的修改（見 init 裡的 beforeinput），頂欄按鈕（multi.js）也按這裡判斷
  const canUndo = (row) => row.ta.value !== row.startValue;
  const canRedo = (row) => row.undone > 0;
  const noUndoToast = () => BC.ui.toast('這一格沒有可以撤銷的修改了。要找回以前的譯文，用右側的「歷史版本」');
  /**
   * 以可撤銷（Ctrl+Z）的方式改寫譯文。plan(目前輸入框裡的文字) 返回 { s, e, text }：把 s 到 e 換成 text。
   * 鎖定的行不能改，返回 false。
   */
  function edit(row, plan) {
    renderRow(row);
    if (row.lock) { lockedToast(row, 'error'); return false; }
    const ta = row.ta, before = row.zh;
    row.explicit = true;   // 由按鈕或快捷鍵明確寫入的內容，即使和原文相同也算譯文
    ta.focus();          // 取得焦點時，空格可能先被放進灰色原文，所以之後才讀目前的文字
    const cur = ta.value;
    const p = plan(cur);
    const s = Math.max(0, Math.min(p.s, cur.length)), e = Math.max(s, Math.min(p.e, cur.length));
    const expected = cur.slice(0, s) + p.text + cur.slice(e);
    // 這一行被篩選隱藏時無法取得焦點；此時不能用 execCommand，否則文字會插進別的輸入框
    if (document.activeElement === ta) {
      ta.setSelectionRange(s, e);
      byProgram = true;   // 程序寫進去的（複製原文、插入術語、替換）不是打字：裡面的中文引號不換
      try { document.execCommand('insertText', false, p.text); } catch (_) { /* 改用下面的方式 */ } finally { byProgram = false; }
    }
    if (ta.value !== expected) {
      ta.value = expected;
      ta.setSelectionRange(s + p.text.length, s + p.text.length);
    }
    if (row.ghosting || row.zh !== ta.value) ta.dispatchEvent(new Event('input', { bubbles: true }));
    row.explicit = false;
    // 這一行沒有取得焦點（被篩選隱藏）時不會有「離開格子」的時機，在這裡直接記下修改前的版本
    if (document.activeElement !== ta && row.zh !== before) S.onCommit(row, before);
    return true;
  }
  const setZh = (row, text) => edit(row, (cur) => ({ s: 0, e: cur.length, text }));
  const replaceRange = (row, s, e, text) => edit(row, () => ({ s, e, text }));
  /** 把這一格裡的錯詞 word 全部改成 c */
  const fixAll = (row, word, c) => setZh(row, row.zh.split(word).join(c));
  /**
   * 把一段字插到這一格的光標位置。fromJa=true：插入的是原文裡本來就有的東西（控制碼）。
   */
  function insertAtCaret(row, text, fromJa) {
    // 光標本來就在這一格裡：用輸入框此刻的選區（拖選到格子外面才松手時，記下的位置是舊的）
    const live = row.ta && document.activeElement === row.ta ? [row.ta.selectionStart, row.ta.selectionEnd] : null;
    // 之前記下的光標位置只在「這一行本來就是目前這一行」時才可信。要在取得焦點之前判斷：
    // 下面的 edit 會先讓這一格取得焦點，那之後每一行都成了「目前這一行」，很久以前停過的位置會被拿來用
    const wasActive = S.active === row;
    // 格子沒有焦點、看到的是灰色原文（其實是空格）：只放進要插入的字，不能連同整句原文一起存成譯文。
    // 光標在灰色原文裡、原文一個字都還沒動、也沒有選中什麼，這時插入控制碼也一樣：灰色原文裡本來就有它，
    // 連同原文一起存下會變成「整句原文＋多一個控制碼」
    const untouched = !!live && live[0] === live[1] && row.ghosting && row.ta.value === row.ja;
    const blank = ghostable(row) && (!live || (fromJa === true && untouched));
    return edit(row, (cur) => {
      if (blank) return { s: 0, e: cur.length, text };
      const c = live || (wasActive && row.caret ? row.caret : [cur.length, cur.length]);
      return { s: c[0], e: c[1], text };
    });
  }

  // 常規對應：雙引號 “ ” 換成「」，單引號 ‘ ’ 換成『』。個人設置「單引號鍵打「」」打開時對調
  // （雙引號要按 Shift，容易按錯；只對打開的人生效，所以不改默認）
  const CORNER = { '\u201c': '「', '\u201d': '」', '\u2018': '『', '\u2019': '』' };
  const CORNER_SWAPPED = { '\u2018': '「', '\u2019': '」', '\u201c': '『', '\u201d': '』' };
  const CURLY = /[\u201c\u201d\u2018\u2019]/;
  const CURLY_ALL = /[\u201c\u201d\u2018\u2019]/g;
  let byProgram = false;
  /** 這次輸入事件是不是瀏覽器的撤銷、重做 */
  const isHistory = (ev) => String(ev.inputType || '').startsWith('history');

  /** 這一行的譯文改了：它在記憶庫裡的那一條跟著改 */
  const syncTm = (row) => { if (row.tmEntry) row.tmEntry.zh = row.zh; };
  /** 有譯文或記憶庫變了：各行記著的相似句結果作廢，不然會把舊譯法填回去 */
  const bumpTm = () => { if (S) S.tmStamp++; };   // 還沒打開過稿件時（首頁就點了記憶庫）表格沒有掛載過，沒有緩存要作廢

  function onInput(row, ev) {
    hideTip();   // 文字一變，懸浮說明裡記的位置就過期了
    BC.pick.close();
    const ta = row.ta;
    if (row.lock) { ta.value = row.zh; return; }
    BC.multi.invalidate();   // 有了別的修改：剛才整批貼入的不能再整批撤銷，選中的多行也取消
    // 輸入法選字期間（拼音還沒變成字）：格子照選字前的樣子畫，拼音不顯示（它只出現在輸入法自己的小窗裡，和 Excel 一樣），
    // 光標也先藏起來（它實際停在看不見的拼音後面）。別的都不做——不把拼音當成譯文、不算字數、不查錯詞、不重畫右側和狀態列。
    // 選定或取消的那一刻（compositionend）再完整處理一次
    if (ev.isComposing) { row.composing = true; ta.classList.add('ime'); paint(row.bd, row.preIme, [], TAIL); return; }
    row.composing = false;
    ta.classList.remove('ime');
    if (!isHistory(ev)) row.undone = 0;   // 有了新的修改，之前撤銷的那幾步就不能重做了
    // 連打兩個半角空格：換成一個全角空格（譯文的縮進用全角）。用可撤銷的方式換，Ctrl+Z 會變回兩個半角；輸入法組字中不動
    if (ev.inputType === 'insertText' && ev.data === ' ') {
      const c = ta.selectionStart;
      if (c >= 2 && ta.selectionEnd === c && ta.value.slice(c - 2, c) === '  ') {
        ta.setSelectionRange(c - 2, c);
        let swapped = false;
        try { swapped = document.execCommand('insertText', false, '\u3000'); } catch (_) { swapped = false; }
        if (swapped) return;   // 換的那一下自己會再觸發一次輸入事件，後面的處理在那一次裡做
        ta.setSelectionRange(c, c);
      }
    }
    // 打進來的中文引號（分前後的 “ ” ‘ ’）換成直角引號，時機和上面的空格一樣：打字的當下就換，Ctrl+Z 變回原來打的引號。
    // 引號多半經輸入法進來，所以選定的那一刻（compositionend 補的這一次）也算；粘貼的不換，英文半角引號不換
    if (!byProgram && (ev.inputType === 'insertText' || ev.inputType === 'insertCompositionText') && typeof ev.data === 'string' && CURLY.test(ev.data)) {
      const c = ta.selectionStart;
      const n = ev.data.length;
      // 焦點還在這一格才換：execCommand 是對著有焦點的輸入框做的
      if (document.activeElement === ta && ta.selectionEnd === c && c >= n && ta.value.slice(c - n, c) === ev.data) {
        ta.setSelectionRange(c - n, c);
        let swapped = false;
        try { swapped = document.execCommand('insertText', false, ev.data.replace(CURLY_ALL, (ch) => (BC.ui.pref('quote-swap') ? CORNER_SWAPPED : CORNER)[ch])); } catch (_) { swapped = false; }
        if (swapped) return;   // 同上：換的那一下會再觸發一次輸入事件
        ta.setSelectionRange(c, c);
      }
    }
    // 從灰色原文裡把字拖走不算修改：放回原樣
    if (row.ghosting && ev.inputType === 'deleteByDrag') { ta.value = row.ja; return; }
    // 灰色原文的界線：這次進入時是空格、又沒有明確確認過，那麼內容只要和原文一模一樣（例如打了字又撤銷、
    // 輸入法取消組字），就仍然算空的，不會被保存成譯文
    // 只管「這次進入時是空格」的這一趟：已經存過譯文、離開過的格子，之後改成和原文一樣就是譯文（只有標點的台詞常常如此），不能丟。
    // 「顯示原文」關著時沒有灰色原文這回事，打出和原文一樣的字就是譯文
    // 例外：這一趟裡手動改出過和原文不同的內容，之後再改回一樣，就是譯文（用戶 2026-12-30）。
    // 中日文漢字完全一樣的詞也要求譯者刪掉日文的字重打，重打出來的自然和原文一模一樣，不能因此不算。
    // 用 Ctrl+Z 撤銷回原文的是反悔，仍然算沒動過；輸入法打了拼音又取消的，從頭到尾沒出現過別的內容，也不算
    const history = isHistory(ev);
    // 真的打進了字（或貼進了東西）：選中原文直接打出一樣的字時，內容從頭到尾沒有變過，光看內容看不出動過手
    const kind = String(ev.inputType || '');
    const typed = kind.startsWith('insert') && (kind === 'insertFromPaste' || (typeof ev.data === 'string' && ev.data !== ''));
    if (row.ghostSession) {
      if (ta.value !== row.ja || typed) row.touched = true;
      // 已經手動改回成和原文一樣了（這時它已經是譯文）：之後再打字又撤銷，撤回到的是這份譯文，不是最初沒動過的灰色原文，不能作廢
      if (!history && row.touched && ta.value === row.ja) row.restored = true;
      if (history && ta.value === row.ja && !row.restored) row.touched = false;
    }
    const stillGhost = !!S.proj.ghost && row.ghostSession && !row.confirmed && !row.explicit && !row.touched && ta.value === row.ja;
    // 明確寫入的內容和原文一模一樣（確認、複製原文）才算「確認過」；插入術語這類寫入不算，之後撤銷回原文時仍然是空格
    if (row.explicit && ta.value === row.ja) row.confirmed = true;   // 明確確認過：之後和原文相同就是譯文
    const was = row.zh;
    row.ghosting = stillGhost;
    row.zh = stillGhost ? '' : ta.value;
    syncTm(row);
    // 自己這一行的相似句查詢結果和自己的譯文無關，保持有效；別的行要重新查
    const cached = row.hitStamp === S.tmStamp;
    bumpTm();
    if (cached) row.hitStamp = S.tmStamp;
    refreshRow(row);
    if (row.zh !== was) {
      paintDups(row);
      S.onEdit(row);
    }
    // 離開格子時補做的處理（見 focusout）：右側面板晚一步再重畫。焦點可能正要落到面板裡的備註框上，
    // 這時把面板整個換掉，備註框就點不進去了，打的字也沒了
    if (row.latePanel) setTimeout(() => { if (S.active === row) BC.panel.render(row); }, 0);
    else if (S.active === row) BC.panel.render(row);
    BC.multi.sync();
  }

  /**
   * 不經過輸入框、直接把這一行的譯文換成 text（多行粘貼和它的整批撤銷用）。
   * 這一行還沒畫出來、被篩選藏著、被鎖定也照寫：要不要蓋掉由調用方先問過使用者。改之前的版本記進歷史版本。
   * 瀏覽器替這一格記的撤銷步驟是照舊內容記的，不能再用：光標正在這一格時，把「這一趟的起點」挪到現在
   */
  function putZh(row, text) {
    const before = row.zh;
    if (before === text) return false;
    endGhost(row);
    row.zh = text;
    syncTm(row);
    bumpTm();
    if (row.rendered) row.ta.value = text;
    if (row.focused) beginGhost(row);   // 光標在這一格、內容又變回空的：照常顯示灰色原文
    refreshRow(row);
    if (row.focused) { row.startValue = row.ta.value; row.undone = 0; }
    if (S.active === row) row.focusValue = text;
    paintDups(row);
    S.onEdit(row);
    S.onCommit(row, before);
    if (S.active === row) BC.panel.render(row);
    return true;
  }

  function toggleLock(row) {
    renderRow(row);
    endGhost(row);
    BC.multi.invalidate();
    row.lock = !row.lock;
    if (!row.lock && row.focused) beginGhost(row);   // 光標還在這一格裡：解鎖後照常顯示灰色原文
    refreshRow(row);
    S.onEdit(row);
    S.onLock();   // 篩選裡的「已鎖定」要跟著有沒有鎖定的行出現或消失
    if (S.active === row) BC.panel.render(row);
  }

  function setNote(row, text) {
    row.note = BC.dicts.withMark(row, text);   // text 是使用者寫的那部分；派發的標記留在最前面，刪不掉
    if (row.rendered) paintStatus(row);
    S.onEdit(row);
  }

  function setActive(row) {
    if (S.active === row) return;
    if (S.active && S.active.el) S.active.el.classList.remove('active');
    S.active = row;
    if (!row) return;
    row.el.classList.add('active');
    row.focusValue = row.zh;
    BC.panel.render(row);
  }

  function visibleFrom(row, dir) {
    for (let i = row.i + dir; i >= 0 && i < S.rows.length; i += dir) if (!S.rows[i].el.hidden) return S.rows[i];
    return null;
  }
  function focusRow(row, toEnd) {
    if (!row) return;
    ensureInPage(row);
    renderRow(row);
    row.el.scrollIntoView({ block: 'nearest' });
    row.ta.focus({ preventScroll: true });
    if (toEnd) row.ta.setSelectionRange(row.ta.value.length, row.ta.value.length);
  }

  /**
   * 用快捷鍵換到另一行之後，讓它別貼在表格的邊上：往下走時，新的一行落在可見區域最下面四分之一，
   * 就滾到讓它停在離頂約三分之一的地方，後面幾行跟著露出來；往上走時對稱處理。用鼠標點的時候不滾（點的地方不該跑掉）
   */
  const EASE_EDGE = 0.25, EASE_REST = 1 / 3;
  function easeInto(row, dir) {
    const g = gridEl.getBoundingClientRect(), r = row.el.getBoundingClientRect();
    if (!g.height) return;
    // 兩個比例都從同一側量（用戶 2026-12-30 糾正）：往下走，下邊緣進了離底四分之一，就滾到下邊緣離底三分之一；
    // 往上走，上邊緣進了離頂四分之一，就滾到上邊緣離頂三分之一。每次只挪一小段，當前行穩在同一側的三分之一附近。
    // 以前是滾到「對面一側」的三分之一，一次跳大半屏，眼睛要重新找位置。
    // 很高的行（比三分之二個表格還高）：以看得見開頭為準，不把它的上邊緣推出去
    if (dir > 0 && r.bottom > g.bottom - g.height * EASE_EDGE) gridEl.scrollTop += Math.min(r.bottom - (g.bottom - g.height * EASE_REST), r.top - g.top);
    else if (dir < 0 && r.top < g.top + g.height * EASE_EDGE) gridEl.scrollTop += r.top - (g.top + g.height * EASE_REST);
  }

  /** 光標在螢幕上的位置。底層的上色文字和輸入框逐字對齊，所以用底層文字來量 */
  function caretRect(row) {
    const walker = document.createTreeWalker(row.bd, NodeFilter.SHOW_TEXT);
    let left = row.ta.selectionEnd, node;
    while ((node = walker.nextNode())) {
      if (left < node.length) {
        const range = document.createRange();
        const rectOf = (from, to) => { range.setStart(node, from); range.setEnd(node, to); const list = range.getClientRects(); return list.length ? list[list.length - 1] : null; };
        // 先量光標後面那個字的左邊；它是換行（量不到）時改量前面那個字的右邊
        const next = rectOf(left, left + 1);
        if (next) return { left: next.left, top: next.top, bottom: next.bottom };
        const prev = left > 0 ? rectOf(left - 1, left) : null;
        if (prev) return { left: prev.right, top: prev.top, bottom: prev.bottom };
        break;
      }
      left -= node.length;
    }
    const box = row.ta.getBoundingClientRect();
    return { left: box.left + 8, top: box.top, bottom: box.bottom };
  }

  /** 在光標處列出這一格原文命中的術語，選一個插入到光標位置 */
  let pickRow = null, pickTop = 0;   // 術語列表是在哪一格、那一格當時的位置打開的
  function openTermPick(row) {
    if (row.lock) { lockedToast(row, 'error'); return; }
    const list = [];
    for (const t of row.jr.terms) for (const zh of t.zh) list.push({ ja: t.ja, zh, mine: t.mineZh.includes(zh) });
    // 術語後面接著列原文裡的控制碼，原樣插入
    for (const code of ck.codesOf(row.ja)) list.push({ ja: '控制碼', zh: code, code: true });
    if (!list.length) { BC.ui.toast('這一格的原文沒有術語，也沒有控制碼'); return; }
    hideTip();
    row.caret = [row.ta.selectionStart, row.ta.selectionEnd];
    pickRow = row; pickTop = row.ta.getBoundingClientRect().top;
    // 這一格裡選過一項之後，再打開就先停在下一項（和 Trados 一樣，選到最後一項再回到第一項）；離開這一格就不記了（見 focusout）
    BC.pick.open(list, caretRect(row), (item, i) => { row.pickAt = (i + 1) % list.length; insertAtCaret(row, item.zh, item.code === true); }, row.pickAt || 0);
  }

  function onKeyDown(ev, row) {
    const { key: pressed, code, ctrlKey, altKey, shiftKey } = ev;
    const picking = BC.pick.isOpen();
    if (BC.pick.onKey(ev)) return;
    if (BC.multi.onKey(ev)) return;
    // 鎖定的格子打不了字：說一聲為什麼，不然像是工具沒反應
    if (row.lock && String(pressed).length === 1 && !ctrlKey && !altKey && !ev.metaKey) lockedToast(row);
    const isL = String(pressed).toLowerCase() === 'l' || code === 'KeyL';
    // Ctrl+Shift+L：列出這一格的術語（和 Trados 相同）；列表開著時再按一次是關掉
    if (ctrlKey && shiftKey && !altKey && isL) {
      ev.preventDefault();
      if (!picking && !ev.isComposing) openTermPick(row);
      return;
    }
    const go = (dir) => { ev.preventDefault(); const r = visibleFrom(row, dir); if (r) { focusRow(r, true); easeInto(r, dir); } };
    if (pressed === 'Tab' && !ctrlKey && !altKey) return go(shiftKey ? -1 : 1);
    // 和 Excel 一樣（大部分使用者是從 Excel 轉過來的；用戶 2026-12-30 定）：Enter 到下一行，Shift+Enter 到上一行，Alt+Enter 格內換行。
    // Enter 不把灰色原文當成譯文：它是最容易隨手按到的鍵，沒動過的格子離開後仍然是空的（和 Tab 一樣）
    if (pressed === 'Enter' && !ctrlKey && !ev.metaKey) {
      if (ev.isComposing || ev.keyCode === 229) return;   // 輸入法選字時的 Enter 是選定候選字
      if (altKey) {
        ev.preventDefault();
        if (!row.lock && document.activeElement === row.ta) document.execCommand('insertText', false, '\n');   // 用這個方式插入，Ctrl+Z 能撤銷
        return;
      }
      return go(shiftKey ? -1 : 1);
    }
    if (pressed === 'Enter' && ctrlKey && !altKey) {
      if (ev.isComposing || ev.keyCode === 229) return;   // 輸入法選字中：不處理
      // 原文不用改、直接採用：灰色原文在這一刻才成為譯文（用於譯文本來就和原文相同的行）。
      // 界面上不再把它當成要學的「確認」來講，右側面板有同樣作用的按鈕；這個鍵留給習慣 Trados 的人
      if (row.ghosting) { row.explicit = true; row.ta.dispatchEvent(new Event('input', { bubbles: true })); row.explicit = false; }
      return go(shiftKey ? -1 : 1);
    }
    if (altKey && pressed === 'ArrowDown') return go(1);
    if (altKey && pressed === 'ArrowUp') return go(-1);
    if (ctrlKey && !altKey && !shiftKey && isL) { ev.preventDefault(); toggleLock(row); return; }
    if (pressed === 'Insert' && ctrlKey) { ev.preventDefault(); setZh(row, row.ja); return; }
    // Ctrl+1～9：套用右側面板上標著這個快捷鍵的譯文（原文相同的其他行在前，相似句在後；見 panel.js 的 assignPicks）
    if (ctrlKey && !altKey && !shiftKey && /^[1-9]$/.test(pressed)) {
      const zh = (row.picks || [])[+pressed - 1];
      ev.preventDefault();
      if (zh) setZh(row, zh);
    }
  }

  // ---------- 懸浮說明 ----------
  const keepTip = () => { clearTimeout(tipTimer); tipTimer = 0; };
  function hideTip() { keepTip(); tipEl.hidden = true; tipId = ''; tipBox = null; }
  /** 鼠標離開了標記：沒有按鈕的說明立刻收起；有按鈕的留一小段時間。已經在倒計時就不重新計，否則鼠標一直動就一直不消失 */
  function scheduleHide() {
    if (tipEl.hidden) return;
    if (!tipBtns) return hideTip();
    if (!tipTimer) tipTimer = setTimeout(hideTip, TIP_LINGER);
  }
  /** 鼠標是否在標記和說明框之間的縫隙裡（正要移過去點按鈕） */
  function inGap(x, y) {
    if (tipEl.hidden || !tipBtns || !tipBox) return false;
    const t = tipEl.getBoundingClientRect();
    return x >= t.left && x <= t.right && y >= Math.min(tipBox.bottom, t.bottom) - 1 && y <= Math.max(tipBox.top, t.top) + 1;
  }

  function showTip(span, row, isZh, mx, my) {
    const marks = isZh ? row.zm : row.jr.marks;
    const ids = span.dataset.m.split(',').map(Number);
    const id = row.i + (isZh ? 'z' : 'j') + span.dataset.m + '@' + span.offsetTop + ',' + span.offsetLeft;
    keepTip();
    if (id === tipId && !tipEl.hidden) return;
    tipId = id;
    tipBtns = false;
    tipEl.textContent = '';
    for (const k of ids) {
      const m = marks[k];
      if (!m) continue;
      const item = h('div', { class: 'tip-item t-' + m.type }, h('div', { class: 'tip-text' }, m.tip));
      // 原文裡的控制碼：一個按鈕插到譯文的光標位置（光標不在這一格時插到末尾）
      if (!isZh && !row.lock && m.type === 'code') {
        item.append(h('div', { class: 'tip-btns' }, h('button', { onmousedown: (ev) => ev.preventDefault(), onclick: () => { insertAtCaret(row, m.code, true); hideTip(); } }, '插入到譯文')));
        tipBtns = true;
      }
      if (isZh && !row.lock && m.type === 'err' && m.choices.length) {
        const count = row.zm.filter((x) => x.type === 'err' && x.word === m.word).length;
        const btns = h('div', { class: 'tip-btns' });
        for (const c of m.choices) {
          btns.append(h('button', { onclick: () => { if (row.zh.slice(m.s, m.e) === m.word) replaceRange(row, m.s, m.e, c); hideTip(); } }, '改為「' + c + '」'));
          if (count > 1) btns.append(h('button', { onclick: () => { fixAll(row, m.word, c); hideTip(); } }, '本格全部改為「' + c + '」'));
        }
        item.append(btns);
        tipBtns = true;
      }
      tipEl.append(item);
    }
    if (!tipEl.childNodes.length) return hideTip();
    tipEl.hidden = false;
    // 標記折成兩行時，說明框跟著鼠標所在的那一段，不是整塊的外框
    const r = [...span.getClientRects()].find((b) => mx >= b.left - 1 && mx <= b.right + 1 && my >= b.top - 1 && my <= b.bottom + 1) || span.getBoundingClientRect();
    tipBox = { top: r.top, bottom: r.bottom };
    const tw = tipEl.offsetWidth, th = tipEl.offsetHeight;
    const x = Math.min(Math.max(8, r.left), window.innerWidth - tw - 8);
    let y = r.bottom + 4;
    if (y + th > window.innerHeight - 8) y = Math.max(8, r.top - th - 4);
    tipEl.style.left = x + 'px';
    tipEl.style.top = y + 'px';
  }

  let moveQueued = false, lastMove = null;
  function onMove(ev) {
    lastMove = ev;
    if (moveQueued) return;
    moveQueued = true;
    requestAnimationFrame(() => {
      moveQueued = false;
      if (!S) return;
      const { clientX: x, clientY: y } = lastMove;
      const stack = document.elementsFromPoint(x, y);
      if (stack.includes(tipEl) || inGap(x, y)) return keepTip();
      const span = stack.find((el) => el.classList && el.classList.contains('mk') && el.dataset.m);
      const rowEl = span && span.closest('.row');
      if (!rowEl || !rowEl.dataset.i) return scheduleHide();
      showTip(span, S.rows[+rowEl.dataset.i], !!span.closest('.c-zh'), x, y);
    });
  }

  // ---------- 列頭上的篩選 ----------
  const clearBtn = (what) => h('button', { type: 'button', class: 'hx-x', title: '清除這個篩選', dataset: { clear: what } }, '×');
  /** 原文、譯文列頭：漏斗圖標、目前篩選的字、清除按鈕。點列頭才彈出輸入框 */
  const colFilter = (field) => [BC.ui.icon('filter'), h('span', { class: 'hx-val' }), clearBtn(field)];
  let pop = null;
  const popOutside = (ev) => { if (pop && !pop.contains(ev.target) && !(ev.target.closest && ev.target.closest('.hx, .hn'))) closeColPop(); };
  function closeColPop() {
    if (!pop) return;
    pop.remove(); pop = null;
    document.removeEventListener('mousedown', popOutside, true);
  }
  /** 要開的彈出框（field）本來就開著時返回 true，表示這次點擊只是收起它；不管是哪個，開著的都先關掉 */
  function togglePop(field) {
    const again = !!pop && pop.dataset.field === field;
    closeColPop();
    return again;
  }
  /** 把彈出框放到列頭下面、掛到頁面上，點別處就收起。橫向位置和尺寸由調用方事先設好 */
  function showPop(cell, node) {
    pop = node;
    pop.style.top = cell.getBoundingClientRect().bottom + 3 + 'px';
    document.body.append(pop);
    document.addEventListener('mousedown', popOutside, true);
  }
  /** 在列頭下面彈出輸入框：輸入一段字，只留下這一列包含它的行（和 Excel 的文字篩選一樣） */
  function openColPop(cell) {
    const field = cell.dataset.field;
    if (togglePop(field)) return;
    const box = h('input', { type: 'text', class: 'col-filter', id: 'in-' + field, placeholder: '只看' + cell.dataset.name + '裡有這段字的行', 'aria-label': '篩選' + cell.dataset.name, autocomplete: 'off', spellcheck: 'false' });
    box.value = S[field] || '';
    let timer = 0;
    const apply = () => { clearTimeout(timer); if ((S[field] || '') === box.value) return; S[field] = box.value; S.onFilter(); };
    BC.ui.onTyped(box, () => { clearTimeout(timer); timer = setTimeout(apply, 200); });
    box.addEventListener('keydown', (ev) => { const { key: pressed } = ev; if (ev.isComposing) return; if (pressed === 'Enter' || pressed === 'Escape') { ev.preventDefault(); apply(); closeColPop(); } });
    const wipe = h('button', { type: 'button', class: 'hx-x', title: '清除這個篩選' }, '×');
    wipe.addEventListener('click', () => { box.value = ''; apply(); box.focus(); });
    const node = h('div', { class: 'col-pop', dataset: { field } }, box, wipe);
    const r = cell.getBoundingClientRect(), width = Math.min(Math.max(r.width, 220), 340);
    node.style.width = width + 'px';
    node.style.left = Math.max(4, Math.min(r.left + (r.width - width) / 2, innerWidth - width - 4)) + 'px';
    showPop(cell, node);
    box.focus(); box.select();
  }
  // ---------- 行號列頭：按 file 篩選；統一階段另可按顏色篩選 ----------
  /** 這份稿件裡某個屬性出現過哪些值、各多少行；按在表格裡第一次出現的先後排 */
  function countBy(field) {
    const counts = new Map();
    for (const row of S.rows) if (row[field]) counts.set(row[field], (counts.get(row[field]) || 0) + 1);
    return [...counts];
  }
  const hasFiles = () => S.rows.some((r) => r.file);
  const hasColors = () => stage() === 'unify' && S.rows.some((r) => r.color);
  /** 行號的列頭：有 file 或顏色可篩時是一個漏斗，點開小窗；都沒有時只是「行」字 */
  function noHead() {
    if (!hasFiles() && !hasColors()) return h('div', { class: 'c-no' }, '行');
    return h('div', { class: 'c-no hn', id: 'hf-no', 'aria-label': hasColors() ? '按 file 或顏色篩選' : '按 file 篩選' }, BC.ui.icon('filter'));
  }
  const FILE_SHOWN = 200;   // file 可能有幾百個：列表最多畫這麼多，其餘靠輸入框打字縮小範圍
  function openNoPop(cell) {
    if (togglePop('no')) return;
    const files = hasFiles() ? countBy('file') : [], colors = hasColors() ? countBy('color') : [];
    const total = S.rows.length;
    const box = h('input', { type: 'text', class: 'col-filter', id: 'in-ffile', placeholder: '打字找 file', 'aria-label': '找 file', autocomplete: 'off', spellcheck: 'false' });
    const fileList = h('div', { class: 'np-list', id: 'np-files' }), colorList = h('div', { class: 'np-list', id: 'np-colors' });
    const item = (field, value, label, n) => {
      const b = h('button', { type: 'button', class: 'np-item' + ((S[field] || '') === value ? ' on' : ''), dataset: { value } }, label, h('small', null, String(n)));
      b.addEventListener('click', () => { S[field] = value; S.onFilter(); draw(); refocus(); });
      return b;
    };
    const shownFiles = () => { const q = box.value.trim(); return q ? files.filter(([name]) => name.indexOf(q) >= 0) : files; };
    function draw() {
      const list = shownFiles();
      fileList.textContent = '';
      if (!box.value.trim()) fileList.append(item('ffile', '', '全部 file', total));
      for (const [name, n] of list.slice(0, FILE_SHOWN)) fileList.append(item('ffile', name, name, n));
      if (list.length > FILE_SHOWN) fileList.append(h('div', { class: 'np-more' }, '還有 ' + (list.length - FILE_SHOWN) + ' 個，繼續打字縮小範圍'));
      if (!list.length) fileList.append(h('div', { class: 'np-more' }, '沒有名字裡有這段字的 file'));
      colorList.textContent = '';
      colorList.append(item('fcolor', '', '全部顏色', total));
      for (const [name, n] of colors) colorList.append(item('fcolor', name, BC.ui.colorChip(name), n));
      wipe.disabled = !S.ffile && !S.fcolor;
    }
    const wipe = h('button', { type: 'button', class: 'link', id: 'np-clear' }, '清除這兩個篩選');
    wipe.addEventListener('click', () => { S.ffile = ''; S.fcolor = ''; box.value = ''; S.onFilter(); draw(); refocus(); });
    // 點選後列表會重畫，被點的按鈕不在了：把焦點放回小窗裡，不然 Esc 收不起來
    const refocus = () => { if (!pop) return; if (files.length) box.focus(); else pop.focus(); };
    BC.ui.onTyped(box, draw);
    box.addEventListener('keydown', (ev) => {
      const { key: pressed } = ev;
      if (ev.isComposing) return;
      // Enter：只剩一個時直接選它
      if (pressed === 'Enter') { ev.preventDefault(); const list = shownFiles(); if (list.length === 1) { S.ffile = list[0][0]; S.onFilter(); draw(); } }
    });
    pop = h('div', { class: 'col-pop no-pop', tabindex: '-1', dataset: { field: 'no' } },
      files.length ? h('div', { class: 'np-sec' }, h('h5', null, 'file'), box, fileList) : null,
      colors.length ? h('div', { class: 'np-sec' }, h('h5', null, '顏色'), colorList) : null,
      wipe);
    pop.addEventListener('keydown', (ev) => { const { key: pressed } = ev; if (pressed === 'Escape' && !ev.isComposing) { ev.preventDefault(); closeColPop(); } });
    draw();
    const r = cell.getBoundingClientRect();
    pop.style.left = Math.max(4, r.left) + 'px';
    pop.style.maxHeight = Math.max(160, innerHeight - r.bottom - 11) + 'px';   // 矮的屏幕上不能伸到窗口外面：整個小窗可以滾
    showPop(cell, pop);
    refocus();
    const on = fileList.querySelector('.np-item.on');
    if (on) on.scrollIntoView({ block: 'nearest' });
  }

  /** 列頭上標出這一列正在按什麼字篩選 */
  function paintHead() {
    const no = headEl.querySelector('.hn');
    if (no) {
      const words = [S.ffile ? 'file：' + S.ffile : '', S.fcolor ? '顏色：' + S.fcolor : ''].filter(Boolean);
      no.classList.toggle('on', words.length > 0);
      no.title = words.length ? '只看 ' + words.join('、') : hasColors() ? '按 file 或顏色篩選' : '按 file 篩選';
    }
    for (const cell of headEl.querySelectorAll('.hx')) {
      const v = S[cell.dataset.field] || '';
      cell.classList.toggle('on', !!v);
      cell.querySelector('.hx-val').textContent = v;
    }
  }
  /** 「空格顯示原文」開關：空格子用灰色顯示原文，還是留空。只是顯示，不動譯文 */
  function ghostSwitch() {
    return h('button', { type: 'button', id: 'btn-ghost', class: 'ghost-sw' + (S.proj.ghost ? ' on' : ''), role: 'switch', 'aria-checked': S.proj.ghost ? 'true' : 'false',
      title: '空白格用灰色顯示原文，修改後才算譯過' }, h('i', { class: 'sw' }), h('span', { class: 'sw-text' }, '空白格顯示原文'));
  }

  function onHeadClick(ev) {
    if (ev.target.closest('#btn-ghost')) { S.onGhost(); return; }
    const x = ev.target.closest('[data-clear]');
    if (x) {
      const what = x.dataset.clear;
      if (what === 'speaker') { S.speaker = ''; document.getElementById('speaker').value = ''; }
      else if (what === 'filter') { S.filter = 'all'; document.getElementById('filter').value = 'all'; }
      else S[what] = '';
      closeColPop();
      S.onFilter();
      return;
    }
    const cell = ev.target.closest('.hx');
    if (cell) { openColPop(cell); return; }
    const no = ev.target.closest('.hn');
    if (no) openNoPop(no);
  }

  function mount(state) {
    S = state;
    clearTimeout(fillTimer); fillTimer = 0; fill = null;   // 上一份稿件還沒補完的行不用再補
    closeColPop();
    gridEl.textContent = '';
    hideTip();
    BC.pick.close();
    BC.multi.reset();
    if (io) io.disconnect();
    const st = stage();
    wrapEl.className = 'stage-' + st;
    // 篩選放在列頭上，像 Excel：標籤列選標籤，狀態列選狀態。下拉框本身透明地蓋在列頭上，點列頭就是點它
    const selTag = document.getElementById('speaker'), selState = document.getElementById('filter');
    headEl.textContent = '';
    const heads = [noHead(),
      h('div', { class: 'c-who hf', id: 'hf-tag', title: '按標籤篩選' }, '標籤', BC.ui.icon('filter'), selTag, clearBtn('speaker')),
      h('div', { class: 'c-ja hx', id: 'hf-ja', title: '按原文裡的字篩選', dataset: { field: 'fja', name: '原文' } }, '原文', colFilter('fja')),
      h('div', { class: 'c-st hf', id: 'hf-state', title: '按狀態篩選' }, BC.ui.icon('filter'), selState, clearBtn('filter')),
      st === 'review' ? h('div', { class: 'c-proof' }, '校對稿') : st === 'unify' ? h('div', { class: 'c-proof' }, '回看稿') : null,
      h('div', { class: 'c-zh-head hx', id: 'hf-zh', title: '按譯文裡的字篩選', dataset: { field: 'fzh', name: '譯文' } }, st === 'first' ? '譯文' : st === 'proof' ? '校對' : st === 'unify' ? '統一' : '回看', colFilter('fzh'), st === 'first' ? ghostSwitch() : null)];
    headEl.append(...heads.filter(Boolean));
    // 原文完全相同的行歸成一組，用來提示譯文不一致
    const groups = new Map();
    for (const row of S.rows) {
      row.dk = ck.sameKey(row.ja);
      if (row.dk === '') continue;   // 清理後什麼都不剩的（只有控制碼或空白）不拿來比
      if (!groups.has(row.dk)) groups.set(row.dk, []);
      groups.get(row.dk).push(row.i);
    }
    S.dups = new Map([...groups].filter(([, list]) => list.length > 1));
    io = new IntersectionObserver((entries) => {
      for (const en of entries) {
        if (!en.isIntersecting) continue;
        renderRow(S.rows[+en.target.dataset.i]);
        io.unobserve(en.target);
      }
    }, { root: gridEl, rootMargin: '900px 0px' });
    for (const row of S.rows) {
      row.rendered = false;
      row.ghosting = false; row.ghostSession = false; row.confirmed = false; row.explicit = false; row.focused = false; row.hitStamp = -1;
      row.zm = null;
      row.el = h('div', { class: 'row', dataset: { i: row.i } });
      row.el.style.minHeight = estimate(row) + 'px';
    }
    // 行很多時一次全放進頁面，瀏覽器要算好幾秒、期間界面不能動。所以先放第一批，馬上就能看、能翻，
    // 其餘的在後台一小批一小批補上。每一行的元素這時都已經建好，篩選、統計不用等
    fill = { rows: S.rows, at: 0 };
    fillMore(false, FILL_FIRST);
    gridEl.scrollTop = 0;
  }

  const FILL_FIRST = 400, FILL_CHUNK = 500;
  let fill = null, fillTimer = 0;
  /** 把還沒放進頁面的行補上一批（size 行）；all=true 時一次補完（要跳到後面的行時用） */
  function fillMore(all, size = FILL_CHUNK) {
    clearTimeout(fillTimer); fillTimer = 0;
    if (!fill) return;
    const end = all === true ? fill.rows.length : Math.min(fill.rows.length, fill.at + size);
    const frag = document.createDocumentFragment();
    for (; fill.at < end; fill.at++) { const el = fill.rows[fill.at].el; frag.append(el); io.observe(el); }
    gridEl.append(frag);
    if (fill.at >= fill.rows.length) fill = null; else fillTimer = setTimeout(fillMore, 0);
  }
  /** 要跳到某一行、而它還沒放進頁面時，先全部補完 */
  function ensureInPage(row) {
    if (fill && !row.el.isConnected) fillMore(true);
  }

  function init() {
    gridEl = document.getElementById('grid');
    headEl = document.getElementById('grid-head');
    headEl.addEventListener('click', onHeadClick);
    window.addEventListener('resize', closeColPop);
    wrapEl = document.getElementById('grid-wrap');
    tipEl = document.getElementById('tip');
    const rowOf = (ev) => {
      if (!S || !(ev.target instanceof HTMLTextAreaElement)) return null;
      const el = ev.target.closest('.row');
      return el ? S.rows[+el.dataset.i] : null;
    };
    const keepCaret = (ev) => { const r = rowOf(ev); if (r && r.ta) r.caret = [r.ta.selectionStart, r.ta.selectionEnd]; };
    gridEl.addEventListener('input', (ev) => {
      const r = rowOf(ev);
      if (!r) return;
      // 頂欄按鈕做的撤銷、重做：瀏覽器給的輸入種類不一定寫明是撤銷，這裡補上，後面才不會把它當成打字
      const forced = BC.multi.forced();
      if (forced && BC.multi.stray(ev.target)) return;   // 按鈕的撤銷落到了別的格子上：按鈕那邊會馬上把它做回去，這裡不當成修改
      onInput(r, forced && !isHistory(ev) ? { inputType: forced, isComposing: false, data: null } : ev);
      keepCaret(ev);
    });
    // 選字開始：記下這時格子裡的字（選中的那段會被打進來的字換掉，所以不算），選字期間就畫它
    gridEl.addEventListener('compositionstart', (ev) => { const r = rowOf(ev); if (r && r.ta) { const { value, selectionStart, selectionEnd } = r.ta; r.preIme = value.slice(0, selectionStart) + value.slice(selectionEnd); } });
    // 選字結束（選定或取消）：Chrome 在這之後不會再有輸入事件，所以在這裡補上完整的處理
    gridEl.addEventListener('compositionend', (ev) => { const r = rowOf(ev); if (r && r.composing) { onInput(r, { inputType: 'insertCompositionText', isComposing: false, data: ev.data }); keepCaret(ev); } });
    // 鼠標按下的瞬間就把灰色原文放進輸入框，光標才會落在點擊的位置。
    // 只在光標還不在這一格時做：已經在這一格裡（例如剛把內容刪光）再點一下，不會有「進入格子」的重畫，
    // 這時放進原文，畫面上看不見，接著打的字會和整句原文一起存下
    gridEl.addEventListener('mousedown', (ev) => { const r = rowOf(ev); if (r && document.activeElement !== r.ta) beginGhost(r); }, true);
    // 譯文格不接受鼠標拖放的文字（拖進來、在格子裡拖動挪位置、從格子裡拖走都不行）：拖進灰色原文的空格時，
    // 瀏覽器會先讓格子取得焦點、放進整句原文，再把拖來的字插進去
    const noDrag = (ev) => { if (ev.target instanceof HTMLTextAreaElement) { ev.preventDefault(); if (ev.dataTransfer && ev.type !== 'dragstart') ev.dataTransfer.dropEffect = 'none'; } };
    for (const type of ['dragstart', 'dragenter', 'dragover', 'drop']) gridEl.addEventListener(type, noDrag);
    // 瀏覽器的撤銷記錄是整頁共用的：這一格沒有可撤銷的內容時，Ctrl+Z 會去改別的格子，畫面還不跟過去。
    // 只允許撤銷、重做發生在光標所在的輸入框裡
    // 而且在譯文格裡，只能撤銷「這一趟進入之後」的修改：格子的內容會被程序換掉（放進、收回灰色原文），
    // 瀏覽器記的更早的撤銷步驟是照舊內容記的，套到現在的內容上會拼出「原文＋舊譯文」這種東西並存下來。
    // 內容已經回到進入時的樣子，就說明這一趟的修改都撤完了，再撤就是更早的步驟：攔住。
    // 重做同理：只允許重做這一趟裡剛撤銷的那幾步
    document.addEventListener('beforeinput', (ev) => {
      const type = String(ev.inputType || '');
      if (!isHistory(ev)) return;
      if (ev.target !== document.activeElement) { ev.preventDefault(); return; }
      const r = rowOf(ev);
      if (!r) return;   // 查找框、備註框、對話框裡的輸入框不管
      if (type === 'historyUndo') {
        if (!canUndo(r)) { ev.preventDefault(); noUndoToast(); } else r.undone = (r.undone || 0) + 1;
      } else if (!canRedo(r)) ev.preventDefault();
      else r.undone--;
    }, true);
    gridEl.addEventListener('focusin', (ev) => {
      const r = rowOf(ev);
      if (!r) return;
      // 切到別的窗口再切回來：還是同一趟，不重新開始
      const back = r.away && r.focused && S.active === r;
      r.away = false;
      if (back) return;
      r.focused = true; setActive(r); beginGhost(r); paintZh(r);
      r.startValue = r.ta.value;     // 這一趟進入時輸入框裡的內容：撤銷最多退回到這裡
      r.undone = 0;
      BC.multi.sync();
    });
    gridEl.addEventListener('focusout', (ev) => {
      const r = rowOf(ev);
      if (!r) return;
      keepCaret(ev);
      // 只是整個窗口失去焦點（切去查字典），光標其實還在這一格：不算離開。
      // 算離開的話，灰色原文上打了字又想撤銷時，撤回原文會被當成譯文存下
      if (document.activeElement === r.ta) { r.away = true; return; }
      r.away = false;
      // 選字還沒結束就離開了這一格：先把輸入框裡的內容按正常的輸入處理掉，再走下面的離開流程
      if (r.composing) onInput(r, { inputType: 'insertCompositionText', isComposing: false });
      BC.pick.close();
      // 只由引號、括號、問號歎號、成對的省略號和破折號之類組成的原文不用翻：光標經過（進來再離開）就把它當成譯文，不用另外去點「直接採用」
      if (r.ghosting && !r.lock && ck.passThrough(r.ja) && r.ta.value === r.ja) { r.explicit = true; r.latePanel = true; try { onInput(r, { inputType: 'insertText' }); } finally { r.explicit = false; r.latePanel = false; } }
      r.focused = false;
      r.pickAt = 0;
      endGhost(r);
      paintZh(r);
      // 校對、回看階段：格子一開始就填著上一稿，「有沒有內容」看不出做到哪了，所以另外記「看過」。
      // 在這一格裡待過、然後離開（按 Enter、Tab 或點到別處）就算看過，中間列打上勾——人還停在上面的那一行不算
      if (!r.seen && BC.dicts.countsSeen(stage()) && !status(r).skip) { r.seen = true; S.onEdit(r); paintStatus(r); }
      if (r.focusValue !== undefined && r.focusValue !== r.zh) { S.onCommit(r, r.focusValue); r.focusValue = r.zh; }
      BC.multi.sync();
    });
    gridEl.addEventListener('keydown', (ev) => { const r = rowOf(ev); if (r) onKeyDown(ev, r); });
    gridEl.addEventListener('keyup', keepCaret);
    gridEl.addEventListener('mouseup', keepCaret);
    gridEl.addEventListener('click', (ev) => {
      const el = ev.target.closest && ev.target.closest('.row');
      if (!el || !S || ev.target instanceof HTMLTextAreaElement) return;
      if (ev.shiftKey) return;   // 按住 Shift 點是選多行（見 multi.js）：不換目前這一行，也不碰鎖
      const r = S.rows[+el.dataset.i];
      renderRow(r);
      setActive(r);
      if (ev.target.closest('[data-act=lock]')) toggleLock(r);
    });
    gridEl.addEventListener('mousemove', onMove);
    gridEl.addEventListener('mouseleave', scheduleHide);
    // 表格滾動時收起術語列表。但只在那一格真的動了才收：跳到某一行時表格會自己滾一下，
    // 那次滾動的通知來得晚，緊接著按 Ctrl+Shift+L 打開的列表會被它誤關
    gridEl.addEventListener('scroll', () => {
      hideTip();
      if (BC.pick.isOpen() && pickRow && pickRow.ta && Math.abs(pickRow.ta.getBoundingClientRect().top - pickTop) < 1) return;
      BC.pick.close();
    }, { passive: true });
    tipEl.addEventListener('mouseenter', keepTip);
    tipEl.addEventListener('mouseleave', scheduleHide);
  }

  /** 套用篩選，並讓看得見的行隔行變色。返回顯示的行數 */
  function applyFilter() {
    paintHead();
    BC.multi.reset(true);   // 篩選變了，選中的行可能已經看不到：取消選中
    let shown = 0;
    for (const row of S.rows) {
      const ok = matches(row);
      if (row.el.hidden === ok) row.el.hidden = !ok;
      if (!ok) continue;
      row.el.classList.toggle('alt', shown % 2 === 1);
      shown++;
    }
    return shown;
  }

  /** 「顯示原文」開關變了：把已經畫出來的空格子重畫一遍（只是顯示，不動譯文） */
  function repaintGhost() {
    for (const row of S.rows) {
      if (!row.rendered) continue;
      if (row.ghosting && !ghostable(row)) endGhost(row);
      paintZh(row);
    }
    const sw = document.getElementById('btn-ghost');
    if (sw) { sw.classList.toggle('on', !!S.proj.ghost); sw.setAttribute('aria-checked', S.proj.ghost ? 'true' : 'false'); }
  }

  /** 查找的字或目前停在的那一處變了：重畫已經畫出來的格子裡的底色 */
  function repaintFind() {
    for (const row of S.rows) if (row.rendered) { paintJa(row); paintZh(row); }
  }
  /** 把某一行滾到看得見的地方並設為目前這一行，但不把光標放進去（查找時光標要留在查找框裡） */
  function showRow(row) {
    ensureInPage(row);
    renderRow(row);
    row.el.scrollIntoView({ block: 'center' });
    setActive(row);
  }

  /** 詞庫更新後全部重查 */
  function recheckAll() {
    for (const row of S.rows) { row.zm = null; if (row.rendered) refreshRow(row); }
    if (S.active) BC.panel.render(S.active);
  }

  function stats() {
    let done = 0, issue = 0, skip = 0, seen = 0;
    // 各種原因各有多少行（狀態篩選的下拉裡顯示）
    const by = Object.fromEntries(Object.keys(PROBLEMS).map((k) => [k, 0]));
    for (const row of S.rows) {
      const st = status(row);
      if (st.skip) skip++;
      else { if (st.done) done++; if (row.seen) seen++; }
      if (hasProblem(st)) issue++;
      for (const [k, has] of Object.entries(PROBLEMS)) if (has(st)) by[k]++;
    }
    return { total: S.rows.length - skip, done, seen, issue, skip, by };
  }

  BC.grid = { syncTm, bumpTm, tagPill, init, mount, applyFilter, recheckAll, repaintGhost, repaintFind, showRow, stats, status, dupOthers, sameZh, setZh, insertAtCaret, replaceRange, toggleLock, setNote, focusRow, refreshRow, putZh, canUndo, canRedo, noUndoToast, fixAll, occurrences };
})(globalThis.BC = globalThis.BC || {});
