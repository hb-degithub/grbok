#!/usr/bin/env bash
# =============================================================================
# O2 文档契约检查 + canonical 命令逐字执行（tests/recovery/o2-doc-command-checks.sh）
#
# 断言三件事（全部在 mktemp 沙箱内，不触碰生产）：
#   1) 两份手册满足「以 .tar.gz.age 为主流程」的契约：解密、独立目录、退出码、
#      integrity_check、WAL/SHM、属主权限、负向用例、PB 0.22.48 文章/附件 API 验收、
#      演练记录（日期/版本/体积/RTO）、未验证限制；
#   2) docs/OPERATIONS_MANUAL.md 不再含「先 mv _data 再直接解包到不存在目录」等旧命令，
#      且关键交换命令与权威手册逐字一致；
#   3) 权威手册里带 <!-- o2:canonical-restore --> 标记的代码块被**逐字抽出执行**，
#      成功路径与负向路径（错误私钥/截断包）都符合手册声明。
#
# 另有历史缺陷回归：旧的 tar xzf <.age> / mv _data 后直接 tar 必须仍然失败，
# 防止有人把废弃命令重新写回手册。
#
# 用法：bash tests/recovery/o2-doc-command-checks.sh
#   环境变量：O2_TOOLS_DIR（复用工具目录）
# =============================================================================
set -uo pipefail  # 不用 set -e：失败要累计并给出完整报告

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=o2-lib.sh
. "${HERE}/o2-lib.sh"

REPO_ROOT="$(o2_repo_root)"
DOC_BACKUP="${REPO_ROOT}/docs/pb-data-backup-restore.md"
DOC_OPS="${REPO_ROOT}/docs/OPERATIONS_MANUAL.md"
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
[ -x "${AGE_BIN}" ] && ok "age 可用：$("${AGE_BIN}" --version)" || bad "age 不可执行"
[ -x "${SQLITE_BIN}" ] && ok "sqlite3 可用：$("${SQLITE_BIN}" --version | cut -d' ' -f1)" || bad "sqlite3 不可执行"
if [ "${FAIL}" -ne 0 ]; then echo "工具缺失，中止"; exit 2; fi

WORK="$(mktemp -d /tmp/o2-docs.XXXXXX)"
mkdir -p "${WORK}/bin"
ln -sf "${AGE_BIN}" "${WORK}/bin/age"
ln -sf "${SQLITE_BIN}" "${WORK}/bin/sqlite3"
o2_write_docker_stub "${WORK}/bin/docker"
export PATH="${WORK}/bin:${PATH}"
note "沙箱目录：${WORK}（docker 为桩，不会调用真实容器）"

grep_line() { grep -qF "$2" "$1"; }
assert_doc() { # <doc> <label> <literal>
    if grep_line "$1" "$3"; then ok "$2：含 \`$3\`"; else bad "$2：缺少 \`$3\`"; fi
}
assert_doc_absent() { # <doc> <label> <regex>
    if grep -qE "$3" "$1"; then bad "$2：仍存在 /$3/"; else ok "$2：已无 /$3/"; fi
}

# ------------------------------------------- 1. 权威手册静态契约 ----
section "1. docs/pb-data-backup-restore.md 契约"
assert_doc "${DOC_BACKUP}" "主流程产物" 'pb_data-YYYYMMDD-HHMM.tar.gz.age'
assert_doc "${DOC_BACKUP}" "解密命令" 'age -d -i'
assert_doc "${DOC_BACKUP}" "完整性校验" 'PRAGMA integrity_check;'
assert_doc "${DOC_BACKUP}" "WAL 清理" 'data.db-wal'
assert_doc "${DOC_BACKUP}" "SHM 清理" 'data.db-shm'
assert_doc "${DOC_BACKUP}" "交换改名" 'mv "${TARGET_DIR}" "${PRESERVED_DIR}"'
assert_doc "${DOC_BACKUP}" "重建挂载点" 'mkdir -p "${TARGET_DIR}"'
assert_doc "${DOC_BACKUP}" "属主校正" 'chown -R "${PB_UID}:${PB_GID}" "${TARGET_DIR}"'
assert_doc "${DOC_BACKUP}" "权限对齐" 'chmod --reference="${PRESERVED_DIR}" "${TARGET_DIR}"'
assert_doc "${DOC_BACKUP}" "停止容器在解密校验之后" 'docker stop "${CONTAINER}"'
assert_doc "${DOC_BACKUP}" "负向：错误私钥" 'no identity matched'
assert_doc "${DOC_BACKUP}" "负向：截断包" 'failed to decrypt and authenticate'
assert_doc "${DOC_BACKUP}" "明文兜底开关" 'BACKUP_ALLOW_UNENCRYPTED'
assert_doc "${DOC_BACKUP}" "PB 加密 key 一致性" 'PB_ENCRYPTION_KEY'
assert_doc "${DOC_BACKUP}" "文章 API 验收" '/api/collections/posts/records'
assert_doc "${DOC_BACKUP}" "附件 API 验收" '/api/files/'
assert_doc "${DOC_BACKUP}" "PB 版本记录" '0.22.48'
assert_doc "${DOC_BACKUP}" "演练日期记录" '2026-11-28'
assert_doc "${DOC_BACKUP}" "包体积记录" 'bytes'
assert_doc "${DOC_BACKUP}" "RTO 记录" 'RTO'
assert_doc "${DOC_BACKUP}" "未验证：容器 entrypoint" 'entrypoint'
assert_doc "${DOC_BACKUP}" "未验证：生产容量" '容量'
assert_doc "${DOC_BACKUP}" "回滚步骤" '_data.pre-restore'
if grep -qE '^<!-- o2:canonical-restore:start -->' "${DOC_BACKUP}" \
   && grep -qE '^<!-- o2:canonical-restore:end -->' "${DOC_BACKUP}"; then
    ok "canonical-restore 标记完整"
else
    bad "canonical-restore 标记缺失"
fi
assert_doc_absent "${DOC_BACKUP}" "无「清空生产卷再解包」命令" 'rm +-rf +[^ ]*blog_pb_data/_data/\*'

# ------------------------------------------- 2. 运维手册契约与同步 ----
section "2. docs/OPERATIONS_MANUAL.md 契约与两份手册同步"
assert_doc "${DOC_OPS}" "指向权威手册" 'pb-data-backup-restore.md'
assert_doc "${DOC_OPS}" "加密产物" '.tar.gz.age'
assert_doc "${DOC_OPS}" "解密命令" 'age -d -i'
assert_doc "${DOC_OPS}" "WAL/SHM 说明" 'data.db-wal'
assert_doc_absent "${DOC_OPS}" "无 mv _data → _data.old 旧命令" 'mv +/var/lib/docker/volumes/blog_pb_data/_data +/var/lib/docker/volumes/blog_pb_data/_data\.old'
assert_doc_absent "${DOC_OPS}" "无 tar -xzf 直接解到 _data/" 'tar +-xzf +[^ ]* +-C +/var/lib/docker/volumes/blog_pb_data/_data/?'
assert_doc_absent "${DOC_OPS}" "无 tar -tzf pb_data-日期 旧校验" 'tar +-tzf +pb_data-\$\(date'
assert_doc_absent "${DOC_OPS}" "无清空生产卷命令" 'rm +-rf +"?/var/lib/docker/volumes/blog_pb_data/_data'

SYNC_LINES=(
    'PB_UID="$(stat -c %u "${TARGET_DIR}")"'
    'PB_GID="$(stat -c %g "${TARGET_DIR}")"'
    'docker stop "${CONTAINER}"'
    'if [ -e "${PRESERVED_DIR}" ]; then echo "[ERROR] 保留目录已存在: ${PRESERVED_DIR}" >&2; exit 1; fi'
    'mv "${TARGET_DIR}" "${PRESERVED_DIR}"'
    'mkdir -p "${TARGET_DIR}"'
    'cp -a "${RESTORE_DIR}/." "${TARGET_DIR}/"'
    'chown -R "${PB_UID}:${PB_GID}" "${TARGET_DIR}"'
    'chmod --reference="${PRESERVED_DIR}" "${TARGET_DIR}"'
    'docker start "${CONTAINER}"'
)
for line in "${SYNC_LINES[@]}"; do
    in_backup=0; in_ops=0
    grep -qxF "${line}" "${DOC_BACKUP}" && in_backup=1
    grep -qxF "${line}" "${DOC_OPS}" && in_ops=1
    if [ "${in_backup}" = "1" ] && [ "${in_ops}" = "1" ]; then
        ok "同步：两份手册都含 \`${line}\`"
    else
        bad "同步缺失（backup=${in_backup} ops=${in_ops}）：${line}"
    fi
done

# --------------------------------- 3. 沙箱：构造源 + 真实加密备份 ----
section "3. 沙箱构造真实加密备份（scripts/backup-pb-data.sh，env 覆盖路径）"
SRC="${WORK}/source/_data"
BKROOT="${WORK}/backups"
mkdir -p "${SRC}/storage/col1/rec1"
"${SQLITE_BIN}" "${SRC}/data.db" \
    "CREATE TABLE posts(id TEXT PRIMARY KEY, title TEXT); INSERT INTO posts VALUES('p1','O2 文档契约文章');"
printf 'doc-contract-attachment' > "${SRC}/storage/col1/rec1/a.png"
ORIG_SHA="$(sha256sum "${SRC}/storage/col1/rec1/a.png" | cut -d' ' -f1)"

"${AGE_KEYGEN}" -o "${WORK}/age.key" 2>/dev/null
chmod 600 "${WORK}/age.key"
RECIPIENT="$("${AGE_KEYGEN}" -y "${WORK}/age.key")"
PB_VOLUME_SRC="${SRC}" BACKUP_ROOT="${BKROOT}" BACKUP_AGE_RECIPIENT="${RECIPIENT}" \
    bash "${BACKUP_SCRIPT}" > "${WORK}/backup.log" 2>&1
BK_RC=$?
AGE_PKG="$(find "${BKROOT}/pb_data" -maxdepth 1 -name 'pb_data-*.tar.gz.age' -print -quit)"
[ "${BK_RC}" -eq 0 ] && ok "备份脚本退出码 0" || bad "备份脚本退出码 ${BK_RC}"
[ -n "${AGE_PKG}" ] && ok "生成加密包：$(basename "${AGE_PKG}")" || bad "未生成 .tar.gz.age"
if [ -z "${AGE_PKG}" ]; then echo "无加密包，中止"; exit 1; fi
note "包体积 $(stat -c%s "${AGE_PKG}") bytes，SHA-256 $(sha256sum "${AGE_PKG}" | cut -d' ' -f1)"

# 明文包（仅用于历史缺陷回归）
PB_VOLUME_SRC="${SRC}" BACKUP_ROOT="${WORK}/backups-plain" BACKUP_ALLOW_UNENCRYPTED=1 \
    bash "${BACKUP_SCRIPT}" > "${WORK}/backup-plain.log" 2>&1
PLAIN_PKG="$(find "${WORK}/backups-plain/pb_data" -maxdepth 1 -name 'pb_data-*.tar.gz' -print -quit)"
[ -n "${PLAIN_PKG}" ] && ok "明文兜底包已生成（仅回归用）" || bad "未生成明文兜底包"

# --------------------------------- 4. 逐字执行 canonical 恢复代码块 ----
section "4. 逐字执行权威手册 canonical-restore 代码块"
BLOCK="${WORK}/canonical-restore.sh"
if o2_extract_doc_block "${DOC_BACKUP}" "o2:canonical-restore" "${BLOCK}"; then
    ok "已从文档抽出可执行代码块（$(wc -l < "${BLOCK}") 行）"
else
    bad "无法从文档抽出 canonical-restore 代码块"
fi
bash -n "${BLOCK}" && ok "抽出的代码块语法通过（bash -n）" || bad "抽出的代码块语法错误"

VOL="${WORK}/vol"
mkdir -p "${VOL}/_data"
cp -a "${SRC}/." "${VOL}/_data/"
printf 'live-only-marker' > "${VOL}/_data/LIVE_ONLY.txt"
OLD_DB_SHA="$(sha256sum "${VOL}/_data/data.db" | cut -d' ' -f1)"

VOL_DIR="${VOL}" BACKUP_PKG="${AGE_PKG}" AGE_KEY_FILE="${WORK}/age.key" \
    STAMP="DOCTEST" RESTORE_ROOT="${WORK}/restore" READY_WAIT=0 \
    bash "${BLOCK}" > "${WORK}/canonical.log" 2>&1
BLOCK_RC=$?
[ "${BLOCK_RC}" -eq 0 ] && ok "canonical 代码块执行退出码 0" || bad "canonical 代码块退出码 ${BLOCK_RC}（见 ${WORK}/canonical.log）"

TARGET="${VOL}/_data"; PRESERVED="${VOL}/_data.pre-restore.DOCTEST"
[ -s "${TARGET}/data.db" ] && ok "交换后 _data/data.db 存在" || bad "交换后 _data/data.db 缺失"
[ "$("${SQLITE_BIN}" "${TARGET}/data.db" 'SELECT count(*) FROM posts;')" -ge 1 ] \
    && ok "交换后 posts 记录数 ≥ 1" || bad "交换后 posts 为空"
[ "$("${SQLITE_BIN}" "${TARGET}/data.db" 'PRAGMA integrity_check;')" = "ok" ] \
    && ok "交换后 integrity_check = ok" || bad "交换后 integrity_check 失败"
[ "$(find "${TARGET}" -maxdepth 1 \( -name 'data.db-wal' -o -name 'data.db-shm' \) | wc -l)" -eq 0 ] \
    && ok "交换后无 -wal/-shm" || bad "交换后残留 -wal/-shm"
[ -e "${TARGET}/LIVE_ONLY.txt" ] && bad "旧数据标记混入新 _data" || ok "旧数据标记未混入新 _data"
[ -e "${PRESERVED}/LIVE_ONLY.txt" ] && ok "旧 _data 完整保留在 _data.pre-restore.DOCTEST" || bad "未找到保留目录中的旧数据标记"
[ "$(sha256sum "${PRESERVED}/data.db" | cut -d' ' -f1)" = "${OLD_DB_SHA}" ] \
    && ok "保留目录中的 data.db 与交换前逐字节一致" || bad "保留目录 data.db 被改动"
[ "$(stat -c %a "${TARGET}")" = "$(stat -c %a "${PRESERVED}")" ] \
    && ok "新 _data 目录 mode 与旧目录一致（$(stat -c %a "${TARGET}")）" || bad "新 _data mode 未对齐"
[ -d "${WORK}/restore/pb_data-DOCTEST" ] && ok "独立恢复目录保留（可复查后再删）" || bad "独立恢复目录缺失"
[ "$(find "${WORK}/restore" -name '*.tar' | wc -l)" -eq 0 ] && ok "暂存明文 tar 已删除" || bad "暂存明文 tar 残留"
[ "$(sha256sum "${TARGET}/storage/col1/rec1/a.png" | cut -d' ' -f1)" = "${ORIG_SHA}" ] \
    && ok "附件 SHA-256 与源一致" || bad "附件 SHA-256 不一致"
grep -q '\[docker-stub\] docker stop' "${WORK}/canonical.log" && ok "交换阶段确实调用了 docker stop" || bad "未观察到 docker stop"

# 负向：错误私钥 / 截断包 → 必须在 docker stop 之前失败，生产卷零改动
SNAPSHOT() { find "$1" -type f -exec sha256sum {} \; 2>/dev/null | sort; }
VOL_SNAP="$(SNAPSHOT "${VOL}")"
"${AGE_KEYGEN}" -o "${WORK}/wrong.key" 2>/dev/null

for case_name in wrongkey truncated; do
    NEG_PKG="${AGE_PKG}"; NEG_KEY="${WORK}/age.key"
    if [ "${case_name}" = "wrongkey" ]; then
        NEG_KEY="${WORK}/wrong.key"
    else
        NEG_PKG="${WORK}/truncated.tar.gz.age"
        head -c $(( $(stat -c%s "${AGE_PKG}") - 64 )) "${AGE_PKG}" > "${NEG_PKG}"
    fi
    (
        cd "${WORK}" && VOL_DIR="${VOL}" BACKUP_PKG="${NEG_PKG}" AGE_KEY_FILE="${NEG_KEY}" \
            STAMP="NEG-${case_name}" RESTORE_ROOT="${WORK}/restore-neg-${case_name}" READY_WAIT=0 \
            bash "${BLOCK}"
    ) > "${WORK}/neg-${case_name}.log" 2>&1
    NEG_RC=$?
    [ "${NEG_RC}" -ne 0 ] && ok "负向 ${case_name}: 代码块非零退出（rc=${NEG_RC}）" || bad "负向 ${case_name}: 竟然成功"
    grep -q '\[docker-stub\] docker stop' "${WORK}/neg-${case_name}.log" \
        && bad "负向 ${case_name}: 在失败前就调用了 docker stop" \
        || ok "负向 ${case_name}: 失败发生在 docker stop 之前"
done
[ "${VOL_SNAP}" = "$(SNAPSHOT "${VOL}")" ] && ok "负向用例后生产卷零改动" || bad "负向用例改动了生产卷"

# --------------------------------- 5. 历史缺陷回归（废弃命令必须仍失败） ----
section "5. 历史缺陷回归：废弃命令必须仍然失败"
LEGACY="${WORK}/legacy"
mkdir -p "${LEGACY}/_data/storage"
"${SQLITE_BIN}" "${LEGACY}/_data/data.db" "CREATE TABLE posts(id TEXT PRIMARY KEY);"
printf 'live' > "${LEGACY}/_data/storage/a.png"
mv "${LEGACY}/_data" "${LEGACY}/_data.old"
tar -xzf "${PLAIN_PKG}" -C "${LEGACY}/_data/" > "${WORK}/legacy-tar.log" 2>&1
LEGACY_RC=$?
[ "${LEGACY_RC}" -ne 0 ] && ok "旧写法 mv _data → tar -C _data/ 仍失败（rc=${LEGACY_RC}）" || bad "旧写法竟然成功"
[ ! -d "${LEGACY}/_data" ] && ok "旧写法失败后 _data 确实不存在（后果与缺陷报告一致）" || bad "旧写法未复现目录缺失"
mkdir -p "${LEGACY}/_data"
tar -xzf "${PLAIN_PKG}" -C "${LEGACY}/_data/" >/dev/null 2>&1 \
    && ok "对照组：先 mkdir 再解包成功（证明根因是目录缺失）" || bad "对照组失败（包可能损坏）"
tar xzf "${AGE_PKG}" -C "${LEGACY}" > "${WORK}/legacy-age.log" 2>&1
AGE_TAR_RC=$?
[ "${AGE_TAR_RC}" -ne 0 ] && ok "对 .tar.gz.age 直接 tar xzf 仍失败（rc=${AGE_TAR_RC}）" || bad "tar 竟能解开 age 包"

# ------------------------------------------------------------------ 汇总 ----
section "汇总"
printf 'checks: %d passed, %d failed\n' "${PASS}" "${FAIL}"
printf 'docs: %s\n      %s\n' "${DOC_BACKUP}" "${DOC_OPS}"
if [ "${FAIL}" -ne 0 ]; then echo "RESULT: FAIL"; exit 1; fi
echo "RESULT: PASS"
