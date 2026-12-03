#!/usr/bin/env bash
# UGLINK 自托管网关一键部署脚本（在服务器宿主机上执行，不要放进容器）。
#
# 用法（任意目录均可；自动探测 /opt/uglink，也可用 UGLINK_DIR 指定）：
#   bash install-gateway.sh            # 首次部署：问端口 → 生成令牌 → 起容器 → 输出令牌
#   bash install-gateway.sh reset      # 忘记令牌：重新随机生成 → 重建容器 → 输出新令牌
#
# 令牌策略：只生成一个 ADMIN_TOKEN，同时把它设为 UNLOCK_TOKEN，
#           因此一个令牌即可进面板查看、也可在面板直接编辑（个人自用场景）。
#           .env 中的其它变量不会被覆盖，只更新 ADMIN_PORT / ADMIN_TOKEN / UNLOCK_TOKEN。
#           可选：安装时输入绿联 NAS 密码，写入 .env 的 UGREEN_PASSWORD（经环境变量
#           注入容器、不落盘到 config.json；不输入则沿用面板/控制台配置方式）。

set -u

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# 项目目录探测：UGLINK_DIR 环境变量 > 脚本所在目录 > 默认安装目录 /opt/uglink
# （支持把脚本下载到 /tmp 等任意位置后直接执行，例如 curl 拉取的 reset/安装命令）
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
CONTAINER="uglink-gateway-server"
MODE="${1:-install}"

die() { echo "错误：$*" >&2; exit 1; }

gen_token() {
  if command -v openssl >/dev/null 2>&1; then
    openssl rand -hex 24
  elif command -v od >/dev/null 2>&1; then
    od -An -N24 -tx1 /dev/urandom | tr -d ' \n'
  else
    # 兜底：用 $RANDOM 拼接（长度足够，熵略低但可用）
    printf '%s%s%s%s' "$RANDOM" "$RANDOM" "$RANDOM" "$RANDOM"
  fi
}

get_env_var() { # $1=key → 打印值（可能为空）
  [ -f "$ENV_FILE" ] || return 0
  grep "^$1=" "$ENV_FILE" 2>/dev/null | head -1 | cut -d= -f2- || true
}

set_env_var() { # $1=key $2=value —— 存在则替换，不存在则追加，保留其它变量
  local key="$1" value="$2"
  [ -f "$ENV_FILE" ] || : > "$ENV_FILE"
  if grep -q "^${key}=" "$ENV_FILE" 2>/dev/null; then
    sed -i "s|^${key}=.*|${key}=${value}|" "$ENV_FILE"
  else
    printf '%s=%s\n' "$key" "$value" >> "$ENV_FILE"
  fi
}

check_prereq() {
  command -v docker >/dev/null 2>&1 || die "未找到 docker 命令，请先安装 Docker。"
  docker compose version >/dev/null 2>&1 || die "当前 docker 不支持 compose 子命令，请安装 Docker Compose 插件。"
  [ -f "$COMPOSE_FILE" ] || die "未找到项目目录（已尝试：脚本所在目录和 /opt/uglink）。请用 UGLINK_DIR=/项目路径 bash install-gateway.sh 指定后重试。"
}

read_port() { # $1=默认值 → 回显校验后的端口（提示走 stderr，避免被命令替换捕获）
  local default="$1" port
  printf '管理面板端口 [直接回车用默认 %s]: ' "$default" >&2
  read -r port
  port="${port:-$default}"
  case "$port" in
    ''|*[!0-9]*) die "端口必须是数字。" ;;
  esac
  [ "$port" -ge 1 ] && [ "$port" -le 65535 ] || die "端口必须在 1~65535 之间。"
  printf '%s' "$port"
}

# ── 公网 IP 探测：优先公网出口 IP，失败回退本机主网卡地址 ──
detect_public_ip() {
  local ip=""
  if command -v curl >/dev/null 2>&1; then
    for url in "https://api.ipify.org" "https://ifconfig.me/ip" "https://ip.3322.net"; do
      ip="$(curl -fsSL --connect-timeout 4 --max-time 8 "$url" 2>/dev/null | tr -d '[:space:]')"
      case "$ip" in
        [0-9]*.[0-9]*.[0-9]*.[0-9]*) printf '%s' "$ip"; return 0 ;;
      esac
    done
  fi
  ip="$(hostname -I 2>/dev/null | awk '{print $1}')"
  [ -n "$ip" ] && printf '%s' "$ip"
}

# ── 结果高亮框：终端下带 ANSI 颜色，重定向时自动去掉颜色码 ──
# 行首以 "!" 标记的行使用醒目黄色（用于令牌），其余行青色。
str_width() { # 显示宽度：ASCII 记 1，中文等宽字符记 2
  local s="$1" w=0 i c
  for ((i=0; i<${#s}; i++)); do
    c="${s:i:1}"
    if [ "$(printf '%s' "$c" | wc -c)" -eq 1 ]; then w=$((w+1)); else w=$((w+2)); fi
  done
  printf '%s' "$w"
}

print_box() {
  local -a lines=("$@")
  local w=0 lw l i pad
  for l in "${lines[@]}"; do lw="$(str_width "${l#!}")"; [ "$lw" -gt "$w" ] && w=$lw; done
  local inner=$((w + 2))
  local line horizontal
  horizontal="$(printf '═%.0s' $(seq 1 "$inner"))"
  if [ -t 1 ]; then
    line="\033[1;36m╔${horizontal}╗\033[0m"
    printf '%b\n' "$line"
    for l in "${lines[@]}"; do
      lw="$(str_width "${l#!}")"
      pad=$((w - lw + 1))
      if [ "${l#!}" != "$l" ]; then
        printf '\033[1;36m║ \033[0m\033[1;33m%b\033[0m\033[1;36m%*s║\033[0m\n' "${l#!}" "$pad" ""
      else
        printf '\033[1;36m║ \033[0m%b\033[1;36m%*s║\033[0m\n' "${l#!}" "$pad" ""
      fi
    done
    printf '%b\n' "\033[1;36m╚${horizontal}╝\033[0m"
  else
    printf '╔%s╗\n' "$horizontal"
    for l in "${lines[@]}"; do
      lw="$(str_width "${l#!}")"
      pad=$((w - lw + 1))
      printf '║ %b%*s║\n' "${l#!}" "$pad" ""
    done
    printf '╚%s╝\n' "$horizontal"
  fi
}

# ── 可选：绿联 NAS 密码写入 .env（环境变量注入，不落盘 config.json）──
ask_ugreen_password() {
  local pw
  printf '绿联 NAS 密码 [可选，回车跳过；设置后经环境变量注入、不写入配置文件]: ' >&2
  read -rs pw
  printf '\n' >&2
  [ -n "$pw" ] || return 0
  # compose 的 .env 值中 $ 需转义为 $$，避免被变量展开
  pw="${pw//$/\$\$}"
  set_env_var UGREEN_PASSWORD "$pw"
  echo "✓ 绿联密码已写入 .env（UGREEN_PASSWORD），重启/重建容器后生效" >&2
}

case "$MODE" in
  install|reset) ;;
  *) echo "用法：bash install-gateway.sh [install|reset]"; exit 1 ;;
esac

echo "== UGLINK 服务器网关$( [ "$MODE" = reset ] && echo ' · 重置令牌' ) =="
check_prereq

# 检测是否已安装（.env 里已有令牌）——用于重装提示与令牌幂等
EXISTING_TOKEN="$(get_env_var ADMIN_TOKEN)"
REINSTALL=0
if [ "$MODE" = "install" ] && [ -n "$EXISTING_TOKEN" ]; then
  REINSTALL=1
  echo
  echo "· 检测到已安装的网关（.env 中已有令牌）。"
  echo "  本次为覆盖重装：将保留现有令牌与端口，只更新程序并重建容器。"
  echo "  如需更换令牌，请执行 reset（旧令牌立即失效）。"
fi

PORT="$(get_env_var ADMIN_PORT)"
[ -n "$PORT" ] || PORT="9090"

if [ "$MODE" = "install" ]; then
  PORT="$(read_port "$PORT")"
  echo "✓ 使用端口 $PORT"
else
  echo "✓ 保留现有端口 $PORT"
fi

# 令牌策略：reset 一定换新；install 首次生成新令牌、重装沿用旧令牌（避免重装把自己锁在门外）
if [ "$MODE" = "reset" ]; then
  TOKEN="$(gen_token)"
  [ -n "$TOKEN" ] || die "令牌生成失败。"
  echo "✓ 已生成随机新令牌并写入 .env（旧令牌立即失效）"
elif [ "$REINSTALL" = "1" ]; then
  TOKEN="$EXISTING_TOKEN"
  echo "✓ 沿用现有令牌（重装不会重置令牌）"
else
  TOKEN="$(gen_token)"
  [ -n "$TOKEN" ] || die "令牌生成失败。"
  echo "✓ 首次安装：已生成随机令牌并写入 .env（单个令牌同时用于访问与编辑）"
fi

set_env_var ADMIN_PORT "$PORT"
set_env_var ADMIN_TOKEN "$TOKEN"
set_env_var UNLOCK_TOKEN "$TOKEN"

# 首次安装：可选将绿联密码写入 .env（环境变量注入，安全推荐）
if [ "$MODE" = "install" ] && [ -z "$(get_env_var UGREEN_PASSWORD)" ]; then
  ask_ugreen_password
fi

cd "$APP_DIR" || die "无法进入项目目录 $APP_DIR"

if [ "$REINSTALL" = "1" ]; then
  echo "正在更新程序并重建网关容器…"
  docker compose -f compose.node.yaml up -d --build --force-recreate || die "容器重建失败，请查看 docker compose 输出。"
elif [ "$MODE" = "install" ]; then
  echo "正在构建并启动网关容器（首次构建可能需要几分钟）…"
  docker compose -f compose.node.yaml up -d --build || die "容器启动失败，请查看 docker compose 输出。"
else
  echo "正在用新令牌重建容器…"
  docker compose -f compose.node.yaml up -d --force-recreate || die "容器重建失败，请查看 docker compose 输出。"
fi

sleep 4
if docker ps --filter "name=${CONTAINER}" --format '{{.Status}}' 2>/dev/null | grep -q '^Up'; then
  echo "✓ 网关已启动"
else
  echo "警告：容器未处于运行状态，请执行 docker logs $CONTAINER 排查。" >&2
fi

# 数据目录权限收紧：容器内 node 用户（uid 1000）可读写，其它普通用户不可读，
# 降低 config.json / traffic.json 明文配置被同机其它用户读取的风险。
DATA_DIR="$APP_DIR/gateway-server-data"
if [ -d "$DATA_DIR" ]; then
  chown -R 1000:1000 "$DATA_DIR" 2>/dev/null || true
  chmod 700 "$DATA_DIR" 2>/dev/null || true
  for f in "$DATA_DIR/config.json" "$DATA_DIR/traffic.json"; do
    [ -f "$f" ] && chmod 600 "$f" 2>/dev/null || true
  done
  echo "✓ 数据目录权限已收紧（仅容器与 root 可读写）"
fi

echo
PUBLIC_IP="$(detect_public_ip)"
IP_LABEL="${PUBLIC_IP:-服务器IP}"
SUMMARY_TITLE="UGLINK 服务器网关$( [ "$MODE" = reset ] && echo ' · 重置完成' )$( [ "$REINSTALL" = 1 ] && echo ' · 重装完成' )"
if [ -n "$PUBLIC_IP" ]; then
  print_box "$SUMMARY_TITLE" "面板地址　http://${IP_LABEL}:${PORT}" "!访问令牌　${TOKEN}"
else
  print_box "$SUMMARY_TITLE" "面板地址　http://${IP_LABEL}:${PORT}（未能探测公网IP，请自行替换）" "!访问令牌　${TOKEN}"
fi
if [ "$MODE" = "reset" ]; then
  echo "旧令牌已失效，请用上面的新令牌登录面板。"
elif [ "$REINSTALL" = "1" ]; then
  echo "重装完成：令牌未变，可继续用原令牌登录；如需换新令牌请执行 reset。"
else
  echo "请保存上面的令牌；忘记时执行：bash install-gateway.sh reset"
fi
