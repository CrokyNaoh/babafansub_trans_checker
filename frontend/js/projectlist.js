/**
 * 項目管理界面 JavaScript
 * 用於載入和顯示所有項目信息，並提供項目鏈接功能
 */

// API 基礎 URL
// 相對位置：頁面在哪個路徑下，接口、圖片就跟著在哪（路徑只由 nginx 配置決定）
const API_BASE_URL = 'api';
/** 由 /api/client-config 或當前頁 origin 解析，見 initProjectBaseUrl */
let PROJECT_BASE_URL = '';

// DOM 元素
let projectsContainer;
let loadingContainer;
let errorContainer;
let errorMessage;
let statsContainer;
let statsText;
let viewHiddenBtn;

/** 最近一次取得的列表；showingHidden 為 true 時顯示隱藏項 */
let listData = { projects: {}, hiddenProjects: {} };
let showingHidden = false;

function resolveProjectBaseUrl(data) {
    if (data && data.publicAppBaseUrl) {
        return data.publicAppBaseUrl;
    }
    return new URL('index.html', window.location.href).href;
}

async function initProjectBaseUrl() {
    try {
        const response = await fetch(`${API_BASE_URL}/client-config`);
        if (response.ok) {
            const data = await response.json();
            PROJECT_BASE_URL = resolveProjectBaseUrl(data);
        } else {
            PROJECT_BASE_URL = resolveProjectBaseUrl(null);
        }
    } catch (e) {
        console.warn('client-config 失敗，使用本頁 origin:', e);
        PROJECT_BASE_URL = resolveProjectBaseUrl(null);
    }
}

// 初始化
document.addEventListener('DOMContentLoaded', async function() {
    // 獲取 DOM 元素
    projectsContainer = document.getElementById('projectsContainer');
    loadingContainer = document.getElementById('loadingContainer');
    errorContainer = document.getElementById('errorContainer');
    errorMessage = document.getElementById('errorMessage');
    statsContainer = document.getElementById('statsContainer');
    statsText = document.getElementById('statsText');
    viewHiddenBtn = document.getElementById('viewHiddenBtn');

    await initProjectBaseUrl();
    // 載入項目列表
    loadProjects();
});

/**
 * 載入項目列表
 */
async function loadProjects() {
    try {
        // 顯示載入狀態
        showLoading();
        hideError();

        // 發送 API 請求
        const response = await fetch(`${API_BASE_URL}/projects`);
        
        if (!response.ok) {
            throw new Error(`HTTP ${response.status}: ${response.statusText}`);
        }

        const data = await response.json();
        
        if (!data.projects) {
            throw new Error('API 返回數據格式錯誤');
        }

        applyListData(data);

    } catch (error) {
        console.error('載入項目失敗:', error);
        showError(`載入項目列表失敗: ${error.message}`);
    }
}

/**
 * 保存列表數據並刷新畫面
 * @param {Object} data - /api/projects 的返回
 */
function applyListData(data) {
    listData = { projects: data.projects, hiddenProjects: data.hiddenProjects || {} };
    if (typeof renderToolRelease === 'function') renderToolRelease(data.toolRelease);
    const toolLink = document.getElementById('toolLink');
    if (toolLink && data.toolUrl) { toolLink.href = data.toolUrl; toolLink.hidden = false; }
    refreshView();
}

/** 依目前檢視（一般 / 隱藏項）刷新列表、按鈕與統計 */
function refreshView() {
    const hiddenCount = Object.keys(listData.hiddenProjects).length;
    viewHiddenBtn.textContent = showingHidden ? '返回項目列表' : `查看隱藏項（${hiddenCount}）`;
    renderProjects(showingHidden ? listData.hiddenProjects : listData.projects);
    updateStats(listData.projects, hiddenCount);
}

/** 切換一般列表與隱藏項 */
function toggleHiddenView() {
    showingHidden = !showingHidden;
    refreshView();
}

/**
 * 隱藏或取消隱藏項目
 * @param {MouseEvent} event - 點擊事件
 * @param {boolean} hidden - true 為隱藏
 */
async function setProjectHidden(event, hidden) {
    event.stopPropagation();
    const btn = event.currentTarget;
    const { id, name } = btn.dataset;
    btn.disabled = true;
    hideError();
    try {
        const response = await fetch(`${API_BASE_URL}/projects`, {
            method: 'PATCH',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ id, hidden })
        });
        const data = await response.json().catch(() => ({}));
        if (!response.ok) {
            throw new Error(data.error || `HTTP ${response.status}`);
        }
        applyListData(data);
        showSuccess(hidden ? `已隱藏「${name}」` : `已取消隱藏「${name}」`);
    } catch (error) {
        console.error('修改隱藏狀態失敗:', error);
        btn.disabled = false;
        showError(`${hidden ? '隱藏' : '取消隱藏'}失敗：${error.message}`);
        showProjects(); // 操作失敗時列表仍可用
    }
}

/**
 * 渲染項目列表
 * @param {Object} projects - 項目數據對象
 */
function renderProjects(projects) {
    const projectEntries = Object.entries(projects);
    const prioritizedEntries = [];
    const defaultEntries = [];

    projectEntries.forEach(([projectId, project]) => {
        const priority = normalizePriority(project);
        if (priority > 0) {
            prioritizedEntries.push({ projectId, project, priority });
        } else {
            defaultEntries.push({ projectId, project, priority: 0 });
        }
    });

    prioritizedEntries.sort((a, b) => a.priority - b.priority);
    const sortedEntries = [...prioritizedEntries, ...defaultEntries];
    
    if (sortedEntries.length === 0) {
        projectsContainer.innerHTML = `
            <div style="grid-column: 1 / -1; text-align: center; padding: 40px; color: #666;">
                <h3>${showingHidden ? '沒有隱藏的項目' : '📭 暫無項目'}</h3>
                <p>${showingHidden ? '在項目卡片上點「隱藏」後會出現在這裡' : '目前沒有可顯示的項目'}</p>
            </div>
        `;
    } else {
        projectsContainer.innerHTML = sortedEntries.map(({ projectId, project }) => {
            return createProjectCard(projectId, project);
        }).join('');
    }

    hideLoading();
    showProjects();
}

/**
 * 規範化 priority 數值
 * @param {Object} project - 項目信息
 * @returns {number} 標準化後的優先級
 */
function normalizePriority(project) {
    if (!project || project.priority === undefined || project.priority === null) {
        return 0;
    }

    const parsed = Number(project.priority);
    if (!Number.isFinite(parsed)) {
        return 0;
    }

    return Math.trunc(parsed);
}

/**
 * 創建項目卡片 HTML
 * @param {string} projectId - 項目 ID
 * @param {Object} project - 項目信息
 * @returns {string} 項目卡片 HTML
 */
function createProjectCard(projectId, project) {
    const projectUrl = `${PROJECT_BASE_URL}?project=${encodeURIComponent(projectId)}`;

    // 處理標籤
    const tags = project.tags || [];
    const tagsHtml = tags.length > 0
        ? `<div class="project-tags">${tags.map(tag => `<span class="tag">${escapeHtml(tag)}</span>`).join('')}</div>`
        : '';

    const description = project.description || '暫無描述';
    const termDict = project.termDict || `termDict_${projectId}.json`;
    const name = project.name || projectId;
    const termVersion = project.termDictVersion || '未知';
    // 給本機翻譯工具用的項目和密鑰（兩行，名稱和值用製表符分隔）：複製後貼到派發表格 info 頁簽的 A1。
    // info 頁簽固定五行，後三行（字數上限、行數一致）由派發的人按文件填寫，這裡不複製，免得貼上時把已填的值蓋掉
    const infoText = project.toolKey ? `項目\t${projectId}\n密鑰\t${project.toolKey}` : '';
    const shareHtml = infoText
        ? `<button type="button" class="copy-link-btn" data-url="${escapeAttr(infoText).replace(/\t/g, '&#9;').replace(/\n/g, '&#10;')}" data-label="複製項目和密鑰" onclick="copyProjectLink(event)">複製項目和密鑰</button>`
        : '';

    // 背景圖縮略圖（沒有背景圖的項目不顯示）與項目主色
    const accent = /^#[0-9a-fA-F]{6}$/.test(project.accentColor || '') ? `--card-accent: ${project.accentColor};` : '';
    const thumb = project.thumbnail;
    const thumbUrl = thumb
        ? `img/thumbs/${encodeURIComponent(thumb.file)}?v=${thumb.version}`
        : `img/${encodeURIComponent(project.bgImage || '')}`;
    const thumbHtml = project.bgImage
        ? `<div class="project-thumb" style="background-image: url('${thumbUrl}');${accent}"></div>`
        : (accent ? `<div class="project-accent-bar" style="${accent}"></div>` : '');

    return `
        <div class="project-card" onclick="openProject('${escapeHtml(projectId)}')">
            ${thumbHtml}
            <div class="project-body">
                <div class="project-header">
                    <h3>${escapeHtml(name)}</h3>
                    <button type="button" class="toggle-hidden-btn" data-id="${escapeAttr(projectId)}" data-name="${escapeAttr(name)}" onclick="setProjectHidden(event, ${!showingHidden})">${showingHidden ? '取消隱藏' : '隱藏'}</button>
                </div>
                <div class="project-info">
                    <p><strong>描述：</strong>${escapeHtml(description)}</p>
                    <p><strong>術語詞典：</strong>${escapeHtml(termDict)}</p>
                    <p><strong>詞庫更新時間：</strong>${escapeHtml(termVersion)}</p>
                    <p><strong>項目 ID：</strong>${escapeHtml(projectId)}</p>
                </div>
                ${tagsHtml}
                <!-- 按鈕分兩組：檢查網站用的、譯稿台（本機翻譯工具）用的。每組一行，組內等寬 -->
                <div class="project-actions-group">
                    <span class="pa-label">檢查網站</span>
                    <div class="project-actions">
                        <a href="${projectUrl}" class="project-link" target="_blank" onclick="event.stopPropagation()">打開項目</a>
                        <button type="button" class="copy-link-btn" data-url="${escapeHtml(projectUrl)}" onclick="copyProjectLink(event)">複製鏈接</button>
                    </div>
                </div>
                <div class="project-actions-group">
                    <span class="pa-label">譯稿台</span>
                    <div class="project-actions">
                        ${shareHtml}
                        <button type="button" class="copy-link-btn" data-id="${escapeAttr(projectId)}" onclick="openMyTerms(event)">自定義術語${project.myTermCount ? `（${Number(project.myTermCount)}）` : ''}</button>
                    </div>
                </div>
            </div>
        </div>
    `;
}

/**
 * 複製項目鏈接到剪貼簿
 * @param {MouseEvent} event - 點擊事件
 */
async function copyProjectLink(event) {
    event.stopPropagation();
    const btn = event.currentTarget;
    const url = btn.dataset.url;
    try {
        await navigator.clipboard.writeText(url);
    } catch (e) {
        // 非 HTTPS 頁面無法使用 Clipboard API，退回舊方法
        const input = document.createElement('textarea');
        input.value = url;
        document.body.appendChild(input);
        input.select();
        document.execCommand('copy');
        document.body.removeChild(input);
    }
    const label = btn.dataset.label || '複製鏈接';
    btn.textContent = '已複製';
    btn.classList.add('copied');
    setTimeout(() => {
        btn.textContent = label;
        btn.classList.remove('copied');
    }, 1500);
}

/**
 * 更新統計信息
 * @param {Object} projects - 可見項目
 * @param {number} hiddenCount - 隱藏項目數
 */
function updateStats(projects, hiddenCount) {
    const projectIds = Object.keys(projects);
    const totalProjects = projectIds.length;
    
    // 統計有標籤的項目
    const projectsWithTags = projectIds.filter(id => {
        const project = projects[id];
        return project.tags && project.tags.length > 0;
    }).length;

    statsText.innerHTML = `
        總共 <strong>${totalProjects}</strong> 個項目，
        其中 <strong>${projectsWithTags}</strong> 個項目配置了標籤；另有 <strong>${hiddenCount}</strong> 個已隱藏
    `;
}

/**
 * 打開項目（在新標籤頁中）
 * @param {string} projectId - 項目 ID
 */
function openProject(projectId) {
    const projectUrl = `${PROJECT_BASE_URL}?project=${encodeURIComponent(projectId)}`;
    window.open(projectUrl, '_blank');
}

/**
 * 顯示載入狀態
 */
function showLoading() {
    loadingContainer.style.display = 'block';
    projectsContainer.style.display = 'none';
    errorContainer.style.display = 'none';
}

/**
 * 隱藏載入狀態
 */
function hideLoading() {
    loadingContainer.style.display = 'none';
}

/**
 * 顯示項目列表
 */
function showProjects() {
    projectsContainer.style.display = 'grid';
}

/**
 * 顯示錯誤信息
 * @param {string} message - 錯誤信息
 */
function showError(message) {
    errorMessage.textContent = message;
    errorContainer.style.display = 'block';
    loadingContainer.style.display = 'none';
    projectsContainer.style.display = 'none';
}

/**
 * 隱藏錯誤信息
 */
function hideError() {
    errorContainer.style.display = 'none';
}

/**
 * HTML 轉義函數
 * @param {string} text - 需要轉義的文本
 * @returns {string} 轉義後的文本
 */
function escapeHtml(text) {
    const div = document.createElement('div');
    div.textContent = text;
    return div.innerHTML;
}

/** 轉義後可安全放進雙引號屬性 */
function escapeAttr(text) {
    return escapeHtml(text).replace(/"/g, '&quot;');
}

/**
 * 重新載入配置文件
 */
async function reloadConfig() {
    const reloadBtn = document.querySelector('.reload-config-btn');
    
    try {
        // 禁用按鈕並顯示載入狀態
        reloadBtn.disabled = true;
        reloadBtn.textContent = '重新加載中...';
        
        showLoading();
        hideError();
        hideSuccess();

        // 發送重新載入請求
        const response = await fetch(`${API_BASE_URL}/reload-config`, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json'
            }
        });
        
        const data = await response.json();
        
        if (data.success) {
            // 重新載入成功後刷新項目列表
            await loadProjects();
            showSuccess(`配置重新加載成功！共載入 ${data.projects_count} 個項目`);
        } else {
            showError(`重新加載失敗：${data.error}`);
        }
    } catch (error) {
        console.error('重新加載配置失敗:', error);
        showError(`重新加載失敗：${error.message}`);
    } finally {
        // 恢復按鈕狀態
        reloadBtn.disabled = false;
        reloadBtn.textContent = '重新加載配置';
    }
}

/**
 * 顯示成功消息
 * @param {string} message - 成功信息
 */
function showSuccess(message) {
    // 建立或更新成功消息容器
    let successContainer = document.getElementById('successContainer');
    if (!successContainer) {
        successContainer = document.createElement('div');
        successContainer.id = 'successContainer';
        successContainer.className = 'admin-message success';
        successContainer.style.display = 'none';
        
        // 插入到錯誤容器之前
        const errorContainer = document.getElementById('errorContainer');
        errorContainer.parentNode.insertBefore(successContainer, errorContainer);
    }
    
    successContainer.innerHTML = `<strong>操作成功：</strong><span>${escapeHtml(message)}</span>`;
    successContainer.style.display = 'block';
    
    // 3 秒後自動隱藏
    setTimeout(() => {
        hideSuccess();
    }, 3000);
}

/**
 * 隱藏成功消息
 */
function hideSuccess() {
    const successContainer = document.getElementById('successContainer');
    if (successContainer) {
        successContainer.style.display = 'none';
    }
}

/**
 * 定期刷新項目列表（可選功能）
 */
function startAutoRefresh(intervalMinutes = 5) {
    setInterval(() => {
        console.log('自動刷新項目列表...');
        loadProjects();
    }, intervalMinutes * 60 * 1000);
}

// 可選：啟用自動刷新（每5分鐘）
// startAutoRefresh(5);
