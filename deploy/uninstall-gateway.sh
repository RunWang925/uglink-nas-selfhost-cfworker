#!/usr/bin/env bash
# UGLINK 自托管网关卸载脚本（在服务器宿主机上执行，不要放进容器）。
#
# 用法（任意目录均可；自动探测 /opt/uglink，也可用 UGLINK_DIR 指定）：
#   bash uninstall-gateway.sh          # 彻底卸载：容器、镜像、面板令牌(.env)、网关数据全部删除，不可恢复
#
# 说明：
# - 网关用 network_mode: host，数据挂在宿主机 ./gateway-server-data，compose down 不会删数据，需显式删除。
# - 本脚本一律彻底删除，不做保留。
# - FORCE=1 可跳过确认，用于自动化/测试：FORCE=1 bash uninstall-gateway.sh

set -u

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# 项目目录探测：UGLINK_DIR 环境变量 > 脚本所在目录 > 默认安装目录 /opt/uglink
if [ -n "${UGLINK_DIR:-}" ]; then
  APP_DIR="$UGLINK_DIR"
elif [ -f "$SCRIPT_DIR/compose.node.yaml" ]; then
  APP_DIR="$SCRIPT_DIR"
elif [ -f "$SCRIPT_DIR/../compose.node.yaml" ]; then
  # 脚本位于仓库的 deploy/ 子目录：项目目录在上一级
  APP_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
elif [ -f "/opt/uglink/compose.node.yaml" ]; then
  APP_DIR="/opt/uglink"
else
  APP_DIR="$SCRIPT_DIR"
fi
COMPOSE_FILE="$APP_DIR/compose.node.yaml"
ENV_FILE="$APP_DIR/.env"
DATA_DIR="$APP_DIR/gateway-server-data"
CONTAINER="uglink-gateway-server"
IMAGE="uglink-gateway-server:local"

die() { echo "错误：$*" >&2; exit 1; }

confirm() { # yes 返回 0
  if [ "${FORCE:-}" = "1" ]; then return 0; fi
  printf '%s [y/N]: ' "$1" >&2
  read -r answer
  case "$answer" in
    y|Y|yes|YES) return 0 ;;
    *) echo "已取消。"; exit 0 ;;
  esac
}

echo "== UGLINK 服务器网关彻底卸载 =="

command -v docker >/dev/null 2>&1 || die "未找到 docker 命令。"
[ -f "$COMPOSE_FILE" ] || die "未找到项目目录（已尝试：脚本所在目录和 /opt/uglink）。请用 UGLINK_DIR=/项目路径 bash uninstall-gateway.sh 指定后重试。"

echo "警告：此操作将删除容器、镜像、面板令牌(.env)以及全部网关数据(gateway-server-data)，不可恢复。" >&2
confirm "确认彻底卸载？"

cd "$APP_DIR" || die "无法进入项目目录 $APP_DIR"

echo "正在停止并移除容器…"
docker compose -f compose.node.yaml down || die "docker compose down 失败，请手动排查。"

echo "正在删除镜像 $IMAGE …"
docker rmi "$IMAGE" >/dev/null 2>&1 && echo "✓ 镜像已删除" || echo "· 镜像不存在或正被引用，已跳过"

[ -f "$ENV_FILE" ] && { rm -f "$ENV_FILE"; echo "✓ 已删除 .env（面板令牌）"; }
[ -d "$DATA_DIR" ] && { rm -rf "$DATA_DIR"; echo "✓ 已删除 gateway-server-data（网关数据）"; }

echo
echo "────────────────────────────────────────"
echo "已彻底卸载：容器、镜像、令牌与数据全部删除。"
echo "如需重新安装：bash install-gateway.sh"
echo "────────────────────────────────────────"
