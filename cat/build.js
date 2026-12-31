// 把頁面、樣式、程序和圖標打包成單一 HTML（dist/babacat.html），直接用瀏覽器打開即可使用。
'use strict';
const fs = require('node:fs');
const path = require('node:path');
const root = __dirname;
const read = (p) => fs.readFileSync(path.join(root, p), 'utf8');
const SCRIPTS = ['config', 'zip', 'xlsx', 'checker', 'tm', 'dicts', 'myterms', 'store', 'workdir', 'disk', 'ui', 'pick', 'grid', 'multi', 'panel', 'find', 'dialogs', 'app'];
const safeJs = (text) => text.replace(/<\/script/gi, '<\\/script');
const icon = (name) => 'data:image/png;base64,' + fs.readFileSync(path.join(root, 'assets', name)).toString('base64');

// 先確認每個腳本都沒有語法錯誤：有一個壞掉，打包出來的頁面就啟動不了
for (const n of SCRIPTS) new (require('node:vm').Script)(read('js/' + n + '.js'), { filename: 'js/' + n + '.js' });

// 雲後台的地址不放進倉庫：寫在本機的 config.local.json 裡（不入庫，樣例見 config.local.example.json），打包時填進成品。
// 沒有這個文件就不打包：不然會打出一個連不上後台、卻看不出原因的工具
const LOCAL = 'config.local.json', MARK = '__API_BASE__';
function apiBase() {
  let conf;
  try { conf = JSON.parse(read(LOCAL)); }
  catch (e) { throw new Error('打包需要 ' + LOCAL + '（裡面寫雲後台的地址）。請照 config.local.example.json 建一個。原因：' + e.message); }
  const url = String((conf && conf.apiBase) || '').trim();
  if (!/^https?:\/\/[^\s'"\\<>]+$/.test(url)) throw new Error(LOCAL + ' 裡的 apiBase 不是有效的地址（要以 http:// 或 https:// 開頭）');
  return url.replace(/\/*$/, '/');
}
// 工具的版本號寫在 version.json（入庫）：只有要發給組員的時候才加。打包日期用 UTC
function release() {
  let conf;
  try { conf = JSON.parse(read('version.json')); } catch (e) { throw new Error('讀不了 version.json：' + e.message); }
  const version = String((conf && conf.version) || ''), notes = String((conf && conf.notes) || '').replace(/\s+/g, ' ').trim();
  if (!/^\d{1,4}\.\d{1,4}$/.test(version)) throw new Error('version.json 裡的 version 要寫成「1.0」這樣的兩段數字');
  if (notes.length > 200) throw new Error('version.json 裡的 notes 太長（最多 200 字）');
  return { version, notes, built: new Date().toISOString().slice(0, 10) };
}
const REL = release();
const attr = (t) => t.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const script = (n) => {
  const text = read('js/' + n + '.js');
  if (n !== 'config') return text;
  for (const mark of [MARK, '__VERSION__', '__BUILT__']) if (text.split(mark).length !== 2) throw new Error('js/config.js 裡應該正好有一處 ' + mark);
  return text.replace(MARK, apiBase()).replace('__VERSION__', REL.version).replace('__BUILT__', REL.built);
};

// 只打包程序、樣式和圖示。項目設置與詞庫都在運行時從派發的表格或指定的地址取得，不寫進這個文件。
const html = read('index.html')
  // 版本號另寫在頁面開頭的 meta 裡：雲後台靠它認出傳上來的是哪一版，不用執行頁面裡的程序
  .replace('<!--ICON-->', () => '<meta name="babacat-version" content="' + REL.version + '|' + REL.built + '">\n<meta name="babacat-notes" content="' + attr(REL.notes) + '">\n<link rel="icon" type="image/png" sizes="32x32" href="' + icon('favicon-32.png') + '">\n<link rel="icon" type="image/png" sizes="16x16" href="' + icon('favicon-16.png') + '">')
  .replace('<!--CSS-->', () => '<style>\n' + read('css/app.css') + '</style>')
  .replace('<!--JS-->', () => SCRIPTS.map((n) => '<script>\n' + safeJs(script(n)) + '</script>').join('\n'));
if (html.includes(MARK)) throw new Error('打包結果裡還留著 ' + MARK + '，雲後台的地址沒有填進去');
if (html.includes('__VERSION__') || html.includes('__BUILT__')) throw new Error('打包結果裡還留著版本號的佔位值');
for (const leak of ['termDict_', '"tags":["', 'builtin-']) if (html.includes(leak)) throw new Error('打包結果裡出現了不該內嵌的數據：' + leak);
fs.mkdirSync(path.join(root, 'dist'), { recursive: true });
fs.writeFileSync(path.join(root, 'dist', 'babacat.html'), html);
console.log('dist/babacat.html', (html.length / 1024).toFixed(0) + ' KB', '版本 ' + REL.version + '（' + REL.built + '）');
