#!/usr/bin/env bash
# Unraid SillyTavern 鍘熺敓 Google Antigravity ACP 涓€閿畨瑁呰剼鏈?#
# 鍔熻兘锛?#   1. 鍦?SillyTavern 鎸佷箙鍖栫洰褰曪紙/mnt/user/appdata/STConfig/Data/_acp/bin/agy锛夊畨瑁呭畼鏂规湭淇敼 agy CLI
#      锛堝鍣ㄩ暅鍍忔洿鏂板悗浜岃繘鍒朵笌 Google 鐧诲綍鎬佸潎鎸佷箙淇濈暀锛屼笉浼氫涪澶憋級
#   2. 瀹夎鏈嶅姟绔彃浠跺埌 Plugins/antigravity-acp/ 涓庡墠绔墿灞曞埌 Extensions/antigravity-acp/
#   3. 鑷姩寮€鍚?config.yaml 涓殑 enableServerPlugins: true锛堜慨鏀瑰墠鑷姩澶囦唤锛?#   4. 閲嶅惎 SillyTavern 瀹瑰櫒骞堕獙璇佹彃浠跺姞杞?#
# 鐢ㄦ硶锛堝湪 Unraid 瀹夸富鏈烘墽琛岋級锛?#   bash scripts/install-unraid.sh [ST_CONFIG_ROOT] [CONTAINER_NAME]
# 绀轰緥锛?#   bash scripts/install-unraid.sh /mnt/user/appdata/STConfig SillyTavern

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

echo "==> [1/4] 瀹夎瀹樻柟 Google Antigravity CLI (agy, Alpine musl 闈欐€佺増) 鍒版寔涔呭寲鐩綍: ${AGY_BIN_DIR}"
mkdir -p "${AGY_BIN_DIR}" "${DATA_ACP_DIR}/users"
if [ ! -x "${AGY_BIN_DIR}/agy" ]; then
    # SillyTavern 瀹樻柟闀滃儚鍩轰簬 Alpine Linux (musl)锛岃€?Unraid 瀹夸富鏈轰负 glibc锛?    # 閫氳繃涓存椂 Alpine 瀹瑰櫒鎵ц Google 瀹樻柟瀹夎鑴氭湰锛堣嚜鍔ㄦ牎楠?SHA-512 骞舵媺鍙?linux_*_musl 闈欐€佷簩杩涘埗锛夈€?    docker run --rm -v "${AGY_BIN_DIR}:/out" alpine:latest sh -c \
        'apk add --no-cache bash curl ca-certificates tar >/dev/null && curl -fsSL https://antigravity.google/cli/install.sh | bash -s -- --dir /out'
else
    echo "    宸插瓨鍦?${AGY_BIN_DIR}/agy锛岃烦杩囦笅杞斤紙濡傞渶鍗囩骇鍙厛鍒犻櫎璇ユ枃浠跺啀杩愯鏈剼鏈級"
fi
chmod +x "${AGY_BIN_DIR}/agy"

echo "==> [2/4] 瀹夎鏈嶅姟绔彃浠朵笌鍓嶇鎵╁睍"
mkdir -p "${PLUGIN_DST}" "${EXT_DST}"
cp -f "${REPO_ROOT}/server-plugin/package.json" "${PLUGIN_DST}/"
cp -f "${REPO_ROOT}/server-plugin/index.mjs" "${PLUGIN_DST}/"
cp -f "${REPO_ROOT}/server-plugin/acp-runtime.mjs" "${PLUGIN_DST}/"
cp -f "${REPO_ROOT}/server-plugin/acp-message-adapter.mjs" "${PLUGIN_DST}/"

cp -f "${REPO_ROOT}/client-extension/manifest.json" "${EXT_DST}/"
cp -f "${REPO_ROOT}/client-extension/index.js" "${EXT_DST}/"
cp -f "${REPO_ROOT}/client-extension/acp-bridge-core.js" "${EXT_DST}/"
cp -f "${REPO_ROOT}/client-extension/style.css" "${EXT_DST}/"

echo "==> [3/4] 妫€鏌ュ苟寮€鍚?config.yaml 涓殑 enableServerPlugins"
if [ -f "${CONFIG_FILE}" ]; then
    if grep -qE '^enableServerPlugins:\s*false' "${CONFIG_FILE}"; then
        cp -f "${CONFIG_FILE}" "${CONFIG_FILE}.bak-$(date +%Y%m%d%H%M%S)"
        sed -i 's/^enableServerPlugins:[[:space:]]*false/enableServerPlugins: true/' "${CONFIG_FILE}"
        echo "    宸插皢 enableServerPlugins 璁句负 true锛堝師閰嶇疆宸插浠斤級"
    else
        echo "    enableServerPlugins 宸插紑鍚垨鑷畾涔夛紝淇濇寔鍘熸牱"
    fi
else
    echo "    璀﹀憡锛氭湭鎵惧埌 ${CONFIG_FILE}锛岃鎵嬪姩纭 enableServerPlugins: true"
fi

echo "==> [4/4] 楠岃瘉瀹瑰櫒鍐?agy 鍙墽琛屽苟閲嶅惎瀹瑰櫒 ${CONTAINER_NAME}"
if docker ps --format '{{.Names}}' | grep -qx "${CONTAINER_NAME}"; then
    docker exec "${CONTAINER_NAME}" /home/node/app/data/_acp/bin/agy --version
    docker restart "${CONTAINER_NAME}" >/dev/null
    echo "    瀹瑰櫒 ${CONTAINER_NAME} 宸查噸鍚紝绛夊緟鏈嶅姟灏辩华..."
    sleep 4
    docker logs --tail 25 "${CONTAINER_NAME}" | grep -iE "antigravity-acp|ST-ACP|plugin" || true
else
    echo "    鏈娴嬪埌杩愯涓殑瀹瑰櫒 ${CONTAINER_NAME}锛岃鎵嬪姩閲嶅惎 SillyTavern"
fi

echo "瀹屾垚锛佹墦寮€ SillyTavern 鈫?API 杩炴帴锛圕hat Completion 鈫?Custom锛夋垨 鎵╁睍 鈫?Google Antigravity ACP锛岀偣鍑汇€屼竴閿惎鐢?ACP銆嶅苟瀹屾垚鎺堟潈鐮佺櫥褰曞嵆鍙娇鐢ㄣ€?
