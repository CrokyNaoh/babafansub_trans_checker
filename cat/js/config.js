// 工具的環境設置。這裡只放「雲後台在哪裡」、保存的節奏和功能開關，不放任何項目數據或詞庫內容。
// 稿件屬於哪個項目寫在派發表格的 info 頁簽（項目、密鑰，必填）；標籤、術語、錯詞庫都以雲後台為準，都要項目和密鑰才取得到。
(function (BC) {
  'use strict';
  // 從鏈接打開（2.0 起）還是打開電腦上的工具文件。兩種用的是同一個文件
  const linked = !!globalThis.location && /^https?:$/.test(globalThis.location.protocol);
  BC.config = Object.assign({
    linked,
    // 雲後台的接口地址。錯詞庫和各項目的標籤、術語都從這裡獲取。
    // 從鏈接打開：後台和頁面在同一個地址下（https 的頁面也連不了 http 的後台）。
    // 打開工具文件：真實地址不寫在倉庫裡，打包時由 build.js 從本機的 config.local.json 填到這個佔位值上
    apiBase: linked ? globalThis.location.origin + '/api' : '__API_BASE__',
    // 工具自己的版本號和打包日期：打包時由 build.js 從 version.json 填進來。只有發給組員的時候才加版本號。
    // 沒打包、直接打開 index.html 時這兩個還是佔位值，工具就不檢查新版本
    version: '__VERSION__',
    built: '__BUILT__',
    // 詞庫的更新：每次加載稿件時獲取一次，之後每隔這麼久再獲取一次。
    // 時間從各人打開稿件的那一刻算起，所以大家不會擠在同一個整點去請求服務器。
    updateMs: 4 * 60 * 60 * 1000,
    // 保存的節奏。瀏覽器備份：離開格子時立刻寫；還停在格子裡的話，停止輸入這麼久後寫。
    saveDelayMs: 5000,
    // 進度文件：從第一處還沒存進文件的修改算起，最多隔這麼久寫一次；Ctrl+S、導出前、切換稿件前立刻寫。
    diskMs: 5 * 60 * 1000,
    features: {
      // 記憶庫（導入日中對照 Excel／TMX、導出 TMX）。暫不對使用者開放；稿件內已翻譯的行互相比對的相似句不受影響。
      memory: false,
      // 詞庫對話框裡的「從新版表格更新」（收到新版派發表格時只更新 info 的內容）。暫不開放。
      updateInfo: false,
      // 「參考譯文」（加載另一份原文相同的表格，在右側顯示它的譯文）。暫不開放。
      reference: false,
    },
  }, globalThis.BABACAT_CONFIG || {});   // 自動化測試用來把接口地址指到測試服務
})(globalThis.BC = globalThis.BC || {});
