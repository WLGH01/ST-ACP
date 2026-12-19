#!/usr/bin/env bash
# Docker SillyTavern 原生 Google Antigravity ACP 一键安装/升级脚本
#
# 功能：
#   1. 在 SillyTavern 持久化目录（<ST_CONFIG_ROOT>/Data/_acp/bin/agy）安装/升级官方未修改 agy CLI
#      （容器镜像更新后二进制与 Google 登录态均持久保留，不会丢失）
#   2. 安装服务端插件到 Plugins/antigravity-acp/ 与前端扩展到 Extensions/antigravity-acp/
#   3. 自动开启 config.yaml 中的 enableServerPlugins: true（修改前自动备份）
#   4. 重启 SillyTavern 容器并验证插件加载
#
# 用法（在 Docker 宿主机执行）：
#   bash scripts/install-docker.sh [--upgrade-agy] [ST_CONFIG_ROOT] [CONTAINER_NAME]
# 选项：
#   --upgrade-agy, -u   若已安装 agy，则升级到最新官方版本（优先容器内 agy update，失败或容器未运行时回退 Alpine 原子替换）
#   --help, -h          显示帮助信息
# 示例：
#   bash scripts/install-docker.sh /mnt/user/appdata/STConfig SillyTavern
#   bash scripts/install-docker.sh --upgrade-agy /mnt/user/appdata/STConfig SillyTavern

set -euo pipefail

UPGRADE_AGY="${UPGRADE_AGY:-1}"
POSITIONAL_ARGS=()

print_usage() {
    cat <<'EOF'
用法: bash scripts/install-docker.sh [--upgrade-agy] [ST_CONFIG_ROOT] [CONTAINER_NAME]

选项:
  --upgrade-agy, -u   强制升级已存在的官方 agy CLI 到最新版本（默认开启，UPGRADE_AGY=0 可跳过）
  --help, -h          显示本帮助信息

参数:
  ST_CONFIG_ROOT      SillyTavern 配置持久化根目录（默认: /mnt/user/appdata/STConfig）
  CONTAINER_NAME      SillyTavern Docker 容器名（默认: SillyTavern）
EOF
}

while [ "$#" -gt 0 ]; do
    case "$1" in
        --upgrade-agy|-u)
            UPGRADE_AGY="1"
            shift
            ;;
        --help|-h)
            print_usage
            exit 0
            ;;
        --)
            shift
            while [ "$#" -gt 0 ]; do
                POSITIONAL_ARGS+=("$1")
                shift
            done
            ;;
        -*)
            echo "错误：未知参数 $1" >&2
            print_usage >&2
            exit 1
            ;;
        *)
            POSITIONAL_ARGS+=("$1")
            shift
            ;;
    esac
done

ST_ROOT="${POSITIONAL_ARGS[0]:-/mnt/user/appdata/STConfig}"
CONTAINER_NAME="${POSITIONAL_ARGS[1]:-SillyTavern}"
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/.." && pwd)"

CONFIG_FILE="${ST_ROOT}/Config/config.yaml"
DATA_ACP_DIR="${ST_ROOT}/Data/_acp"
AGY_BIN_DIR="${DATA_ACP_DIR}/bin"
PLUGIN_DST="${ST_ROOT}/Plugins/antigravity-acp"
EXT_DST="${ST_ROOT}/Extensions/antigravity-acp"

container_running() {
    docker ps --format '{{.Names}}' | grep -qx "${CONTAINER_NAME}"
}

install_agy_via_alpine() {
    # SillyTavern 官方镜像基于 Alpine Linux (musl)，而常见 Linux 宿主机为 glibc；
    # 通过临时 Alpine 容器执行 Google 官方安装脚本（自动校验 SHA-512 并拉取 linux_*_musl 静态二进制），
    # 先下载到同目录临时目录再原子 mv 替换，避免下载失败破坏现有二进制或触发 ETXTBSY。
    docker run --rm -v "${AGY_BIN_DIR}:/out" alpine:latest sh -c \
        'set -eu; apk add --no-cache bash curl ca-certificates tar >/dev/null; tmp="/out/.agy-upgrade-$$"; mkdir -p "$tmp"; trap "rm -rf \"$tmp\"" EXIT; curl -fsSL https://antigravity.google/cli/install.sh | bash -s -- --dir "$tmp"; mv -f "$tmp/agy" /out/agy'
}

echo "==> [1/4] 安装/检查官方 Google Antigravity CLI (agy, Alpine musl 静态版) 到持久化目录: ${AGY_BIN_DIR}"
mkdir -p "${AGY_BIN_DIR}" "${DATA_ACP_DIR}/users"
if [ ! -x "${AGY_BIN_DIR}/agy" ]; then
    install_agy_via_alpine
elif [ "${UPGRADE_AGY}" = "1" ]; then
    echo "    开始升级 ${AGY_BIN_DIR}/agy..."
    if container_running; then
        CURRENT_VER="$(docker exec "${CONTAINER_NAME}" /home/node/app/data/_acp/bin/agy --version 2>/dev/null || true)"
        if [ -n "${CURRENT_VER}" ]; then
            echo "    当前容器内 agy 版本: ${CURRENT_VER}"
        fi
        if docker exec "${CONTAINER_NAME}" /home/node/app/data/_acp/bin/agy update; then
            echo "    已通过容器内 agy update 完成升级"
        else
            echo "    容器内 agy update 失败，回退使用临时 Alpine 容器重新拉取最新官方二进制..."
            install_agy_via_alpine
        fi
    else
        echo "    容器 ${CONTAINER_NAME} 未运行，使用临时 Alpine 容器拉取最新官方二进制..."
        install_agy_via_alpine
    fi
else
    echo "    已存在 ${AGY_BIN_DIR}/agy，跳过下载（如需升级请添加 --upgrade-agy 参数）"
fi
chmod +x "${AGY_BIN_DIR}/agy"

echo "==> [2/4] 安装服务端插件与前端扩展"
mkdir -p "${PLUGIN_DST}" "${EXT_DST}"
cp -f "${REPO_ROOT}/server-plugin/package.json" "${PLUGIN_DST}/"
cp -f "${REPO_ROOT}/server-plugin/index.mjs" "${PLUGIN_DST}/"
cp -f "${REPO_ROOT}/server-plugin/acp-account.mjs" "${PLUGIN_DST}/"
cp -f "${REPO_ROOT}/server-plugin/acp-runtime.mjs" "${PLUGIN_DST}/"
cp -f "${REPO_ROOT}/server-plugin/acp-message-adapter.mjs" "${PLUGIN_DST}/"
cp -f "${REPO_ROOT}/server-plugin/acp-turn-summary.mjs" "${PLUGIN_DST}/"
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
if container_running; then
    docker exec "${CONTAINER_NAME}" /home/node/app/data/_acp/bin/agy --version
    docker restart "${CONTAINER_NAME}" >/dev/null
    echo "    容器 ${CONTAINER_NAME} 已重启，等待服务就绪..."
    sleep 4
    docker logs --tail 25 "${CONTAINER_NAME}" | grep -iE "antigravity-acp|ST-ACP|plugin" || true
else
    echo "    未检测到运行中的容器 ${CONTAINER_NAME}，请手动重启 SillyTavern"
fi

echo "完成！打开 SillyTavern → API 连接（Chat Completion → Custom）或 扩展 → Google Antigravity ACP，点击「一键启用 ACP」并完成授权码登录即可使用。"
