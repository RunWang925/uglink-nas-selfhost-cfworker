#!/usr/bin/env bash
# UGLINK 自托管网关更新脚本（在服务器宿主机上执行，不要放进容器）。
#
# 用法：
#   bash server-update.sh manual   # 无条件更新到仓库 main 最新版
#                                  # （由 systemd path 单元在收到 NAS/面板更新请求时触发）
#   bash server-update.sh auto     # 仅当仓库 VERSION 高于本地时才更新（供定时任务调用）
#
# 行为：备份当前目录 → 拉取最新源码（优先 git，回退 GitHub tarball）→
#       docker compose 重建镜像与容器 → 校验运行状态 → 写回更新状态文件。
#       .env 与 gateway-server-data/ 不在仓库内，永远不会被覆盖。
#       失败时上一版完整备份保留在 /opt/uglink.bak-prev，可手动回滚。

set -u

APP_DIR="/opt/uglink"
BACKUP_DIR="/opt/uglink.bak-prev"
DATA_DIR="$APP_DIR/gateway-server-data"
ENV_FILE="$APP_DIR/.env"
STATUS_FILE="$DATA_DIR/update-status.json"
REQUEST_FILE="$DATA_DIR/update-request"
LOG_FILE="$APP_DIR/update.log"

REPO_OWNER="RunWang925"
REPO_NAME="uglink-nas-selfhost-cfworker"
REMOTE_VERSION_URLS=(
  "https://raw.githubusercontent.com/${REPO_OWNER}/${REPO_NAME}/main/VERSION"
  "https://cdn.jsdelivr.net/gh/${REPO_OWNER}/${REPO_NAME}@main/VERSION"
)
REPO_TARBALL="https://codeload.github.com/${REPO_OWNER}/${REPO_NAME}/tar.gz/refs/heads/main"
REPO_BRANCH="main"

mode="${1:-manual}"

log() { echo "[$(date '+%F %T')] $*" | tee -a "$LOG_FILE"; }

# 最小化的 JSON 字符串转义（消息均为单行、可控内容）。
json_escape() { local s="${1//\\/\\\\}"; s="${s//\"/\\\"}"; printf '%s' "$s"; }

write_status() { # $1=status(ok|failed|running) $2=from $3=to $4=message
  mkdir -p "$DATA_DIR"
  local tmp="$STATUS_FILE.tmp"
  printf '{"status":"%s","from":"%s","to":"%s","at":"%s","message":"%s"}\n' \
    "$1" "$(json_escape "$2")" "$(json_escape "$3")" "$(date '+%F %T')" "$(json_escape "$4")" > "$tmp"
  mv "$tmp" "$STATUS_FILE"
}

local_version() {
  if [ -f "$APP_DIR/VERSION" ]; then
    tr -d '[:space:]' < "$APP_DIR/VERSION"
  else
    grep -oE 'v[0-9]+\.[0-9]+\.[0-9]+' "$APP_DIR/src/selfhost-version.ts" 2>/dev/null | head -1
  fi
}

fetch_remote_version() {
  local v=""
  for url in "${REMOTE_VERSION_URLS[@]}"; do
    v=$(curl -fsSL --max-time 10 "$url" 2>/dev/null | tr -d '[:space:]')
    [ -n "$v" ] && { printf '%s' "$v"; return 0; }
  done
  return 1
}

# compare_versions a b → 输出 -1 / 0 / 1
compare_versions() {
  local a="${1#v}" b="${2#v}" IFS=.
  set -- $a; local a1=${1:-0} a2=${2:-0} a3=${3:-0}
  set -- $b; local b1=${1:-0} b2=${2:-0} b3=${3:-0}
  for i in 1 2 3; do
    eval "local x=\$a$i y=\$b$i"
    if [ "$x" -ne "$y" ]; then [ "$x" -lt "$y" ] && echo -1 || echo 1; return 0; fi
  done
  echo 0
}

update_source() {
  if [ -d "$APP_DIR/.git" ]; then
    log '通过 git 拉取最新代码'
    git -C "$APP_DIR" fetch --depth 1 origin "$REPO_BRANCH" >> "$LOG_FILE" 2>&1 \
      && git -C "$APP_DIR" reset --hard "origin/$REPO_BRANCH" >> "$LOG_FILE" 2>&1 \
      && return 0
    log 'git 拉取失败，回退到 tarball 方式'
  fi
  log '通过 GitHub tarball 拉取最新代码'
  curl -fsSL --max-time 180 "$REPO_TARBALL" -o /tmp/uglink-src.tar.gz >> "$LOG_FILE" 2>&1 || return 1
  tar -xzf /tmp/uglink-src.tar.gz -C "$APP_DIR" --strip-components=1
  rm -f /tmp/uglink-src.tar.gz
}

current_version=$(local_version)

log "===== 更新开始（模式: $mode，本地版本: ${current_version:-未知}）====="

if [ "$mode" = "auto" ]; then
  remote_version=$(fetch_remote_version) || {
    log '无法获取仓库最新版本（网络原因），本次跳过。'
    write_status ok "$current_version" "$current_version" '自动检查失败：无法访问仓库，本次跳过'
    exit 0
  }
  order=$(compare_versions "$remote_version" "$current_version")
  if [ "$order" -le 0 ]; then
    log "已是最新（本地 $current_version ≥ 仓库 $remote_version），无需更新。"
    write_status ok "$current_version" "$current_version" '自动检查完成，已是最新版本'
    exit 0
  fi
  log "发现新版本 $remote_version，开始自动更新。"
fi

remote_version=$(fetch_remote_version || printf '')

# 1. 备份当前版本（含 .env 与数据目录，体积很小）。
log "备份当前目录到 $BACKUP_DIR"
rm -rf "$BACKUP_DIR"
mkdir -p "$BACKUP_DIR"
cp -a "$APP_DIR"/. "$BACKUP_DIR"/ || { log '备份失败，中止更新。'; write_status failed "$current_version" "$remote_version" '更新失败：备份失败'; exit 1; }

# 2. 拉取最新源码。
if ! update_source; then
  log '拉取最新源码失败，中止更新（未做任何变更）。'
  write_status failed "$current_version" "$remote_version" '更新失败：拉取最新代码失败，请检查服务器到 GitHub 的网络'
  exit 1
fi
new_version=$(local_version)
# 仓库把安装/卸载脚本放在 deploy/ 下，而安装目录保持扁平布局：更新后摊平一份到根目录，
# 让 `bash install-gateway.sh reset` 这类常用命令继续可直接执行。
for f in install-gateway.sh uninstall-gateway.sh; do
  if [ -f "$APP_DIR/deploy/$f" ]; then
    cp -f "$APP_DIR/deploy/$f" "$APP_DIR/$f"
  fi
done
# Refresh the updater itself so future runs use the latest script from the repo.
cp -f "$APP_DIR/scripts/server-update.sh" "$APP_DIR/server-update.sh" 2>/dev/null || true
log "源码已更新到 $new_version，开始重建镜像（可能需要几分钟）。"
write_status running "$current_version" "$new_version" '正在构建新镜像并重启容器…'

# 3. 重建镜像并重启容器（构建失败则容器保持旧版运行）。
cd "$APP_DIR" || exit 1
if ! docker compose -f compose.node.yaml build uglink-gateway-server >> "$LOG_FILE" 2>&1; then
  log '镜像构建失败，容器未变更。'
  write_status failed "$current_version" "$new_version" '更新失败：镜像构建失败，旧版本仍在运行；查看 /opt/uglink/update.log'
  exit 1
fi
if ! docker compose -f compose.node.yaml up -d uglink-gateway-server >> "$LOG_FILE" 2>&1; then
  log '容器重启失败。'
  write_status failed "$current_version" "$new_version" '更新失败：容器重启失败，可回滚：恢复 /opt/uglink.bak-prev 后重建'
  exit 1
fi

# 4. 校验容器运行状态。
sleep 4
if docker ps --filter name=uglink-gateway-server --format '{{.Status}}' | grep -q '^Up'; then
  log "更新完成：$current_version → ${new_version:-$remote_version}。"
  write_status ok "$current_version" "${new_version:-$remote_version}" '更新完成，网关已在新版本上运行'
else
  log '容器未处于运行状态，请检查 docker logs uglink-gateway-server。'
  write_status failed "$current_version" "$new_version" '更新失败：容器未运行；回滚：恢复 /opt/uglink.bak-prev 后重建'
  exit 1
fi
