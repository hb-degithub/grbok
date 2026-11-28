#!/usr/bin/env bash
# =============================================================================
# R3 真实 PocketBase 搜索相关性基线 —— runner
#
#   * 只启动临时目录里的真实 PocketBase 0.22.48，监听 127.0.0.1 随机端口；
#   * 绝不连接生产、不读写仓库 pb_data、不改生产代码；
#   * 退出码 1 = 存在 RED（当前实现的预期失败，可作为实现阶段门禁）。
#
# 用法：
#   tests/search-relevance/run-r3-search-baseline.sh
#   R3_PB_BIN=/path/to/pocketbase R3_SQLITE3_BIN=/path/to/sqlite3 \
#     tests/search-relevance/run-r3-search-baseline.sh
# =============================================================================
set -uo pipefail

HERE=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
REPO=$(cd "${HERE}/../.." && pwd)

export R3_PB_BIN="${R3_PB_BIN:-${O2_PB_BIN:-/tmp/o2-verify-tools/pb/pocketbase}}"
export R3_SQLITE3_BIN="${R3_SQLITE3_BIN:-${O2_SQLITE3_BIN:-/tmp/o2-verify-tools/sqlite3}}"

if [ ! -x "${R3_PB_BIN}" ]; then
    echo "[r3] 缺少 PocketBase 二进制：R3_PB_BIN=${R3_PB_BIN}" >&2
    echo "[r3] 可用 tests/recovery/o2-fetch-tools.sh 准备工具，或显式指定 R3_PB_BIN" >&2
    exit 2
fi
if [ ! -x "${R3_SQLITE3_BIN}" ]; then
    echo "[r3] 缺少 sqlite3：R3_SQLITE3_BIN=${R3_SQLITE3_BIN}" >&2
    exit 2
fi

VER=$("${R3_PB_BIN}" --version 2>/dev/null | grep -oE '[0-9]+\.[0-9]+\.[0-9]+' | head -1)
if [ "${VER}" != "0.22.48" ]; then
    echo "[r3] 警告：PB 版本 ${VER} != 0.22.48，结果可能与报告不一致" >&2
fi

echo "[r3] repo=${REPO}"
echo "[r3] pb=${R3_PB_BIN} (${VER})"
exec python3 "${HERE}/r3_search_baseline.py" "$@"
