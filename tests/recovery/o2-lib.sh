#!/usr/bin/env bash
# =============================================================================
# O2 共享测试工具函数（供 o2-* 三个脚本 source）
#
# 只做三件小事，避免每个脚本各写一份：
#   1) o2_repo_root        —— 定位仓库根目录
#   2) o2_extract_doc_block —— 从 Markdown 中逐字抽取带标记的 canonical 命令块
#   3) o2_write_docker_stub —— 生成 docker 桩，保证测试绝不调用真实 docker
#
# 注意：本文件不设置 set -e，由调用脚本自行决定。
# =============================================================================

o2_repo_root() {
    cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd
}

# 用法：o2_extract_doc_block <doc.md> <marker> <out.sh>
# 抽取 <!-- <marker>:start --> 与 <!-- <marker>:end --> 之间的内容，
# 去掉 Markdown 代码围栏行（``` / ```bash），输出可直接 bash 执行的文件。
o2_extract_doc_block() {
    local doc="$1" marker="$2" out="$3"
    [ -f "${doc}" ] || return 1
    awk -v s="<!-- ${marker}:start -->" -v e="<!-- ${marker}:end -->" '
        index($0, s) { inside = 1; next }
        index($0, e) { inside = 0 }
        inside && $0 !~ /^[[:space:]]*```/ { print }
    ' "${doc}" > "${out}"
    [ -s "${out}" ]
}

# 用法：o2_write_docker_stub <path>
# 测试环境只允许这个桩响应 docker 命令（stop/start/ps/logs 等），
# 绝不触碰真实容器；所有调用打印到 stderr 便于排查。
o2_write_docker_stub() {
    local path="$1"
    cat > "${path}" <<'STUB'
#!/usr/bin/env bash
echo "[docker-stub] docker $*" >&2
exit 0
STUB
    chmod +x "${path}"
}
