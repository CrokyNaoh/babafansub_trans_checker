#!/bin/bash
# 根据 deploy.env 与模板生成本地的 nginx 配置（不提交到 git）：
#   nginx.conf.template       → nginx.conf        检查页、管理页（80 端口）
#   nginx.link.conf.template  → nginx.link.conf   译稿台链接版（deploy.env 里填了 LINK_SERVER_NAME 和 LINK_PORT 才生成）
set -euo pipefail
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$SCRIPT_DIR"
ENV_FILE="$SCRIPT_DIR/deploy.env"

if [ ! -f "$ENV_FILE" ]; then
  echo "错误: 未找到 $ENV_FILE"
  echo "请执行: cp deploy.env.template deploy.env 并填写 FRONTEND_ROOT、NGINX_SERVER_NAME 等"
  exit 1
fi

python3 - "$ENV_FILE" "$SCRIPT_DIR" <<'PY'
import re
import sys
from pathlib import Path

def load_deploy_env(path: Path) -> dict:
    data = {}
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
        if len(v) >= 2 and v[0] in '"\'' and v[0] == v[-1]:
            v = v[1:-1]
        data[k] = v
    return data

def fail(message: str):
    sys.stderr.write(f"错误: {message}\n")
    sys.exit(1)

def render(template: Path, out: Path, values: dict):
    text = template.read_text(encoding="utf-8")
    for key, value in values.items():
        text = text.replace(f"__{key}__", value)
    left = sorted(set(re.findall(r"__[A-Z_]+__", text)))
    if left:
        fail(f"{template.name} 里还有没填的占位值：{'、'.join(left)}")
    out.write_text(text, encoding="utf-8")
    print(f"已生成: {out}")

env_path, here = Path(sys.argv[1]), Path(sys.argv[2])
data = load_deploy_env(env_path)

name = data.get("NGINX_SERVER_NAME", "")
root = data.get("FRONTEND_ROOT", "")
if not name or not root:
    fail("deploy.env 中需设置 NGINX_SERVER_NAME 与 FRONTEND_ROOT")
out = here / "nginx.conf"
render(here / "nginx.conf.template", out, {"NGINX_SERVER_NAME": name, "FRONTEND_ROOT": root})
print("可执行: sudo cp", out, "/etc/nginx/sites-available/transtool-py && sudo nginx -t && sudo systemctl reload nginx")

# 译稿台链接版：两项都填了才生成
link_name, link_port = data.get("LINK_SERVER_NAME", ""), data.get("LINK_PORT", "")
if not link_name and not link_port:
    sys.exit(0)
if not link_name or not link_port:
    fail("LINK_SERVER_NAME 和 LINK_PORT 要么都填，要么都不填")
if not re.fullmatch(r"[A-Za-z0-9.-]{1,253}", link_name):
    fail(f"LINK_SERVER_NAME 只能是一个域名：{link_name}")
if not re.fullmatch(r"[0-9]{4,5}", link_port) or not 1024 <= int(link_port) <= 65535 or link_port == "5000":
    fail(f"LINK_PORT 要是 1024 到 65535 之间的数字，且不能是后端自己用的 5000：{link_port}")
cert_dir = data.get("LINK_CERT_DIR", "") or f"/etc/letsencrypt/live/{link_name}"
if not re.fullmatch(r"/[A-Za-z0-9._/-]+", cert_dir):
    fail(f"LINK_CERT_DIR 要是一个绝对路径：{cert_dir}")
release_dir = str(here / "data" / "tool_release")
if not re.fullmatch(r"/[A-Za-z0-9._/-]+", release_dir):
    fail(f"项目所在的路径里有空格或特殊字符，写进 nginx 配置会出错：{release_dir}")
out = here / "nginx.link.conf"
render(here / "nginx.link.conf.template", out, {
    "LINK_SERVER_NAME": link_name,
    "LINK_PORT": link_port,
    "LINK_CERT_DIR": cert_dir.rstrip("/"),
    "RELEASE_DIR": release_dir,
})
print("可执行: sudo cp", out, "/etc/nginx/sites-available/babacat-link && sudo ln -sf /etc/nginx/sites-available/babacat-link /etc/nginx/sites-enabled/ && sudo nginx -t && sudo systemctl reload nginx")
PY
