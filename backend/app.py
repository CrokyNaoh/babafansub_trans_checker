"""
Flask 后端 API - 支持多项目配置的翻译检查服务
"""

from flask import Flask, request, send_file, jsonify
import io
import os
import sys
import json
import re
import subprocess
import tempfile
import shutil
import threading
import time
from datetime import datetime
import logging

# 导入配置文件
sys.path.insert(0, os.path.dirname(os.path.dirname(__file__)))
import config
from project_store import HIDDEN_PRIORITY, normalize_priority, set_project_hidden
from thumbnails import ensure_thumbnail
import dict_share
import my_terms
import tool_release
from werkzeug.exceptions import RequestEntityTooLarge

app = Flask(__name__)
app.logger.setLevel(logging.INFO)

# 配置（从 config.py 导入）
UPLOAD_FOLDER = config.UPLOAD_FOLDER
DATA_FOLDER = os.path.join(os.path.dirname(os.path.dirname(__file__)), config.DATA_FOLDER_NAME)
IMG_FOLDER = os.path.join(os.path.dirname(os.path.dirname(__file__)), 'frontend', 'img')
MAX_FILE_SIZE = config.MAX_FILE_SIZE
ALLOWED_EXTENSIONS = config.ALLOWED_EXTENSIONS

os.makedirs(UPLOAD_FOLDER, exist_ok=True)

# 子进程被系统强制结束时临时目录来不及删除：启动时清掉 1 小时以前的遗留目录
STALE_UPLOAD_SEC = 3600


def sweep_stale_uploads():
    now = time.time()
    for name in os.listdir(UPLOAD_FOLDER):
        path = os.path.join(UPLOAD_FOLDER, name)
        try:
            if now - os.path.getmtime(path) > STALE_UPLOAD_SEC:
                if os.path.isdir(path):
                    shutil.rmtree(path, ignore_errors=True)
                else:
                    os.remove(path)
        except OSError:
            pass


sweep_stale_uploads()

# 检查在子进程中运行，结束后内存全部归还系统
CHECK_WORKER = os.path.join(os.path.dirname(os.path.abspath(__file__)), 'check_worker.py')
# 同一时间只处理一个文件，避免两份大表格同时占用内存
_check_lock = threading.Lock()
# 排队等待的最长时间（秒）；排队 + 检查 (CHECK_TIMEOUT_SEC) 必须小于 nginx 的 proxy_read_timeout (300)
CHECK_QUEUE_WAIT_SEC = 45
XLSX_MIMETYPE = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'

# 读写 projects.json 与替换内存中的 PROJECTS 必须一起完成，避免并发时内存留下旧版本
_projects_lock = threading.Lock()

# 加载项目配置
projects_config_path = os.path.join(DATA_FOLDER, 'projects.json')
with open(projects_config_path, 'r', encoding='utf-8') as f:
    PROJECTS = json.load(f)['projects']

# 加载通用错误词典
err_dict_path = os.path.join(DATA_FOLDER, 'errDict.json')
with open(err_dict_path, 'r', encoding='utf-8') as f:
    ERR_DICT_FULL = json.load(f)

# 算出各項目密鑰所用的主密鑰（第一次啟動時自動生成，保存在 data 目錄）
DICT_SHARE_SECRET = dict_share.load_or_create_secret(DATA_FOLDER, app.logger)


# 文件名里不允许出现的字符：路径分隔符、Windows 保留字符、控制字符
UNSAFE_FILENAME_CHARS = re.compile(r'[\\/:*?"<>|\x00-\x1f\x7f]')


def display_filename(filename, max_len=120):
    """保留中文等原始字符，只去掉路径和不安全字符；用于日志和下载文件名（服务器上实际文件名固定）"""
    name = filename.replace('\\', '/').rsplit('/', 1)[-1]
    name = UNSAFE_FILENAME_CHARS.sub('_', name).strip(' .')
    return name[:max_len] or 'file.xlsx'


def allowed_file(filename):
    """检查文件扩展名"""
    return '.' in filename and filename.rsplit('.', 1)[1].lower() in ALLOWED_EXTENSIONS


def filter_err_dict_by_tags(err_dict, project_tags):
    """根据项目标签过滤错误词典"""
    filtered = {
        'version': err_dict.get('version', ''),
        'err': {},
        'warn': err_dict.get('warn', {}),  # 全局生效
        'repeat': err_dict.get('repeat', []),  # 全局生效
        'transhint': err_dict.get('transhint', {})  # 全局生效
    }
    
    # 只保留匹配项目标签的错误词
    # 如果 tags 为空，则对所有项目生效
    for word, data in err_dict.get('err', {}).items():
        word_tags = data.get('tags', [])
        if not word_tags or any(tag in project_tags for tag in word_tags):
            filtered['err'][word] = data.get('fix',"")
    
    return filtered


def get_visible_projects(projects):
    """項目列表與統計可見的專案：priority 為 -1 的專案隱藏。"""
    return {
        project_id: project
        for project_id, project in projects.items()
        if normalize_priority(project) != HIDDEN_PRIORITY
    }


def live_project(project_id):
    """
    對外可用的項目：存在、而且沒有被隱藏。被隱藏的項目對外就當作不存在——
    本機翻譯工具的接口、檢查網站的接口都認不到它，返回的結果和「沒有這個項目」完全一樣。
    只有需要管理員密碼的管理頁（/api/projects）還看得到它，才能取消隱藏
    """
    project = PROJECTS.get(project_id) if isinstance(project_id, str) else None
    if project is None or normalize_priority(project) == HIDDEN_PRIORITY:
        return None
    return project


def get_hidden_projects(projects):
    """被隱藏的專案，供管理頁「查看隱藏項」使用。"""
    return {
        project_id: project
        for project_id, project in projects.items()
        if normalize_priority(project) == HIDDEN_PRIORITY
    }


def load_project_dicts(project_id, project=None):
    """
    加载项目词典
    
    Returns:
        (err_dict, term_dict) 元组
    """
    # 調用方已經用 live_project 取到項目時直接傳進來：不再讀一次全局的項目表。
    # 否則「檢查通過」和「取用」之間項目正好被隱藏的話，這個請求還會把它的配置返回出去
    if project is None:
        if project_id not in PROJECTS:
            raise ValueError(f"无效的项目ID: {project_id}")
        project = PROJECTS[project_id]
    project_tags = project.get('tags', [])
    
    # 过滤错误词典
    err_dict = filter_err_dict_by_tags(ERR_DICT_FULL, project_tags)
    
    # 加载项目术语词典
    term_dict_file = project.get('termDict', f'termDict_{project_id}.json')
    term_dict_path = os.path.join(DATA_FOLDER, term_dict_file)
    
    with open(term_dict_path, 'r', encoding='utf-8') as f:
        term_dict = json.load(f)
    
    return err_dict, term_dict


@app.route('/api/health', methods=['GET'])
def health_check():
    """健康检查"""
    # 只说明服务在运行，不返回项目列表（隐藏项目的 ID 不应外露）
    return jsonify({
        'status': 'ok',
        'timestamp': datetime.now().isoformat(),
    })


@app.route('/api/client-config', methods=['GET'])
def client_config():
    """前端读取公开部署信息（不含密钥）。项目列表「打开项目」链接依赖 publicAppBaseUrl。"""
    base = config.get_public_app_base_url()
    return jsonify({
        'publicAppBaseUrl': base or None,
        'publicOrigin': config.PUBLIC_ORIGIN or None,
        'maxFileSizeMb': config.MAX_FILE_SIZE_MB,
        'maxRowsPerSheet': config.MAX_ROWS_PER_SHEET,
    })


# 词典版本缓存：{文件路径: (修改时间, 版本)}，文件没变就不重复解析
_term_version_cache = {}


def read_term_dict_version(project_id, project):
    """读取项目术语词典的版本（更新时间）；读取失败时返回空字符串"""
    term_dict_file = project.get('termDict', f'termDict_{project_id}.json')
    path = os.path.join(DATA_FOLDER, term_dict_file)
    try:
        mtime = os.path.getmtime(path)
        cached = _term_version_cache.get(path)
        if cached and cached[0] == mtime:
            return cached[1]
        with open(path, 'r', encoding='utf-8') as f:
            version = json.load(f).get('version', '')
        _term_version_cache[path] = (mtime, version)
        return version
    except (OSError, json.JSONDecodeError) as e:
        app.logger.warning(f"读取词典版本失败 {term_dict_file}: {e}")
        return ''


def project_thumbnail(project):
    """项目缩略图信息；没有背景图或生成失败时返回 None，前端退回使用原图"""
    bg_image = project.get('bgImage')
    if not bg_image:
        return None
    try:
        return ensure_thumbnail(IMG_FOLDER, bg_image)
    except Exception as e:  # 损坏的图片会抛出多种异常，不能因此打不开整个列表
        app.logger.warning(f"生成缩略图失败 {bg_image}: {e}")
        return None


def project_list_payload():
    """管理页的项目列表数据：可见项目、隐藏项目，附带各项目词库更新时间和缩略图"""
    def with_details(projects):
        return {
            project_id: {
                **project,
                'termDictVersion': read_term_dict_version(project_id, project),
                'thumbnail': project_thumbnail(project),
                # 本機翻譯工具讀取這個項目時要用的密鑰，只出現在需要密碼的管理接口裡
                'toolKey': dict_share.project_key(DICT_SHARE_SECRET, project_id),
                # 組員在本機工具裡登記、還留在這裡的自定義術語條數
                'myTermCount': my_terms.count(DATA_FOLDER, project_id),
            }
            for project_id, project in projects.items()
        }
    return {
        'projects': with_details(get_visible_projects(PROJECTS)),
        'hiddenProjects': with_details(get_hidden_projects(PROJECTS)),
        'errDictVersion': ERR_DICT_FULL.get('version', ''),
        # 本機翻譯工具的版本：待發佈的、已發佈的、最低可用版本（管理頁上確認發佈）
        'toolRelease': tool_release.admin_info(DATA_FOLDER),
        # 域名站點上譯稿台的地址：管理頁頂欄的跳轉鏈接，沒配域名站點時沒有
        'toolUrl': config.get_tool_url() or None,
    }


def shared_dict_response(payload, status=200):
    """詞庫的只讀響應：允許本機工具（file:// 頁面）跨域讀取，每次都要來問（no-cache），保持詞條原有的順序"""
    resp = app.response_class(
        json.dumps(payload, ensure_ascii=False, sort_keys=False),
        status=status,
        mimetype='application/json',
    )
    resp.headers['Access-Control-Allow-Origin'] = '*'
    resp.headers['Cache-Control'] = 'no-cache'
    if status != 200:
        return resp
    # 沒變就不重發：帶上內容指紋，工具下次拿著指紋來問，內容沒變只回 304，不再傳一遍（服務器帶寬小，詞庫又不常變）
    resp.add_etag()
    return resp.make_conditional(request)


@app.route('/api/tool/project/<project_id>/<key>/errdict', methods=['GET'])
def tool_err_dict(project_id, key):
    """錯詞庫：供本機翻譯工具定期獲取。全組共用一份，但不對外公開，要帶一個項目和它的密鑰才給"""
    # 項目不存在和密鑰不對返回同樣的結果，不讓人藉此試出有哪些項目
    if not dict_share.key_matches(DICT_SHARE_SECRET, project_id, key) or live_project(project_id) is None:
        return shared_dict_response({'error': 'not found'}, 404)
    return shared_dict_response(ERR_DICT_FULL)


@app.route('/api/tool/project/<project_id>/<key>/release', methods=['GET'])
def tool_release_info(project_id, key):
    """本機翻譯工具問：目前發佈的最新版本號、最低可用版本。只有管理頁上確認發佈過的才會出現在這裡"""
    if not dict_share.key_matches(DICT_SHARE_SECRET, project_id, key) or live_project(project_id) is None:
        return shared_dict_response({'error': 'not found'}, 404)
    return shared_dict_response(tool_release.public_info(DATA_FOLDER))


@app.route('/api/tool/project/<project_id>/<key>/changelog', methods=['GET'])
def tool_release_changelog(project_id, key):
    """本機翻譯工具的更新紀錄（每個版本改了什麼）：不打包在工具裡，打開「更新紀錄」時來取。只給已發佈的版本及更早的"""
    if not dict_share.key_matches(DICT_SHARE_SECRET, project_id, key) or live_project(project_id) is None:
        return shared_dict_response({'error': 'not found'}, 404)
    return shared_dict_response(tool_release.public_changelog(DATA_FOLDER))


@app.route('/api/tool/project/<project_id>/<key>/download', methods=['GET'])
def tool_release_download(project_id, key):
    """下載已發佈的那一版工具（一個 HTML 文件）。和取詞庫一樣要項目和密鑰，組外的人拿不到"""
    if not dict_share.key_matches(DICT_SHARE_SECRET, project_id, key) or live_project(project_id) is None:
        return shared_dict_response({'error': 'not found'}, 404)
    path = tool_release.published_path(DATA_FOLDER)
    if path is None:
        return shared_dict_response({'error': 'not published'}, 404)
    # 當作附件給，不讓瀏覽器在這個網站的地址下直接打開運行；工具是用 fetch 取回後自己存成文件的。
    # 用 send_file 邊讀邊發，不把整個文件讀進內存
    try:
        resp = send_file(path, mimetype='application/octet-stream', as_attachment=True, download_name='babacat.html', conditional=False, max_age=0)
    except OSError as e:
        app.logger.error(f"讀取已發佈的工具失敗: {e}")
        return shared_dict_response({'error': 'unavailable'}, 500)
    resp.headers['X-Content-Type-Options'] = 'nosniff'
    resp.headers['Access-Control-Allow-Origin'] = '*'
    resp.headers['Cache-Control'] = 'no-store'
    return resp


def load_term_dict(project_id, project):
    """讀一個項目的統一術語表；還沒有文件時返回空表。讀不了或內容壞了會拋錯"""
    term_dict_file = project.get('termDict', f'termDict_{project_id}.json')
    try:
        with open(os.path.join(DATA_FOLDER, term_dict_file), 'r', encoding='utf-8') as f:
            return json.load(f)
    except FileNotFoundError:
        return {'version': '', 'word': []}


@app.route('/api/tool/project/<project_id>/<key>/myterms', methods=['POST'])
def tool_submit_my_terms(project_id, key):
    """
    本機翻譯工具提交組員自己登記的術語（新增、改譯名、刪除）。
    用和讀取術語一樣的「項目 + 密鑰」；只收集，不改統一術語表。
    工具用 text/plain 送 JSON，這樣瀏覽器不必先發預檢請求。
    """
    if not dict_share.key_matches(DICT_SHARE_SECRET, project_id, key) or live_project(project_id) is None:
        return shared_dict_response({'error': 'not found'}, 404)
    # 讀進內存之前就限制大小（沒有 Content-Length 的分塊請求也擋得住）
    request.max_content_length = my_terms.MAX_BODY_BYTES
    try:
        body_text = request.get_data(as_text=True)
    except RequestEntityTooLarge:
        return shared_dict_response({'error': 'too large'}, 413)
    try:
        ids = my_terms.submit(DATA_FOLDER, project_id, body_text)
    except my_terms.Rejected as e:
        return shared_dict_response({'error': str(e)}, e.status)
    except (OSError, ValueError) as e:
        app.logger.error(f"保存自定義術語失敗 {project_id}: {e}")
        return shared_dict_response({'error': 'unavailable'}, 500)
    return shared_dict_response({'ids': ids})


@app.route('/api/tool/project/<project_id>/<key>', methods=['GET'])
def tool_project(project_id, key):
    """本機翻譯工具讀取一個項目：標籤和術語。項目和密鑰寫在派發表格的 info 頁簽裡"""
    project = live_project(project_id)
    # 項目不存在（或被隱藏）和密鑰不對返回同樣的結果，不讓人藉此試出有哪些項目
    if not dict_share.key_matches(DICT_SHARE_SECRET, project_id, key) or project is None:
        return shared_dict_response({'error': 'not found'}, 404)
    try:
        term_dict = load_term_dict(project_id, project)
    except (OSError, json.JSONDecodeError) as e:
        app.logger.error(f"讀取術語詞典失敗 {project_id}: {e}")
        return shared_dict_response({'error': 'term dict unavailable'}, 500)
    tags = project.get('tags')
    return shared_dict_response({
        'id': project_id,
        'name': project.get('name', project_id),
        'tags': tags if isinstance(tags, list) else [],
        'terms': term_dict,
        # 檢查頁的地址：工具頂欄上「打開本項目的稿檢」用，沒配 PUBLIC_ORIGIN 就沒有
        'checkUrl': config.get_public_app_base_url() or None,
    })


@app.route('/api/projects', methods=['GET'])
def get_projects():
    """
    获取项目列表（管理页使用）。
    帶 ?myterms=<項目ID> 時改為返回這個項目收到的自定義術語（加 &format=csv 是導出）。
    和列表共用同一路径，理由同下面的 PATCH：只有這個精確路径受 nginx 的管理員密碼保護
    """
    project_id = request.args.get('myterms')
    if project_id is None:
        return jsonify(project_list_payload())
    project = PROJECTS.get(project_id)
    if project is None:
        return jsonify({'error': '項目不存在'}), 404
    try:
        rows = my_terms.listing(DATA_FOLDER, project_id, load_term_dict(project_id, project))
    except (my_terms.Rejected, OSError, ValueError) as e:
        app.logger.error(f"讀取自定義術語失敗 {project_id}: {e}")
        return jsonify({'error': '讀取失敗，請檢查伺服器日誌'}), 500
    if request.args.get('format') == 'csv':
        resp = app.response_class(my_terms.to_csv(rows), mimetype='text/csv; charset=utf-8')
        resp.headers['Content-Disposition'] = f'attachment; filename="myterms_{project_id}.csv"'
        resp.headers['Cache-Control'] = 'no-store'
        return resp
    return jsonify({'project': project_id, 'name': project.get('name', project_id), 'items': rows})


# 与 GET 共用同一路径：nginx 只对 /api/projects 精确路径要求管理员密码，
# 换成新路径会落到公开的 /api/ 规则里，变成不需要密码
@app.route('/api/projects', methods=['PATCH'])
def update_project_hidden():
    """隐藏或取消隐藏项目，写入 projects.json 并立即生效；返回更新后的列表"""
    global PROJECTS
    body = request.get_json(silent=True)
    if not isinstance(body, dict):
        return jsonify({'error': '請求格式錯誤'}), 400
    if 'myterms' in body:
        return delete_my_terms(body)
    if 'toolRelease' in body:
        return update_tool_release(body)
    project_id, hidden = body.get('id'), body.get('hidden')
    if not isinstance(project_id, str) or not isinstance(hidden, bool):
        return jsonify({'error': '請求參數錯誤'}), 400

    try:
        with _projects_lock:
            PROJECTS = set_project_hidden(projects_config_path, project_id, hidden)
    except KeyError:
        return jsonify({'error': '項目不存在，請重新加載配置'}), 404
    except (OSError, ValueError) as e:
        app.logger.error(f"修改 projects.json 失败: {e}")
        return jsonify({'error': '寫入 projects.json 失敗，請檢查伺服器日誌'}), 500

    app.logger.info(f"project {project_id!r} hidden={hidden}")
    return jsonify(project_list_payload())


def update_tool_release(body):
    """
    管理頁操作本機翻譯工具的版本：{ toolRelease: 'publish', version: '1.2' } 確認發佈待發佈的那一版；
    { toolRelease: 'min', version: '1.1' 或 '' } 設或取消最低可用版本。返回更新後的列表
    """
    action, version, sha = body.get('toolRelease'), body.get('version'), body.get('sha', '')
    if action not in ('publish', 'min') or not isinstance(version, str) or len(version) > 16 or not isinstance(sha, str) or len(sha) > 64:
        return jsonify({'error': '請求參數錯誤'}), 400
    try:
        if action == 'publish':
            info = tool_release.publish(DATA_FOLDER, version, sha)
            app.logger.info(f"tool release published {info['version']} sha={info['sha'][:12]}")
        else:
            tool_release.set_min(DATA_FOLDER, version)
            app.logger.info(f"tool release min={version!r}")
    except tool_release.Rejected as e:
        return jsonify({'error': str(e)}), 400
    except OSError as e:
        app.logger.error(f"工具版本操作失敗 {action}: {e}")
        return jsonify({'error': '寫入失敗，請檢查伺服器日誌'}), 500
    return jsonify(project_list_payload())


def delete_my_terms(body):
    """管理頁批量刪除自定義術語：{ myterms: 項目ID, delete: [uid, …] }；返回刪除後的列表"""
    project_id, keys = body.get('myterms'), body.get('delete')
    project = PROJECTS.get(project_id) if isinstance(project_id, str) else None
    if project is None:
        return jsonify({'error': '項目不存在'}), 404
    if not isinstance(keys, list) or not keys or len(keys) > my_terms.MAX_ITEMS_PER_PROJECT:
        return jsonify({'error': '請求參數錯誤'}), 400
    try:
        removed = my_terms.delete(DATA_FOLDER, project_id, keys)
    except (my_terms.Rejected, OSError, ValueError) as e:
        app.logger.error(f"刪除自定義術語失敗 {project_id}: {e}")
        return jsonify({'error': '寫入失敗，請檢查伺服器日誌'}), 500
    app.logger.info(f"myterms {project_id!r} removed={removed}")
    # 刪除已經完成；接下來重新讀列表出錯的話，要如實說「已刪除、但列表沒讀到」，不能說成刪除失敗
    try:
        rows = my_terms.listing(DATA_FOLDER, project_id, load_term_dict(project_id, project))
    except (my_terms.Rejected, OSError, ValueError) as e:
        app.logger.error(f"刪除後讀取自定義術語失敗 {project_id}: {e}")
        return jsonify({'error': f'已刪除 {removed} 條，但重新讀取列表失敗，請關閉後再打開'}), 500
    return jsonify({'project': project_id, 'name': project.get('name', project_id), 'items': rows, 'removed': removed})


@app.route('/api/project/<project_id>', methods=['GET'])
def get_project_info(project_id):
    """获取项目信息"""
    project = live_project(project_id)
    if project is None:
        return jsonify({'error': '無效的項目ID'}), 404
    
    try:
        # 加载项目词典（包含版本号）
        err_dict, term_dict = load_project_dicts(project_id, project)
        
        return jsonify({
            'project': project,
            'errDictVersion': err_dict.get('version', ''),
            'termDictVersion': term_dict.get('version', '')
        })
    except Exception as e:
        return jsonify({'error': str(e)}), 500


@app.route('/api/reload-config', methods=['POST'])
def reload_config():
    """重新加载配置文件"""
    try:
        # 重新加载项目配置
        global PROJECTS
        with _projects_lock, open(projects_config_path, 'r', encoding='utf-8') as f:
            PROJECTS = json.load(f)['projects']
        
        # 重新加载错误词典
        global ERR_DICT_FULL
        with open(err_dict_path, 'r', encoding='utf-8') as f:
            ERR_DICT_FULL = json.load(f)
        
        config.reload_deploy_env()
        
        visible_projects = get_visible_projects(PROJECTS)
        app.logger.info(
            f"reload {len(PROJECTS)} configs ({len(visible_projects)} visible)"
        )
        
        return jsonify({
            'success': True,
            'message': '配置文件重新加載成功',
            'projects_count': len(visible_projects),
            'timestamp': datetime.now().isoformat()
        })
    except Exception as e:
        app.logger.error(f"配置文件重新加载失败: {str(e)}")
        return jsonify({
            'success': False,
            'error': f'重新加載失敗：{str(e)}'
        }), 500


class CheckError(Exception):
    """检查失败，message 直接展示给用户"""

    def __init__(self, message, status=500):
        super().__init__(message)
        self.status = status


def worker_env():
    """
    检查子进程的环境变量。
    去掉 OPENPYXL_LXML：子进程导入 openpyxl 时若读到它为 False，保存标红的富文本会报错。
    """
    env = dict(os.environ)
    env.pop('OPENPYXL_LXML', None)
    return env


def run_check_job(job_path):
    """
    在子进程中执行检查。

    Raises:
        CheckError: 检查失败、超时或子进程异常退出
    """
    try:
        result = subprocess.run(
            [sys.executable, CHECK_WORKER, job_path],
            cwd=os.path.dirname(CHECK_WORKER),
            capture_output=True,
            text=True,
            timeout=config.CHECK_TIMEOUT_SEC,
            env=worker_env(),
        )
    except subprocess.TimeoutExpired:
        raise CheckError(f'處理超時（超過 {config.CHECK_TIMEOUT_SEC} 秒），請拆分文件後重試')

    if result.returncode == 0:
        return

    if result.returncode < 0:
        # 被信号终止，通常是内存不足被系统杀掉
        app.logger.error(f"check worker killed by signal {-result.returncode}")
        raise CheckError('伺服器記憶體不足，處理中斷。請稍後重試，或拆分文件後再上傳')

    app.logger.error(f"check worker failed: {result.stderr[-2000:]}{result.stdout[-2000:]}")
    lines = result.stdout.strip().splitlines()
    try:
        info = json.loads(lines[-1]) if lines else {}
    except json.JSONDecodeError:
        info = {}
    # 行数超限、开着筛选属于用户可自行修正的问题
    status = 400 if info.get('kind') in ('row_limit', 'filter') else 500
    raise CheckError(info.get('error') or '處理失敗', status)


def validate_check_config(check_config):
    """校验并规范化列号，返回错误信息；无误时返回 None"""
    required_cols = ['inputCol', 'outputCol1']
    if check_config.get('mode') == 'common':
        required_cols.append('outputCol2')

    for col_name in required_cols:
        col = str(check_config.get(col_name, '')).upper()
        if len(col) != 1 or not 'A' <= col <= 'Z':
            return f'無效的列號: {col_name}'
        check_config[col_name] = col
    return None


@app.route('/api/check', methods=['POST'])
def check_excel():
    """
    检查 Excel 文件

    Form Data:
        file: Excel 文件
        config: JSON 配置字符串，包含：
            - project: 项目ID
            - mode: 'common' 或 'spec'
            - inputCol: 输入列 (A-Z)
            - outputCol1: 输出列1 (A-Z)
            - outputCol2: 输出列2 (A-Z, 仅 common 模式)
            - checkAllSheets: 是否检查所有工作表
            - includeTransHint: 是否包含易塞翻词（仅 spec 模式）

    Returns:
        处理后的 Excel 文件
    """
    # 1. 验证文件
    file = request.files.get('file')
    if file is None:
        return jsonify({'error': '沒有文件'}), 400
    if file.filename == '':
        return jsonify({'error': '文件名為空'}), 400
    if not allowed_file(file.filename):
        return jsonify({'error': '僅支持.xlsx文件'}), 400

    # 2. 验证文件大小
    file.seek(0, os.SEEK_END)
    file_size = file.tell()
    file.seek(0)
    if file_size > MAX_FILE_SIZE:
        return jsonify({
            'error': config.get_file_size_error_msg(file_size / 1024 / 1024)
        }), 400

    # 3. 解析并验证配置
    try:
        check_config = json.loads(request.form.get('config', '{}'))
    except json.JSONDecodeError:
        return jsonify({'error': '配置格式錯誤'}), 400
    if not isinstance(check_config, dict):
        return jsonify({'error': '配置格式錯誤'}), 400

    project_id = check_config.get('project')
    if live_project(project_id) is None:
        return jsonify({'error': '無效的項目ID'}), 400

    col_error = validate_check_config(check_config)
    if col_error:
        return jsonify({'error': col_error}), 400

    original_name = display_filename(file.filename)
    base_name = original_name.rsplit('.', 1)[0] or 'file'
    download_name = f"checked_{base_name}.xlsx"

    try:
        err_dict, term_dict = load_project_dicts(project_id)

        # 4. 临时目录在 with 结束时连同上传文件、结果文件一起删除
        # （上传目录在 /tmp 下，可能被系统定期清理，每次都确保它存在）
        os.makedirs(UPLOAD_FOLDER, exist_ok=True)
        with tempfile.TemporaryDirectory(dir=UPLOAD_FOLDER) as work_dir:
            input_path = os.path.join(work_dir, 'input.xlsx')
            output_path = os.path.join(work_dir, 'output.xlsx')
            job_path = os.path.join(work_dir, 'job.json')
            file.save(input_path)

            with open(job_path, 'w', encoding='utf-8') as f:
                json.dump({
                    'input': input_path,
                    'output': output_path,
                    'err_dict': err_dict,
                    'term_dict': term_dict,
                    'config': check_config,
                    'max_rows': config.MAX_ROWS_PER_SHEET,
                }, f, ensure_ascii=False)

            app.logger.info(
                f"check start project={project_id} mode={check_config.get('mode')} "
                f"file={original_name} size={file_size // 1024}KB"
            )
            if not _check_lock.acquire(timeout=CHECK_QUEUE_WAIT_SEC):
                raise CheckError('目前檢查的人較多，請稍後再試', 503)
            try:
                run_check_job(job_path)
            finally:
                _check_lock.release()

            with open(output_path, 'rb') as f:
                result_bytes = f.read()

        app.logger.info(f"check done file={original_name}")
        return send_file(
            io.BytesIO(result_bytes),
            as_attachment=True,
            download_name=download_name,
            mimetype=XLSX_MIMETYPE,
        )

    except CheckError as e:
        app.logger.warning(f"check failed file={original_name}: {e}")
        return jsonify({'error': f'處理失敗：{e}'}), e.status
    except Exception as e:
        app.logger.error(f"处理失败: {e}", exc_info=True)
        return jsonify({'error': f'處理失敗：{str(e)}'}), 500


@app.errorhandler(413)
def request_entity_too_large(error):
    """文件过大错误处理"""
    return jsonify({'error': config.get_upload_size_limit_msg()}), 413


@app.errorhandler(500)
def internal_server_error(error):
    """服务器错误处理"""
    app.logger.error(f"服务器错误: {error}", exc_info=True)
    return jsonify({'error': '伺服器內部錯誤'}), 500


if __name__ == '__main__':
    app.run(
        host=config.FLASK_HOST,
        port=config.FLASK_PORT,
        debug=config.DEBUG_MODE,
        threaded=config.THREADED
    )


