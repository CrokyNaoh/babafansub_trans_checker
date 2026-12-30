// 檢查規則：錯詞、易錯字、疊字、術語、易塞翻詞、格式。
// 錯詞／易錯字／疊字的判定與網站 checker_core.py 保持一致（見 tests/parity）。
(function (BC) {
  'use strict';

  const clean = (s) => s.replace(/\r\n/g, '').replace(/\n/g, '').replace(/\u3000/g, '');

  // ---------- 控制碼與注音標記 ----------
  // 控制碼：寫在文本裡、遊戲用來控制顯示的代碼，如 #Name[1]、#Color[23]、#Scale[1.2]（# + 英文字母 + 方括號裡一個數字）。
  // 注音標記：#Ruby[本體,讀音] 或 [本體'讀音]（半角括號、半角逗號或撇號）。
  // 它們不算字數（注音只算本體）、不參與「相同／相似原文」的比對；術語照舊用原樣的完整文字判斷。
  // 注音的本體和讀音都不能跨行；[本體'讀音] 的讀音不能是空的、裡面不能再有撇號（免得把普通的方括號句子認成注音）
  const MARKUP = /#Ruby\[([^\[\],\n]*),([^\[\]\n]*)\]|\[([^\[\]'\n]+)'([^\[\]'\n]+)\]|#[A-Za-z]+\[-?\d+(?:\.\d+)?\]/g;
  /** 文本裡的控制碼和注音標記：[{ s, e, kind: 'code', text } | { s, e, kind: 'ruby', bs, be }]（bs、be 是本體的範圍） */
  function scanMarkup(text) {
    const out = [];
    if (!text || (text.indexOf('#') < 0 && text.indexOf('[') < 0)) return out;
    MARKUP.lastIndex = 0;
    for (let m = MARKUP.exec(text); m; m = MARKUP.exec(text)) {
      const s = m.index, e = s + m[0].length;
      if (m[1] !== undefined) out.push({ s, e, kind: 'ruby', bs: s + 6, be: s + 6 + m[1].length });
      else if (m[3] !== undefined) out.push({ s, e, kind: 'ruby', bs: s + 1, be: s + 1 + m[3].length });
      else out.push({ s, e, kind: 'code', text: m[0] });
    }
    return out;
  }
  /** 去掉控制碼、注音只留本體：算字數和比對重複時用的文字 */
  function plain(text) {
    const found = scanMarkup(text);
    if (!found.length) return text || '';
    let out = '', at = 0;
    for (const f of found) { out += text.slice(at, f.s) + (f.kind === 'ruby' ? text.slice(f.bs, f.be) : ''); at = f.e; }
    return out + text.slice(at);
  }
  /** 「相同原文」的比對用：去掉控制碼、注音只留本體，再去掉換行和全角空格。譯文是否一致也用它比 */
  const sameKey = (text) => clean(plain(text || ''));
  /** 「相似」的比對用：在上面的基礎上再去掉「」『』【】 */
  const looseKey = (text) => sameKey(text).replace(/[「」『』【】]/g, '');
  /** 顯示用的標記：控制碼整個、注音標記的外殼和讀音（本體不標） */
  function markupMarks(text) {
    const marks = [];
    for (const f of scanMarkup(text)) {
      if (f.kind === 'code') marks.push({ s: f.s, e: f.e, type: 'code', tip: '控制碼 ' + f.text + '（不算字數）', code: f.text });
      else {
        if (f.bs > f.s) marks.push({ s: f.s, e: f.bs, type: 'ruby', tip: '注音標記（只有中間的本體算字數）' });
        if (f.e > f.be) marks.push({ s: f.be, e: f.e, type: 'ruby', tip: '注音標記（只有中間的本體算字數）' });
      }
    }
    return marks;
  }
  /** 文本裡的控制碼，依出現的先後、不重複 */
  const codesOf = (text) => [...new Set(scanMarkup(text).filter((f) => f.kind === 'code').map((f) => f.text))];
  /** 控制碼個數的檢查：譯文裡每一種控制碼的個數要和原文一樣（注音標記不查）。zh 為空時不檢查 */
  function checkCodes(ja, zh) {
    if (!zh) return [];
    const count = (text) => { const m = new Map(); for (const f of scanMarkup(text)) if (f.kind === 'code') m.set(f.text, (m.get(f.text) || 0) + 1); return m; };
    const a = count(ja), b = count(zh), bad = [];
    for (const code of new Set([...a.keys(), ...b.keys()])) {
      const x = a.get(code) || 0, y = b.get(code) || 0;
      if (x !== y) bad.push(code + ' 原文 ' + x + ' 個、譯文 ' + y + ' 個');
    }
    return bad.length ? ['控制碼個數和原文不一致：' + bad.join('；')] : [];
  }

  /** 按首字索引的詞表：find(text) 返回命中詞的下標（依原順序） */
  function wordIndex(words) {
    const byFirst = new Map();
    words.forEach((w, i) => {
      if (!w) return;
      const k = w[0];
      if (!byFirst.has(k)) byFirst.set(k, []);
      byFirst.get(k).push(i);
    });
    return {
      find(text) {
        const seen = new Set(), hit = [];
        for (let p = 0; p < text.length; p++) {
          const list = byFirst.get(text[p]);
          if (!list || seen.has(text[p])) continue;
          seen.add(text[p]);
          for (const i of list) if (text.indexOf(words[i]) >= 0) hit.push(i);
        }
        return hit.sort((a, b) => a - b);
      },
    };
  }

  const ADVICE = /[，。：:【】『』「」“”用]|xx/;
  /** 從 fix 說明裡取出可以直接替換的寫法；純建議性質的返回空數組 */
  function fixChoices(word, fix) {
    if (!fix || ADVICE.test(fix)) return [];
    const out = [];
    for (const part of fix.split('/')) {
      const cand = part.replace(/[(（][^)）]*[)）]?/g, '').trim();
      if (!cand || cand === word) continue;
      if (!/^[\u3400-\u9fff]{1,8}$|^[？！—…～]+$/.test(cand)) continue;
      if (cand.length > word.length + 2) continue;
      out.push(cand);
    }
    return out;
  }

  /** 依項目標籤編譯錯詞庫。沒有標籤的錯詞對所有項目生效。 */
  function compile(errDict, tags) {
    const tagSet = new Set(tags || []);
    const err = [];
    for (const [word, data] of Object.entries(errDict.err || {})) {
      const entry = data && typeof data === 'object' ? data : { fix: data };
      const wt = Array.isArray(entry.tags) ? entry.tags : [];
      if (wt.length && !wt.some((t) => tagSet.has(t))) continue;
      const fix = entry.fix == null ? '' : String(entry.fix);
      err.push({ word, fix, choices: fixChoices(word, fix) });
    }
    const warn = Object.entries(errDict.warn || {}).map(([chars, desc]) => ({ chars, desc: String(desc) }));
    const warnByChar = new Map();
    warn.forEach((g, gi) => {
      for (const ch of g.chars) {
        if (!warnByChar.has(ch)) warnByChar.set(ch, []);
        warnByChar.get(ch).push(gi);
      }
    });
    return {
      version: errDict.version || '',
      err, errIndex: wordIndex(err.map((e) => e.word)),
      warn, warnByChar,
      repeat: new Set(Array.isArray(errDict.repeat) ? errDict.repeat : []),
      trans: Object.entries(errDict.transhint || {}).filter(([word]) => word).map(([word, desc]) => ({ word, desc: String(desc) })),
    };
  }

  /** 術語：同一個原文詞的多個譯法合併成一組 */
  function compileTerms(list) {
    const byJa = new Map();
    for (const t of list || []) {
      const ja = (t.ja || '').trim();
      const zh = (t.zh || '').trim();
      if (!ja) continue;
      let g = byJa.get(ja);
      if (!g) { g = { ja, key: clean(ja), zh: [], note: '', mine: true, mineZh: [] }; byJa.set(ja, g); }
      if (!t.mine) g.mine = false;   // 只要統一表裡有這個詞，這一組就不算「只有自己登記的」
      for (const z of [zh, ...(t.alt || [])]) {
        const v = (z || '').trim();
        if (v && !g.zh.includes(v)) { g.zh.push(v); if (t.mine) g.mineZh.push(v); }
      }
      // 自己登記的說明接在統一表的備註後面，兩邊都看得到
      if (t.note && (t.mine || !g.note)) g.note = [g.note, String(t.note).trim()].filter(Boolean).join('；');
    }
    const terms = [...byJa.values()].filter((g) => g.key);
    return { terms, index: wordIndex(terms.map((g) => g.key)), jaSet: new Set(terms.map((g) => g.ja)) };
  }

  /** 與網站相同的文字提示（用於對照測試） */
  function hints(text, C) {
    const err = C.errIndex.find(text).map((i) => C.err[i].word + '→' + C.err[i].fix);
    const warn = [];
    const chars = new Set(text);
    for (const g of C.warn) if ([...g.chars].some((ch) => chars.has(ch))) warn.push(g.chars + '：' + g.desc);
    const cps = Array.from(text), rep = [];
    for (let i = 1; i < cps.length; i++) {
      const ch = cps[i];
      if (C.repeat.has(ch) || rep.includes(ch)) continue;
      if (cps[i - 1] === ch) rep.push(ch);
    }
    if (rep.length) warn.push(['出現疊字', ...rep].join(' '));
    return { err, warn };
  }

  function allIndexes(text, word, fn) {
    for (let p = text.indexOf(word); p >= 0; p = text.indexOf(word, p + word.length)) fn(p);
  }

  /** 譯文的標記：[{ s, e, type: 'err'|'warn'|'rep'|'kana', tip, word?, choices? }] */
  function checkZh(text, C) {
    const marks = [];
    if (!text) return marks;
    for (const i of C.errIndex.find(text)) {
      const e = C.err[i];
      allIndexes(text, e.word, (p) => marks.push({ s: p, e: p + e.word.length, type: 'err', tip: e.word + ' → ' + e.fix, word: e.word, choices: e.choices }));
    }
    let prev = '', prevAt = -1;
    for (let p = 0; p < text.length;) {
      const cp = text.codePointAt(p);
      const ch = String.fromCodePoint(cp);
      const next = p + ch.length;
      const groups = C.warnByChar.get(ch);
      if (groups) marks.push({ s: p, e: next, type: 'warn', tip: groups.map((gi) => C.warn[gi].chars + '：' + C.warn[gi].desc).join('\n') });
      if (prev === ch && !C.repeat.has(ch)) marks.push({ s: prevAt, e: next, type: 'rep', tip: '出現疊字：' + ch + ch });
      if (/[\u3041-\u3096\u30a1-\u30fa]/.test(ch)) marks.push({ s: p, e: next, type: 'kana', tip: '殘留假名' });
      prev = ch; prevAt = p; p = next;
    }
    for (const m of markupMarks(text)) marks.push(m);
    return marks;
  }

  /**
   * 術語在原文裡出現的位置，依出現的先後排列：[{ g, s, e }]。
   * 長的蓋住短的：某一處如果整個落在另一個更長術語的範圍裡，這一處不算（例如「学園星巡記」裡的「学園」）；
   * 別處單獨出現的照樣算；只是部分交疊的兩個都算。
   */
  function termHits(text, T) {
    const all = [];
    for (const i of T.index.find(text)) {
      const g = T.terms[i];
      // 逐字往後找（不跳過整個詞）：術語自己首尾相同時，交疊的那一處也要算，才蓋得住它裡面的短術語
      for (let p = text.indexOf(g.key); p >= 0; p = text.indexOf(g.key, p + 1)) all.push({ g, s: p, e: p + g.key.length });
    }
    // 長的蓋住短的。但只有自己登記的詞不去蓋別的：自己登記了一個長詞，統一表裡包在它裡面的短詞照樣要提示
    const covered = (a) => all.some((b) => !b.g.mine && b.e - b.s > a.e - a.s && b.s <= a.s && a.e <= b.e);
    return all.filter((a) => !covered(a)).sort((a, b) => a.s - b.s || b.e - a.e);
  }

  /** 把「去掉換行與全角空格後的位置」對回原文位置 */
  function cleanMap(text) {
    const map = [];
    let out = '';
    for (let p = 0; p < text.length; p++) {
      const ch = text[p];
      if (ch === '\n' || ch === '\r' || ch === '\u3000') continue;
      map.push(p);
      out += ch;
    }
    return { out, map };
  }

  /**
   * 原文的標記與命中的術語。zh 有內容時，used 表示譯文是否出現了任一統一譯法。
   * 返回 { marks, terms: [{ ja, zh[], note, used }], trans: [{ word, desc }] }
   */
  function checkJa(ja, zh, C, T) {
    const marks = [], terms = [], trans = [];
    if (!ja) return { marks, terms, trans };
    const { out, map } = cleanMap(ja);
    const span = (p, len) => ({ s: map[p], e: map[p + len - 1] + 1 });
    if (T) {
      const shown = new Map();
      // 譯文和原文一樣先去掉換行、全角空格再比：遊戲文本常手動換行，術語被換行隔開也算照用了
      const zhFlat = zh ? clean(zh) : '';
      const usedIn = (z) => { const flat = clean(z); return flat !== '' && zhFlat.indexOf(flat) >= 0; };
      for (const f of termHits(out, T)) {
        const g = f.g;
        let t = shown.get(g);
        if (!t) {
          t = { ja: g.ja, zh: g.zh, mineZh: g.mineZh || [], note: g.note, used: zh ? g.zh.some(usedIn) : null };
          shown.set(g, t);
          terms.push(t);
        }
        const tip = g.ja + ' → ' + g.zh.join(' / ') + (g.note ? '（' + g.note + '）' : '');
        marks.push(Object.assign(span(f.s, f.e - f.s), { type: t.used === false ? 'termMiss' : 'term', tip: t.used === false ? tip + '\n譯文沒有出現這個譯法' : tip }));
      }
    }
    if (C) {
      for (const t of C.trans) {
        if (T && T.jaSet.has(t.word)) continue;
        if (out.indexOf(t.word) < 0) continue;
        trans.push(t);
        allIndexes(out, t.word, (p) => marks.push(Object.assign(span(p, t.word.length), { type: 'trans', tip: '易塞翻詞　' + t.word + '：' + t.desc })));
      }
    }
    for (const m of markupMarks(ja)) marks.push(m);
    return { marks, terms, trans };
  }

  const lead = (s) => /^[ \u3000\t]*/.exec(s)[0];

  /** 以全角字為 1、半角字符為 0.5 計算寬度（與表格「檢查」列的 LENB/2 算法一致） */
  function width(s) {
    let w = 0;
    for (const ch of s) w += ch.codePointAt(0) < 0x80 || (ch >= '\uff61' && ch <= '\uff9f') ? 0.5 : 1;
    return w;
  }
  /** 算字數用的寬度：控制碼不算，注音標記只算本體 */
  const textWidth = (s) => width(plain(s));
  /** 行數、最長一行的寬度、整格寬度 */
  function measure(s) {
    if (!s) return { lines: 0, maxLine: 0, total: 0 };
    const lines = plain(s).split('\n');
    return { lines: lines.length, maxLine: Math.max(...lines.map((l) => width(l.replace(/^ +| +$/g, '')))), total: width(lines.join('\n')) };
  }

  const wrapped = (s, a, b) => s.length >= 2 && s[0] === a && s[s.length - 1] === b;
  /**
   * 格式提示（只提示，不自動改）。zh 為空時不檢查。
   * 前四項與表格「檢查」列的公式相同：行數、整格字數上限、前後引號、前後括號。
   */
  // 省略號（…）和中文破折號（—）要成對用：連著的個數必須是偶數（……、——）
  const PAIRED = [['…', '省略號'], ['—', '破折號']];
  /** 文字裡連著出現奇數個的有幾處 */
  const oddRuns = (text, ch) => (text.match(new RegExp(ch + '+', 'g')) || []).filter((run) => run.length % 2 === 1).length;

  /**
   * 這句原文是不是「不用翻、照用就行」的：整句只由下面這些組成（用戶 2026-12-30 定的清單）——
   * 「」（）？！～♪、【女主名】【女主姓】、全角空格和換行，以及成對的省略號（……）、成對的中文破折號（——）。
   * 破折號只認中文的 —（U+2014）：日文原文裡的 ―（U+2015）不算，那種格子譯者必須自己改成中文的。
   * 省略號、破折號是奇數個的也不算。開著「空格顯示原文」時，光標經過這樣的格子，原文就直接成為譯文；
   * 除此之外的原文一般都應該翻，仍然要動過才算譯文
   */
  function passThrough(ja) {
    const rest = String(ja || '').replace(/【女主名】|【女主姓】/g, '');
    if (String(ja || '').trim() === '' || !/^[「」（）？！～♪…—\u3000\n]*$/.test(rest)) return false;
    return PAIRED.every(([ch]) => oddRuns(rest, ch) === 0);
  }

  function checkFormat(ja, zh, opts) {
    const out = [];
    if (!zh) return out;
    const o = opts || {};
    const jl = ja.split('\n'), zl = zh.split('\n');
    // 行數要不要和原文一致由派發的表格決定；行首空格、多餘空行這類逐行比對的檢查跟著它走
    if (o.sameLines && jl.length !== zl.length) out.push('行數不對：原文 ' + jl.length + ' 行，譯文 ' + zl.length + ' 行');
    if (o.lineLimit) {
      const over = [];
      zl.forEach((l, i) => { const w = textWidth(l.replace(/^ +| +$/g, '')); if (w > o.lineLimit) over.push('第 ' + (i + 1) + ' 行 ' + w + ' 字'); });
      if (over.length) out.push('單行字數超過：' + over.join('、') + '，上限 ' + o.lineLimit);
    }
    if (o.limit && textWidth(zh) > o.limit) out.push('單格字數超過：整格 ' + textWidth(zh) + ' 字，上限 ' + o.limit);
    if ((wrapped(ja, '「', '」') || wrapped(ja, '『', '』')) && !wrapped(zh, '「', '」')) out.push('前後缺引號');
    if (wrapped(ja, '（', '）') && !wrapped(zh, '（', '）')) out.push('前後缺括號');
    if (o.sameLines) {
      const n = Math.min(jl.length, zl.length);
      const bad = [];
      for (let i = 0; i < n; i++) if (lead(jl[i]) !== lead(zl[i])) bad.push(i + 1);
      if (bad.length) out.push('行首空格與原文不同：第 ' + bad.join('、') + ' 行');
      if (zl.length > 1 && zl.some((l) => l === '') && !jl.some((l) => l === '')) out.push('出現原文沒有的空行');
    }
    if (zl.some((l) => /\S[ \u3000\t]+$/.test(l))) out.push('行尾有多餘空格');
    for (const [ch, name] of PAIRED) { const n = oddRuns(zh, ch); if (n) out.push(name + '要成對出現（' + ch + ch + '）：有 ' + n + ' 處是奇數個'); }
    return out;
  }

  /** 把互相重疊的標記切成不重疊的片段：[{ s, e, marks: [下標] }] */
  function segments(textLen, marks) {
    if (!marks.length) return [];
    const cuts = new Set([0, textLen]);
    for (const m of marks) { cuts.add(m.s); cuts.add(m.e); }
    const pts = [...cuts].sort((a, b) => a - b);
    const segs = [];
    for (let i = 0; i + 1 < pts.length; i++) {
      const s = pts[i], e = pts[i + 1];
      const ids = [];
      marks.forEach((m, k) => { if (m.s <= s && m.e >= e) ids.push(k); });
      segs.push({ s, e, marks: ids });
    }
    return segs;
  }

  BC.checker = { passThrough, compile, compileTerms, hints, checkZh, checkJa, termHits, checkFormat, checkCodes, measure, width, textWidth, segments, fixChoices, clean, scanMarkup, plain, sameKey, looseKey, markupMarks, codesOf };
})(typeof globalThis !== 'undefined' ? (globalThis.BC = globalThis.BC || {}) : this);
