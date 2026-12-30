/**
 * 管理頁上的「翻譯工具版本」：看部署上來的（待發佈）和組員目前看到的（已發佈）版本，確認發佈，設最低可用版本。
 * 數據隨項目列表一起來（data.toolRelease）；操作走和列表同一個地址的 PATCH（只有那個地址受管理員密碼保護）。
 */

/** 把一個版本寫成「1.2（2026-12-30）」 */
function toolVersionText(info) {
    return info ? `${info.version}（${info.date}）` : '沒有';
}

/** 按版本號比新舊：a 比 b 新返回正數 */
function compareToolVersion(a, b) {
    const [a1, a2] = a.split('.').map(Number);
    const [b1, b2] = b.split('.').map(Number);
    return a1 - b1 || a2 - b2;
}

function renderToolRelease(release) {
    const box = document.getElementById('toolReleaseContainer');
    if (!box) return;
    box.textContent = '';
    if (!release) { box.style.display = 'none'; return; }
    box.style.display = '';
    const { pending, published, min, stateBroken } = release;
    const el = (tag, cls, text) => { const node = document.createElement(tag); if (cls) node.className = cls; if (text != null) node.textContent = text; return node; };

    box.append(el('span', 'stats-label', '翻譯工具版本'));
    const text = el('span', 'stats-text');
    text.append(`組員目前看到的：${toolVersionText(published)}${published && published.sha ? `　指紋 ${published.sha.slice(0, 8)}` : ''}`);
    box.append(text);

    // 部署上來的版本比已發佈的新（或還沒發佈過）：給一個確認發佈的按鈕
    const fresh = pending && (!published || compareToolVersion(pending.version, published.version) > 0);
    // 文件指紋的前幾位：部署的人可以拿它和自己打包出來的文件對一下
    const mark = (info) => (info && info.sha ? `　指紋 ${info.sha.slice(0, 8)}` : '');
    if (fresh) {
        const wait = el('span', 'stats-text tool-pending', `部署上來的：${toolVersionText(pending)}（未發佈）${mark(pending)}`);
        if (pending.notes) wait.title = pending.notes;
        const btn = el('button', 'admin-btn tool-publish-btn', `發佈 ${pending.version}`);
        btn.type = 'button';
        btn.addEventListener('click', () => {
            const notes = pending.notes ? `\n更新說明：${pending.notes}` : '';
            if (!confirm(`確認發佈 ${toolVersionText(pending)}？${notes}\n\n發佈後，組員的工具會提示有新版，並能下載這一版。`)) return;
            updateToolRelease(btn, 'publish', pending.version, `已發佈 ${pending.version}`, pending.sha);
        });
        box.append(wait, btn);
    } else if (pending && published && pending.version === published.version && pending.sha !== published.sha) {
        // 版本號沒加、但文件重新打包過：可以用新的這一份換掉已發佈的。
        // 只適合還沒發給組員的時候：已經拿到這一版的人不會收到提示，手裡的和這裡的會不一樣
        const wait = el('span', 'stats-text tool-pending', `部署上來的 ${toolVersionText(pending)} 內容有更新${mark(pending)}`);
        const btn = el('button', 'admin-btn tool-publish-btn', `重新發佈 ${pending.version}`);
        btn.type = 'button';
        btn.addEventListener('click', () => {
            if (!confirm(`用部署上來的這一份換掉已發佈的 ${pending.version}？\n\n版本號沒有變：已經拿到 ${pending.version} 的人不會收到更新提示。如果這一版已經發給組員，請取消，改為加版本號後再發佈。`)) return;
            updateToolRelease(btn, 'publish', pending.version, `已重新發佈 ${pending.version}`, pending.sha);
        });
        box.append(wait, btn);
    }

    // 最低可用版本：比它舊的工具必須更新才能繼續用。平時留空
    const minWrap = el('span', 'stats-text tool-min');
    minWrap.append('最低可用版本：');
    const input = el('input', 'tool-min-input');
    input.type = 'text';
    input.value = min || '';
    input.placeholder = '不設';
    input.maxLength = 9;
    input.setAttribute('aria-label', '最低可用版本');
    input.disabled = !published;
    const save = el('button', 'admin-btn tool-min-btn', '保存');
    save.type = 'button';
    save.disabled = !published;
    save.addEventListener('click', () => {
        const value = input.value.trim();
        if (value === (min || '')) return;
        if (value && !confirm(`確認把最低可用版本設為 ${value}？\n\n比它舊的工具會被要求必須更新，更新前不能繼續翻譯。`)) return;
        updateToolRelease(save, 'min', value, value ? `最低可用版本已設為 ${value}` : '已取消最低可用版本');
    });
    minWrap.append(input, save);
    if (stateBroken) minWrap.append(el('span', 'tool-pending', '（記錄損壞，目前不生效，請重新保存）'));
    box.append(minWrap);
}

async function updateToolRelease(btn, action, version, okText, sha) {
    btn.disabled = true;
    hideError();
    try {
        const response = await fetch(`${API_BASE_URL}/projects`, {
            method: 'PATCH',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ toolRelease: action, version, sha: sha || '' })
        });
        const data = await response.json().catch(() => ({}));
        if (!response.ok) throw new Error(data.error || `HTTP ${response.status}`);
        applyListData(data);
        showSuccess(okText);
    } catch (error) {
        console.error('工具版本操作失敗:', error);
        btn.disabled = false;
        showError(`操作失敗：${error.message}`);
        showProjects();   // 操作失敗時列表仍可用
    }
}
