# pb_data 备份与恢复手册

> 适用范围：生产服务器 `root@47.115.134.238`（PocketBase 容器 `blog-pocketbase`，数据卷 `blog_pb_data`）
> 最后更新：2026-11-28
> 权威性：**本文是 pb_data 备份 / 恢复的唯一权威步骤**；`docs/OPERATIONS_MANUAL.md` §4 只保留摘要并指向本文。
> 演练证据：`.superpowers/sdd/reports/O2-report.md`（真实加密备份 → 隔离恢复 → PB 0.22.48 API 验收 → 负向用例）

## 1. 备份概览

| 项 | 说明 |
|---|---|
| 备份脚本 | `/opt/hlydwz-blog/scripts/backup-pb-data.sh`（仓库 `scripts/backup-pb-data.sh`，部署时 `chmod 700`） |
| 备份目录 | `/opt/hlydwz-blog/backups/pb_data/`（`700`） |
| 备份文件（主流程） | **`pb_data-YYYYMMDD-HHMM.tar.gz.age`（age 加密，默认产物）** |
| 明文兜底 | `pb_data-YYYYMMDD-HHMM.tar.gz`，**只有显式 `BACKUP_ALLOW_UNENCRYPTED=1` 才会生成**，仅供本地排障 |
| 调度 | root crontab 每日 `03:30` |
| 保留策略 | 最近 **14 天** 滚动删除（同时覆盖 `.tar.gz` 与 `.tar.gz.age`） |
| 日志 | `/opt/hlydwz-blog/backups/backup.log`（上限 5000 行自动裁剪） |
| 加解密工具 | `age`（服务器上必须可用，否则脚本 fail-closed 拒绝备份） |
| 在线快照工具 | 宿主机 `sqlite3`（`.backup`，SQLite Online Backup API） |

### 1.1 备份内容

- `data.db`：PocketBase 主数据库（SQLite，由 `sqlite3 .backup` 生成的**一致性快照**，WAL 已合并，无需停服）。
- `storage/`：PocketBase 文件上传目录（附件原样复制）。
- 不包含 `pb_migrations/` 与 `pb_hooks/`（容器内是只读挂载，来自代码仓库，用代码版本还原）。

### 1.2 备份方式说明

- 宿主机已有 `sqlite3`，`.backup` 使用 SQLite Online Backup API，WAL 模式下可安全在线备份，**无需停止 PocketBase**。
- PB 0.22 容器（Alpine）内**无 sqlite3**，故不在容器内备份。
- `POST /api/backups` 需要 super admin 凭证，存在明文凭证落脚本的风险，未采用。
- **R4 安全加固后默认加密**：包内包含 TOTP 密钥、SMTP 密码、用户邮箱等敏感数据，`age` 加密 + 文件 `600` + 目录 `700`。未配置公钥（`BACKUP_AGE_RECIPIENT`）或未安装 `age` 时，脚本**退出非零并拒绝生成明文备份**——这是预期行为，不是故障。

## 2. 手动执行备份与校验

```bash
# 1) 执行备份（服务器 root）
/opt/hlydwz-blog/scripts/backup-pb-data.sh
echo "exit=$?"

# 2) 退出码必须为 0，日志出现「备份完成」
tail -5 /opt/hlydwz-blog/backups/backup.log

# 3) 确认产物是 .tar.gz.age（不会出现明文 .tar.gz）
ls -l --time-style=+%F_%T /opt/hlydwz-blog/backups/pb_data/

# 4) 文件名、权限、age 头部、体积、SHA-256
PKG="$(ls -t /opt/hlydwz-blog/backups/pb_data/pb_data-*.tar.gz.age | head -1)"
stat -c '%n mode=%a size=%s bytes' "$PKG"
head -c 22 "$PKG" | grep -q 'age-encryption.org/v1' && echo "AGE_HEADER_OK"
sha256sum "$PKG"
```

可解密性抽查（**只读**，不解包到磁盘）：

前置：私钥文件放在服务器 `/root/.age/pb-backup.key`（`600`、`root:root`，**不要放在仓库或备份目录**）；
公钥以 `BACKUP_AGE_RECIPIENT=age1...` 形式提供给备份脚本（root crontab 顶部设置，或 `/etc/cron.d` 中显式写出）。
私钥只以文件路径出现在 `age -d -i` 中，绝不内联到命令行、日志或脚本。

```bash
# 私钥文件必须已 root 放置且权限 600；-i 只传文件路径，密钥内容绝不进入命令行/日志
ls -l /root/.age/pb-backup.key          # 期望 -rw------- root root
age -d -i /root/.age/pb-backup.key "$PKG" | tar -tzf - | grep -E '(^|/)data\.db$'
echo "pipe_status=${PIPESTATUS[*]}"     # 期望 "0 0"
```

### 2.1 明文兜底（仅本地排障，禁止用于生产保留）

```bash
BACKUP_ALLOW_UNENCRYPTED=1 /opt/hlydwz-blog/scripts/backup-pb-data.sh
# 用完后立刻删除明文包，并重新生成加密包
```

生产 crontab **不得**设置 `BACKUP_ALLOW_UNENCRYPTED=1`；明文包会让 TOTP 密钥、SMTP 密码裸奔。

### 2.2 脚本的可测路径覆盖（不改脚本副本）

脚本的源/目标路径支持同名环境变量覆盖，默认值不变，仅供演练/测试使用：

```bash
PB_VOLUME_SRC=/path/to/fake/_data BACKUP_ROOT=/path/to/fake/backups \
  BACKUP_AGE_RECIPIENT="age1..." bash scripts/backup-pb-data.sh
```

脚本同时有 fail-closed 路径守卫：只接受绝对路径，拒绝 `/`，拒绝备份源位于备份根目录内。

## 3. 恢复原则（先读，再动手）

1. **先解密解包 + 校验，后停库**：解密、解包、`integrity_check` 全部在**独立新目录**完成，全程容器仍在运行、生产卷分毫未动。
2. **绝不先清空生产卷再解密**：旧文档的 `mv _data _data.old` 后直接 `tar -C _data/`（目录已不存在）会解包失败；若此时启动容器，PB 会在空目录重建库，现场表现为「数据全丢」。
3. **保留可回滚副本**：旧 `_data` 整体改名为 `_data.pre-restore.<时间戳>`，与加密备份包一起构成两级回滚点；验收通过前不得删除。
4. **WAL/SHM 不残留**：恢复目录不得出现 `data.db-wal` / `data.db-shm`，否则 SQLite 可能复用旧 WAL 造成数据混乱。
5. **属主/权限按现网实测**：不硬编码 `1000:1000`。自建镜像 `pocketbase:0.22.48-hlydwz` 的 Dockerfile 没有 `USER` 指令，实际运行用户以现网 `stat` 结果为准，恢复时沿用旧 `_data` 的 uid/gid 与目录 mode。
6. **私钥只以文件路径传入**：`age -d -i <文件>`，权限 `600`；不要在命令行内联密钥内容，不要 `echo`/`cat` 私钥，不要写进脚本或 crontab。
7. **`PB_ENCRYPTION_KEY` 必须与备份时一致**：加密的 settings（SMTP 密码、TOTP 等）依赖该 key 解密；key 不一致时数据库完整性正常，但设置类密文不可读。
8. **版本对齐**：恢复目标必须是 PocketBase **0.22.48**（`docker run` 使用的 `pocketbase:0.22.48-hlydwz`），低版本打开高版本 schema 可能触发迁移或失败。
9. **交换前预检保留目录不存在（G1）**：`_data.pre-restore.<stamp>` 已存在（同 STAMP 重跑或上次残留）时，必须在**解密/停库之前**失败。否则会出现「容器已停、检查才报错」的停机事故；此时**不要**直接 `docker start`，按 §4.5 处置。
10. **失败路径不留明文（G2）**：明文暂存 tar 与本次新建的恢复目录由 `trap` 在非零退出时清理，避免完整明文 `data.db` 留在磁盘。
11. **包成员预检，不依赖 tar 默认行为（G4）**：解包前用 `tar -tzf` / `tar -tvzf` 显式拒绝绝对路径、`..` 越界、符号/硬链接与设备等非常规成员。类型判定是**白名单**：第一列只接受普通文件 `-` 与目录 `d`，硬链接 `h`、符号链接 `l`、设备 `b`/`c`、管道 `p`、套接字 `s`、未知 `?` 一律拒绝（旧的 `/^[-dlbcp]/` 黑名单漏掉 `h`，已废弃）。依赖 **GNU tar**（演练 1.35）；GNU tar 的默认保护只是兜底，不是流程保证。
12. **交换失败自动回滚（G3/G3b）**：`cp -a` 失败时脚本自动把旧 `_data` 移回原位并尝试 `docker start`，且**保留 cp 原始退出码**。回位前必须先删净半拷贝的新 `_data`：`rm -rf` 失败或删后目录仍残留时**禁止启动**（否则 `mv` 会把旧数据嵌进残留目录，变成 `_data/_data.pre-restore.*`），旧数据留在保留目录，按 §4.5 手工回滚。回位使用 `mv -T`，目标存在即失败。

## 4. 恢复主流程（生产，权威命令）

### 4.1 一键执行块（解密 → 解包到独立目录 → 校验 → 停库交换 → 启动）

> 该代码块由 `tests/recovery/o2-backup-restore-drill.sh` 与 `o2-doc-command-checks.sh` **逐字抽取执行**，
> 演练已用同一份命令跑通；不要只改文档不改测试（改了两边一起跑）。
> 块内已内置异常路径加固：G1 保留目录预检（停库前）、包成员预检（绝对路径/`..`/链接，类型白名单仅 `-`/`d`，依赖 GNU tar）、
> G2 `trap` 失败清理（明文暂存 tar 与部分解包目录）、G3/G3b `cp` 失败自动回滚（删净失败则禁止 start，保留 cp 原退出码，`mv -T` 回位）、
> S1 中断归一（`INT`→130、`TERM`/`HUP`→143，`SUCCESS` 标志决定是否删除本次新建的恢复目录）。

<!-- o2:canonical-restore:start -->
```bash
set -euo pipefail

# ---- 变量（生产默认值；演练用同名环境变量覆盖，不要改脚本文本）----
VOL_DIR="${VOL_DIR:-/var/lib/docker/volumes/blog_pb_data}"
BACKUP_PKG="${BACKUP_PKG:?请先设置 BACKUP_PKG=<备份包>.tar.gz.age}"
AGE_KEY_FILE="${AGE_KEY_FILE:?请先设置 AGE_KEY_FILE=<age 私钥文件>}"
STAMP="${STAMP:-$(date +%Y%m%d-%H%M%S)}"
RESTORE_ROOT="${RESTORE_ROOT:-/opt/hlydwz-blog/restore}"
RESTORE_DIR="${RESTORE_DIR:-${RESTORE_ROOT}/pb_data-${STAMP}}"
TARGET_DIR="${VOL_DIR}/_data"
PRESERVED_DIR="${VOL_DIR}/_data.pre-restore.${STAMP}"
CONTAINER="${CONTAINER:-blog-pocketbase}"
READY_WAIT="${READY_WAIT:-5}"

# ---- 0. 预检：只读检查，不碰生产卷 ----
[ -f "${BACKUP_PKG}" ] || { echo "[ERROR] 备份包不存在: ${BACKUP_PKG}" >&2; exit 1; }
[ -f "${AGE_KEY_FILE}" ] || { echo "[ERROR] 私钥文件不存在: ${AGE_KEY_FILE}" >&2; exit 1; }
[ "$(stat -c %a "${AGE_KEY_FILE}")" = "600" ] || { echo "[ERROR] 私钥权限必须为 600" >&2; exit 1; }
command -v age >/dev/null && command -v sqlite3 >/dev/null || { echo "[ERROR] 缺少 age 或 sqlite3" >&2; exit 1; }
head -c 22 "${BACKUP_PKG}" | grep -q 'age-encryption.org/v1' || { echo "[ERROR] ${BACKUP_PKG} 不是 age 密文" >&2; exit 1; }
[ -d "${TARGET_DIR}" ] || { echo "[ERROR] 生产卷目录不存在: ${TARGET_DIR}" >&2; exit 1; }
# G1：保留目录必须尚不存在——在解密/停库前判定，避免「停机后才发现冲突」把服务留在停止态
if [ -e "${PRESERVED_DIR}" ]; then echo "[ERROR] 保留目录已存在（可能上次恢复残留）: ${PRESERVED_DIR}" >&2; exit 1; fi

# ---- 1. 解密到暂存 tar（单独核对 age 退出码；此时容器仍在运行、生产卷未动）----
umask 077
mkdir -p "${RESTORE_ROOT}"
RESTORE_DIR_CREATED=0
if [ ! -d "${RESTORE_DIR}" ]; then mkdir -p "${RESTORE_DIR}"; RESTORE_DIR_CREATED=1; fi
STAGE_TAR="${RESTORE_DIR}/pb_data-${STAMP}.tar"
MEMBER_LIST="${RESTORE_ROOT}/members-${STAMP}.txt"
MEMBER_TYPES="${RESTORE_ROOT}/members-types-${STAMP}.txt"

# G2/S1：任何非零退出都删除明文暂存 tar；本次新建的恢复目录只在「未成功」时整体删除（不留部分解包明文）
#         SUCCESS=1 必须等整段流程跑完才设置；预先存在的恢复目录永不删除
SUCCESS=0
cleanup_stage() {
    local rc=$?
    set +e   # 清理本身失败不得改变原始退出码
    rm -f "${STAGE_TAR}" "${MEMBER_LIST}" "${MEMBER_TYPES}" 2>/dev/null || true
    if [ "${SUCCESS}" -ne 1 ] && [ "${RESTORE_DIR_CREATED}" = "1" ]; then rm -rf "${RESTORE_DIR}" 2>/dev/null || true; fi
    exit "${rc}"
}
# S1：中断信号转成约定退出码（INT→130，TERM/HUP→143），再交给 EXIT trap 清理明文。
#     只认退出码不够用：被 SIGINT 打断时 bash 可能带着 $?=0 进 EXIT trap，会把本次新建的恢复目录留下。
trap 'exit 130' INT
trap 'exit 143' TERM HUP
trap cleanup_stage EXIT

age -d -i "${AGE_KEY_FILE}" "${BACKUP_PKG}" > "${STAGE_TAR}"
echo "[OK] age 解密 exit=0（$(stat -c%s "${STAGE_TAR}") bytes）"

# ---- 1b. 包成员预检：显式拒绝绝对路径 / .. 越界 / 链接等非常规成员（G4）----
# 不依赖 GNU tar 的默认保护：任何命中都在解包前中止，生产卷与容器均未动。
if ! tar -tzf "${STAGE_TAR}" > "${MEMBER_LIST}"; then
    echo "[ERROR] 无法读取包内 tar 列表（包截断/损坏），已中止" >&2; exit 1
fi
if grep -qE '^/|(^|/)\.\.(/|$)' "${MEMBER_LIST}"; then
    echo "[ERROR] 备份包含绝对路径或 .. 越界成员，拒绝解包（成员清单: ${MEMBER_LIST}）" >&2; exit 1
fi
if ! tar -tvzf "${STAGE_TAR}" > "${MEMBER_TYPES}"; then
    echo "[ERROR] 无法读取包内成员类型，已中止" >&2; exit 1
fi
# 白名单：第一列类型字符只允许普通文件 `-` 与目录 `d`；
# 硬链接 h、符号链接 l、块/字符设备 b/c、管道 p、套接字 s、未知类型 ? 一律拒绝。
# 注意不能用 `/^[-dlbcp]/` 这类黑名单前缀——它漏掉 h，会让 LNKTYPE 成员绕过预检。
if awk 'NF { print substr($1,1,1) }' "${MEMBER_TYPES}" | grep -qvE '^[-d]$'; then
    echo "[ERROR] 备份包含符号链接/硬链接/设备等非常规成员，拒绝解包（类型清单: ${MEMBER_TYPES}）" >&2; exit 1
fi
echo "[OK] 包成员预检通过（仅普通文件/目录，无绝对路径与 .. 越界）"

# ---- 2. 解包到独立新目录（单独核对 tar 退出码；仍不碰生产卷）----
if ! tar -xzf "${STAGE_TAR}" -C "${RESTORE_DIR}"; then
    echo "[ERROR] tar 解包失败（包截断/损坏）；已中止，明文暂存与部分解包目录由 trap 清理" >&2; exit 1
fi
echo "[OK] tar 解包 exit=0"
rm -f "${STAGE_TAR}"   # 明文 tar 只做暂存，成功后立即删除；失败路径由 trap 兜底

# ---- 3. 校验恢复目录：完整性、无 WAL/SHM、关键文件存在 ----
RESTORED_DB="${RESTORE_DIR}/data.db"
[ -s "${RESTORED_DB}" ] || { echo "[ERROR] 恢复目录缺少 data.db" >&2; exit 1; }
if find "${RESTORE_DIR}" -maxdepth 1 \( -name 'data.db-wal' -o -name 'data.db-shm' \) | grep -q .; then
    echo "[ERROR] 恢复目录残留 data.db-wal/data.db-shm，先删除再继续" >&2; exit 1
fi
INTEGRITY="$(sqlite3 "${RESTORED_DB}" 'PRAGMA integrity_check;')"
[ "${INTEGRITY}" = "ok" ] || { echo "[ERROR] integrity_check=${INTEGRITY}" >&2; exit 1; }
[ "$(sqlite3 "${RESTORED_DB}" 'PRAGMA quick_check;')" = "ok" ] || { echo "[ERROR] quick_check 失败" >&2; exit 1; }
echo "[OK] integrity_check=ok，无 -wal/-shm 残留"

# ---- 4. 停库后安全交换：旧 _data 整体改名保留，重建空 _data 再拷入 ----
PB_UID="$(stat -c %u "${TARGET_DIR}")"
PB_GID="$(stat -c %g "${TARGET_DIR}")"
docker stop "${CONTAINER}"
mv "${TARGET_DIR}" "${PRESERVED_DIR}"
mkdir -p "${TARGET_DIR}"
# G3：cp 失败 → 自动回滚旧 _data 并尝试 docker start（退出码保留 cp 原码，不吞错误）
#      注意：回滚失败时绝不 start，避免 PB 在空目录重建空库；新 _data 删不净时同样不 start。
rollback_swap() {
    local cp_rc="$1"
    echo "[ERROR] 拷贝恢复数据失败（cp rc=${cp_rc}），自动回滚旧 _data" >&2
    # G3b：先删净半拷贝的新 _data；rm 失败或删后仍残留时，禁止启动并保留 cp 原码。
    #      否则 mv 会把保留目录嵌进残留的 _data（旧数据变成 _data/_data.pre-restore.*）。
    if ! rm -rf "${TARGET_DIR}" || [ -e "${TARGET_DIR}" ]; then
        echo "[ERROR] 无法清理半拷贝的 ${TARGET_DIR}，禁止启动容器；旧数据仍在 ${PRESERVED_DIR}，按权威手册 §4.5 手工回滚" >&2
        exit "${cp_rc}"
    fi
    if mv -T "${PRESERVED_DIR}" "${TARGET_DIR}"; then
        if docker start "${CONTAINER}"; then
            echo "[WARN] 已回滚旧 _data 并重启容器；按权威手册 §8 排查后重试（未发生任何数据替换）" >&2
        else
            echo "[ERROR] 自动回滚完成但 docker start 失败，立即按权威手册 §4.5/§8 手工处理" >&2
        fi
    else
        echo "[ERROR] 自动回滚失败：旧数据仍在 ${PRESERVED_DIR}，不要直接启动容器，按权威手册 §4.5 手工回滚" >&2
    fi
    exit "${cp_rc}"
}
if cp -a "${RESTORE_DIR}/." "${TARGET_DIR}/"; then
    :
else
    rollback_swap $?
fi
chown -R "${PB_UID}:${PB_GID}" "${TARGET_DIR}"
chmod --reference="${PRESERVED_DIR}" "${TARGET_DIR}"

# ---- 5. 启动容器并检查日志（业务验收见 §4.3）----
docker start "${CONTAINER}"
sleep "${READY_WAIT}"
docker ps --filter "name=${CONTAINER}" --format '{{.Status}}'
docker logs --since 5m "${CONTAINER}" 2>&1 | grep -iE 'error|panic|migration' && echo "[WARN] 日志见上方，需人工确认" || true

# ---- 6. 整段流程成功：标记 SUCCESS（此后 trap 不再删除本次恢复目录，留作 §4.4 复查后清理）----
SUCCESS=1
```
<!-- o2:canonical-restore:end -->

执行方式（生产）：

```bash
# 把 §4.1 的代码块原样保存为 700 权限脚本（勿手抄），例如：
#   /opt/hlydwz-blog/scripts/restore-pb-data.sh
cd /opt/hlydwz-blog
export BACKUP_PKG=/opt/hlydwz-blog/backups/pb_data/pb_data-20261128-0300.tar.gz.age
export AGE_KEY_FILE=/root/.age/pb-backup.key
bash /opt/hlydwz-blog/scripts/restore-pb-data.sh
```

### 4.1.1 执行方式与中断处置（S1，动手前先读）

- **整段脚本执行，不要逐行粘贴**：§4.1 的代码块是一个完整脚本（`set -euo pipefail` + `SUCCESS` 标志 + `trap` + 函数），
  逐行粘贴会丢掉 `trap` 与「失败即停」语义，失败后继续往下敲会把服务留在交换中间态。
  正确做法：把代码块原样保存成 `/opt/hlydwz-blog/scripts/restore-pb-data.sh`（`chmod 700`），整段运行。
- **放进 `tmux` 或 `systemd-run` 再执行**，避免 SSH 断连（`SIGHUP`）把恢复打断在交换窗口：
  ```bash
  tmux new -s pb-restore          # 断线后 tmux attach -t pb-restore 继续观察
  # 或者：systemd-run --scope --unit=pb-restore \
  #         bash /opt/hlydwz-blog/scripts/restore-pb-data.sh
  ```
  `systemd-run --scope` 把进程挂到独立 scope，登录会话挂断不会连带杀掉恢复进程。
- **退出码约定**：`INT`（Ctrl-C）→ **130**；`TERM` / `HUP`（SSH 断连）→ **143**。
  这两个码只表示「被中断」，真实失败仍返回原始错误码（`age` 的 1、`tar` 的 2、`cp` 的原始码）。
- **中断后必查**（不要凭印象认为「应该没事」）：
  ```bash
  echo "rc=$?"                                            # 130 / 143 表示被中断
  find "${RESTORE_ROOT}" -name '*.tar' -print             # 必须为空：明文暂存 tar 已被 trap 清理
  ls -d "${RESTORE_ROOT}/pb_data-${STAMP}" 2>/dev/null     # 本次新建目录应已被删除
  docker ps --filter "name=blog-pocketbase" --format '{{.Status}}'
  ls -d /var/lib/docker/volumes/blog_pb_data/_data \
        /var/lib/docker/volumes/blog_pb_data/_data.pre-restore.* 2>/dev/null
  ```
  - `_data` 在、且**没有**新的 `_data.pre-restore.<stamp>` → 中断发生在交换之前（解密/成员预检/解包/校验/停库前），
    生产卷零改动：清理现场后按 §4.1 重跑即可。
  - 出现 `_data.pre-restore.<stamp>` → 中断落在交换窗口内，**不要**直接 `docker start`
    （PB 会在空或残缺的 `_data` 上重建空库），先按 §4.5 回滚，再重新恢复。
  - 仍有 `*.tar` 残留 → 立刻手工 `rm -f`，并确认清理函数是否执行（`SIGKILL`、断电等不可捕获场景见 §9）。
- **`SUCCESS` 标志的边界**：只有跑完全部步骤（含 `docker start`）才会 `SUCCESS=1`；
  被中断或任何一步失败时，`trap` 删除的是**本次新建**的 `pb_data-<stamp>`，
  操作员预建/复用的恢复目录（`RESTORE_DIR_CREATED=0`）**永不删除**，只删掉该目录里的明文暂存 tar。
  判定依据是标志本身而非退出码：被 `SIGINT` 打断时 bash 可能带着 `$?=0` 进 `EXIT` trap，
  只认退出码会把明文恢复目录留在磁盘上（演练已实测到该缺陷，见 §7）。

### 4.2 每一步在证明什么

| 步骤 | 目的 | 失败时的状态 |
|---|---|---|
| 0 预检 | 包存在、私钥 600、工具存在、包是 age 密文、卷目录存在、**保留目录尚不存在（G1）** | 生产卷未动，容器仍运行（未停库） |
| 1 `age -d` | 用 `-i` 文件解密，**单独核对 age 退出码** | 生产卷未动；坏包/错私钥在此失败；明文暂存由 trap 兜底删除 |
| 1b 成员预检 | `tar -tzf` / `tar -tvzf` 显式拒绝绝对路径、`..` 越界、链接（含硬链接 `h`）/设备等（G4，类型白名单仅 `-`/`d`） | 生产卷未动、未解包；恢复目录被 trap 清理 |
| 2 `tar -xzf` | **单独核对 tar 退出码**，解包到独立新目录 | 生产卷未动；trap 清理明文 tar 与部分解包目录（G2） |
| 3 校验 | `data.db` 非空、无 `-wal/-shm`、`integrity_check`/`quick_check` 均为 `ok` | 生产卷未动；直接停手排查包 |
| 4 交换 | 停库 → 旧 `_data` 改名保留 → 重建 `_data` → 拷入（cp 失败自动回滚并 start，G3；删净失败/残留则禁止 start，G3b）→ 属主/权限对齐 | cp 失败：旧数据自动回位并尝试启动，退出码=cp 原码；新 `_data` 删不净：不启动、旧数据留在保留目录；chown/chmod/start 失败：按 §4.5 手工回滚 |
| 5 启动 | 启动容器，`docker ps` / 日志初检 | 失败时可回滚到 `_data.pre-restore.<stamp>` |

> 为什么不用 `age -d ... | tar xzf -` 一条管道？管道中 age 失败时 tar 可能已写入部分文件，且退出码要靠 `PIPESTATUS` 才能区分。本手册默认「先解密到暂存 tar，再单独解包」，两个退出码天然分离；`PIPESTATUS` 形式只用于 §2 的只读抽查。

> 自动回滚的边界（G3/G3b）：只覆盖 `cp -a` 阶段。`chown` / `chmod` / `docker start` 失败**不**自动回滚（数据已在 `_data`，旧数据仍在保留目录），按 §4.5 手工处置；不要在中间态直接 `docker start`。回位前的清理同样有边界：`rm -rf` 非零或删后仍残留时，脚本**主动放弃启动**并保留 cp 原退出码，不会用 `mv` 冒进覆盖。

### 4.3 启动后验收（业务层，必须逐项确认）

```bash
# 1) 表/记录数（宿主机 sqlite3；PB 镜像内不含 sqlite3，不要在 docker exec 里调用）
sqlite3 /var/lib/docker/volumes/blog_pb_data/_data/data.db 'PRAGMA integrity_check;'
sqlite3 /var/lib/docker/volumes/blog_pb_data/_data/data.db 'SELECT count(*) FROM posts;'

# 2) 健康检查
curl -fsS https://hlydwz.com/api/health && echo " HEALTH_OK"

# 3) 指定文章可读（按真实 slug 替换）
curl -fsS "https://hlydwz.com/api/collections/posts/records?perPage=1&filter=status='published'" | head -c 400; echo

# 4) 附件 SHA-256 与源样本一致（media_assets 非公开，需 super admin token；
#    token 从文件读取，不要内联到命令行）
TOKEN="$(cat /root/.pb-admin-token)"
curl -fsS -H "Authorization: ${TOKEN}" \
  "https://hlydwz.com/api/files/media_assets/<recordId>/<fileName>" -o /tmp/restored-attachment
sha256sum /tmp/restored-attachment
# 与备份记录中的源附件 SHA-256 比对；一致才算通过

# 5) 日志无迁移失败/解密错误
docker logs --since 10m blog-pocketbase 2>&1 | grep -iE 'error|panic|migration|decrypt' || echo "NO_ERROR_IN_LOG"

# 6) 后台可登录（浏览器，走 SSH 隧道）
#    ssh -L 18080:127.0.0.1:18080 root@47.115.134.238 → http://localhost:18080/_/
```

### 4.4 验收通过后的清理（否则保留回滚点）

```bash
# 1) 至少保留一个完整备份周期（14 天）再删旧目录；先确认新数据已被下一份备份覆盖
ls -d /var/lib/docker/volumes/blog_pb_data/_data.pre-restore.*

# 2) 确认后才删除；路径必须逐字核对，禁止通配符批量删除
rm -rf /var/lib/docker/volumes/blog_pb_data/_data.pre-restore.20261128-031500

# 3) 暂存目录同样在验收后删除
rm -rf /opt/hlydwz-blog/restore/pb_data-20261128-031500
```

### 4.5 回滚（交换后启动失败 / 验收不通过）

<!-- o2:canonical-rollback:start -->
```bash
set -euo pipefail
VOL_DIR="${VOL_DIR:-/var/lib/docker/volumes/blog_pb_data}"
STAMP="${STAMP:?填入要回滚的保留目录时间戳，例如 20261128-031500}"
TARGET_DIR="${VOL_DIR}/_data"
PRESERVED_DIR="${VOL_DIR}/_data.pre-restore.${STAMP}"
CONTAINER="${CONTAINER:-blog-pocketbase}"

[ -s "${PRESERVED_DIR}/data.db" ] || { echo "[ERROR] 保留目录缺少 data.db，拒绝回滚: ${PRESERVED_DIR}" >&2; exit 1; }
docker stop "${CONTAINER}"
if ! rm -rf "${TARGET_DIR}" || [ -e "${TARGET_DIR}" ]; then
    echo "[ERROR] 无法清空 ${TARGET_DIR}，禁止启动；旧数据仍在 ${PRESERVED_DIR}，人工处置" >&2
    exit 1
fi
mv -T "${PRESERVED_DIR}" "${TARGET_DIR}"
docker start "${CONTAINER}"
sleep 5
docker ps --filter "name=${CONTAINER}" --format '{{.Status}}'
```
<!-- o2:canonical-rollback:end -->

回滚后按 §4.3 重新验收。**不要**在回滚分支里再叠加第二次解包。

> G3 自动回滚（`cp` 失败）成功后，旧数据已回到 `_data`、保留目录已被消费，**不需要**再执行本节。
> 只有「自动回滚失败 / `chown`/`chmod`/`docker start` 失败 / 验收不通过」才用本节；
> 且回滚前**不要**手动 `docker start`（PB 会在空 `_data` 重建空库）。

## 5. 负向演练（坏包/错私钥必须在停库前失败）

以下命令不触碰生产卷、可在线执行；期望全部**非零退出**，且 `_data` 与容器状态不变（容器仍在 running）。
先按 §4.1 导出 `BACKUP_PKG` / `AGE_KEY_FILE`。

```bash
# 5.1 错误私钥 → age 必须失败（rc=1）
age-keygen -o /tmp/wrong.key 2>/dev/null
age -d -i /tmp/wrong.key "$BACKUP_PKG" > /tmp/should-not-exist.tar
# 期望 stderr: age: error: no identity matched any of the recipients
# 期望 rc=1，且不会生成可解包内容

# 5.2 截断包 → age 必须失败（rc=1）
SZ="$(stat -c%s "$BACKUP_PKG")"; head -c $((SZ - 64)) "$BACKUP_PKG" > /tmp/truncated.tar.gz.age
age -d -i "$AGE_KEY_FILE" /tmp/truncated.tar.gz.age > /tmp/should-not-exist-2.tar
# 期望 stderr: age: error: failed to decrypt and authenticate payload chunk, file may be corrupted or tampered with

# 5.3 旧文档的错误命令 → 必须失败（证明不能对 .age 直接 tar）
tar xzf "$BACKUP_PKG" -C /tmp
# 期望 rc=2: gzip: stdin: not in gzip format

# 5.4 包成员预检（G4）：绝对路径 / .. 越界 / 链接（符号链接与硬链接）必须在解包前被拒绝
#     GNU tar CLI 创建时会清洗成员名，真实恶意样本只能用 python tarfile 构造：
python3 - <<'MALICIOUS_TAR'
import io, tarfile
with tarfile.open('/tmp/o2-malicious.tar', 'w') as tf:
    ti = tarfile.TarInfo('../ESCAPE.txt'); data = b'x'; ti.size = len(data)
    tf.addfile(ti, io.BytesIO(data))
MALICIOUS_TAR
gzip -c /tmp/o2-malicious.tar > /tmp/o2-malicious.tar.gz
age -r "$(age-keygen -y "$AGE_KEY_FILE")" -o /tmp/o2-malicious.tar.gz.age /tmp/o2-malicious.tar.gz
# 用 §4.1 块执行：期望在 1b 步骤输出「拒绝解包」并 rc=1，容器未停止、目标目录 SHA-256 快照不变。
# 依赖 GNU tar（演练 1.35）：预检是显式判定，不是「靠 tar 默认拒绝」。
# 硬链接（LNKTYPE，`tar -tvzf` 首列 h）同理：设 `ti.type = tarfile.LNKTYPE; ti.linkname = 'origin.txt'`，
# 期望同样在 1b 命中类型白名单（只接受 -/d）并「拒绝解包」，硬链接成员不会被解出。

# 5.5 age 解密成功但 tar 损坏（截断归档）→ 必须在解包阶段失败且不留明文（G2）
#     PLAIN_PKG 为 §2.1 生成的明文兜底包路径
TMPD="$(mktemp -d)"; gzip -dc "$PLAIN_PKG" > "$TMPD/full.tar"
head -c $(( $(stat -c%s "$TMPD/full.tar") * 4 / 10 )) "$TMPD/full.tar" > "$TMPD/half.tar"
gzip -c "$TMPD/half.tar" > "$TMPD/broken.tar.gz"
age -r "$(age-keygen -y "$AGE_KEY_FILE")" -o "$TMPD/broken.tar.gz.age" "$TMPD/broken.tar.gz"
# 用 §4.1 块执行：期望非零退出；RESTORE_ROOT 下无 *.tar、部分解包目录不存在（trap 已清理）。

# 5.6 清理临时文件
rm -rf /tmp/wrong.key /tmp/truncated.tar.gz.age /tmp/should-not-exist*.tar \
       /tmp/o2-malicious.tar /tmp/o2-malicious.tar.gz /tmp/o2-malicious.tar.gz.age "$TMPD"
```

演练实测结果（2026-11-28，合成数据）：错误私钥 `age rc=1`、截断包 `age rc=1`、`tar xzf` 作用于 `.age` 为 `rc=2`；两次失败后目标目录 SHA-256 快照前后完全一致，无半解包残留。
异常路径加固后实测（2026-11-28，GNU tar 1.35、age 1.3.2）：G1 保留目录冲突 `rc=1` 且**未调用** `docker stop`；G2 解密成功但 tar 失败 `rc=2`，明文暂存 tar 与部分解包目录均被 `trap` 清理；G3 注入 `cp rc=28`，整块退出码仍为 `28`、旧 `_data` 自动回位并调用 `docker start`；G4 的 `..` 越界 / 绝对路径 / 符号链接三类恶意包全部 `rc≠0`（命中「拒绝解包」），目标目录零改动。

## 6. 恢复后验证清单

- [ ] `_data.pre-restore.<stamp>` 存在且未删除（回滚点）
- [ ] `docker ps` 显示 `blog-pocketbase` 为 `Up ... (healthy)`
- [ ] `PRAGMA integrity_check` 返回 `ok`；恢复目录无 `data.db-wal`/`data.db-shm`
- [ ] 后台可登录：`https://hlydwz.com/_/`（用备份时的 super admin 凭证）
- [ ] `/api/health` 返回 200
- [ ] 指定已发布文章可通过 `/api/collections/posts/records` 读到，标题/正文正确
- [ ] 至少一份 `storage/` 附件经 `/api/files/...` 下载后 SHA-256 与源样本一致
- [ ] `docker logs` 无 migration / decrypt / panic 错误
- [ ] `_data` 属主/权限与旧目录一致（`stat -c '%u:%g %a'` 对比）

## 7. 隔离恢复演练记录（2026-11-28，合成数据）

> **这不是生产演练**：数据为合成夹具，未接触生产卷、生产私钥、线上主机；数字不可外推。

| 项 | 实测值 |
|---|---|
| 演练日期 | 2026-11-28（Asia/Shanghai） |
| 数据来源 | PocketBase **0.22.48** 隔离实例 + 仓库真实 `pb_migrations`（52 个集合），API 写入 1 篇演练文章 + 1 个附件 |
| 源 posts 记录数 | 1 |
| 源附件 SHA-256 | `31d863393eb12d96a278b12647fcf43cc686cd150fb6a2140c76d0de5ba7345a`（111 bytes；附件内容每次演练随机生成，SHA 随之变化） |
| 备份包 | `pb_data-20261128-2036.tar.gz.age` |
| 包体积 / SHA-256 | `56718 bytes` / `aefb38a291506e41f57587548f7b15e564cb957b8388ca1c82a9e390f5d4816c`（同一次运行；重复运行因 PB 随机 ID/时间戳会略有差异，实测 56641–56718 bytes） |
| 工具版本 | age **v1.3.2** / sqlite3 **3.54.1** / GNU tar **1.35** / PocketBase **0.22.48** |
| RTO（解密解包 + 交换 + 启动 PB + API 校验） | **638 ms**（canonical 恢复块 90 ms + 启动 PB 并 API 校验 548 ms；重复运行 605–638 ms） |
| 校验结果 | **54/54** 检查通过（`bash tests/recovery/o2-backup-restore-drill.sh`）；文档契约 **195/195**（`o2-doc-command-checks.sh`）；备份脚本契约 **24/24** |
| 负向 | 错误私钥 `age rc=1`、截断包 `age rc=1`、对 `.age` 直接 `tar xzf` 为 `rc=2`；真实 LNKTYPE（硬链接）包 `rc=1` 且命中「拒绝解包」、未停库；目标卷 SHA-256 快照前后一致 |
| 异常路径（G1–G4） | G1 保留目录冲突 `rc=1` 且未调用 `docker stop`；G2 tar 失败 `rc=2` 且无明文 tar/部分解包残留；G3 cp 注入 `rc=28` → 整块 `rc=28`、旧数据回位并 `docker start`；G3b 新 `_data` 删不净（rm 返回 1 / 假成功残留）→ 整块仍 `rc=28`、**未调用** `docker start`、旧数据留在保留目录且无嵌套；G4 `..` 越界 / 绝对路径 / 符号链接 / 硬链接包全部 `rc=1`（拒绝解包）、目标卷零改动 |
| 中断路径（S1） | 注入 `INT` → `rc=130`，`TERM` / `HUP` → `rc=143`；三种信号均无明文 `*.tar` 残留、本次新建的恢复目录被清理、操作员预建目录（`RESTORE_DIR_CREATED=0`）**未被删除**、目标卷 SHA-256 快照不变、**未调用** `docker stop`。另用「删掉 `SUCCESS=1` 行」的截断块验证：跑完 `rc=0` 仍会删除本次新建目录（判定看 `SUCCESS` 标志、不看退出码）——未修正前实测 `INT` 退出码虽为 130，但 `$?` 进 `EXIT` trap 时为 0，明文恢复目录会残留 |

复跑命令：

```bash
# 工具自动下载到临时目录（或 O2_TOOLS_DIR 复用已有工具）
bash tests/recovery/o2-backup-restore-drill.sh
bash tests/recovery/o2-doc-command-checks.sh
bash tests/recovery/o2-backup-script-contract.test.sh
```

## 8. 故障排查

| 症状 | 排查 |
|---|---|
| 备份脚本退出非零 | `tail -5 /opt/hlydwz-blog/backups/backup.log` 找 `[ERROR]`；常见：未装 `age`、未设 `BACKUP_AGE_RECIPIENT`、卷路径不存在、磁盘满 |
| 日志出现「拒绝生成明文备份」 | 预期 fail-closed：安装 age 并配置公钥；不要用 `BACKUP_ALLOW_UNENCRYPTED=1` 绕过生产 |
| `age -d` 报 `no identity matched` | 私钥与备份包公钥不匹配：确认用了备份当时的私钥 |
| `age -d` 报 `failed to decrypt and authenticate` | 包被截断/损坏：换一份备份；先 `sha256sum` 比对归档记录 |
| `tar` 报 `not in gzip format` | 对 `.age` 直接用了 `tar`：先 `age -d` |
| 恢复后 PB 起不来 | `docker logs blog-pocketbase --tail 50`；多为属主/权限或版本不匹配；按 §4.5 回滚 |
| 恢复后加密设置为空/不可用 | `PB_ENCRYPTION_KEY` 与备份时不一致；用原 key 重启 |
| 恢复后数据「少了」 | 检查是否读到了旧 `_data.pre-restore.*`（容器挂了旧卷）；`docker inspect` 确认挂载 |

## 9. 本次演练未覆盖 / 不可声称已验证

1. **容器 entrypoint 未验证**：演练用官方 0.22.48 release 二进制以回环进程运行，未验证 `pocketbase:0.22.48-hlydwz` 镜像的 entrypoint（`--dir=/pb_data --hooksDir=/pb_hooks`）与 `/pb_migrations` 只读挂载。
2. **`PB_ENCRYPTION_KEY` 未验证**：合成数据不含加密 settings，未做「key 不一致导致设置不可解密」实验。
3. **生产容量/RTO 未验证**：RTO 来自 ~55 KB 合成数据，生产 `data.db` 与 `storage/` 体积未测；按 `du -sh _data` 预留 ≥ 2 倍磁盘。
4. **未在 Docker volume 上做真实交换**：仅验证「先解包到新目录 → 校验 → 交换」的可离线路径，未验证 `docker stop/start` 与卷挂载的真实时序。
5. **上游制品签名未验证**：age/PocketBase release 未提供 sha256sums，仅记录下载物 SHA-256。
6. 生产存量备份**是否已安装 age** 未核实；上线前先按 §2 手动跑一次并确认产物为 `.tar.gz.age`。
7. **GNU tar 依赖未跨版本验证**：成员预检与解包依赖 GNU tar（演练 1.35 的 `tar -tzf` / `-tvzf` 输出格式）；BSD tar / busybox tar 未验证。预检只按成员名与类型判定，不解析归档内容，也**不**构成对备份包来源的签名验证。
8. **自动回滚只覆盖 cp 阶段（G3）**：`chown`/`chmod`/`docker start` 失败不自动回滚；未在真实 Docker volume 上制造 ENOSPC/权限错误，仅用 cp 桩注入 `rc=28` 验证。
9. **保留目录冲突解除需人工**：G1 预检命中后不会自动删除或改名残留目录，必须人工确认后按 §4.4/§4.5 处理。
10. **G3b 的「删不净则禁止启动」只做了桩注入验证**：用 `rm` 桩分别注入「返回 1（EPERM/EBUSY）」与「返回 0 但目录残留」两种不可删路径，未在真实 Docker volume 上制造 EPERM/EBUSY；`mv -T` 的跨文件系统行为（`EXDEV`）未验证（`_data` 与保留目录同卷，正常路径不触发）。
11. **中断路径只在合成夹具上验证**：`SIGINT`/`SIGTERM`/`SIGHUP` 用「写出部分明文后挂起」的 `age` 桩注入实测（`rc=130`/`143`、明文暂存与本次新建恢复目录被清理、操作员预建目录未被误删）。**未验证** `SIGKILL`、OOM killer、断电等不可捕获场景——这些情况 `trap` 不会执行，明文暂存 tar 可能残留，必须按 §4.1.1 的清单人工清理；也未在真实 Docker volume 上验证「交换窗口内被中断」的实际现场（此时应直接走 §4.5）。
12. **运维手册摘要块未独立演练**：`docs/OPERATIONS_MANUAL.md` §4.2 的 canonical-swap 块只做 `bash -n`、首行 `set -euo pipefail` 断言与逐字同步断言，未单独执行；演练与文档契约执行的始终是权威手册 §4.1 块。
