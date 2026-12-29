# 霸霸組譯稿台

給翻譯組組員用的本機翻譯工具：一個單獨的 HTML 文件，用 Chrome 或 Edge 直接打開。
導入負責人派發的 Excel，逐行填譯文，工具標出術語、錯詞和格式問題，最後導出回 Excel。

術語和錯詞庫不在工具裡，由同一個倉庫裡的雲後台（上一層目錄）提供，
要有派發表格 info 頁簽裡的項目和密鑰才取得到。

## 打包

```
cp config.local.example.json config.local.json   # 填上雲後台的地址；這個文件不入庫
npm install                                      # 只有測試要用（playwright-core）
node build.js                                    # 生成 dist/babacat.html
```

沒有 `config.local.json` 時打包會直接報錯。發給組員的就是 `dist/babacat.html` 這一個文件。

## 測試

```
node --test tests/core.test.js tests/parity.test.js   # 單元測試
node tests/e2e.js                                      # 端到端，約 5 分鐘，需要 Chromium
```

- 測試用的劇本、術語和錯詞庫都是自編的（`tests/fixtures/`），不含真實稿件。
- 端到端測試的瀏覽器路徑可以用環境變量 `CHROME` 指定。
- `tests/parity.test.js` 拿真實錯詞庫和網站的檢查結果逐行對照，只能在有那些文件的機器上跑，沒有時自動跳過。

## 目錄

- `index.html`、`css/`、`js/`：工具本身，`build.js` 把它們合成一個文件。
- `js/config.js`：雲後台地址（佔位值，打包時填入）、保存節奏、功能開關。
- `tools/make_dispatch.js`：把原始表格整理成標準的派發表格（八列加 info 頁簽）。
- `tools/make_icon.js`：生成圖標。

## 派發表格的 info 頁簽

固定五行：項目、密鑰、單行字數上限、單格字數上限、行數一致。
項目和密鑰必填，沒填的表格不能加載；其餘三行可以空著（上限寫 0 或空著表示不限）。
