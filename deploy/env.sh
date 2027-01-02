#!/bin/bash
# 由各个脚本 source：读取 deploy.env，给没填的项补上默认值，并检查取值。
# 同一台机器上要跑两份（比如旧的一份留着、新的一份另起）时，两份的 SERVICE_NAME 和 BACKEND_PORT 必须不同。
_ENV_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
# 只认 deploy.env 里写的，不认终端里碰巧有的同名变量
unset SERVICE_NAME BACKEND_PORT CHECK_PATH LOAF_PATH NGINX_SERVER_NAME FRONTEND_ROOT LINK_SERVER_NAME LINK_PORT LINK_CERT_DIR
if [ -f "$_ENV_ROOT/deploy.env" ]; then
  set -a
  # shellcheck disable=SC1091
  if ! source "$_ENV_ROOT/deploy.env"; then
    echo "错误: deploy.env 读取失败，请检查写法（比如引号有没有成对）" >&2
    exit 1
  fi
  set +a
fi
export SERVICE_NAME="${SERVICE_NAME:-transtool-py}"   # systemd 用户服务的名字
export BACKEND_PORT="${BACKEND_PORT:-5000}"           # 后端在本机监听的端口（只给 nginx 转发用，不对外）
export CHECK_PATH="${CHECK_PATH:-transtool-py}"       # 检查页、管理页在网址里的那一段路径

if ! [[ "$SERVICE_NAME" =~ ^[A-Za-z0-9][A-Za-z0-9_.-]*$ ]]; then
  echo "错误: deploy.env 里的 SERVICE_NAME 只能用字母、数字、横线、下划线和点：$SERVICE_NAME" >&2
  exit 1
fi
if ! [[ "$BACKEND_PORT" =~ ^[0-9]{4,5}$ ]] || [ "$BACKEND_PORT" -lt 1024 ] || [ "$BACKEND_PORT" -gt 65535 ]; then
  echo "错误: deploy.env 里的 BACKEND_PORT 要是 1024 到 65535 之间的数字：$BACKEND_PORT" >&2
  exit 1
fi
if ! [[ "$CHECK_PATH" =~ ^[A-Za-z0-9][A-Za-z0-9_-]*$ ]] || [ "$CHECK_PATH" = "api" ]; then
  echo "错误: deploy.env 里的 CHECK_PATH 只能用字母、数字、横线和下划线，且不能是 api：$CHECK_PATH" >&2
  exit 1
fi

# 这个服务名已经装给别的文件夹用了就停下：不然在这里启动、停止、改管理页密码，都会落到那一份头上
SERVICE_UNIT_DIR="${SERVICE_UNIT_DIR:-$(getent passwd "${SUDO_USER:-$(id -un)}" | cut -d: -f6)/.config/systemd/user}"
if [ -f "$SERVICE_UNIT_DIR/$SERVICE_NAME.service" ] && ! grep -qxF "WorkingDirectory=$_ENV_ROOT/backend" "$SERVICE_UNIT_DIR/$SERVICE_NAME.service"; then
  echo "错误: 服务名 $SERVICE_NAME 已经是另一个文件夹在用。请在这一份的 deploy.env 里另起 SERVICE_NAME 和 BACKEND_PORT" >&2
  exit 1
fi
