#!/usr/bin/env bash
# =============================================================================
# O2 生产备份脚本契约测试（tests/recovery/o2-backup-script-contract.test.sh）
#
# 目的：在不修改生产脚本副本的前提下，验证 scripts/backup-pb-data.sh 的
#       「可测路径覆盖 + fail-closed 不弱化」契约：
#   A. 默认值仍是生产路径（env 未设置时行为不变）；
#   B. PB_VOLUME_SRC / BACKUP_ROOT 环境变量可把源/目标重定向到临时目录；
#   C. 未配置 BACKUP_AGE_RECIPIENT 时仍 fail-closed（非零退出、不落明文）；
#   D. 只有显式 BACKUP_ALLOW_UNENCRYPTED=1 才允许明文兜底；
#   E. 路径守卫：绝对路径、非根目录、备份源不得位于备份根目录内；
#   F. 保留期清理只作用于 ${BACKUP_ROOT}/pb_data 内的 pb_data-* 包。
#
# 安全边界：全部数据在 mktemp -d 创建的临时目录内；不触碰真实 docker 容器、
#           不读取 /var/lib/docker 或 /opt/hlydwz-blog、不产生生产私钥。
#
# 用法：bash tests/recovery/o2-backup-script-contract.test.sh
#   环境变量：O2_TOOLS_DIR（复用工具目录）/ O2_AGE_BIN / O2_SQLITE3_BIN
# =============================================================================
set -uo pipefail  # 故意不用 set -e：失败要累计而不是首错即停

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=o2-lib.sh
. "${HERE}/o2-lib.sh"

REPO_ROOT="$(o2_repo_root)"
BACKUP_SCRIPT="${REPO_ROOT}/scripts/backup-pb-data.sh"

PASS=0
FAIL=0
ok()  { printf 'PASS  %s\n' "$*"; PASS=$((PASS + 1)); }
bad() { printf 'FAIL  %s\n' "$*"; FAIL=$((FAIL + 1)); }
section() { printf '\n===== %s =====\n' "$*"; }
note() { printf '      %s\n' "$*"; }

WORK=""
TOOLS_TEMP=""
cleanup() {
    local rc=$?
    set +e
    if [ -n "${WORK}" ] && [ -d "${WORK}" ]; then rm -rf "${WORK}"; fi
    if [ -n "${TOOLS_TEMP}" ] && [ -d "${TOOLS_TEMP}" ]; then rm -rf "${TOOLS_TEMP}"; fi
    exit "${rc}"
}
trap cleanup EXIT INT TERM

# ---------------------------------------------------------------- 工具准备 ----
section "0. 工具检查"
if [ -z "${O2_AGE_BIN:-}" ] || [ -z "${O2_SQLITE3_BIN:-}" ]; then
    if [ -n "${O2_TOOLS_DIR:-}" ]; then
        eval "$(O2_TOOLS_DIR="${O2_TOOLS_DIR}" bash "${HERE}/o2-fetch-tools.sh")"
    else
        TOOLS_TEMP="$(mktemp -d /tmp/o2-tools.XXXXXX)"
        eval "$(O2_TOOLS_DIR="${TOOLS_TEMP}" bash "${HERE}/o2-fetch-tools.sh")"
    fi
fi
AGE_BIN="${O2_AGE_BIN}"; AGE_KEYGEN="${O2_AGE_KEYGEN}"; SQLITE_BIN="${O2_SQLITE3_BIN}"
[ -x "${AGE_BIN}" ] && ok "age 可用" || bad "age 不可执行"
[ -x "${SQLITE_BIN}" ] && ok "sqlite3 可用" || bad "sqlite3 不可执行"
if [ "${FAIL}" -ne 0 ]; then echo "工具缺失，中止"; exit 2; fi

WORK="$(mktemp -d /tmp/o2-contract.XXXXXX)"
mkdir -p "${WORK}/bin"
ln -sf "${AGE_BIN}" "${WORK}/bin/age"
ln -sf "${SQLITE_BIN}" "${WORK}/bin/sqlite3"
export PATH="${WORK}/bin:${PATH}"

SRC="${WORK}/src/_data"
BACKUP_ROOT="${WORK}/backups"
mkdir -p "${SRC}/storage/col1/rec1"
"${SQLITE_BIN}" "${SRC}/data.db" \
    "CREATE TABLE posts(id TEXT PRIMARY KEY, title TEXT); INSERT INTO posts VALUES('p1','contract-src');"
printf 'contract-attachment' > "${SRC}/storage/col1/rec1/a.png"

"${AGE_KEYGEN}" -o "${WORK}/age.key" 2>/dev/null
chmod 600 "${WORK}/age.key"
RECIPIENT="$("${AGE_KEYGEN}" -y "${WORK}/age.key")"
note "工作目录：${WORK}"

# ------------------------------------------------- A. 默认生产路径未被改写 ----
section "A. 默认值仍为生产路径（env 未设置时行为不变）"
grep -qF 'PB_VOLUME_SRC="${PB_VOLUME_SRC:-/var/lib/docker/volumes/blog_pb_data/_data}"' "${BACKUP_SCRIPT}" \
    && ok "PB_VOLUME_SRC 默认值 = /var/lib/docker/volumes/blog_pb_data/_data" \
    || bad "PB_VOLUME_SRC 默认值不再是生产卷路径"
grep -qF 'BACKUP_ROOT="${BACKUP_ROOT:-/opt/hlydwz-blog/backups}"' "${BACKUP_SCRIPT}" \
    && ok "BACKUP_ROOT 默认值 = /opt/hlydwz-blog/backups" \
    || bad "BACKUP_ROOT 默认值不再是生产备份目录"
grep -qF '拒绝生成明文备份' "${BACKUP_SCRIPT}" \
    && ok "脚本仍保留无公钥 fail-closed 分支" \
    || bad "fail-closed 分支被移除"
if grep -qE 'rm +-rf +"?\$\{?PB_VOLUME_SRC' "${BACKUP_SCRIPT}"; then
    bad "脚本出现对备份源目录的 rm -rf（禁止任意目录删除）"
else
    ok "脚本不对备份源目录做 rm -rf"
fi

# ------------------------------------------- B. env 覆盖：真实加密备份 ----
section "B. env 覆盖：PB_VOLUME_SRC / BACKUP_ROOT 重定向到临时目录"
B_OUT="${WORK}/B.log"
PB_VOLUME_SRC="${SRC}" BACKUP_ROOT="${BACKUP_ROOT}" \
    BACKUP_AGE_RECIPIENT="${RECIPIENT}" bash "${BACKUP_SCRIPT}" > "${B_OUT}" 2>&1
B_RC=$?
[ "${B_RC}" -eq 0 ] && ok "env 覆盖后退出码 0" || bad "env 覆盖后退出码 ${B_RC}（见 ${B_OUT}）"
PKG="$(find "${BACKUP_ROOT}/pb_data" -maxdepth 1 -name 'pb_data-*.tar.gz.age' -print -quit)"
[ -n "${PKG}" ] && ok "加密包落在临时 BACKUP_ROOT：$(basename "${PKG}")" || bad "临时 BACKUP_ROOT 未生成 .tar.gz.age"
if [ -n "${PKG}" ]; then
    [ "$(stat -c %a "${PKG}")" = "600" ] && ok "加密包权限 600" || bad "加密包权限 $(stat -c %a "${PKG}")"
    head -c 22 "${PKG}" | grep -q 'age-encryption.org/v1' && ok "包体为 age v1 密文" || bad "包体不是 age 密文"
fi
[ "$(find "${BACKUP_ROOT}/pb_data" -maxdepth 1 -name 'pb_data-*.tar.gz' | wc -l)" -eq 0 ] \
    && ok "默认路径无明文包" || bad "默认路径出现明文包"

# ------------------------------------------------ C. 无公钥仍 fail-closed ----
section "C. 未配置 BACKUP_AGE_RECIPIENT 时仍 fail-closed"
BEFORE_CNT="$(find "${BACKUP_ROOT}/pb_data" -maxdepth 1 -name 'pb_data-*' | wc -l)"
env -u BACKUP_AGE_RECIPIENT -u BACKUP_ALLOW_UNENCRYPTED \
    PB_VOLUME_SRC="${SRC}" BACKUP_ROOT="${BACKUP_ROOT}" \
    bash "${BACKUP_SCRIPT}" > "${WORK}/C.log" 2>&1
C_RC=$?
AFTER_CNT="$(find "${BACKUP_ROOT}/pb_data" -maxdepth 1 -name 'pb_data-*' | wc -l)"
[ "${C_RC}" -ne 0 ] && ok "无公钥退出码 ${C_RC}（非零）" || bad "无公钥仍返回 0"
[ "${BEFORE_CNT}" = "${AFTER_CNT}" ] && ok "无公钥不产生新备份文件" || bad "无公钥路径产生了新文件"
grep -q '拒绝生成明文备份' "${WORK}/C.log" && ok "日志含 fail-closed 原因" || bad "日志缺少 fail-closed 说明"

# --------------------------------------- D. 仅显式开关才允许明文兜底 ----
section "D. 仅 BACKUP_ALLOW_UNENCRYPTED=1 允许明文兜底"
env -u BACKUP_AGE_RECIPIENT BACKUP_ALLOW_UNENCRYPTED=1 \
    PB_VOLUME_SRC="${SRC}" BACKUP_ROOT="${WORK}/backups-plain" \
    bash "${BACKUP_SCRIPT}" > "${WORK}/D.log" 2>&1
D_RC=$?
PLAIN="$(find "${WORK}/backups-plain/pb_data" -maxdepth 1 -name 'pb_data-*.tar.gz' -print -quit)"
[ "${D_RC}" -eq 0 ] && ok "显式开关明文备份退出码 0" || bad "显式开关明文备份退出码 ${D_RC}"
[ -n "${PLAIN}" ] && ok "显式开关生成明文 .tar.gz" || bad "显式开关未生成明文包"
[ "$(find "${WORK}/backups-plain/pb_data" -maxdepth 1 -name '*.age' | wc -l)" -eq 0 ] \
    && ok "显式明文路径不生成 .age" || bad "显式明文路径意外生成 .age"

# --------------------------------------------------------- E. 路径守卫 ----
section "E. 路径守卫（绝对路径 / 非根 / 不嵌套在备份根内）"
RUN_GUARD() { # <name> <env assignments...>
    local name="$1"; shift
    local log="${WORK}/guard-${name}.log"
    ( cd "${WORK}" && env "$@" bash "${BACKUP_SCRIPT}" ) > "${log}" 2>&1
    local rc=$?
    if [ "${rc}" -ne 0 ] && grep -q '拒绝执行' "${log}"; then
        ok "守卫生效（${name}）：rc=${rc}，拒绝执行"
    else
        bad "守卫未生效（${name}）：rc=${rc}（见 ${log}）"
    fi
}
# 相对路径与嵌套路径都先造出真实可读的数据目录，
# 证明拒绝来自路径守卫本身，而不是「目录不存在」。
mkdir -p "${WORK}/relative/_data" "${BACKUP_ROOT}/pb_data/_data"
cp -a "${SRC}/." "${WORK}/relative/_data/"
cp -a "${SRC}/." "${BACKUP_ROOT}/pb_data/_data/"
RUN_GUARD root PB_VOLUME_SRC=/ BACKUP_ROOT="${BACKUP_ROOT}"
RUN_GUARD relative PB_VOLUME_SRC="relative/_data" BACKUP_ROOT="${BACKUP_ROOT}"
RUN_GUARD nested PB_VOLUME_SRC="${BACKUP_ROOT}/pb_data/_data" BACKUP_ROOT="${BACKUP_ROOT}"

# --------------------------------------- F. 保留期清理只作用于备份目录 ----
section "F. 保留期清理的作用范围"
OLD_IN="${BACKUP_ROOT}/pb_data/pb_data-20000101-0000.tar.gz.age"
OUT_DIR="${WORK}/outside"
mkdir -p "${OUT_DIR}"
OLD_OUT="${OUT_DIR}/pb_data-20000101-0000.tar.gz.age"
printf 'old-in'  > "${OLD_IN}"
printf 'old-out' > "${OLD_OUT}"
touch -d '30 days ago' "${OLD_IN}" "${OLD_OUT}"
PB_VOLUME_SRC="${SRC}" BACKUP_ROOT="${BACKUP_ROOT}" BACKUP_AGE_RECIPIENT="${RECIPIENT}" \
    bash "${BACKUP_SCRIPT}" > "${WORK}/F.log" 2>&1
F_RC=$?
[ "${F_RC}" -eq 0 ] && ok "保留期清理轮次备份成功" || bad "保留期清理轮次退出码 ${F_RC}"
[ ! -e "${OLD_IN}" ] && ok "备份目录内超过 14 天的包被清理" || bad "备份目录内旧包未被清理"
[ -e "${OLD_OUT}" ] && ok "备份目录外的同名旧包未被触碰" || bad "清理越界删除了备份目录外文件"
[ -f "${BACKUP_ROOT}/backup.log" ] && ok "日志仍写入 ${BACKUP_ROOT}/backup.log" || bad "日志未写入备份根目录"

# ------------------------------------------------------------------ 汇总 ----
section "汇总"
printf 'checks: %d passed, %d failed\n' "${PASS}" "${FAIL}"
if [ "${FAIL}" -ne 0 ]; then echo "RESULT: FAIL"; exit 1; fi
echo "RESULT: PASS"
