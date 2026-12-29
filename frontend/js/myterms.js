/**
 * 管理頁：查看、批量刪除、導出組員在本機翻譯工具裡登記的「自定義術語」。
 * 這裡只是看和清理，不改統一術語表：統一術語仍在本地整理後上傳。
 * 每一條的狀態（已在統一表 / 譯名不同 / 未收）由服務器拿它和目前的統一術語表比出來。
 *
 * 內容是組員提交的，一律用 textContent 放進頁面，不拼 HTML。
 */

const MY_TERM_STATUS = { same: '已在統一表', diff: '譯名不同', new: '未收' };
const myTerms = { project: '', name: '', items: [], by: '', status: '' };

function myTermsEl(tag, props, ...kids) {
    const el = document.createElement(tag);
    Object.assign(el, props || {});
    for (const kid of kids) if (kid != null) el.append(kid);
    return el;
}

function myTermsTime(ms) {
    if (!ms) return '';
    const d = new Date(ms), p = (n) => String(n).padStart(2, '0');
    return `${d.getUTCFullYear()}-${p(d.getUTCMonth() + 1)}-${p(d.getUTCDate())} ${p(d.getUTCHours())}:${p(d.getUTCMinutes())}`;
}

const myTermsUrl = (extra) => `${API_BASE_URL}/projects?myterms=${encodeURIComponent(myTerms.project)}${extra || ''}`;

async function myTermsRequest(url, options) {
    const response = await fetch(url, options);
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(data.error || `HTTP ${response.status}`);
    return data;
}

/** 點項目卡片上的「打開自定義術語」 */
async function openMyTerms(event) {
    event.stopPropagation();
    const project = event.currentTarget.dataset.id;
    myTerms.project = project;
    myTerms.by = '';
    myTerms.status = '';
    const dialog = document.getElementById('myTermsDialog');
    dialog.querySelector('.mt-msg').textContent = '';
    try {
        const data = await myTermsRequest(myTermsUrl());
        if (myTerms.project !== project) return;   // 等回覆的時候又點了別的項目：這份回覆過時了，丟掉
        myTerms.name = data.name;
        myTerms.items = data.items;
        renderMyTerms();
        if (!dialog.open) dialog.showModal();
    } catch (error) {
        console.error('讀取自定義術語失敗:', error);
        // 不用頁面上的錯誤條：它會把整個項目列表藏起來
        alert(`讀取自定義術語失敗：${error.message}`);
    }
}

/** 項目卡片按鈕上的條數跟著改，不重新加載整個列表（那樣背後的頁面會跳回頂部） */
function updateMyTermsButton(project, count) {
    for (const btn of document.querySelectorAll('.project-actions button[onclick^="openMyTerms"]')) {
        if (btn.dataset.id === project) btn.textContent = `打開自定義術語${count ? `（${count}）` : ''}`;
    }
}

function myTermsShown() {
    return myTerms.items.filter((t) => (!myTerms.by || t.by === myTerms.by) && (!myTerms.status || t.status === myTerms.status));
}

function renderMyTerms() {
    const dialog = document.getElementById('myTermsDialog');
    dialog.querySelector('.mt-title').textContent = `自定義術語：${myTerms.name}（${myTerms.items.length} 條）`;

    // 登記者、狀態兩個篩選
    const bySel = dialog.querySelector('#mtBy'), stSel = dialog.querySelector('#mtStatus');
    const people = [...new Set(myTerms.items.map((t) => t.by))].sort();
    bySel.replaceChildren(myTermsEl('option', { value: '', textContent: '全部登記者' }),
        ...people.map((name) => myTermsEl('option', { value: name, textContent: name || '（沒有填顏色）' })));
    if (!people.includes(myTerms.by)) myTerms.by = '';
    bySel.value = myTerms.by;
    stSel.value = myTerms.status;

    // 同一個詞被登記成不同譯名：標出來，這是最需要處理的
    const zhByJa = new Map();
    for (const t of myTerms.items) zhByJa.set(t.ja, (zhByJa.get(t.ja) || new Set()).add(t.zh));

    const shown = myTermsShown();
    const body = dialog.querySelector('tbody');
    body.replaceChildren(...shown.map((t) => {
        const box = myTermsEl('input', { type: 'checkbox', className: 'mt-pick' });
        box.dataset.uid = t.uid;
        const status = myTermsEl('span', { className: `mt-status mt-${t.status}`, textContent: MY_TERM_STATUS[t.status] || t.status });
        const unified = t.unified.length ? myTermsEl('div', { className: 'mt-sub', textContent: `統一表：${t.unified.join(' / ')}` }) : null;
        const clash = zhByJa.get(t.ja).size > 1 ? myTermsEl('div', { className: 'mt-sub mt-clash', textContent: '這個詞有幾種不同的登記' }) : null;
        return myTermsEl('tr', null,
            myTermsEl('td', null, box),
            myTermsEl('td', { lang: 'ja', textContent: t.ja }),
            myTermsEl('td', { textContent: t.zh }),
            myTermsEl('td', { textContent: t.by }),
            myTermsEl('td', { className: 'mt-time', textContent: myTermsTime(t.t) }),
            myTermsEl('td', null, status, unified, clash),
            myTermsEl('td', { className: 'mt-src', lang: 'ja', textContent: (t.row ? `第 ${t.row} 行　` : '') + t.src }));
    }));
    const empty = dialog.querySelector('.mt-empty');
    empty.style.display = shown.length ? 'none' : '';
    empty.textContent = myTerms.items.length ? '沒有符合篩選的登記' : '這個項目還沒有人登記術語';
    dialog.querySelector('#mtAll').checked = false;
    dialog.querySelector('#mtExport').href = myTermsUrl('&format=csv');
    updateMyTermsCount();
}

function updateMyTermsCount() {
    const dialog = document.getElementById('myTermsDialog');
    const picked = dialog.querySelectorAll('.mt-pick:checked').length;
    const btn = dialog.querySelector('#mtDelete');
    btn.disabled = !picked;
    btn.textContent = picked ? `刪除所選（${picked}）` : '刪除所選';
}

async function deleteMyTerms() {
    const dialog = document.getElementById('myTermsDialog');
    const uids = [...dialog.querySelectorAll('.mt-pick:checked')].map((box) => box.dataset.uid);
    if (!uids.length) return;
    if (!confirm(`刪除所選的 ${uids.length} 條登記嗎？\n只是從這裡刪掉，不影響統一術語表；登記的人自己電腦上的那一條還在。`)) return;
    const msg = dialog.querySelector('.mt-msg');
    const project = myTerms.project;
    msg.textContent = '';
    try {
        const data = await myTermsRequest(`${API_BASE_URL}/projects`, {
            method: 'PATCH',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ myterms: project, delete: uids })
        });
        updateMyTermsButton(project, data.items.length);
        if (myTerms.project !== project) return;   // 期間換了項目：不要把這個項目的列表畫到另一個項目上
        myTerms.items = data.items;
        renderMyTerms();
        msg.textContent = `已刪除 ${data.removed} 條`;
    } catch (error) {
        console.error('刪除自定義術語失敗:', error);
        msg.textContent = `刪除失敗：${error.message}`;
    }
}

document.addEventListener('DOMContentLoaded', () => {
    const dialog = document.getElementById('myTermsDialog');
    if (!dialog) return;
    dialog.querySelector('#mtBy').addEventListener('change', (ev) => { myTerms.by = ev.target.value; renderMyTerms(); });
    dialog.querySelector('#mtStatus').addEventListener('change', (ev) => { myTerms.status = ev.target.value; renderMyTerms(); });
    dialog.querySelector('#mtAll').addEventListener('change', (ev) => {
        for (const box of dialog.querySelectorAll('.mt-pick')) box.checked = ev.target.checked;
        updateMyTermsCount();
    });
    dialog.querySelector('tbody').addEventListener('change', updateMyTermsCount);
    dialog.querySelector('#mtDelete').addEventListener('click', deleteMyTerms);
    dialog.querySelector('#mtClose').addEventListener('click', () => dialog.close());
});
