#!/usr/bin/env bash
# =============================================================================
# O2 隔离恢复演练 - 公开工具临时下载器（不安装到系统、不 apt install）
#
# 用途：为 o2-backup-restore-drill.sh 准备 age / sqlite3 / PocketBase 0.22.48。
# 产物全部落在 O2_TOOLS_DIR（默认 mktemp -d /tmp/o2-tools.XXXXXX）。
# 只下载官方公开发布物：FiloSottile/age release、sqlite.org 官方 tools、PB release。
#
# 用法：
#   bash tests/recovery/o2-fetch-tools.sh            # 打印 export 行
#   source <(bash tests/recovery/o2-fetch-tools.sh)  # 直接注入当前 shell
# 支持的覆盖变量：O2_TOOLS_DIR AGE_VERSION SQLITE_YEAR SQLITE_VER PB_VERSION
# =============================================================================
set -euo pipefail

AGE_VERSION="${AGE_VERSION:-1.3.2}"
SQLITE_YEAR="${SQLITE_YEAR:-2026}"
SQLITE_VER="${SQLITE_VER:-3540100}"
PB_VERSION="${PB_VERSION:-0.22.48}"

if [ -z "${O2_TOOLS_DIR:-}" ]; then
    O2_TOOLS_DIR="$(mktemp -d /tmp/o2-tools.XXXXXX)"
    O2_TOOLS_DIR_IS_TEMP=1
else
    mkdir -p "${O2_TOOLS_DIR}"
    O2_TOOLS_DIR_IS_TEMP=0
fi

log() { echo "[o2-fetch] $*" >&2; }

fetch() {  # fetch <url> <out>
    local url="$1" out="$2"
    if command -v wget >/dev/null 2>&1; then
        wget -q -O "${out}" "${url}"
    elif command -v curl >/dev/null 2>&1; then
        curl -fsSL -o "${out}" "${url}"
    else
        echo "[o2-fetch] ERROR 需要 wget 或 curl 之一" >&2
        return 1
    fi
}

need() { [ -x "$1" ]; }
require() { [ -x "$1" ] || { echo "[o2-fetch] ERROR 缺少可执行文件 $1" >&2; return 1; }; }

# ---- age（官方 release tarball）----
if ! need "${O2_TOOLS_DIR}/age/age" || ! need "${O2_TOOLS_DIR}/age/age-keygen"; then
    log "下载 age v${AGE_VERSION}"
    fetch "https://github.com/FiloSottile/age/releases/download/v${AGE_VERSION}/age-v${AGE_VERSION}-linux-amd64.tar.gz" \
          "${O2_TOOLS_DIR}/age.tgz"
    tar xzf "${O2_TOOLS_DIR}/age.tgz" -C "${O2_TOOLS_DIR}"
    log "age.tgz sha256: $(sha256sum "${O2_TOOLS_DIR}/age.tgz" | cut -d' ' -f1)"
fi
require "${O2_TOOLS_DIR}/age/age"
require "${O2_TOOLS_DIR}/age/age-keygen"

# ---- sqlite3（sqlite.org 官方 tools 包）----
if ! need "${O2_TOOLS_DIR}/sqlite3"; then
    log "下载 sqlite-tools ${SQLITE_VER}"
    fetch "https://www.sqlite.org/${SQLITE_YEAR}/sqlite-tools-linux-x64-${SQLITE_VER}.zip" \
          "${O2_TOOLS_DIR}/sqlite-tools.zip"
    ( cd "${O2_TOOLS_DIR}" && unzip -oq sqlite-tools.zip )
    log "sqlite-tools.zip sha256: $(sha256sum "${O2_TOOLS_DIR}/sqlite-tools.zip" | cut -d' ' -f1)"
fi
require "${O2_TOOLS_DIR}/sqlite3"

# ---- PocketBase 官方 0.22.48 二进制 ----
if ! need "${O2_TOOLS_DIR}/pb/pocketbase"; then
    log "下载 PocketBase v${PB_VERSION}"
    fetch "https://github.com/pocketbase/pocketbase/releases/download/v${PB_VERSION}/pocketbase_${PB_VERSION}_linux_amd64.zip" \
          "${O2_TOOLS_DIR}/pb.zip"
    mkdir -p "${O2_TOOLS_DIR}/pb"
    ( cd "${O2_TOOLS_DIR}/pb" && unzip -oq ../pb.zip )
    chmod +x "${O2_TOOLS_DIR}/pb/pocketbase"
    log "pb.zip sha256: $(sha256sum "${O2_TOOLS_DIR}/pb.zip" | cut -d' ' -f1)"
fi
require "${O2_TOOLS_DIR}/pb/pocketbase"

PB_REPORTED="$("${O2_TOOLS_DIR}/pb/pocketbase" --version | grep -oE '[0-9]+\.[0-9]+\.[0-9]+' | head -1)"
if [ "${PB_REPORTED}" != "${PB_VERSION}" ]; then
    echo "[o2-fetch] ERROR PocketBase 版本不符：期望 ${PB_VERSION} 实际 ${PB_REPORTED}" >&2
    exit 1
fi

log "age=$("${O2_TOOLS_DIR}/age/age" --version) sqlite=$("${O2_TOOLS_DIR}/sqlite3" --version | cut -d' ' -f1) pb=${PB_REPORTED}"
log "工具目录：${O2_TOOLS_DIR}$([ "${O2_TOOLS_DIR_IS_TEMP}" = "1" ] && echo '（临时，用完请删除）')"

echo "export O2_TOOLS_DIR='${O2_TOOLS_DIR}'"
echo "export O2_AGE_BIN='${O2_TOOLS_DIR}/age/age'"
echo "export O2_AGE_KEYGEN='${O2_TOOLS_DIR}/age/age-keygen'"
echo "export O2_SQLITE3_BIN='${O2_TOOLS_DIR}/sqlite3'"
echo "export O2_PB_BIN='${O2_TOOLS_DIR}/pb/pocketbase'"
echo "export O2_TOOLS_DIR_IS_TEMP='${O2_TOOLS_DIR_IS_TEMP}'"
