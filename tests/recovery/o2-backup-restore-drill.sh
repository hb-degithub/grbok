#!/usr/bin/env bash
# =============================================================================
# O2 加密备份 / 隔离恢复演练（可复用、可重复执行）
#
# 目标：在临时目录里用「随机生成的 age 密钥 + 真实 PocketBase 0.22.48 实例 +
#       真实 posts / media_assets 附件」跑通完整闭环：
#   真实 scripts/backup-pb-data.sh（PB_VOLUME_SRC/BACKUP_ROOT 环境变量重定向）
#   → .tar.gz.age → 执行 docs/pb-data-backup-restore.md 中逐字抽出的 canonical
#   恢复代码块（解密→独立目录→校验→停库交换）→ PB API 读文章/附件
#   → 负向：错误私钥 / 截断包必须在交换前失败且目标卷零改动。
#
# 安全边界（硬编码在脚本行为里）：
#   * 所有数据路径都由 mktemp -d 创建，且仅清理这些明确路径；
#   * 绝不访问 /var/lib/docker、/opt/hlydwz-blog 或任何线上主机/生产私钥；
#   * docker 由桩接管（只打印，不会 stop/start 任何真实容器）；
#   * PocketBase 只绑定 127.0.0.1 的随机端口；
#   * 不修改系统配置、不安装系统包（工具缺失时由 o2-fetch-tools.sh 下载到临时目录）。
#
# 用法：
#   bash tests/recovery/o2-backup-restore-drill.sh [--keep]
#
#   --keep      保留 mktemp 工作目录（排障用），会打印路径
#   环境变量：
#   O2_TOOLS_DIR    已就绪的工具目录（含 age/、sqlite3、pb/pocketbase）；
#                   未设置则调用 o2-fetch-tools.sh 下载到临时目录
#   O2_PB_BIN / O2_SQLITE3_BIN / O2_AGE_BIN / O2_AGE_KEYGEN  直接指定工具
#
# 说明：恢复步骤不再由脚本自写，而是从权威手册逐字抽取执行（见 o2-lib.sh），
#       确保「文档里写的命令」就是「演练跑过的命令」。
# =============================================================================
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=o2-lib.sh
. "${HERE}/o2-lib.sh"
REPO_ROOT="$(o2_repo_root)"
BACKUP_SCRIPT="${REPO_ROOT}/scripts/backup-pb-data.sh"
DOC_BACKUP="${REPO_ROOT}/docs/pb-data-backup-restore.md"
MIGRATIONS="${REPO_ROOT}/pb_migrations"

KEEP=0
[ "${1:-}" = "--keep" ] && KEEP=1

WORK=""
TOOLS_TEMP=""
PB_TOOL=""
SQLITE_BIN=""
AGE_BIN=""
AGE_KEYGEN=""

PASS=0
FAIL=0
ok()  { printf 'PASS  %s\n' "$*"; PASS=$((PASS + 1)); }
bad() { printf 'FAIL  %s\n' "$*"; FAIL=$((FAIL + 1)); }
section() { printf '\n===== %s =====\n' "$*"; }
note() { printf '      %s\n' "$*"; }

kill_stray_pb() {
    local pb="$1" dir="$2"
    [ -n "${pb}" ] || return 0
    pgrep -f "${pb} serve .*--dir=${dir}" 2>/dev/null | while read -r pid; do
        kill "${pid}" 2>/dev/null || true
    done
}

cleanup() {
    local rc=$?
    set +e
    [ -n "${WORK}" ] && kill_stray_pb "${PB_TOOL}" "${WORK}"
    if [ "${KEEP}" = "1" ] && [ -n "${WORK}" ]; then
        echo "[cleanup] 保留工作目录：${WORK}"
    elif [ -n "${WORK}" ] && [ -d "${WORK}" ]; then
        rm -rf "${WORK}"
    fi
    if [ -n "${TOOLS_TEMP}" ] && [ -d "${TOOLS_TEMP}" ]; then
        rm -rf "${TOOLS_TEMP}"
    fi
    exit "${rc}"
}
trap cleanup EXIT INT TERM

# ---------------------------------------------------------------- 工具准备 ----
section "0. 工具与环境检查"

if [ -z "${O2_PB_BIN:-}" ] || [ -z "${O2_SQLITE3_BIN:-}" ] || [ -z "${O2_AGE_BIN:-}" ] || [ -z "${O2_AGE_KEYGEN:-}" ]; then
    if [ -n "${O2_TOOLS_DIR:-}" ]; then
        eval "$(O2_TOOLS_DIR="${O2_TOOLS_DIR}" bash "${HERE}/o2-fetch-tools.sh")"
    else
        TOOLS_TEMP="$(mktemp -d /tmp/o2-tools.XXXXXX)"
        eval "$(O2_TOOLS_DIR="${TOOLS_TEMP}" bash "${HERE}/o2-fetch-tools.sh")"
    fi
fi

PB_TOOL="${O2_PB_BIN}"
SQLITE_BIN="${O2_SQLITE3_BIN}"
AGE_BIN="${O2_AGE_BIN}"
AGE_KEYGEN="${O2_AGE_KEYGEN}"

for pair in "PocketBase:${PB_TOOL}" "sqlite3:${SQLITE_BIN}" "age:${AGE_BIN}" "age-keygen:${AGE_KEYGEN}"; do
    name="${pair%%:*}"; path="${pair#*:}"
    if [ -x "${path}" ]; then ok "${name} 可用: ${path}"; else bad "${name} 不可执行: ${path}"; fi
done
[ "${FAIL}" -eq 0 ] || { echo "工具缺失，中止"; exit 2; }

PB_VER="$("${PB_TOOL}" --version 2>/dev/null | grep -oE '[0-9]+\.[0-9]+\.[0-9]+' | head -1)"
if [ "${PB_VER}" = "0.22.48" ]; then ok "PocketBase 版本 = 0.22.48（与 docker-compose.yml 生产镜像同源 release）"; else bad "PocketBase 版本 = ${PB_VER:-未知}，期望 0.22.48"; fi
note "age=$("${AGE_BIN}" --version)  sqlite=$("${SQLITE_BIN}" --version | cut -d' ' -f1)"
note "docker=$(command -v docker >/dev/null 2>&1 && echo '存在，但本演练用桩隔离（不会操作真实容器）' || echo '不可用（本次演练不需要）')"
note "生产路径隔离检查：备份脚本用 env 重定向源/目标；恢复块从文档逐字抽取，不读取 /var/lib/docker 或 /opt"

WORK="$(mktemp -d /tmp/o2-drill.XXXXXX)"
SRC_DIR="${WORK}/source/pb_data"
BKROOT="${WORK}/backups"
VOL_DIR="${WORK}/volume"
TARGET_DIR="${VOL_DIR}/_data"
RESTORE_ROOT="${WORK}/restore"
KEY_FILE="${WORK}/age.key"
mkdir -p "${WORK}/source" "${BKROOT}/pb_data" "${VOL_DIR}" "${RESTORE_ROOT}" "${WORK}/bin"

# 运行 age/sqlite3 时让备份脚本的 command -v 能命中；docker 用桩，绝不碰真实容器
ln -sf "${AGE_BIN}" "${WORK}/bin/age"
ln -sf "${SQLITE_BIN}" "${WORK}/bin/sqlite3"
o2_write_docker_stub "${WORK}/bin/docker"
export PATH="${WORK}/bin:${PATH}"

note "工作目录：${WORK}"

# ------------------------------------------------------- 1. 构造源 PB 数据 ----
section "1. 用 PB 0.22.48 隔离实例构造源数据（真实 schema：posts + media_assets）"

python3 "${HERE}/o2_pb_api.py" bootstrap \
    --data-dir "${SRC_DIR}" --migrations "${MIGRATIONS}" > "${WORK}/bootstrap.json"
note "bootstrap: $(cat "${WORK}/bootstrap.json")"
COLLECTIONS="$(python3 -c 'import json,sys;print(json.load(open(sys.argv[1]))["collections"])' "${WORK}/bootstrap.json")"
[ "${COLLECTIONS}" -ge 40 ] && ok "仓库迁移已应用：${COLLECTIONS} 个集合（真实 schema）" || bad "集合数异常：${COLLECTIONS}"

python3 "${HERE}/o2_pb_api.py" seed \
    --data-dir "${SRC_DIR}" \
    --email "o2admin@o2.invalid" --password 'O2DrillAdmin!2345' \
    --attach "${WORK}/attachment.png" > "${WORK}/seed.json"
note "seed: $(cat "${WORK}/seed.json")"

SRC_SHA="$(python3 -c 'import json,sys;print(json.load(open(sys.argv[1]))["attach_sha256"])' "${WORK}/seed.json")"
POST_TITLE="$(python3 -c 'import json,sys;print(json.load(open(sys.argv[1]))["post_title"])' "${WORK}/seed.json")"
SRC_POSTS="$("${SQLITE_BIN}" "${SRC_DIR}/data.db" 'SELECT count(*) FROM posts;')"
SRC_ATTACH_BYTES="$(python3 -c 'import json,sys;print(json.load(open(sys.argv[1]))["attach_bytes"])' "${WORK}/seed.json")"
if [ "${SRC_POSTS}" -ge 1 ]; then ok "源库 posts 记录数 = ${SRC_POSTS}"; else bad "源库 posts 为空"; fi
if find "${SRC_DIR}/storage" -type f -print -quit 2>/dev/null | grep -q .; then
    ok "源 storage/ 含附件"
else
    bad "源 storage/ 无附件"
fi
note "源附件 SHA-256 = ${SRC_SHA}（${SRC_ATTACH_BYTES} bytes）"

# ------------------------------------------------------------ 2. 生成密钥 ----
section "2. 随机生成演练专用 age 密钥"

"${AGE_KEYGEN}" -o "${KEY_FILE}" 2> "${WORK}/keygen.log"
RECIPIENT="$("${AGE_KEYGEN}" -y "${KEY_FILE}")"
chmod 600 "${KEY_FILE}"
ok "age 密钥已生成：${KEY_FILE}（600）"
note "recipient = ${RECIPIENT}"
if grep -q '^# public key: age1' "${KEY_FILE}"; then ok "私钥文件含 public key 注释（age 标准格式）"; else bad "私钥文件格式异常"; fi

# ---------------------------------------------------- 3. 执行真实加密备份 ----
section "3. 执行加密备份（真实 scripts/backup-pb-data.sh + env 路径重定向）"

T0="$(date +%s%N)"
PB_VOLUME_SRC="${SRC_DIR}" BACKUP_ROOT="${BKROOT}" BACKUP_AGE_RECIPIENT="${RECIPIENT}" \
    bash "${BACKUP_SCRIPT}" > "${WORK}/backup-run.log" 2>&1
BACKUP_RC=$?
T1="$(date +%s%N)"
BACKUP_MS=$(( (T1 - T0) / 1000000 ))
if [ "${BACKUP_RC}" -eq 0 ]; then ok "备份脚本退出码 0（${BACKUP_MS} ms）"; else bad "备份脚本退出码 ${BACKUP_RC}"; fi

ARCHIVE="$(find "${BKROOT}/pb_data" -maxdepth 1 -name 'pb_data-*.tar.gz.age' -print -quit)"
if [ -n "${ARCHIVE}" ]; then ok "生成加密包：$(basename "${ARCHIVE}")"; else bad "未生成 .tar.gz.age 加密包"; fi
if [ -z "${ARCHIVE}" ]; then echo "无加密包，中止后续"; exit 1; fi

ARCHIVE_BYTES="$(stat -c%s "${ARCHIVE}")"
ARCHIVE_SHA="$(sha256sum "${ARCHIVE}" | cut -d' ' -f1)"
ARCHIVE_MODE="$(stat -c%a "${ARCHIVE}")"
[ "${ARCHIVE_MODE}" = "600" ] && ok "加密包权限 600" || bad "加密包权限 ${ARCHIVE_MODE}，期望 600"
if head -c 22 "${ARCHIVE}" | grep -q 'age-encryption.org/v1'; then ok "包内容为 age v1 密文（age-encryption.org/v1 头部）"; else bad "包缺少 age v1 头部"; fi
PLAINTEXT_CNT="$(find "${BKROOT}/pb_data" -maxdepth 1 -name 'pb_data-*.tar.gz' | wc -l)"
[ "${PLAINTEXT_CNT}" -eq 0 ] && ok "备份目录无明文 .tar.gz（默认加密，无兜底泄漏）" || bad "发现 ${PLAINTEXT_CNT} 个明文包"
grep -qF "源: ${SRC_DIR}" "${WORK}/backup-run.log" && ok "env 覆盖生效（备份日志记录的源是临时目录）" || bad "env 覆盖未生效（日志源路径不是临时目录）"
note "包体积 = ${ARCHIVE_BYTES} bytes，SHA-256 = ${ARCHIVE_SHA}"
note "备份日志尾部：$(tail -2 "${WORK}/backup-run.log" | tr '\n' ' ')"

# ------------------------------- 3b. fail-closed（无公钥时拒绝明文） ----
section "3b. 负向：未配置 age 公钥时必须 fail-closed（R4）"
BEFORE_CNT="$(find "${BKROOT}/pb_data" -maxdepth 1 -name 'pb_data-*' | wc -l)"
set +e
env -u BACKUP_AGE_RECIPIENT -u BACKUP_ALLOW_UNENCRYPTED \
    PB_VOLUME_SRC="${SRC_DIR}" BACKUP_ROOT="${BKROOT}" \
    bash "${BACKUP_SCRIPT}" > "${WORK}/backup-nokey.log" 2>&1
NOKEY_RC=$?
set -e
AFTER_CNT="$(find "${BKROOT}/pb_data" -maxdepth 1 -name 'pb_data-*' | wc -l)"
[ "${NOKEY_RC}" -ne 0 ] && ok "无公钥时退出码 ${NOKEY_RC}（拒绝明文备份）" || bad "无公钥时仍返回 0"
[ "${BEFORE_CNT}" = "${AFTER_CNT}" ] && ok "无新增备份文件（未落明文）" || bad "无公钥路径产生了新文件"
grep -q '拒绝生成明文备份' "${WORK}/backup-nokey.log" && ok "日志含 fail-closed 原因" || bad "日志缺少 fail-closed 说明"

# --------------------- 4. 逐字执行权威手册的 canonical 恢复代码块 ----
section "4. 逐字执行 docs/pb-data-backup-restore.md 的 canonical 恢复块"

BLOCK="${WORK}/canonical-restore.sh"
if o2_extract_doc_block "${DOC_BACKUP}" "o2:canonical-restore" "${BLOCK}"; then
    ok "已从权威手册抽出 canonical 恢复块（$(wc -l < "${BLOCK}") 行）"
else
    bad "无法从权威手册抽出 canonical 恢复块"; echo "中止"; exit 1
fi
bash -n "${BLOCK}" && ok "抽出代码块 bash -n 通过" || bad "抽出代码块语法错误"

# 沙箱「当前生产卷」：内容与源库相同，并加一个只存在于现网卷的标记文件，
# 用于证明交换后旧数据被完整保留、不会混入新库。
mkdir -p "${TARGET_DIR}"
cp -a "${SRC_DIR}/." "${TARGET_DIR}/"
printf 'live-only-marker' > "${TARGET_DIR}/LIVE_ONLY.txt"
OLD_DB_SHA="$(sha256sum "${TARGET_DIR}/data.db" | cut -d' ' -f1)"

DRILL_STAMP="DRILL"
T2="$(date +%s%N)"
set +e
VOL_DIR="${VOL_DIR}" BACKUP_PKG="${ARCHIVE}" AGE_KEY_FILE="${KEY_FILE}" \
    STAMP="${DRILL_STAMP}" RESTORE_ROOT="${RESTORE_ROOT}" READY_WAIT=0 \
    bash "${BLOCK}" > "${WORK}/canonical.log" 2>&1
BLOCK_RC=$?
set -e
T3="$(date +%s%N)"
BLOCK_MS=$(( (T3 - T2) / 1000000 ))
[ "${BLOCK_RC}" -eq 0 ] && ok "canonical 恢复块退出码 0（${BLOCK_MS} ms）" || bad "canonical 恢复块退出码 ${BLOCK_RC}（见 ${WORK}/canonical.log）"
note "canonical 输出尾部：$(tail -2 "${WORK}/canonical.log" | tr '\n' ' ')"

PRESERVED="${VOL_DIR}/_data.pre-restore.${DRILL_STAMP}"
[ -s "${TARGET_DIR}/data.db" ] && ok "交换后 _data/data.db 非空（$(stat -c%s "${TARGET_DIR}/data.db") bytes）" || bad "data.db 缺失或为空"
[ "$(find "${TARGET_DIR}" -maxdepth 1 \( -name 'data.db-wal' -o -name 'data.db-shm' \) | wc -l)" -eq 0 ] \
    && ok "交换后无残留 data.db-wal / data.db-shm" || bad "交换后残留 WAL/SHM 文件"
[ "$("${SQLITE_BIN}" "${TARGET_DIR}/data.db" 'PRAGMA integrity_check;')" = "ok" ] \
    && ok "交换后 sqlite3 PRAGMA integrity_check = ok" || bad "交换后 integrity_check 失败"
RESTORED_SHA="$(find "${TARGET_DIR}/storage" -type f ! -name '*.attrs' -exec sha256sum {} \; 2>/dev/null | awk '{print $1}' | sort | head -1)"
[ "${RESTORED_SHA}" = "${SRC_SHA}" ] && ok "交换后附件 SHA-256 与源一致：${RESTORED_SHA}" || bad "附件 SHA 不一致：恢复=${RESTORED_SHA} 源=${SRC_SHA}"
[ ! -e "${TARGET_DIR}/LIVE_ONLY.txt" ] && ok "旧卷标记未混入新 _data（交换干净）" || bad "旧卷标记混入新 _data"
[ -e "${PRESERVED}/LIVE_ONLY.txt" ] && ok "旧 _data 完整保留在 ${PRESERVED##*/}（可回滚）" || bad "保留目录缺少旧卷标记"
[ "$(sha256sum "${PRESERVED}/data.db" | cut -d' ' -f1)" = "${OLD_DB_SHA}" ] \
    && ok "保留目录 data.db 与交换前逐字节一致" || bad "保留目录 data.db 被改动"
[ "$(stat -c %a "${TARGET_DIR}")" = "$(stat -c %a "${PRESERVED}")" ] \
    && ok "新 _data 目录 mode 与旧目录一致（$(stat -c %a "${TARGET_DIR}")）" || bad "新 _data mode 未对齐"
[ -s "${RESTORE_ROOT}/pb_data-${DRILL_STAMP}/data.db" ] && ok "独立恢复目录保留供复查" || bad "独立恢复目录缺失"
[ "$(find "${RESTORE_ROOT}" -name '*.tar' | wc -l)" -eq 0 ] && ok "暂存明文 tar 已删除（不留明文）" || bad "暂存明文 tar 残留"
grep -q '\[docker-stub\] docker stop' "${WORK}/canonical.log" && ok "交换阶段确实执行了 docker stop（桩）" || bad "未观察到 docker stop"
DB_MODE="$(stat -c%a "${TARGET_DIR}/data.db")"
note "恢复后 data.db 权限=${DB_MODE}，属主=$(stat -c '%u:%g' "${TARGET_DIR}/data.db")（${USER}，非 root 环境不做 chown 断言）"

# --------------------------------------- 5. 用 PB 0.22.48 读文章与附件 ----
section "5. 用 PB 0.22.48 隔离实例挂载交换后的 _data，经本地 API 校验"

T4="$(date +%s%N)"
O2_RESTORE_MIGRATIONS="${MIGRATIONS}" python3 "${HERE}/o2_pb_api.py" read \
    --data-dir "${TARGET_DIR}" \
    --expect-title "${POST_TITLE}" \
    --expect-sha "${SRC_SHA}" \
    --email "o2admin@o2.invalid" --password 'O2DrillAdmin!2345' > "${WORK}/read.json"
T5="$(date +%s%N)"
API_MS=$(( (T5 - T4) / 1000000 ))
note "read: $(cat "${WORK}/read.json")"

read -r TITLE_OK SHA_OK POSTS_TOTAL < <(python3 - "${WORK}/read.json" <<'PY'
import json,sys
d=json.load(open(sys.argv[1]))
print("yes" if d["expected_title_present"] else "no",
      "yes" if d["attachment_sha_matches_source"] else "no",
      d["posts_total"])
PY
)
[ "${TITLE_OK}" = "yes" ] && ok "公开 API /api/collections/posts/records 读到演练文章「${POST_TITLE}」" || bad "API 未读到演练文章"
[ "${SHA_OK}" = "yes" ] && ok "API /api/files/media_assets/... 下载附件 SHA-256 与源一致（media_assets 非公开，用 super admin token 读取）" || bad "API 附件 SHA 不一致"
POSTS_DB="$("${SQLITE_BIN}" "${TARGET_DIR}/data.db" 'SELECT count(*) FROM posts;')"
[ "${POSTS_DB}" -ge 1 ] && ok "交换后直连 posts 记录数 = ${POSTS_DB}" || bad "交换后 posts 为空"

RTO_MS=$(( BLOCK_MS + API_MS ))
note "RTO（canonical 解密解包+交换 ${BLOCK_MS} ms + 启动 PB 并 API 校验 ${API_MS} ms）= ${RTO_MS} ms"

# --------------------------------- 6. 负向：错误私钥 / 截断包零改动 ----
section "6. 负向演练：错误私钥与截断包必须在替换目标前失败"

SNAPSHOT() { find "$1" -type f -exec sha256sum {} \; 2>/dev/null | sort; }
VOL_SNAP="$(SNAPSHOT "${VOL_DIR}")"

"${AGE_KEYGEN}" -o "${WORK}/wrong.key" 2>/dev/null
set +e
"${AGE_BIN}" -d -i "${WORK}/wrong.key" "${ARCHIVE}" 2> "${WORK}/wrongkey.log" > "${WORK}/wrongkey.out"
WRONG_RC=$?
set -e
[ "${WRONG_RC}" -ne 0 ] && ok "错误私钥失败（age rc=${WRONG_RC}）：$(head -1 "${WORK}/wrongkey.log")" || bad "错误私钥竟然成功（rc=0）"

TRUNC="${WORK}/truncated.tar.gz.age"
SZ="$(stat -c%s "${ARCHIVE}")"
head -c $(( SZ - 64 )) "${ARCHIVE}" > "${TRUNC}"
set +e
"${AGE_BIN}" -d -i "${KEY_FILE}" "${TRUNC}" 2> "${WORK}/trunc.log" > "${WORK}/trunc.out"
TRUNC_RC=$?
set -e
[ "${TRUNC_RC}" -ne 0 ] && ok "截断包失败（age rc=${TRUNC_RC}）：$(head -1 "${WORK}/trunc.log")" || bad "截断包竟然成功（rc=0）"

[ "${VOL_SNAP}" = "$(SNAPSHOT "${VOL_DIR}")" ] && ok "负向用例后目标卷零改动（无半解包残留）" || bad "负向用例改动了目标卷"

# 文档旧命令负向对照：直接对 .age 用 tar xzf 必须失败
set +e
tar xzf "${ARCHIVE}" -C "${WORK}" >/dev/null 2>&1
DOC_TAR_RC=$?
set -e
[ "${DOC_TAR_RC}" -ne 0 ] && ok "文档旧命令 tar xzf <.tar.gz.age> 失败（rc=${DOC_TAR_RC}）— 证实必须走 age 解密流程" || bad "tar 竟然能直接解开 age 包"

# ------------- 6b. 异常路径加固：保留目录预检（G1）与恶意包成员预检（G4） -------------
section "6b. 异常路径加固：保留目录预检（G1）与恶意包成员预检（G4）"

encrypt_tar_gz() { # <plain.tar.gz> <out.age>
    "${AGE_BIN}" -r "${RECIPIENT}" -o "$2" < "$1"
}

# G1：预存同名保留目录 → 必须在 docker stop 之前失败，目标卷零改动
DUP_VOL="${WORK}/vol-dup"
mkdir -p "${DUP_VOL}/_data" "${DUP_VOL}/_data.pre-restore.DUP"
cp -a "${SRC_DIR}/." "${DUP_VOL}/_data/"
printf 'dup-live-only' > "${DUP_VOL}/_data/LIVE_ONLY.txt"
printf 'dup-stale' > "${DUP_VOL}/_data.pre-restore.DUP/SENTINEL"
DUP_BEFORE="$(SNAPSHOT "${DUP_VOL}")"
set +e
( cd "${WORK}" && VOL_DIR="${DUP_VOL}" BACKUP_PKG="${ARCHIVE}" AGE_KEY_FILE="${KEY_FILE}" \
    STAMP="DUP" RESTORE_ROOT="${WORK}/restore-dup" READY_WAIT=0 bash "${BLOCK}" ) > "${WORK}/dup.log" 2>&1
DUP_RC=$?
set -e
[ "${DUP_RC}" -ne 0 ] && ok "G1 保留目录已存在：提前失败（rc=${DUP_RC}）" || bad "G1 保留目录已存在却继续执行"
if grep -q '\[docker-stub\] docker stop' "${WORK}/dup.log"; then
    bad "G1 自动执行了 docker stop（检查仍在停库后）"
else
    ok "G1 失败发生在 docker stop 之前（未停机）"
fi
[ "${DUP_BEFORE}" = "$(SNAPSHOT "${DUP_VOL}")" ] && ok "G1 目标卷与预存保留目录零改动" || bad "G1 失败路径改动了目标卷/保留目录"

# G4：真实恶意 tar（.. 越界成员）必须被成员预检拒绝，不得进入解包/停库
python3 - "${WORK}/mal-traversal.tar" <<'PY'
import io, sys, tarfile
with tarfile.open(sys.argv[1], "w") as tf:
    ti = tarfile.TarInfo("../G4_ESCAPE.txt")
    data = b"TRAVERSAL-ESCAPED"
    ti.size = len(data)
    tf.addfile(ti, io.BytesIO(data))
PY
gzip -c "${WORK}/mal-traversal.tar" > "${WORK}/mal-traversal.tar.gz"
encrypt_tar_gz "${WORK}/mal-traversal.tar.gz" "${WORK}/mal-traversal.tar.gz.age"
MAL_VOL="${WORK}/vol-mal"
mkdir -p "${MAL_VOL}/_data"
cp -a "${SRC_DIR}/." "${MAL_VOL}/_data/"
printf 'mal-live-only' > "${MAL_VOL}/_data/LIVE_ONLY.txt"
MAL_BEFORE="$(SNAPSHOT "${MAL_VOL}")"
set +e
( cd "${WORK}" && VOL_DIR="${MAL_VOL}" BACKUP_PKG="${WORK}/mal-traversal.tar.gz.age" AGE_KEY_FILE="${KEY_FILE}" \
    STAMP="DRILL-MAL" RESTORE_ROOT="${WORK}/restore-mal" READY_WAIT=0 bash "${BLOCK}" ) > "${WORK}/mal.log" 2>&1
MAL_RC=$?
set -e
[ "${MAL_RC}" -ne 0 ] && ok "G4 恶意包（.. 越界）被拒绝（rc=${MAL_RC}）" || bad "G4 恶意包竟然被接受"
grep -q '拒绝解包' "${WORK}/mal.log" && ok "G4 命中成员预检拒绝（不依赖 tar 默认保护）" || bad "G4 未命中成员预检"
if grep -q '\[docker-stub\] docker stop' "${WORK}/mal.log"; then bad "G4 预检失败前已停止容器"; else ok "G4 拒绝发生在 docker stop 之前"; fi
[ "${MAL_BEFORE}" = "$(SNAPSHOT "${MAL_VOL}")" ] && ok "G4 目标卷零改动" || bad "G4 目标卷被改动"
[ -z "$(find "${WORK}" -name 'G4_ESCAPE.txt' 2>/dev/null)" ] && ok "G4 未写出越界文件（无路径逃逸）" || bad "G4 越界文件被写出"

# G4b（O2-1）：真实 LNKTYPE（硬链接）成员 → 白名单只接受 -/d，必须在解包/停库前拒绝
python3 - "${WORK}/mal-hardlink.tar" <<'PY'
import io, sys, tarfile
with tarfile.open(sys.argv[1], "w") as tf:
    data = b"HARDLINK-ORIGIN"
    origin = tarfile.TarInfo("hardlink-origin.txt")
    origin.size = len(data)
    tf.addfile(origin, io.BytesIO(data))
    alias = tarfile.TarInfo("hardlink-alias.txt")
    alias.type = tarfile.LNKTYPE
    alias.linkname = "hardlink-origin.txt"
    tf.addfile(alias)
PY
gzip -c "${WORK}/mal-hardlink.tar" > "${WORK}/mal-hardlink.tar.gz"
if tar -tvzf "${WORK}/mal-hardlink.tar.gz" | grep -E '^h' >/dev/null; then
    ok "硬链接样本有效：tar -tvzf 含 h 类型成员（真实 LNKTYPE）"
else
    bad "硬链接样本无效：tar -tvzf 不含 h 类型成员"
fi
encrypt_tar_gz "${WORK}/mal-hardlink.tar.gz" "${WORK}/mal-hardlink.tar.gz.age"
HL_VOL="${WORK}/vol-hardlink"
mkdir -p "${HL_VOL}/_data"
cp -a "${SRC_DIR}/." "${HL_VOL}/_data/"
printf 'hardlink-live-only' > "${HL_VOL}/_data/LIVE_ONLY.txt"
HL_BEFORE="$(SNAPSHOT "${HL_VOL}")"
set +e
( cd "${WORK}" && VOL_DIR="${HL_VOL}" BACKUP_PKG="${WORK}/mal-hardlink.tar.gz.age" AGE_KEY_FILE="${KEY_FILE}" \
    STAMP="DRILL-HL" RESTORE_ROOT="${WORK}/restore-hardlink" READY_WAIT=0 bash "${BLOCK}" ) > "${WORK}/hardlink.log" 2>&1
HL_RC=$?
set -e
[ "${HL_RC}" -ne 0 ] && ok "硬链接（LNKTYPE）包被拒绝（rc=${HL_RC}）" || bad "硬链接包竟然被接受"
grep -q '拒绝解包' "${WORK}/hardlink.log" && ok "硬链接包命中成员预检拒绝" || bad "硬链接包未命中成员预检"
if grep -q '\[docker-stub\] docker stop' "${WORK}/hardlink.log"; then bad "硬链接预检失败前已停止容器"; else ok "硬链接拒绝发生在 docker stop 之前"; fi
[ "${HL_BEFORE}" = "$(SNAPSHOT "${HL_VOL}")" ] && ok "硬链接负样本：目标卷零改动" || bad "硬链接负样本改动了目标卷"
[ -z "$(find "${WORK}" -name 'hardlink-alias.txt' 2>/dev/null)" ] && ok "硬链接成员未被解包" || bad "硬链接成员被解包"

# ------------------------------------------------------------------ 汇总 ----
section "演练汇总"
printf 'checks: %d passed, %d failed\n' "${PASS}" "${FAIL}"
note "源目录：${SRC_DIR}（PB 0.22.48 生成，未参与恢复写入）"
note "备份包：${ARCHIVE}（${ARCHIVE_BYTES} bytes, ${ARCHIVE_MODE}, ${ARCHIVE_SHA}）"
note "恢复目标：${TARGET_DIR}（旧数据保留在 ${PRESERVED}）"
note "演练数据均为合成夹具，不可外推为生产备份/RTO 结论"

if [ "${FAIL}" -ne 0 ]; then
    echo "RESULT: FAIL"
    exit 1
fi
echo "RESULT: PASS"
