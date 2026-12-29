'use strict';
// 端對端測試的自編數據：劇本行和術語表。人名、地名、物品名全是為測試編的，不取自任何作品。
// 固定的偽隨機種子，每次生成的內容完全相同。

const NOTE_COPY = '回看階段請去統一表抄作業';
const NOTE_PASTE = '回看階段請把你的翻譯貼到統一表';

// 顏色和行數；按 CHUNK 行一塊輪流排，第一塊是紅色
const COLORS = [['紅色', 5200], ['橙色', 1600], ['黃色', 1400], ['淺綠', 1200], ['天藍', 1000]];
const CHUNK = 200;

// 術語：[原文, 譯文]。第一條是人名加稱呼，測試裡拿它當「統一表裡本來就有的詞」
const PEOPLE = [['灯村', '燈村'], ['汐見', '汐見'], ['柚ノ木', '柚木'], ['凪沢', '凪澤'], ['朝霧', '朝霧'], ['七瀬川', '七瀨川'], ['琴吹野', '琴吹野'], ['宵待', '宵待']];
const HONORIFICS = [['さん', '先生'], ['くん', '同學'], ['先輩', '學長'], ['先生', '老師'], ['ちゃん', '小妹']];
const PLACES = [['霧見ヶ丘', '霧見丘'], ['汐鳴り通り', '潮聲街'], ['星読み塔', '觀星塔'], ['硝子温室', '玻璃溫室'], ['月影書房', '月影書房'], ['風待ち駅', '候風站'], ['藤棚広場', '藤架廣場'], ['雨宿り亭', '避雨亭']];
const ITEMS = [['星灯祭', '星燈祭'], ['硝子の鍵', '玻璃鑰匙'], ['青い手帳', '藍色手冊'], ['月草の栞', '鴨跖草書籤'], ['風鈴工房', '風鈴工坊'], ['流星便り', '流星來信'], ['銀の羅針盤', '銀色羅盤'], ['花明かり', '花光']];

const TERMS = [].concat(
  [['灯村さん', '燈村先生']],
  PEOPLE,
  ...PEOPLE.map(([ja, zh]) => HONORIFICS.map(([hj, hz]) => [ja + hj, zh + hz])).map((l) => l.filter(([ja]) => ja !== '灯村さん')),
  PLACES, ITEMS,
);

const TIMES = ['今朝', '昨日', '放課後', '昼休み', '夕方', '週末', '来週', '夜明け前', 'さっき', '明日の午後', '雨の日', '帰り道'];
const SPOTS = ['図書室', '駅前', '屋上', '中庭', '商店街', '川べり', '音楽室', '公園', '喫茶店', '教室', '坂の上', '港'];
const THINGS = ['傘', 'お弁当', '地図', '写真', '手紙', '自転車', '財布', '楽譜', '花束', '時計', '毛布', '切符', 'マフラー', '絵の具'];
const DEEDS = ['探していた', '忘れてしまった', '見せてくれた', '直していた', '預かっていた', '選んでいた', '抱えていた', '片付けていた'];
const FEELS = ['少し驚いた', 'ほっとした', 'うれしかった', '気になった', '笑ってしまった', '言葉が出なかった', '首をかしげた', '胸が温かくなった'];
const MOODS = ['静かだった', 'にぎやかだった', '明るかった', '肌寒かった', 'いい匂いがした', '人が少なかった'];
const SHORT = ['「うん」', '「ありがとう」', '……', '「えっ？」', '「そうだね」', '「また明日」'];

// {p} 人、{l} 地點、{o} 物品、{t} 時間、{d} 做了什麼、{f} 感受、{m} 氣氛
const LINES = [
  '「{t}、{p}が{l}で{o}を{d}よ」',
  '「{p}、{t}は{l}へ行くの？」',
  '「{o}なら{l}に置いてあるはずだよ」',
  '{t}の{l}は、いつもより{m}。',
  '{p}の話を聞いて、私は{f}。',
  '「ねえ、{o}のこと、{p}には内緒にしてくれる？」',
  '（{t}に見た{o}は、たしかに{p}のものだった）',
  '{l}へ向かう途中で{o}を見つけて、{f}。',
  '「{t}になったら、{l}で待っているね」',
  '「{p}が{o}を{d}なんて、{f}な」',
];
const TWO_LINES = [
  '「{t}は{l}に寄ってから帰るよ。\n　{o}も忘れないようにする」',
  '{p}はそう言って{l}を指さした。\n私は{f}。',
];

// 紅色開頭的幾行固定寫死：第 2 行（下標 1）要有術語；第 5 行（下標 4）的原文全表唯一
const OPENING = [
  '{星巡りの朝}\n　今日も一日が始まる。',
  '「灯村さんと星灯祭の日取りを決めたんだ」',
  '窓の外では、朝の光が庭をゆっくり照らしていた。',
  '「そんなに急がなくても大丈夫だよ」',
  '鞄の底から、古い切符が一枚だけ出てきた。',
];

function random(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** 紅色的第 n 行在 D 列寫什麼。前 200 行沒有標記；之後每 200 行裡有一段抄作業、一段貼答案 */
function redNote(n) {
  if (n < CHUNK) return '';
  const k = n % CHUNK;
  if (k >= 60 && k < 104) return NOTE_COPY;
  if (k >= 120 && k < 176) return NOTE_PASTE;
  return '';
}

/** 返回 { rows: [[file, 顏色, 標籤, 重複標記, 日本語原文]], terms: [[ja, zh]] } */
function makeSample() {
  const next = random(20260101);
  const pick = (list) => list[Math.floor(next() * list.length)];
  const used = new Set(OPENING);
  const fill = (tpl, slots) => tpl.replace(/\{([ploftdm])\}/g, (_, k) => slots[k]());
  const sentence = () => {
    // 大約三成的行帶術語
    const roll = next();
    const slots = {
      p: () => (roll < 0.16 ? pick(PEOPLE)[0] + pick(HONORIFICS)[0] : pick(['あの子', '店長', '妹', '隣の人', '担任', '友だち'])),
      l: () => (roll >= 0.16 && roll < 0.26 ? pick(PLACES)[0] : pick(SPOTS)),
      o: () => (roll >= 0.26 && roll < 0.36 ? pick(ITEMS)[0] : pick(THINGS)),
      t: () => pick(TIMES), d: () => pick(DEEDS), f: () => pick(FEELS), m: () => pick(MOODS),
    };
    const tpl = next() < 0.02 ? pick(TWO_LINES) : pick(LINES);
    for (let k = 0; k < 50; k++) {
      const s = fill(tpl, slots);
      if (!used.has(s)) { used.add(s); return s; }
    }
    const s = fill(tpl, slots) + '（' + used.size + '回目）';
    used.add(s);
    return s;
  };

  const left = COLORS.map(([color, n]) => ({ color, n, done: 0 }));
  const rows = [];
  for (let chunk = 0; left.some((c) => c.done < c.n); chunk++) {
    const c = left[chunk % left.length];
    if (c.done >= c.n) continue;
    const owner = PEOPLE[chunk % PEOPLE.length][0];
    const file = 'route_' + owner + '_' + String(chunk + 1).padStart(2, '0');
    for (let k = 0; k < CHUNK && c.done < c.n; k++, c.done++) {
      const red = c.color === '紅色';
      let ja;
      if (red && c.done < OPENING.length) ja = OPENING[c.done];
      else if (k % 23 === 11) ja = pick(SHORT);   // 少量重複句
      else ja = sentence();
      const tag = k % 40 === 39 ? '' : k === 0 ? '【標題】' : k % 17 === 0 ? '【選項】' : pick(PEOPLE.slice(0, 5))[0];
      let note = red ? redNote(c.done) : (k % 5 === 0 ? NOTE_COPY : k % 11 === 1 ? NOTE_PASTE : '');
      if (!note && c.done >= CHUNK && k % 13 === 3) note = k % 2 ? '本篇：「那天的約定，我還記得。」' : String(c.done);
      rows.push([file, c.color, tag, note, ja]);
    }
  }
  return { rows, terms: TERMS };
}

module.exports = { makeSample };
