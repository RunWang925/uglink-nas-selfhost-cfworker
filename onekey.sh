#!/usr/bin/env bash
# UGLINK 自托管网关 · 一条命令安装（傻瓜版）
#
# 用法 A · GitHub 源（推荐，默认）：
#   curl -fsSL https://raw.githubusercontent.com/RunWang925/uglink-nas-selfhost-cfworker/main/onekey.sh -o /tmp/uglink-onekey.sh && bash /tmp/uglink-onekey.sh
# 用法 B · 国内服务器连不上 GitHub 时，改用 jsDelivr CDN：
#   curl -fsSL https://cdn.jsdelivr.net/gh/RunWang925/uglink-nas-selfhost-cfworker@main/onekey.sh -o /tmp/uglink-onekey.sh && bash /tmp/uglink-onekey.sh
#
# 作用：下载精简源码包 → 解压到 /opt/uglink（保留已有 .env 和 gateway-server-data）
#       → 自动生成令牌、构建并启动网关 → 打印面板地址和令牌。
# 注意：本脚本在服务器宿主机执行，不要放进容器。下载源码包时优先走 GitHub，失败自动回退 jsDelivr CDN。

set -u

REPO="RunWang925/uglink-nas-selfhost-cfworker"
RAW="https://raw.githubusercontent.com/${REPO}/main"
CDN="https://cdn.jsdelivr.net/gh/${REPO}@main"
APP_DIR="${UGLINK_DIR:-/opt/uglink}"
BUNDLE="/tmp/uglink-bundle.tar.gz"

die() { echo "错误：$*" >&2; exit 1; }

echo "== UGLINK 服务器网关 · 一键安装 =="

command -v curl >/dev/null 2>&1 || die "未找到 curl，请先安装：apt install -y curl"
command -v tar  >/dev/null 2>&1 || die "未找到 tar。"
command -v docker >/dev/null 2>&1 || die "未找到 docker，请先安装 Docker。"

if [ -f "$APP_DIR/.env" ] && grep -q '^ADMIN_TOKEN=' "$APP_DIR/.env" 2>/dev/null; then
  echo
  echo "· 检测到 $APP_DIR 已有安装：本次将覆盖重装，保留现有令牌与端口、只更新程序。"
  echo "  如需更换令牌，安装后执行 reset 命令即可。"
fi

echo "① 下载源码包（GitHub 优先，失败自动换 CDN）…"
rm -f "$BUNDLE"
if curl -fsSL --retry 2 --connect-timeout 15 "${RAW}/deploy/gateway-bundle.tar.gz" -o "$BUNDLE"; then
  :
else
  echo "   GitHub 直连失败，改用 jsDelivr CDN…" >&2
  rm -f "$BUNDLE"
  curl -fsSL --retry 3 --connect-timeout 20 "${CDN}/deploy/gateway-bundle.tar.gz" -o "$BUNDLE" \
    || die "下载失败：GitHub 与 cdn.jsdelivr.net 都连不上，请检查服务器网络。"
fi
[ -s "$BUNDLE" ] || die "下载到的源码包为空。"

echo "② 解压到 $APP_DIR（已有 .env 与数据会保留）…"
mkdir -p "$APP_DIR"
# 解压覆盖源码文件，但不删除 .env 和 gateway-server-data（tar 包里不含它们）
tar -xzf "$BUNDLE" -C "$APP_DIR" || die "解压失败。"
cd "$APP_DIR" || die "无法进入 $APP_DIR"

echo "③ 安装/重装网关（首次生成令牌，重装沿用旧令牌）…"
bash install-gateway.sh install

echo
echo "提示：忘记令牌可执行 onekey.sh 里的 reset，或："
echo "  cd $APP_DIR && bash install-gateway.sh reset"
