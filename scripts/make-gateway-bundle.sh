#!/usr/bin/env bash
# 生成 deploy/gateway-bundle.tar.gz —— 服务器网关一键安装（onekey.sh）所需的精简源码包。
#
# 重要：src 或部署相关文件改动后，必须重新执行本脚本并提交新的 deploy/gateway-bundle.tar.gz，
#       否则 onekey.sh 安装的是旧代码。
#
# 布局约定：
#   仓库里部署资产放在 deploy/（安装/卸载脚本、systemd 单元、本安装包），根目录只留一个入口 onekey.sh；
#   服务器上的 /opt/uglink 仍是扁平布局（compose.node.yaml 与安装脚本同目录），因为 compose 的
#   build.context 是相对 compose 文件目录解析的，安装脚本也按同目录探测项目目录。
#   因此这里先从 git 取出仓库结构，再把需要平铺的文件复制到暂存目录根部再打包。
#
# 用法（任意目录）：bash scripts/make-gateway-bundle.sh
set -eu
cd "$(dirname "$0")/.."

OUT="deploy/gateway-bundle.tar.gz"
STAGE="$(mktemp -d)"
trap 'rm -rf "$STAGE"' EXIT

# 1. 从 HEAD 取出需要发布的文件（保持仓库目录结构）。
#    不整目录取 deploy/，否则会把上一版 gateway-bundle.tar.gz 打进新包里。
git archive --format=tar HEAD -- \
  VERSION \
  package.json \
  package-lock.json \
  tsconfig.json \
  docker \
  compose.node.yaml \
  onekey.sh \
  src \
  scripts/build-node-gateway.mjs \
  scripts/server-update.sh \
  deploy/install-gateway.sh \
  deploy/uninstall-gateway.sh \
  deploy/systemd \
  docs/nas-deployment.md \
  .env.example \
  | tar -x -C "$STAGE"

# 2. 摊平：安装脚本需位于 /opt/uglink 根目录（与 compose.node.yaml 同级）
cp -p "$STAGE/deploy/install-gateway.sh" "$STAGE/install-gateway.sh"
cp -p "$STAGE/deploy/uninstall-gateway.sh" "$STAGE/uninstall-gateway.sh"

# 3. 打包
tar -czf "$OUT" -C "$STAGE" .

echo "已生成 $OUT ($(du -h "$OUT" | cut -f1))"
echo "包含文件（前 30 项）："
tar -tzf "$OUT" | sed 's|^\./||' | grep -v '^$' | head -30
echo "…"
