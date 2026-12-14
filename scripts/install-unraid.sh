#!/usr/bin/env bash
# Unraid SillyTavern 原生 Google Antigravity ACP 一键安装脚本
#
# 功能：
#   1. 在 SillyTavern 持久化目录（/mnt/user/appdata/STConfig/Data/_acp/bin/agy）安装官方未修改 agy CLI
#      （容器镜像更新后二进制与 Google 登录态均持久保留，不会丢失）
#   2. 安装服务端插件到 Plugins/antigravity-acp/ 与前端扩展到 Extensions/antigravity-acp/
#   3. 自动开启 config.yaml 中的 enableServerPlugins: true（修改前自动备份）
#   4. 重启 SillyTavern 容器并验证插件加载
#
# 用法（在 Unraid 宿主机执行）：
#   bash scripts/install-unraid.sh [ST_CONFIG_ROOT] [CONTAINER_NAME]
# 示例：
#   bash scripts/install-unraid.sh /mnt/user/appdata/STConfig SillyTavern

set -euo pipefail

ST_ROOT="${1:-/mnt/user/appdata/STConfig}"
CONTAINER_NAME="${2:-SillyTavern}"
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/.." && pwd)"

CONFIG_FILE="${ST_ROOT}/Config/config.yaml"
DATA_ACP_DIR="${ST_ROOT}/Data/_acp"
AGY_BIN_DIR="${DATA_ACP_DIR}/bin"
PLUGIN_DST="${ST_ROOT}/Plugins/antigravity-acp"
EXT_DST="${ST_ROOT}/Extensions/antigravity-acp"

echo "==> [1/4] 安装官方 Google Antigravity CLI (agy, Alpine musl 静态版) 到持久化目录: ${AGY_BIN_DIR}"
mkdir -p "${AGY_BIN_DIR}" "${DATA_ACP_DIR}/users"
if [ ! -x "${AGY_BIN_DIR}/agy" ]; then
    # SillyTavern 官方镜像基于 Alpine Linux (musl)，而 Unraid 宿主机为 glibc；
    # 通过临时 Alpine 容器执行 Google 官方安装脚本（自动校验 SHA-512 并拉取 linux_*_musl 静态二进制）。
    docker run --rm -v "${AGY_BIN_DIR}:/out" alpine:latest sh -c \
        'apk add --no-cache bash curl ca-certificates tar >/dev/null && curl -fsSL https://antigravity.google/cli/install.sh | bash -s -- --dir /out'
else
    echo "    已存在 ${AGY_BIN_DIR}/agy，跳过下载（如需升级可先删除该文件再运行本脚本）"
fi
chmod +x "${AGY_BIN_DIR}/agy"

echo "==> [2/4] 安装服务端插件与前端扩展"
mkdir -p "${PLUGIN_DST}" "${EXT_DST}"
cp -f "${REPO_ROOT}/server-plugin/package.json" "${PLUGIN_DST}/"
cp -f "${REPO_ROOT}/server-plugin/index.mjs" "${PLUGIN_DST}/"
cp -f "${REPO_ROOT}/server-plugin/acp-runtime.mjs" "${PLUGIN_DST}/"
cp -f "${REPO_ROOT}/server-plugin/acp-message-adapter.mjs" "${PLUGIN_DST}/"
cp -f "${REPO_ROOT}/server-plugin/acp-usage-ledger.mjs" "${PLUGIN_DST}/"
cp -f "${REPO_ROOT}/server-plugin/acp-prompt-layers.mjs" "${PLUGIN_DST}/"

cp -f "${REPO_ROOT}/client-extension/manifest.json" "${EXT_DST}/"
cp -f "${REPO_ROOT}/client-extension/index.js" "${EXT_DST}/"
cp -f "${REPO_ROOT}/client-extension/acp-bridge-core.js" "${EXT_DST}/"
cp -f "${REPO_ROOT}/client-extension/style.css" "${EXT_DST}/"

echo "==> [3/4] 检查并开启 config.yaml 中的 enableServerPlugins"
if [ -f "${CONFIG_FILE}" ]; then
    if grep -qE '^enableServerPlugins:\s*false' "${CONFIG_FILE}"; then
        cp -f "${CONFIG_FILE}" "${CONFIG_FILE}.bak-$(date +%Y%m%d%H%M%S)"
        sed -i 's/^enableServerPlugins:[[:space:]]*false/enableServerPlugins: true/' "${CONFIG_FILE}"
        echo "    已将 enableServerPlugins 设为 true（原配置已备份）"
    else
        echo "    enableServerPlugins 已开启或自定义，保持原样"
    fi
else
    echo "    警告：未找到 ${CONFIG_FILE}，请手动确认 enableServerPlugins: true"
fi

echo "==> [4/4] 验证容器内 agy 可执行并重启容器 ${CONTAINER_NAME}"
if docker ps --format '{{.Names}}' | grep -qx "${CONTAINER_NAME}"; then
    docker exec "${CONTAINER_NAME}" /home/node/app/data/_acp/bin/agy --version
    docker restart "${CONTAINER_NAME}" >/dev/null
    echo "    容器 ${CONTAINER_NAME} 已重启，等待服务就绪..."
    sleep 4
    docker logs --tail 25 "${CONTAINER_NAME}" | grep -iE "antigravity-acp|ST-ACP|plugin" || true
else
    echo "    未检测到运行中的容器 ${CONTAINER_NAME}，请手动重启 SillyTavern"
fi

echo "完成！打开 SillyTavern → API 连接（Chat Completion → Custom）或 扩展 → Google Antigravity ACP，点击「一键启用 ACP」并完成授权码登录即可使用。"
