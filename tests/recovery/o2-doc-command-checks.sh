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
#      成功路径与负向路径（错误私钥/截断包）都符合手册声明；
#   4) 异常路径加固（G1–G4）逐条负向验证：
#      G1 保留目录存在必须在 docker stop 之前判定（未停机、目标零改动）；
#      G2 age 解密成功但 tar 失败时，明文暂存 tar 与部分解包目录必须被清理；
#      G3 交换中 cp 失败必须自动回滚旧 _data、尝试 docker start、保留 cp 原错误码；
#         并逐字执行 §4.5 canonical-rollback 块验证旧数据回位；
#      G4 包成员预检必须显式拒绝绝对路径 / .. 越界 / 链接等非常规成员（真实恶意 tar），
#         不能只依赖 GNU tar 默认保护。
#   5) 中断路径加固（S1）静态 + 注入验证：
#      canonical 块必须有 trap 'exit 130' INT、trap 'exit 143' TERM HUP、SUCCESS 标志，
#      且清理函数用 SUCCESS（不用 rc）决定是否删除「本次新建」的恢复目录；
#      注入 INT/TERM/HUP 到整段脚本：退出码 130/143、无明文 *.tar 残留、
#      新建目录被删、操作员预建目录不被误删、未停库、目标卷零改动；
#      删掉 SUCCESS=1 的截断块跑完 rc=0 仍必须删除本次新建目录（判定看标志不看退出码）。
#   6) ops 摘要块必须能「整段脚本执行」（首行 set -euo pipefail、bash -n 通过），
#      且块内回滚/排查引用写明「权威手册 §4.5 / §8」，不允许裸 § 引用（读者会查错章节）。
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
# O2-1：成员类型必须是白名单（只接受普通文件 / 目录），不能漏掉硬链接 h 等类型
assert_doc "${DOC_BACKUP}" "类型白名单仅 - 与 d" "'^[-d]\$'"
if grep -qF "awk '/^[-dlbcp]/" "${DOC_BACKUP}"; then
    bad "类型预检仍是 awk 黑名单前缀 /^[-dlbcp]/（会漏掉硬链接 h / 套接字 s）"
else
    ok "类型预检已改为白名单（无 awk /^[-dlbcp]/ 黑名单前缀）"
fi
# O2-2：自动回滚不得吞掉 rm 失败；清理失败或残留必须禁止 start 且保留 cp 原码
assert_doc "${DOC_BACKUP}" "回滚清理失败禁止启动" '禁止启动容器'
assert_doc "${DOC_BACKUP}" "回滚回位改用 mv -T" 'mv -T "${PRESERVED_DIR}" "${TARGET_DIR}"'
if grep -qF 'rm -rf "${TARGET_DIR}" || true' "${DOC_BACKUP}"; then
    bad "自动回滚仍用 \`rm -rf \"\${TARGET_DIR}\" || true\` 吞错"
else
    ok "自动回滚不再用 \`|| true\` 吞掉 rm 失败"
fi
# S1：中断处置（信号退出码 / tmux+systemd-run / 中断后检查清单 / SUCCESS 标志）
# 这些是「SSH 断连把恢复打断在交换窗口」时唯一能救命的信息，不能只写在测试里。
assert_doc "${DOC_BACKUP}" "INT 约定退出码 130" '→ **130**'
assert_doc "${DOC_BACKUP}" "TERM/HUP 约定退出码 143" '→ **143**'
assert_doc "${DOC_BACKUP}" "tmux 会话执行" 'tmux new -s pb-restore'
assert_doc "${DOC_BACKUP}" "systemd-run 执行" 'systemd-run --scope'
assert_doc "${DOC_BACKUP}" "SSH 断连 SIGHUP 说明" 'SIGHUP'
assert_doc "${DOC_BACKUP}" "中断后检查清单" '中断后必查'
assert_doc "${DOC_BACKUP}" "中断后禁止直接启动容器" '直接 `docker start`'
assert_doc "${DOC_BACKUP}" "SUCCESS 标志说明" 'SUCCESS=1'
assert_doc "${DOC_BACKUP}" "未验证：SIGKILL/不可捕获场景" 'SIGKILL'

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
    "trap 'exit 130' INT"
    "trap 'exit 143' TERM HUP"
    'PB_UID="$(stat -c %u "${TARGET_DIR}")"'
    'PB_GID="$(stat -c %g "${TARGET_DIR}")"'
    'if [ -e "${PRESERVED_DIR}" ]; then echo "[ERROR] 保留目录已存在（可能上次恢复残留）: ${PRESERVED_DIR}" >&2; exit 1; fi'
    'docker stop "${CONTAINER}"'
    'mv "${TARGET_DIR}" "${PRESERVED_DIR}"'
    'mkdir -p "${TARGET_DIR}"'
    'if cp -a "${RESTORE_DIR}/." "${TARGET_DIR}/"; then'
    '# G3：cp 失败 → 自动回滚旧 _data 并尝试 docker start（退出码保留 cp 原码，不吞错误）'
    'rollback_swap() {'
    '    echo "[ERROR] 拷贝恢复数据失败（cp rc=${cp_rc}），自动回滚旧 _data" >&2'
    '    if ! rm -rf "${TARGET_DIR}" || [ -e "${TARGET_DIR}" ]; then'
    '        echo "[ERROR] 无法清理半拷贝的 ${TARGET_DIR}，禁止启动容器；旧数据仍在 ${PRESERVED_DIR}，按权威手册 §4.5 手工回滚" >&2'
    '    if mv -T "${PRESERVED_DIR}" "${TARGET_DIR}"; then'
    '            echo "[WARN] 已回滚旧 _data 并重启容器；按权威手册 §8 排查后重试（未发生任何数据替换）" >&2'
    '            echo "[ERROR] 自动回滚完成但 docker start 失败，立即按权威手册 §4.5/§8 手工处理" >&2'
    '        echo "[ERROR] 自动回滚失败：旧数据仍在 ${PRESERVED_DIR}，不要直接启动容器，按权威手册 §4.5 手工回滚" >&2'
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

# G1 顺序契约：两份手册的交换块里，「保留目录已存在」检查必须排在 docker stop 之前。
assert_check_before_stop() { # <label> <doc> <marker>
    local label="$1" doc="$2" marker="$3" block="$WORK/order-$1.sh"
    if ! o2_extract_doc_block "${doc}" "${marker}" "${block}"; then
        bad "${label}：无法抽出 ${marker} 块"
        return
    fi
    local chk stop
    chk="$(grep -nF '保留目录已存在' "${block}" | head -1 | cut -d: -f1)"
    stop="$(grep -nF 'docker stop "${CONTAINER}"' "${block}" | head -1 | cut -d: -f1)"
    if [ -n "${chk}" ] && [ -n "${stop}" ] && [ "${chk}" -lt "${stop}" ]; then
        ok "${label}：保留目录检查（行 ${chk}）在 docker stop（行 ${stop}）之前"
    else
        bad "${label}：保留目录检查未前置于 docker stop（chk=${chk:-缺} stop=${stop:-缺}）"
    fi
}
mkdir -p "${WORK}"
assert_check_before_stop "权威手册 canonical-restore" "${DOC_BACKUP}" "o2:canonical-restore"
assert_check_before_stop "运维手册 canonical-swap" "${DOC_OPS}" "o2:canonical-swap"

# S1/ops：交换块必须能「整段脚本执行」——首行 set -euo pipefail，且 § 引用指向权威手册
OPS_BLOCK="${WORK}/canonical-swap.sh"
if o2_extract_doc_block "${DOC_OPS}" "o2:canonical-swap" "${OPS_BLOCK}"; then
    ok "已抽出运维手册 canonical-swap 块（$(wc -l < "${OPS_BLOCK}") 行）"
else
    bad "无法抽出运维手册 canonical-swap 块"
fi
bash -n "${OPS_BLOCK}" && ok "canonical-swap 块可整段执行（bash -n 通过）" || bad "canonical-swap 块语法错误"
OPS_FIRST="$(grep -m1 -vE '^[[:space:]]*$' "${OPS_BLOCK}")"
[ "${OPS_FIRST}" = "set -euo pipefail" ] \
    && ok "canonical-swap 块首行为 set -euo pipefail（整段脚本执行）" \
    || bad "canonical-swap 块首行不是 set -euo pipefail（实际：${OPS_FIRST:-空}）"
grep -qF '权威手册 §4.5' "${OPS_BLOCK}" \
    && ok "交换块回滚路径引用权威手册 §4.5" || bad "交换块回滚引用未指向权威手册 §4.5"
grep -qF '权威手册 §8' "${OPS_BLOCK}" \
    && ok "交换块排查路径引用权威手册 §8" || bad "交换块排查引用未指向权威手册 §8"
if grep -qE '按 §[0-9]' "${OPS_BLOCK}"; then
    bad "交换块仍有裸 §-引用 /按 §[0-9]/（读者会误查运维手册自己的 §8）"
else
    ok "交换块无裸 §-引用（全部写明「权威手册」）"
fi
assert_doc "${DOC_OPS}" "说明必须整段脚本执行" '整段脚本执行'
assert_doc "${DOC_OPS}" "指向权威手册 §4.1.1 中断处置" '§4.1.1'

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

# ======================= 4b. 异常路径加固（G1–G4） =======================
section "4b. 异常路径加固：保留目录预检 / 明文暂存清理 / 拷贝失败回滚 / 包成员预检"

encrypt_tar_gz() { # <plain.tar.gz> <out.age>；用演练公钥把任意 tar.gz 封成 age 包
    "${AGE_BIN}" -r "${RECIPIENT}" -o "$2" < "$1"
}

# ---- G1：保留目录已存在 → 必须在 docker stop 之前失败，目标卷零改动 ----
G1_VOL="${WORK}/vol-g1"
mkdir -p "${G1_VOL}/_data" "${G1_VOL}/_data.pre-restore.G1"
cp -a "${SRC}/." "${G1_VOL}/_data/"
printf 'g1-live-only' > "${G1_VOL}/_data/LIVE_ONLY.txt"
printf 'g1-stale-preserved' > "${G1_VOL}/_data.pre-restore.G1/SENTINEL"
G1_BEFORE="$(SNAPSHOT "${G1_VOL}")"
( cd "${WORK}" && VOL_DIR="${G1_VOL}" BACKUP_PKG="${AGE_PKG}" AGE_KEY_FILE="${WORK}/age.key" \
    STAMP="G1" RESTORE_ROOT="${WORK}/restore-g1" READY_WAIT=0 bash "${BLOCK}" ) > "${WORK}/g1.log" 2>&1
G1_RC=$?
[ "${G1_RC}" -ne 0 ] && ok "G1 保留目录已存在：提前失败（rc=${G1_RC}）" || bad "G1 保留目录已存在却继续执行"
grep -q '保留目录已存在' "${WORK}/g1.log" && ok "G1 失败信息指明保留目录冲突" || bad "G1 缺少保留目录冲突诊断"
if grep -q '\[docker-stub\] docker stop' "${WORK}/g1.log"; then
    bad "G1 自动执行了 docker stop（检查仍在停库后）"
else
    ok "G1 失败发生在 docker stop 之前（未停机）"
fi
[ "${G1_BEFORE}" = "$(SNAPSHOT "${G1_VOL}")" ] && ok "G1 目标卷与预存保留目录零改动" || bad "G1 失败路径改动了目标卷/保留目录"
[ "$(cat "${G1_VOL}/_data.pre-restore.G1/SENTINEL")" = "g1-stale-preserved" ] \
    && ok "G1 预存保留目录内容未被触碰" || bad "G1 预存保留目录被改动"
[ ! -d "${WORK}/restore-g1" ] && ok "G1 预检失败未创建恢复目录（无残留）" || bad "G1 预检失败仍创建了恢复目录"

# ---- G2：age 解密成功、tar 失败 → trap 清理明文暂存 tar 与部分解包目录 ----
G2_VOL="${WORK}/vol-g2"
mkdir -p "${G2_VOL}/_data"
cp -a "${SRC}/." "${G2_VOL}/_data/"
printf 'g2-live-only' > "${G2_VOL}/_data/LIVE_ONLY.txt"
G2_BEFORE="$(SNAPSHOT "${G2_VOL}")"
# 先取出真实明文 tar，截断后重新 gzip，再用演练公钥加密：
# 结果是一个「age 能解开、tar 读到一半就 EOF」的坏包（模拟截断/损坏归档）。
gzip -dc "${PLAIN_PKG}" > "${WORK}/g2-full.tar"
head -c $(( $(stat -c%s "${WORK}/g2-full.tar") * 4 / 10 )) "${WORK}/g2-full.tar" > "${WORK}/g2-half.tar"
gzip -c "${WORK}/g2-half.tar" > "${WORK}/g2-corrupt.tar.gz"
if tar -tzf "${WORK}/g2-corrupt.tar.gz" >/dev/null 2>&1; then
    bad "G2 坏包构造无效：截断后 tar 仍能列出（用例失去意义）"
else
    ok "G2 坏包构造有效：tar 无法完整读取截断归档"
fi
encrypt_tar_gz "${WORK}/g2-corrupt.tar.gz" "${WORK}/g2-corrupt.tar.gz.age"
( cd "${WORK}" && VOL_DIR="${G2_VOL}" BACKUP_PKG="${WORK}/g2-corrupt.tar.gz.age" AGE_KEY_FILE="${WORK}/age.key" \
    STAMP="G2" RESTORE_ROOT="${WORK}/restore-g2" READY_WAIT=0 bash "${BLOCK}" ) > "${WORK}/g2.log" 2>&1
G2_RC=$?
[ "${G2_RC}" -ne 0 ] && ok "G2 解密成功但 tar 失败：非零退出（rc=${G2_RC}）" || bad "G2 坏包竟然恢复成功"
grep -qE '解包失败|无法读取包内 tar 列表' "${WORK}/g2.log" && ok "G2 日志指出 tar 解包失败" || bad "G2 日志缺少 tar 失败诊断"
[ "$(find "${WORK}/restore-g2" -name '*.tar' 2>/dev/null | wc -l)" -eq 0 ] \
    && ok "G2 明文暂存 tar 已被 trap 清理（无明文残留）" || bad "G2 残留明文暂存 tar（敏感数据落盘）"
[ ! -d "${WORK}/restore-g2/pb_data-G2" ] && ok "G2 部分解包目录已被清理（无部分解包残留）" || bad "G2 残留部分解包目录"
if grep -q '\[docker-stub\] docker stop' "${WORK}/g2.log"; then
    bad "G2 在坏包上执行了 docker stop"
else
    ok "G2 失败发生在 docker stop 之前"
fi
[ "${G2_BEFORE}" = "$(SNAPSHOT "${G2_VOL}")" ] && ok "G2 目标卷零改动" || bad "G2 目标卷被改动"

# ---- G3：交换中 cp 失败 → 自动回滚旧 _data、尝试 docker start、保留 cp 原错误码 ----
G3_VOL="${WORK}/vol-g3"
mkdir -p "${G3_VOL}/_data" "${WORK}/failbin"
cp -a "${SRC}/." "${G3_VOL}/_data/"
printf 'g3-live-only' > "${G3_VOL}/_data/LIVE_ONLY.txt"
G3_DB_SHA="$(sha256sum "${G3_VOL}/_data/data.db" | cut -d' ' -f1)"
# 只让交换阶段 copy 步骤失败（ENOSPC=28），模拟磁盘满/权限错误
printf '%s\n' '#!/usr/bin/env bash' 'echo "[fake-cp] simulated ENOSPC" >&2' 'exit 28' > "${WORK}/failbin/cp"
chmod +x "${WORK}/failbin/cp"
( cd "${WORK}" && PATH="${WORK}/failbin:${PATH}" VOL_DIR="${G3_VOL}" BACKUP_PKG="${AGE_PKG}" AGE_KEY_FILE="${WORK}/age.key" \
    STAMP="G3" RESTORE_ROOT="${WORK}/restore-g3" READY_WAIT=0 bash "${BLOCK}" ) > "${WORK}/g3.log" 2>&1
G3_RC=$?
[ "${G3_RC}" -eq 28 ] && ok "G3 cp 失败：退出码保留原错误码（rc=28，未被吞掉）" || bad "G3 cp 失败退出码 ${G3_RC}，未保留 28"
grep -q 'cp rc=28' "${WORK}/g3.log" && ok "G3 日志保留 cp 错误码诊断" || bad "G3 日志缺少 cp 错误码"
grep -q '自动回滚' "${WORK}/g3.log" && ok "G3 自动回滚已触发并有日志" || bad "G3 未输出自动回滚日志"
[ -f "${G3_VOL}/_data/LIVE_ONLY.txt" ] && ok "G3 旧 _data 已自动回到原位（LIVE_ONLY 存在）" || bad "G3 旧 _data 未自动恢复"
[ "$(sha256sum "${G3_VOL}/_data/data.db" | cut -d' ' -f1)" = "${G3_DB_SHA}" ] \
    && ok "G3 自动回滚后 data.db 与交换前逐字节一致" || bad "G3 自动回滚后 data.db 不一致"
[ ! -e "${G3_VOL}/_data.pre-restore.G3" ] && ok "G3 保留目录已被回滚消费（无重复保留目录）" || bad "G3 自动回滚后保留目录仍在"
grep -q '\[docker-stub\] docker start' "${WORK}/g3.log" && ok "G3 自动回滚后尝试启动容器" || bad "G3 自动回滚后未尝试启动容器"
[ "$(find "${WORK}/restore-g3" -name '*.tar' 2>/dev/null | wc -l)" -eq 0 ] \
    && ok "G3 失败路径同样无明文暂存 tar" || bad "G3 失败路径残留明文暂存 tar"

# ---- G3c/G3d：新 _data 删不净（rm 失败 / rm 假成功但目录残留）→ 禁止 start，保留 cp 原码 ----
# 用不可删路径桩证明：旧数据不会被 mv 嵌进半拷贝的 _data，也不会在残缺卷上启动容器。
REAL_RM="$(command -v rm)"
PREP_G3_REFUSE() { # <case>：准备卷 + cp 桩（rm 桩由调用方写入）
    local case_name="$1"
    REF_VOL="${WORK}/vol-${case_name}"
    REF_BIN="${WORK}/failbin-${case_name}"
    REF_TARGET="${REF_VOL}/_data"
    mkdir -p "${REF_VOL}/_data" "${REF_BIN}"
    cp -a "${SRC}/." "${REF_VOL}/_data/"
    printf '%s-live-only' "${case_name}" > "${REF_TARGET}/LIVE_ONLY.txt"
    REF_DB_SHA="$(sha256sum "${REF_TARGET}/data.db" | cut -d' ' -f1)"
    printf '%s\n' '#!/usr/bin/env bash' 'echo "[fake-cp] simulated ENOSPC" >&2' 'exit 28' > "${REF_BIN}/cp"
    chmod +x "${REF_BIN}/cp"
}
ASSERT_ROLLBACK_REFUSED() { # <label> <vol> <log> <rc> <db_sha> <stamp>
    local label="$1" vol="$2" log="$3" rc="$4" db_sha="$5" stamp="$6"
    local target="${vol}/_data" preserved="${vol}/_data.pre-restore.${stamp}"
    [ "${rc}" -eq 28 ] && ok "${label}：保留 cp 原错误码（rc=28）" || bad "${label}：退出码 ${rc}，未保留 28"
    grep -q '禁止启动容器' "${log}" && ok "${label}：日志明确取消启动" || bad "${label}：日志未说明取消启动"
    if grep -q '\[docker-stub\] docker start' "${log}"; then
        bad "${label}：在残缺 _data 上启动了容器"
    else
        ok "${label}：未调用 docker start（未在残缺卷上启动）"
    fi
    [ -f "${preserved}/data.db" ] && ok "${label}：旧 _data 仍完整保留在保留目录" || bad "${label}：保留目录丢失旧 data.db"
    [ "$(sha256sum "${preserved}/data.db" 2>/dev/null | cut -d' ' -f1)" = "${db_sha}" ] \
        && ok "${label}：保留目录 data.db 与交换前逐字节一致" || bad "${label}：保留目录 data.db 被改动"
    [ ! -e "${target}/_data.pre-restore.${stamp}" ] \
        && ok "${label}：未把保留目录嵌进新 _data（无嵌套）" || bad "${label}：旧数据被 mv 嵌进新 _data"
}

# G3c：rm 对目标返回非零（模拟 EPERM/EBUSY）→ 必须放弃 start
PREP_G3_REFUSE g3c G3C
printf '%s\n' '#!/usr/bin/env bash' \
    "for a in \"\$@\"; do if [ \"\$a\" = \"${REF_TARGET}\" ]; then echo '[fake-rm] EPERM: 不可删路径（桩）' >&2; exit 1; fi; done" \
    "exec \"${REAL_RM}\" \"\$@\"" > "${REF_BIN}/rm"
chmod +x "${REF_BIN}/rm"
( cd "${WORK}" && PATH="${REF_BIN}:${PATH}" VOL_DIR="${REF_VOL}" BACKUP_PKG="${AGE_PKG}" AGE_KEY_FILE="${WORK}/age.key" \
    STAMP="G3C" RESTORE_ROOT="${WORK}/restore-g3c" READY_WAIT=0 bash "${BLOCK}" ) > "${WORK}/g3c.log" 2>&1
G3C_RC=$?
ASSERT_ROLLBACK_REFUSED "G3c rm 失败" "${REF_VOL}" "${WORK}/g3c.log" "${G3C_RC}" "${REF_DB_SHA}" "G3C"

# G3d：rm 假成功（返回 0 但目录仍在）→ 残留本身也必须阻断 start
PREP_G3_REFUSE g3d G3D
printf '%s\n' '#!/usr/bin/env bash' \
    "for a in \"\$@\"; do if [ \"\$a\" = \"${REF_TARGET}\" ]; then exit 0; fi; done" \
    "exec \"${REAL_RM}\" \"\$@\"" > "${REF_BIN}/rm"
chmod +x "${REF_BIN}/rm"
( cd "${WORK}" && PATH="${REF_BIN}:${PATH}" VOL_DIR="${REF_VOL}" BACKUP_PKG="${AGE_PKG}" AGE_KEY_FILE="${WORK}/age.key" \
    STAMP="G3D" RESTORE_ROOT="${WORK}/restore-g3d" READY_WAIT=0 bash "${BLOCK}" ) > "${WORK}/g3d.log" 2>&1
G3D_RC=$?
ASSERT_ROLLBACK_REFUSED "G3d rm 后残留" "${REF_VOL}" "${WORK}/g3d.log" "${G3D_RC}" "${REF_DB_SHA}" "G3D"

# ---- G3b：逐字执行 §4.5 canonical-rollback 块，旧数据必须回位 ----
RB="${WORK}/canonical-rollback.sh"
if o2_extract_doc_block "${DOC_BACKUP}" "o2:canonical-rollback" "${RB}"; then
    ok "已抽出 canonical-rollback 块（$(wc -l < "${RB}") 行）"
else
    bad "无法抽出 canonical-rollback 块"
fi
bash -n "${RB}" && ok "canonical-rollback 块 bash -n 通过" || bad "canonical-rollback 块语法错误"
RB_VOL="${WORK}/vol-rb"
mkdir -p "${RB_VOL}/_data" "${RB_VOL}/_data.pre-restore.ROLL"
cp -a "${SRC}/." "${RB_VOL}/_data.pre-restore.ROLL/"
printf 'rollback-live-only' > "${RB_VOL}/_data.pre-restore.ROLL/LIVE_ONLY.txt"
( cd "${WORK}" && VOL_DIR="${RB_VOL}" STAMP="ROLL" CONTAINER="blog-pocketbase" bash "${RB}" ) > "${WORK}/rb.log" 2>&1
RB_RC=$?
[ "${RB_RC}" -eq 0 ] && ok "canonical-rollback 块执行退出码 0" || bad "canonical-rollback 块退出码 ${RB_RC}"
[ -f "${RB_VOL}/_data/LIVE_ONLY.txt" ] && ok "回滚块把旧数据恢复回 _data（LIVE_ONLY 存在）" || bad "回滚块未恢复旧数据"
[ ! -e "${RB_VOL}/_data.pre-restore.ROLL" ] && ok "回滚块消费保留目录（无残留同名目录）" || bad "回滚块后保留目录仍在"
grep -q '\[docker-stub\] docker start' "${WORK}/rb.log" && ok "回滚块调用了 docker start" || bad "回滚块未调用 docker start"

# 人工回滚负向：rm 假成功但目标仍存在时，禁止嵌套恢复或启动空库。
RB_REFUSE_VOL="${WORK}/vol-rb-refuse"
mkdir -p "${RB_REFUSE_VOL}/_data" "${RB_REFUSE_VOL}/_data.pre-restore.REFUSE"
cp -a "${SRC}/." "${RB_REFUSE_VOL}/_data.pre-restore.REFUSE/"
printf 'must-stay-preserved' > "${RB_REFUSE_VOL}/_data.pre-restore.REFUSE/LIVE_ONLY.txt"
REFUSE_RM="${WORK}/rm-refuse"
printf '%s\n' '#!/usr/bin/env bash' 'exit 0' > "${REFUSE_RM}"
chmod +x "${REFUSE_RM}"
REFUSE_BIN="${WORK}/rb-refuse-bin"
mkdir -p "${REFUSE_BIN}"
ln -s "${REFUSE_RM}" "${REFUSE_BIN}/rm"
(
    cd "${WORK}" && PATH="${REFUSE_BIN}:${PATH}" VOL_DIR="${RB_REFUSE_VOL}" \
        STAMP="REFUSE" CONTAINER="blog-pocketbase" bash "${RB}"
) > "${WORK}/rb-refuse.log" 2>&1
RB_REFUSE_RC=$?
[ "${RB_REFUSE_RC}" -ne 0 ] && ok "人工回滚 rm 残留：非零退出" || bad "人工回滚 rm 残留却报告成功"
if grep -q '\[docker-stub\] docker start' "${WORK}/rb-refuse.log"; then
    bad "人工回滚 rm 残留后仍启动容器"
else
    ok "人工回滚 rm 残留：未调用 docker start"
fi
[ -f "${RB_REFUSE_VOL}/_data.pre-restore.REFUSE/LIVE_ONLY.txt" ] \
    && ok "人工回滚失败：旧数据仍在保留目录" || bad "人工回滚失败：保留目录旧数据丢失"
[ ! -e "${RB_REFUSE_VOL}/_data/_data.pre-restore.REFUSE" ] \
    && ok "人工回滚失败：未把保留目录嵌进目标" || bad "人工回滚失败：保留目录被嵌套移动"

# ---- G4：包成员预检（绝对路径 / .. 越界 / 链接）必须显式拒绝，真实恶意 tar 负向 ----
grep -q 'tar -tzf' "${BLOCK}" && ok "canonical 块含包成员列表预检（tar -tzf）" || bad "canonical 块缺少成员列表预检"
grep -q '拒绝解包' "${BLOCK}" && ok "canonical 块对危险成员显式拒绝解包" || bad "canonical 块缺少危险成员拒绝"
grep -q 'GNU tar' "${DOC_BACKUP}" && ok "权威手册说明 GNU tar 依赖/要求" || bad "手册未说明 GNU tar 要求（不能只依赖默认保护）"
LIST_LINE="$(grep -n 'tar -tzf' "${BLOCK}" | head -1 | cut -d: -f1)"
X_LINE="$(grep -n 'tar -xzf' "${BLOCK}" | head -1 | cut -d: -f1)"
if [ -n "${LIST_LINE}" ] && [ -n "${X_LINE}" ] && [ "${LIST_LINE}" -lt "${X_LINE}" ]; then
    ok "成员预检（行 ${LIST_LINE}）前置于解包（行 ${X_LINE}）"
else
    bad "成员预检未前置于解包（list=${LIST_LINE:-缺} extract=${X_LINE:-缺}）"
fi

# 用 Python tarfile 直接构造恶意成员（GNU tar CLI 创建时会清洗名字，造不出样本）
python3 - "${WORK}" <<'PY'
import io, os, sys, tarfile
work = sys.argv[1]

def write_tar(path, members):
    with tarfile.open(path, "w") as tf:
        for name, kind, payload, linkname in members:
            ti = tarfile.TarInfo(name)
            ti.mode = 0o644
            if kind == "file":
                data = payload.encode()
                ti.size = len(data)
                tf.addfile(ti, io.BytesIO(data))
            elif kind == "symlink":
                ti.type = tarfile.SYMTYPE
                ti.linkname = linkname
                tf.addfile(ti)
            elif kind == "hardlink":
                ti.type = tarfile.LNKTYPE
                ti.linkname = linkname
                tf.addfile(ti)

write_tar(os.path.join(work, "mal-traversal.tar"), [
    ("../G4_TRAVERSAL_ESCAPE.txt", "file", "TRAVERSAL-ESCAPED", None),
])
write_tar(os.path.join(work, "mal-absolute.tar"), [
    (os.path.join(work, "G4_ABS_ESCAPE.txt"), "file", "ABSOLUTE-ESCAPED", None),
])
# 真实 LNKTYPE（硬链接）样本：GNU tar -tvzf 首列是 `h`，旧黑名单 /^[-dlbcp]/ 会漏判
write_tar(os.path.join(work, "mal-hardlink.tar"), [
    ("hardlink-origin.txt", "file", "HARDLINK-ORIGIN", None),
    ("hardlink-alias.txt", "hardlink", None, "hardlink-origin.txt"),
])
write_tar(os.path.join(work, "mal-symlink.tar"), [
    ("evil-link", "symlink", None, os.path.join(work, "G4_SYMLINK_TARGET")),
    ("evil-link/PWNED.txt", "file", "SYMLINK-ESCAPED", None),
])
PY

for case_name in traversal absolute hardlink symlink; do
    gzip -c "${WORK}/mal-${case_name}.tar" > "${WORK}/mal-${case_name}.tar.gz"
    if [ "${case_name}" = "hardlink" ]; then
        if tar -tvzf "${WORK}/mal-${case_name}.tar.gz" | grep -E '^h' >/dev/null; then
            ok "G4 hardlink 样本有效：tar -tvzf 含 h 类型成员（真实 LNKTYPE）"
        else
            bad "G4 hardlink 样本无效：tar -tvzf 不含 h 类型成员"
        fi
    fi
    encrypt_tar_gz "${WORK}/mal-${case_name}.tar.gz" "${WORK}/mal-${case_name}.tar.gz.age"
    G4_VOL="${WORK}/vol-g4-${case_name}"
    mkdir -p "${G4_VOL}/_data"
    cp -a "${SRC}/." "${G4_VOL}/_data/"
    printf 'g4-live-%s' "${case_name}" > "${G4_VOL}/_data/LIVE_ONLY.txt"
    G4_BEFORE="$(SNAPSHOT "${G4_VOL}")"
    ( cd "${WORK}" && VOL_DIR="${G4_VOL}" BACKUP_PKG="${WORK}/mal-${case_name}.tar.gz.age" AGE_KEY_FILE="${WORK}/age.key" \
        STAMP="G4-${case_name}" RESTORE_ROOT="${WORK}/restore-g4-${case_name}" READY_WAIT=0 bash "${BLOCK}" ) \
        > "${WORK}/g4-${case_name}.log" 2>&1
    G4_RC=$?
    [ "${G4_RC}" -ne 0 ] && ok "G4 ${case_name}：恶意包被拒绝（rc=${G4_RC}）" || bad "G4 ${case_name}：恶意包竟然被接受"
    grep -q '拒绝解包' "${WORK}/g4-${case_name}.log" && ok "G4 ${case_name}：命中成员预检拒绝" || bad "G4 ${case_name}：未命中成员预检"
    if grep -q '\[docker-stub\] docker stop' "${WORK}/g4-${case_name}.log"; then
        bad "G4 ${case_name}：预检失败前已停止容器"
    else
        ok "G4 ${case_name}：拒绝发生在 docker stop 之前"
    fi
    [ "${G4_BEFORE}" = "$(SNAPSHOT "${G4_VOL}")" ] && ok "G4 ${case_name}：目标卷零改动" || bad "G4 ${case_name}：目标卷被改动"
done
[ -z "$(find "${WORK}" -name 'G4_TRAVERSAL_ESCAPE.txt' 2>/dev/null)" ] && ok "G4 traversal：未写出越界文件" || bad "G4 traversal：越界文件被写出"
[ ! -e "${WORK}/G4_ABS_ESCAPE.txt" ] && ok "G4 absolute：绝对路径成员未落到真实位置" || bad "G4 absolute：绝对路径成员被写出"
[ ! -e "${WORK}/G4_SYMLINK_TARGET/PWNED.txt" ] && ok "G4 symlink：链接目标未被写入" || bad "G4 symlink：链接目标被写入"
# 硬链接（LNKTYPE）同样属于「非常规成员」：白名单只接受 -/d，必须在解包前拒绝
[ -z "$(find "${WORK}" -name 'hardlink-alias.txt' 2>/dev/null)" ] \
    && ok "G4 hardlink：LNKTYPE 成员未被解包" || bad "G4 hardlink：硬链接成员被解包"

# ================ 4c. 中断路径加固（S1：130/143 + SUCCESS 标志） ================
section "4c. 中断路径加固：INT=130 / TERM,HUP=143 / SUCCESS 标志 / 信号清理边界"

# ---- 静态契约：trap 与 SUCCESS 标志必须写在 canonical 块里 ----
grep -qF "trap 'exit 130' INT" "${BLOCK}" \
    && ok "canonical 块：SIGINT → exit 130" || bad "canonical 块缺少 INT → 130 的 trap"
if grep -qE "trap 'exit 143' (TERM HUP|HUP TERM)[[:space:]]*$" "${BLOCK}"; then
    ok "canonical 块：SIGTERM/SIGHUP → exit 143"
else
    bad "canonical 块缺少 TERM/HUP → 143 的 trap"
fi
grep -qF 'trap cleanup_stage EXIT' "${BLOCK}" \
    && ok "canonical 块保留 EXIT 清理 trap" || bad "canonical 块丢失 EXIT 清理 trap"
if grep -qxF 'SUCCESS=0' "${BLOCK}" && grep -qxF 'SUCCESS=1' "${BLOCK}"; then
    ok "canonical 块含 SUCCESS 标志（SUCCESS=0 初始化 / SUCCESS=1 仅成功后置位）"
else
    bad "canonical 块缺少独立成行的 SUCCESS=0 / SUCCESS=1"
fi
CLEANUP_BODY="$(sed -n '/^cleanup_stage()/,/^}/p' "${BLOCK}")"
if printf '%s\n' "${CLEANUP_BODY}" | grep -qF '[ "${SUCCESS}" -ne 1 ]'; then
    ok "清理函数按 SUCCESS 标志判定「未成功」"
else
    bad "清理函数未按 SUCCESS 标志判定（仍可能只认退出码）"
fi
printf '%s\n' "${CLEANUP_BODY}" | grep -qF 'RESTORE_DIR_CREATED' \
    && ok "清理函数仍受 RESTORE_DIR_CREATED 约束（不误删既有目录）" \
    || bad "清理函数丢失 RESTORE_DIR_CREATED 约束（可能误删既有目录）"
if grep -qE '按 §[0-9]' "${BLOCK}"; then
    bad "canonical 块仍有裸 §-引用 /按 §[0-9]/（未写明「权威手册」）"
else
    ok "canonical 块无裸 §-引用（全部写明「权威手册」）"
fi

# ---- 动态：向整段恢复脚本注入中断信号（沙箱内，docker 为桩，不碰生产）----
# 用一个「写出部分明文后挂起」的 age 桩，把信号精确投在「磁盘上有明文、尚未交换」的窗口。
# 注意：必须 set -m 开作业控制——非交互 shell 的后台作业会把 SIGINT 置为 SIG_IGN，
#       不开作业控制根本杀不进 INT 分支（实测 rc=137 且明文残留）。
mkdir -p "${WORK}/sigbin"
cat > "${WORK}/sigbin/age" <<'SIGAGE'
#!/usr/bin/env bash
{ printf '%s %s\n' "$$" "$(ps -o pgid= -p "$$" | tr -d ' ')"; } > "${O2_SIG_MARKER:?}"
printf 'PLAINTEXT-PARTIAL-SHOULD-BE-CLEANED'
exec sleep 60
SIGAGE
chmod +x "${WORK}/sigbin/age"
PLAINTEXT_MARK='PLAINTEXT-PARTIAL-SHOULD-BE-CLEANED'
plaintext_hits() { grep -rl "${PLAINTEXT_MARK}" "$1" 2>/dev/null | wc -l; }
SIG_SNAP() { find "$1" -type f -exec sha256sum {} \; 2>/dev/null | sort; }

run_block_signal() { # <sig> <vol> <root> <stamp> <log>；返回整段脚本的退出码
    local sig="$1" vol="$2" root="$3" stamp="$4" log="$5"
    local marker="${WORK}/sig-marker"
    local i run_pid
    rm -f "${marker}"
    (
        cd "${WORK}" || exit 99
        PATH="${WORK}/sigbin:${PATH}" O2_SIG_MARKER="${marker}" \
        VOL_DIR="${vol}" BACKUP_PKG="${AGE_PKG}" AGE_KEY_FILE="${WORK}/age.key" \
        STAMP="${stamp}" RESTORE_ROOT="${root}" READY_WAIT=0 \
        exec bash "${BLOCK}"
    ) > "${log}" 2>&1 &
    run_pid=$!
    for i in $(seq 1 400); do
        [ -s "${marker}" ] && break
        sleep 0.05
    done
    [ -s "${marker}" ] || echo "[sig] 警告：未观察到 age 注入窗口，直接投递 ${sig}" >&2
    kill -"${sig}" -- -"${run_pid}" 2>/dev/null || kill -"${sig}" "${run_pid}" 2>/dev/null
    for i in $(seq 1 200); do
        kill -0 "${run_pid}" 2>/dev/null || break
        sleep 0.05
    done
    kill -0 "${run_pid}" 2>/dev/null && kill -KILL -- -"${run_pid}" 2>/dev/null
    wait "${run_pid}" 2>/dev/null
    return $?
}

set -m  # 作业控制：让 SIGINT/SIGTERM/SIGHUP 能真正送达整段脚本（见上方注释）

# S1a：SIGINT（Ctrl-C），恢复目录为本次新建 → rc=130，明文清理，新建目录被删
S1A_VOL="${WORK}/vol-s1-int"; mkdir -p "${S1A_VOL}/_data"
cp -a "${SRC}/." "${S1A_VOL}/_data/"; printf 's1-int-live' > "${S1A_VOL}/_data/LIVE_ONLY.txt"
S1A_BEFORE="$(SIG_SNAP "${S1A_VOL}")"
S1A_ROOT="${WORK}/restore-s1-int"
run_block_signal INT "${S1A_VOL}" "${S1A_ROOT}" "S1INT" "${WORK}/s1-int.log"
S1A_RC=$?
[ "${S1A_RC}" -eq 130 ] && ok "S1 INT：整段脚本退出码 130（约定值）" || bad "S1 INT：退出码 ${S1A_RC}，期望 130"
[ "$(find "${S1A_ROOT}" -name '*.tar' 2>/dev/null | wc -l)" -eq 0 ] \
    && ok "S1 INT：明文暂存 tar 已被 trap 清理" || bad "S1 INT：残留明文暂存 tar（敏感数据落盘）"
[ "$(plaintext_hits "${S1A_ROOT}")" -eq 0 ] \
    && ok "S1 INT：恢复根目录内无明文数据残留" || bad "S1 INT：恢复根目录仍含明文数据"
[ ! -d "${S1A_ROOT}/pb_data-S1INT" ] \
    && ok "S1 INT：本次新建的恢复目录已删除（SUCCESS 未置 1）" || bad "S1 INT：本次新建的恢复目录仍存在"
grep -q '\[docker-stub\] docker stop' "${WORK}/s1-int.log" \
    && bad "S1 INT：中断前已停止容器" || ok "S1 INT：中断发生在 docker stop 之前"
[ "${S1A_BEFORE}" = "$(SIG_SNAP "${S1A_VOL}")" ] && ok "S1 INT：目标卷零改动" || bad "S1 INT：目标卷被改动"

# S1b：SIGTERM，恢复目录为操作员预先创建 → rc=143，既有目录与内容不得被误删
S1B_VOL="${WORK}/vol-s1-term"; mkdir -p "${S1B_VOL}/_data"
cp -a "${SRC}/." "${S1B_VOL}/_data/"; printf 's1-term-live' > "${S1B_VOL}/_data/LIVE_ONLY.txt"
S1B_BEFORE="$(SIG_SNAP "${S1B_VOL}")"
S1B_ROOT="${WORK}/restore-s1-term"; mkdir -p "${S1B_ROOT}/pb_data-S1TERM"
printf 'operator-owned-sentinel' > "${S1B_ROOT}/pb_data-S1TERM/OPERATOR.txt"
run_block_signal TERM "${S1B_VOL}" "${S1B_ROOT}" "S1TERM" "${WORK}/s1-term.log"
S1B_RC=$?
[ "${S1B_RC}" -eq 143 ] && ok "S1 TERM：整段脚本退出码 143（约定值）" || bad "S1 TERM：退出码 ${S1B_RC}，期望 143"
[ -f "${S1B_ROOT}/pb_data-S1TERM/OPERATOR.txt" ] \
    && ok "S1 TERM：预先存在的恢复目录未被误删（RESTORE_DIR_CREATED=0）" || bad "S1 TERM：既有恢复目录被误删"
[ "$(cat "${S1B_ROOT}/pb_data-S1TERM/OPERATOR.txt" 2>/dev/null)" = "operator-owned-sentinel" ] \
    && ok "S1 TERM：既有目录内内容未被改动" || bad "S1 TERM：既有目录内容被改动"
[ "$(find "${S1B_ROOT}" -name '*.tar' 2>/dev/null | wc -l)" -eq 0 ] \
    && ok "S1 TERM：既有目录内的明文暂存 tar 也被清理" || bad "S1 TERM：残留明文暂存 tar"
[ "$(plaintext_hits "${S1B_ROOT}")" -eq 0 ] && ok "S1 TERM：无明文数据残留" || bad "S1 TERM：仍有明文残留"
[ "${S1B_BEFORE}" = "$(SIG_SNAP "${S1B_VOL}")" ] && ok "S1 TERM：目标卷零改动" || bad "S1 TERM：目标卷被改动"

# S1c：SIGHUP（SSH 断连等价）→ 143（bash 默认给 129，必须由 trap 归一）
S1C_VOL="${WORK}/vol-s1-hup"; mkdir -p "${S1C_VOL}/_data"
cp -a "${SRC}/." "${S1C_VOL}/_data/"
S1C_ROOT="${WORK}/restore-s1-hup"
run_block_signal HUP "${S1C_VOL}" "${S1C_ROOT}" "S1HUP" "${WORK}/s1-hup.log"
S1C_RC=$?
[ "${S1C_RC}" -eq 143 ] && ok "S1 HUP：整段脚本退出码 143（SSH 断连等价）" || bad "S1 HUP：退出码 ${S1C_RC}，期望 143"
[ "$(find "${S1C_ROOT}" -name '*.tar' 2>/dev/null | wc -l)" -eq 0 ] \
    && ok "S1 HUP：明文暂存 tar 已清理" || bad "S1 HUP：残留明文暂存 tar"
[ "$(plaintext_hits "${S1C_ROOT}")" -eq 0 ] && ok "S1 HUP：无明文数据残留" || bad "S1 HUP：仍有明文残留"

set +m

# S1d：SUCCESS 标志优先于退出码 —— 删掉 SUCCESS=1 的块跑完仍 rc=0，但必须删除本次新建目录
NO_SUCCESS_BLOCK="${WORK}/block-no-success.sh"
sed '/^SUCCESS=1$/d' "${BLOCK}" > "${NO_SUCCESS_BLOCK}"
if [ "$(wc -l < "${NO_SUCCESS_BLOCK}")" -lt "$(wc -l < "${BLOCK}")" ]; then
    ok "S1 SUCCESS：已构造「未置 SUCCESS 的块」（删掉 1 行）"
else
    bad "S1 SUCCESS：块内没有独立成行的 SUCCESS=1，无法构造用例"
fi
S1D_VOL="${WORK}/vol-s1-success"; mkdir -p "${S1D_VOL}/_data"
cp -a "${SRC}/." "${S1D_VOL}/_data/"; printf 's1-success-live' > "${S1D_VOL}/_data/LIVE_ONLY.txt"
S1D_ROOT="${WORK}/restore-s1-success"
( cd "${WORK}" && VOL_DIR="${S1D_VOL}" BACKUP_PKG="${AGE_PKG}" AGE_KEY_FILE="${WORK}/age.key" \
    STAMP="S1SUC" RESTORE_ROOT="${S1D_ROOT}" READY_WAIT=0 bash "${NO_SUCCESS_BLOCK}" ) > "${WORK}/s1-success.log" 2>&1
S1D_RC=$?
[ "${S1D_RC}" -eq 0 ] && ok "S1 SUCCESS：截断块退出码仍为 0（只是没走到 SUCCESS=1）" || bad "S1 SUCCESS：截断块退出码 ${S1D_RC}"
[ ! -d "${S1D_ROOT}/pb_data-S1SUC" ] \
    && ok "S1 SUCCESS：未置 SUCCESS 时新建目录被删（判定依据是标志而非退出码）" \
    || bad "S1 SUCCESS：未置 SUCCESS 仍保留新建目录（判定仍依赖退出码）"
[ "$(find "${S1D_ROOT}" -name '*.tar' 2>/dev/null | wc -l)" -eq 0 ] \
    && ok "S1 SUCCESS：截断块同样不留明文 tar" || bad "S1 SUCCESS：残留明文 tar"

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
