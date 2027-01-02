"""
Web_py 统一配置文件
修改此文件后需要重启后端服务
部署地址等请使用 deploy.env（从 deploy.env.template 复制，勿将 deploy.env 提交到 git）
"""

import os
import re
import shlex
from pathlib import Path

_ROOT = Path(__file__).resolve().parent
_DEPLOY_ENV_PATH = _ROOT / "deploy.env"


def _parse_deploy_env_file(path: Path) -> dict:
    data = {}
    if not path.is_file():
        return data
    for line in path.read_text(encoding="utf-8").splitlines():
        line = line.strip()
        if not line or line.startswith("#"):
            continue
        if line.startswith("export "):
            line = line[7:].strip()
        if "=" not in line:
            continue
        k, _, v = line.partition("=")
        k, v = k.strip(), v.strip()
        try:
            # 和 shell 读这个文件的结果一致：去掉引号和行尾的 # 注释
            v = "".join(shlex.split(v, comments=True)[:1])
        except ValueError:
            continue
        data[k] = os.path.expandvars(v)
    return data


def _load_deploy_env():
    global PUBLIC_ORIGIN, NGINX_SERVER_NAME, CHECK_PATH, _deploy_data
    _deploy_data = _parse_deploy_env_file(_DEPLOY_ENV_PATH)
    # 环境变量优先生效，便于容器/CI 覆盖
    PUBLIC_ORIGIN = os.environ.get(
        "TRANSTOOL_PUBLIC_ORIGIN", _deploy_data.get("PUBLIC_ORIGIN", "")
    ).strip().rstrip("/")
    NGINX_SERVER_NAME = os.environ.get(
        "TRANSTOOL_NGINX_SERVER_NAME", _deploy_data.get("NGINX_SERVER_NAME", "localhost")
    ).strip()
    # 检查页、管理页在网址里的那一段路径（nginx 配置也按它生成）
    path = _deploy_data.get("CHECK_PATH", "").strip() or "transtool-py"
    CHECK_PATH = path if re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9_-]*", path) else "transtool-py"


def _backend_port() -> int:
    """后端在本机监听的端口：deploy.env 里的 BACKEND_PORT，没填或不是合法端口就用 5000"""
    raw = _deploy_data.get("BACKEND_PORT", "").strip()
    return int(raw) if re.fullmatch(r"[0-9]{4,5}", raw) and 1024 <= int(raw) <= 65535 else 5000


_deploy_data = {}
PUBLIC_ORIGIN = ""
NGINX_SERVER_NAME = "localhost"
CHECK_PATH = "transtool-py"
_load_deploy_env()


def reload_deploy_env():
    """热更新 deploy.env（供 /api/reload-config 调用）"""
    _load_deploy_env()


def get_public_app_base_url() -> str:
    """项目列表页「打开项目」使用的基础 URL（到 index.html，无查询串）。"""
    if PUBLIC_ORIGIN:
        return f"{PUBLIC_ORIGIN}/{CHECK_PATH}/index.html"
    return ""


def get_tool_url() -> str:
    """域名站点上译稿台的地址，管理页上的跳转链接用；deploy.env 里没配域名站点就是空"""
    name, port = (_deploy_data.get(k, "").strip() for k in ("LINK_SERVER_NAME", "LINK_PORT"))
    path = _deploy_data.get("LOAF_PATH", "").strip() or "loaf"
    return f"https://{name}:{port}/{path}/" if name and port else ""


# ==================== 文件上传配置 ====================

# 文件大小限制（单位：MB）
MAX_FILE_SIZE_MB = 10

# 计算字节数（程序内部使用）
MAX_FILE_SIZE = MAX_FILE_SIZE_MB * 1024 * 1024

# 允许的文件扩展名
ALLOWED_EXTENSIONS = {'xlsx'}

# 每个工作表允许的最大行数（前端选文件时、后端处理时都按此检查）
MAX_ROWS_PER_SHEET = 70000

# 单次检查子进程的最长运行时间（秒）；加上排队等待（app.py 的 CHECK_QUEUE_WAIT_SEC）需小于 nginx 的 proxy_read_timeout (300)
CHECK_TIMEOUT_SEC = 240

# ==================== 目录配置 ====================

# 临时文件上传目录
UPLOAD_FOLDER = '/tmp/transtool_uploads'

# 数据文件目录（相对于 backend 目录的父目录）
DATA_FOLDER_NAME = 'data'

# ==================== 服务器配置 ====================

# Flask 监听地址和端口
FLASK_HOST = '0.0.0.0'
FLASK_PORT = _backend_port()

# 是否启用调试模式（生产环境设为 False）
DEBUG_MODE = False

# 是否启用多线程
THREADED = True

# 注意：修改 MAX_FILE_SIZE_MB 后，也要同步修改 nginx 模板里的 client_max_body_size

# ==================== 错误提示文本 ====================

def get_file_size_error_msg(actual_size_mb):
    """生成文件过大错误提示"""
    return f'文件過大（{actual_size_mb:.1f}MB），建議小於 {MAX_FILE_SIZE_MB}MB'

def get_upload_size_limit_msg():
    """获取上传限制提示"""
    return f'文件過大，建議小於 {MAX_FILE_SIZE_MB}MB'


