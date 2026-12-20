#!/bin/bash
# SSR 前端部署：静态资产 → Caddy /srv + Astro SSR（client+server）→ 重启 ssr 服务
# 严禁 rm -rf 重建目录（bind mount inode 悬空事故教训），一律 rsync 原地更新
#
# 制品来源（O1 自动发布对齐）：
#   - RELEASE_ID：本次发布的唯一标识（CI 为 ${GITHUB_SHA:0:12}-${GITHUB_RUN_ID}-${GITHUB_RUN_ATTEMPT}），
#     决定本次专属临时目录 ${DEPLOY_TMP_ROOT}/blog-deploy-${RELEASE_ID}
#   - DIST_PKG_TAR：待部署的 dist 压缩包（client/ + server/）
#   - DIST_PKG_SHA256：对应 sha256 文件；不传时要求存在 ${DIST_PKG_TAR}.sha256
# 解包/rsync 前先校验制品，校验失败立即非零退出，生产目录一个字节都不动；
# 退出时 trap 只清理本次发布自己的临时目录，绝不碰其他并发发布的目录；
# 并用 flock 与同机其他发布串行化，避免两次发布交叉写生产目录。
# 失败关闭（fail-closed）：校验文件缺失、flock 不可用、锁文件打不开，都直接非零退出，
# 不降级为“无校验/无锁继续”。生产机上宁可发布失败，也不允许并发或未校验的制品写生产目录。
#
# 部署后冒烟契约（O3，计划 2026-11-28-reader-experience-and-release 第 258-272 行）：
#   - 除首页 200 外，还校验 1 条真实已发布文章详情页（200 且含文章标题元素 post-title）
#     与 1 个核心公开 API（/api/search 的 results[]/total/query 结构）；
#   - 目标固定为本机回环：SSR（${SSR_HOST}:4321）与 Caddy 反代（127.0.0.1:18080 → PocketBase），
#     不经过 ESA/SafeLine 边缘；只发 GET，不写任何生产数据；
#   - 任一检查项拿到真实 HTTP 响应但不符合预期 → 立即非零退出，
#     并把请求行/状态码/响应头/响应体保留在 ${SMOKE_EVIDENCE_DIR} 供排查；
#   - `--smoke-only` 只跑冒烟（不校验/解包制品、不加发布锁、不碰生产目录与服务），
#     是 CI 独立冒烟步骤的入口；该模式为严格模式：拿不到真实 HTTP 响应即失败。
set -euo pipefail

# 脚本契约版本仅供运维阅读；真正的 CI 握手依据是规范化内容哈希。
# 内容变化时必须同步更新 CI 的 EXPECTED_DEPLOY_SCRIPT_SHA256（测试守住漂移）。
# 远端在调用前只做内容哈希比对；不得为探测版本执行旧脚本。
# 内容变化时必须同步更新 CI 的 EXPECTED_DEPLOY_SCRIPT_SHA256（测试守住漂移）。
DEPLOY_SCRIPT_VERSION="2026-12-21.1"
DEPLOY_SCRIPT_SHA256="fa54098b4007e95ffc4f1f01f5123fe5d4051ae7e17db79a4f3c9d7417a60082"

case "${1:-}" in
  --print-version)
    # 纯查询路径：在创建任何临时目录、读取任何制品之前退出。
    printf '%s\n' "$DEPLOY_SCRIPT_VERSION"
    exit 0
    ;;
esac

CUR="${DEPLOY_ROOT:-/opt/hlydwz-blog/current}"
RELEASE_ID="${RELEASE_ID:-}"
TMP_ROOT="${DEPLOY_TMP_ROOT:-/tmp}"
LOCK_FILE="${DEPLOY_LOCK_FILE:-/var/lock/blog-deploy.lock}"
LOCK_WAIT="${DEPLOY_LOCK_WAIT:-300}"

# RELEASE_ID 会被拼进路径并参与 rm -rf 清理，先拒绝任何可疑字符。
# 只允许字母数字与 . _ -（CI 生成值是 12 位十六进制 + run id + attempt）。
if [ -n "$RELEASE_ID" ]; then
  case "$RELEASE_ID" in
    *[!A-Za-z0-9._-]*)
      echo "ERROR: RELEASE_ID 只允许字母数字与 . _ -，实际收到：$RELEASE_ID" >&2
      exit 2
      ;;
  esac
fi

# ─────────────────────────────────────────────────────────────────────────────
# 部署后冒烟（O3）
# 变量：
#   SMOKE_SSR_BASE      SSR 回环基地址；缺省由 unit/.env.ssr 的 HOST 推导为 http://${SSR_HOST}:4321
#   SMOKE_API_BASE      公开 API 回环基地址；缺省 http://127.0.0.1:18080（Caddy → PocketBase）
#   SMOKE_TIMEOUT       单次请求超时（秒），缺省 8
#   SMOKE_EVIDENCE_DIR  证据目录；缺省 ${TMP_ROOT}/blog-smoke-${RELEASE_ID:-manual-<ts>}
#   SMOKE_STRICT        1 = 严格模式（--smoke-only 自动开启）：没有真实 HTTP 响应即失败
# 只读约束：冒烟只发 GET，不带 -X/--data/-F/-T；目标全部是本机回环，
# 不经过公网 CDN/WAF，也不会写任何生产数据。
# ─────────────────────────────────────────────────────────────────────────────
SMOKE_STRICT="${SMOKE_STRICT:-0}"
SMOKE_TIMEOUT="${SMOKE_TIMEOUT:-8}"
SMOKE_SSR_BASE="${SMOKE_SSR_BASE:-}"
SMOKE_API_BASE="${SMOKE_API_BASE:-}"
SMOKE_EVIDENCE_DIR="${SMOKE_EVIDENCE_DIR:-}"
# 文章标题元素标记：astro/src/pages/posts/[slug].astro 的 <h1 class="post-title ...">。
# 404/错误页没有该标记，因此它同时证明「200 的是真实文章详情页」。
SMOKE_TITLE_MARKER="post-title"

# SSR 的监听地址由 systemd 单元的 Environment 决定,并非总是 loopback:
# 生产实测为 HOST=10.255.0.1(见 .superpowers/sdd/task-production-prep-report.md),
# 此时按 loopback 访问 4321 会 connection refused,而本脚本是 set -e,
# 会在「文件已同步、服务已重启」之后误判为部署失败。故从 unit 里读取真实监听地址。
# systemctl show 失败(如 unit 名变更)不阻断脚本,退回 127.0.0.1 的保守缺省。
resolve_ssr_listen_host() {
  SSR_ENV="$(systemctl show -p Environment blog-astro-ssr 2>/dev/null || true)"
  # 输出形如 Environment=HOST=10.255.0.1 PORT=4321 ...:
  # 先去掉整行的双/单引号(systemd 输出带引号时,引号会粘在 token 上导致 ^HOST= 失配;
  # HOST 作为主机名/地址不含引号,删除引号不会损坏它),
  # 再去掉行首的 "Environment=" (否则它会和第一个赋值粘成同一个空白分隔 token),
  # 最后按空白拆词取 HOST= 的值;多行时取最后一个匹配。
  SSR_HOST="$(printf '%s\n' "$SSR_ENV" | tr -d "\"'" | sed -n 's/^Environment=//p' \
    | tr ' ' '\n' | sed -n 's/^HOST=//p' | tail -1)"
  if [ -z "$SSR_HOST" ] && [ -f "$CUR/.env.ssr" ]; then
    SSR_HOST="$(sed -n 's/^[[:space:]]*HOST=[[:space:]]*//p' "$CUR/.env.ssr" | tr -d "\"'" | tail -1)"
  fi
  # 空值或通配绑定(0.0.0.0/::/*)一律走 loopback 访问
  case "$SSR_HOST" in ''|0.0.0.0|::|'*') SSR_HOST=127.0.0.1 ;; esac
  printf 'SSR 监听地址: %s:4321\n' "$SSR_HOST"
}

# 推导本机回环 API 冒烟基地址：优先跟随 SSR unit/.env.ssr 的回环 PB_SERVER_URL
# （启用 ESA 回源秘钥头校验后，生产 PB_SERVER_URL 指向 127.0.0.1:18082），
# 非回环或未配置时保守退回 http://127.0.0.1:18080。
resolve_smoke_api_base() {
  PB_ENV_URL="$(printf '%s\n' "${SSR_ENV:-}" | tr -d "\"'" | sed -n 's/^Environment=//p' \
    | tr ' ' '\n' | sed -n 's/^PB_SERVER_URL=//p' | tail -1)"
  if [ -z "$PB_ENV_URL" ] && [ -f "$CUR/.env.ssr" ]; then
    PB_ENV_URL="$(sed -n 's/^[[:space:]]*PB_SERVER_URL=[[:space:]]*//p' "$CUR/.env.ssr" | tr -d "\"'\r" | tail -1)"
  fi
  PB_ENV_URL="${PB_ENV_URL%/}"
  case "$PB_ENV_URL" in
    http://127.0.0.1:*|http://localhost:*) SMOKE_API_BASE="$PB_ENV_URL" ;;
    *) SMOKE_API_BASE="http://127.0.0.1:18080" ;;
  esac
}

smoke_evidence_file() {
  # $1 证据名，$2 后缀 → 证据文件绝对路径
  printf '%s/%s.%s' "$SMOKE_EVIDENCE_DIR" "$1" "$2"
}

smoke_init_evidence() {
  if [ -z "$SMOKE_EVIDENCE_DIR" ]; then
    SMOKE_EVIDENCE_DIR="${TMP_ROOT}/blog-smoke-${RELEASE_ID:-manual-$(date +%s)}"
  fi
  mkdir -p "$SMOKE_EVIDENCE_DIR"
  chmod 700 "$SMOKE_EVIDENCE_DIR" 2>/dev/null || true
  SMOKE_INCONCLUSIVE=0
}

# smoke_get <url> <证据名>
# 只发 GET；状态码/响应头/响应体全部落盘，成功与失败两条路径都能据此复查。
# 结果：SMOKE_CODE（curl 的 %{http_code}）、SMOKE_FETCHED=1 表示拿到三位状态码。
smoke_get() {
  SMOKE_URL="$1"
  SMOKE_NAME="$2"
  SMOKE_BODY="$(smoke_evidence_file "$SMOKE_NAME" body)"
  SMOKE_HEADERS="$(smoke_evidence_file "$SMOKE_NAME" headers)"
  SMOKE_META="$(smoke_evidence_file "$SMOKE_NAME" meta)"
  : > "$SMOKE_BODY"
  : > "$SMOKE_HEADERS"
  printf 'GET %s\n' "$SMOKE_URL" > "$SMOKE_META"
  SMOKE_CODE=""
  SMOKE_FETCHED=0
  SMOKE_CURL_EXIT=0
  # 不加 -f：4xx/5xx 也要拿到状态码与响应体作为证据，由断言判定失败。
  SMOKE_CODE="$(curl --silent --show-error --max-time "$SMOKE_TIMEOUT" \
    --dump-header "$SMOKE_HEADERS" --output "$SMOKE_BODY" \
    --write-out '%{http_code}' "$SMOKE_URL" 2>>"$SMOKE_META")" || SMOKE_CURL_EXIT=$?
  printf 'curl_exit=%s\n' "$SMOKE_CURL_EXIT" >> "$SMOKE_META"
  case "$SMOKE_CODE" in
    [0-9][0-9][0-9]) SMOKE_FETCHED=1 ;;
  esac
  printf 'status=%s fetched=%s bytes=%s\n' \
    "${SMOKE_CODE:-<none>}" "$SMOKE_FETCHED" "$(wc -c < "$SMOKE_BODY" | tr -d ' ')" >> "$SMOKE_META"
}

# 没有取得真实 HTTP 响应（curl 没输出三位状态码）时：
#   - 部署路径（默认）：只告警。生产机上真实 curl 即使连接失败也会输出 000，
#     所以这条分支只可能出现在「curl 被替换/工具链异常」的环境，不阻断发布；
#   - --smoke-only（CI 独立冒烟步骤）：严格模式，没有证据就不能判通过。
smoke_unavailable() {
  if [ "$SMOKE_STRICT" = 1 ]; then
    smoke_fail "$1" "没有取得真实 HTTP 响应（curl 未输出状态码），严格冒烟视为失败"
  fi
  SMOKE_INCONCLUSIVE=1
  printf 'SMOKE WARN: %s — 没有取得真实 HTTP 响应（curl 未输出状态码），本项未校验；证据：%s\n' \
    "$1" "$SMOKE_EVIDENCE_DIR" >&2
}

# 失败关闭：立即非零退出，并保留本项证据（EXIT trap 只清理发布临时目录，不删证据）。
smoke_fail() {
  SMOKE_ITEM="$1"
  SMOKE_REASON="$2"
  {
    printf 'SMOKE FAIL: %s — %s\n' "$SMOKE_ITEM" "$SMOKE_REASON"
    printf '证据已保留（本次发布判为失败；生产目录不回滚，按回滚手册处理）：%s\n' "$SMOKE_EVIDENCE_DIR"
    printf '  请求：%s\n' "$(sed -n '1p' "${SMOKE_META:-/dev/null}" 2>/dev/null || true)"
    printf '  HTTP 状态：%s\n' "${SMOKE_CODE:-<none>}"
    printf '  响应体前 20 行：\n'
    sed -n '1,20p' "${SMOKE_BODY:-/dev/null}" 2>/dev/null | sed 's/^/    /' || true
  } >&2
  exit 1
}

smoke_check_home() {
  smoke_get "${SMOKE_SSR_BASE}/" home
  if [ "$SMOKE_FETCHED" != 1 ]; then
    smoke_unavailable "首页"
    return 0
  fi
  if [ "$SMOKE_CODE" != 200 ]; then
    smoke_fail "首页" "期望 HTTP 200，实际 ${SMOKE_CODE}（${SMOKE_SSR_BASE}/）"
  fi
  printf 'SMOKE OK: 首页 200（%s）\n' "${SMOKE_SSR_BASE}/"
  # 保留既有运维信号：SSR 首帧引用的岛脚本（部署产物与线上是否同一提交的旁证）。
  grep -o 'PostActions\.[A-Za-z0-9_-]*\.js' "$SMOKE_BODY" 2>/dev/null | head -1 || true
}

smoke_check_article() {
  smoke_get "${SMOKE_SSR_BASE}/posts/" posts-list
  if [ "$SMOKE_FETCHED" != 1 ]; then
    smoke_unavailable "文章列表页"
    return 0
  fi
  if [ "$SMOKE_CODE" != 200 ]; then
    smoke_fail "文章列表页" "期望 HTTP 200，实际 ${SMOKE_CODE}（${SMOKE_SSR_BASE}/posts/）"
  fi

  # 从列表页 SSR 直出的 <a href="/posts/<slug>"> 里取第一条真实已发布文章：
  # 不硬编码 slug（文章会改名/删除），同时跳过 /posts/ 自身与 ?page=N 分页链接。
  SMOKE_LINKS_FILE="$(smoke_evidence_file posts-links txt)"
  grep -o 'href="/posts/[^"#?]*"' "$SMOKE_BODY" 2>/dev/null > "$SMOKE_LINKS_FILE" || true
  SMOKE_ARTICLE_SLUG=""
  while IFS= read -r smoke_candidate; do
    smoke_candidate="${smoke_candidate#href=\"/posts/}"
    smoke_candidate="${smoke_candidate%\"}"
    case "$smoke_candidate" in
      # 排除自身/分页链接，以及注释/占位符里的 "<slug>" 这类非真实路径。
      ''|'/'*|*' '*) continue ;;
      *'<'*|*'>'*|*'{'*|*'}'*|*'"'*|*'\'*) continue ;;
    esac
    SMOKE_ARTICLE_SLUG="$smoke_candidate"
    break
  done < "$SMOKE_LINKS_FILE"
  if [ -z "$SMOKE_ARTICLE_SLUG" ]; then
    smoke_fail "文章详情页" "文章列表页没有可用的 /posts/<slug> 链接（无已发布文章或列表 SSR 退化），无法证明真实文章可读"
  fi

  SMOKE_ARTICLE_URL="${SMOKE_SSR_BASE}/posts/${SMOKE_ARTICLE_SLUG}"
  smoke_get "$SMOKE_ARTICLE_URL" article
  if [ "$SMOKE_FETCHED" != 1 ]; then
    smoke_unavailable "文章详情页"
    return 0
  fi
  if [ "$SMOKE_CODE" != 200 ]; then
    smoke_fail "文章详情页" "期望 HTTP 200，实际 ${SMOKE_CODE}（${SMOKE_ARTICLE_URL}）"
  fi
  if ! grep -q '<h1' "$SMOKE_BODY" 2>/dev/null; then
    smoke_fail "文章详情页" "响应缺少 <h1> 标题元素（${SMOKE_ARTICLE_URL}）"
  fi
  if ! grep -q "$SMOKE_TITLE_MARKER" "$SMOKE_BODY" 2>/dev/null; then
    smoke_fail "文章详情页" "响应缺少文章标题元素标记 ${SMOKE_TITLE_MARKER}（${SMOKE_ARTICLE_URL}）"
  fi
  printf 'SMOKE OK: 文章详情页 200 且含标题元素（%s）\n' "$SMOKE_ARTICLE_URL"
}

smoke_check_api() {
  # /api/search 是核心公开 API：空查询返回稳定的 {results:[], total:0, query:""} 结构，
  # 不依赖具体文章内容，也不写任何数据（GET 只读）。
  SMOKE_API_URL="${SMOKE_API_BASE}/api/search?q="
  smoke_get "$SMOKE_API_URL" api-search
  if [ "$SMOKE_FETCHED" != 1 ]; then
    smoke_unavailable "公开 API /api/search"
    return 0
  fi
  if [ "$SMOKE_CODE" != 200 ]; then
    smoke_fail "公开 API /api/search" "期望 HTTP 200，实际 ${SMOKE_CODE}（${SMOKE_API_URL}）"
  fi
  if ! grep -qi '^content-type:.*json' "$SMOKE_HEADERS" 2>/dev/null; then
    smoke_fail "公开 API /api/search" "响应 Content-Type 不是 JSON（${SMOKE_API_URL}）"
  fi
  if ! grep -Eq '^[[:space:]]*\{' "$SMOKE_BODY" 2>/dev/null; then
    smoke_fail "公开 API /api/search" "响应体不是 JSON 对象（${SMOKE_API_URL}）"
  fi
  # 结构断言：三个顶层字段必须存在且类型正确；键序与空白无关（紧凑/格式化 JSON 都接受）。
  if ! grep -Eq '"results"[[:space:]]*:[[:space:]]*\[' "$SMOKE_BODY" 2>/dev/null; then
    smoke_fail "公开 API /api/search" "响应结构缺少 results 数组（${SMOKE_API_URL}）"
  fi
  if ! grep -Eq '"total"[[:space:]]*:[[:space:]]*[0-9]+' "$SMOKE_BODY" 2>/dev/null; then
    smoke_fail "公开 API /api/search" "响应结构缺少数字字段 total（${SMOKE_API_URL}）"
  fi
  if ! grep -Eq '"query"[[:space:]]*:[[:space:]]*"' "$SMOKE_BODY" 2>/dev/null; then
    smoke_fail "公开 API /api/search" "响应结构缺少字符串字段 query（${SMOKE_API_URL}）"
  fi
  if grep -Eq '"error"[[:space:]]*:' "$SMOKE_BODY" 2>/dev/null; then
    smoke_fail "公开 API /api/search" "响应体包含 error 字段（错误响应不能当成功结构，${SMOKE_API_URL}）"
  fi
  printf 'SMOKE OK: 公开 API /api/search 结构符合预期（%s）\n' "$SMOKE_API_URL"
}

# 冒烟主流程：只读、只回环。任一检查项拿到真实响应但不符预期 → 立即非零。
smoke_run() {
  smoke_init_evidence
  if [ -z "$SMOKE_SSR_BASE" ]; then
    resolve_ssr_listen_host
    SMOKE_SSR_BASE="http://${SSR_HOST}:4321"
  fi
  if [ -z "$SMOKE_API_BASE" ]; then
    # PocketBase 只 expose 在 docker 内网，宿主机回环入口优先跟随 PB_SERVER_URL（18082/18080）。
    resolve_smoke_api_base
  fi
  printf '冒烟目标（仅本机回环、仅 GET、不写生产数据）：SSR=%s API=%s\n' "$SMOKE_SSR_BASE" "$SMOKE_API_BASE"
  smoke_check_home
  smoke_check_article
  smoke_check_api
  if [ "$SMOKE_INCONCLUSIVE" = 1 ]; then
    printf 'SMOKE WARN: 存在没有取得真实 HTTP 响应的检查项，本次未判定通过；--smoke-only 严格模式会失败\n' >&2
  fi
  printf 'SMOKE DONE（证据：%s）\n' "$SMOKE_EVIDENCE_DIR"
}

# 独立冒烟入口：CI 在部署成功后以 `bash deploy-ssr.sh --smoke-only` 再判一次。
# 只做冒烟：不校验/解包制品、不加发布锁、不触碰生产目录与 systemd 服务。
# 严格模式：任何一项拿不到真实 HTTP 响应或不符合预期都非零退出。
case "${1:-}" in
  --smoke-only)
    SMOKE_STRICT=1
    smoke_run
    exit 0
    ;;
esac

# 每次发布独立的临时目录：有 RELEASE_ID 时与上传目录同名（CI 已 mkdir 700），
# 否则退回 mktemp，仍保证不与其他运行共享路径。
if [ -n "$RELEASE_ID" ]; then
  STAGING_DIR="${TMP_ROOT}/blog-deploy-${RELEASE_ID}"
  mkdir -p "$STAGING_DIR"
else
  STAGING_DIR="$(mktemp -d "${TMP_ROOT}/dist_pkg.XXXXXX")"
fi
chmod 700 "$STAGING_DIR"
PKG_TAR="${DIST_PKG_TAR:-${STAGING_DIR}/dist_pkg.tar.gz}"

# 退出清理：只删除本次发布自己的临时目录。
# 不使用共享的 /tmp/dist_pkg，也就不可能误删其他运行的半成品。
cleanup_deploy() {
  case "${STAGING_DIR:-}" in
    "$TMP_ROOT"/blog-deploy-*|"$TMP_ROOT"/dist_pkg.*)
      rm -rf "$STAGING_DIR" 2>/dev/null || true
      ;;
  esac
}
trap cleanup_deploy EXIT

# 发布锁：同一台生产机同一时刻只允许一个发布改写 $CUR。
# 用持有文件描述符的方式加锁，而不是 exec 重启自身：
# 本脚本也可能以 `ssh ... 'bash -s' < deploy-ssr.sh` 执行，此时 $0 不是脚本路径。
# 缺 flock / 锁文件打不开都视为失败关闭：没有串行锁就不允许写生产目录，
# 否则两次并发发布会交叉覆盖同一批文件。两种情况都在触碰生产目录之前退出。
acquire_deploy_lock() {
  if ! command -v flock >/dev/null 2>&1; then
    echo "ERROR: 未安装 flock，无法串行化发布；生产目录未改动，本次发布中止" >&2
    exit 1
  fi
  if ! { exec 9>"$LOCK_FILE"; } 2>/dev/null; then
    echo "ERROR: 无法打开发布锁 $LOCK_FILE（目录不存在或无权限）；生产目录未改动，本次发布中止" >&2
    exit 1
  fi
  if ! flock -w "$LOCK_WAIT" 9; then
    echo "ERROR: 等待发布锁 $LOCK_FILE 超过 ${LOCK_WAIT}s，放弃本次发布（生产目录未改动）" >&2
    exit 1
  fi
  echo "已获取发布锁：$LOCK_FILE"
}

echo "=== 0. 校验制品完整性（校验失败不触碰生产） ==="
if [ ! -f "$PKG_TAR" ]; then
  echo "ERROR: 制品不存在：$PKG_TAR" >&2
  exit 1
fi
SHA_FILE="${DIST_PKG_SHA256:-}"
if [ -z "$SHA_FILE" ] && [ -f "${PKG_TAR}.sha256" ]; then
  SHA_FILE="${PKG_TAR}.sha256"
fi
# 失败关闭：没有校验文件不等于“可以跳过校验”，而是制品不可信。
# 任何部署都必须带 sha256 闸门；缺失时在触碰生产目录之前中止。
if [ -z "$SHA_FILE" ]; then
  echo "ERROR: 未提供制品校验文件（DIST_PKG_SHA256 或 ${PKG_TAR}.sha256 均不存在），拒绝无校验部署，生产目录未改动" >&2
  exit 1
fi
if [ ! -f "$SHA_FILE" ]; then
  echo "ERROR: 声明的校验文件不存在：$SHA_FILE" >&2
  exit 1
fi
if ! ( cd "$(dirname "$PKG_TAR")" && sha256sum -c "$SHA_FILE" ); then
  echo "ERROR: 制品 sha256 校验失败，已中止（生产目录未做任何改动）" >&2
  exit 1
fi
echo "sha256 校验通过：$(basename "$PKG_TAR")"

acquire_deploy_lock

echo ""
echo "=== 1. 解压构建产物（${STAGING_DIR}） ==="
tar xzf "$PKG_TAR" -C "$STAGING_DIR"
ls "$STAGING_DIR/client" | head -3
ls "$STAGING_DIR/server" | head -3

echo ""
echo "=== 2. 同步 Caddy 静态目录（/srv bind mount 源）==="
# 排除 404.html（Caddy handle_errors 依赖，构建不产出）与 pagefind（独立生成的搜索索引）
rsync -a --delete --exclude='404.html' --exclude='404.html.bak*' --exclude='pagefind/' "$STAGING_DIR/client/" "$CUR/astro/dist/"
echo "astro/dist OK"

echo ""
echo "=== 3. 同步 SSR 应用目录 ==="
rsync -a --delete "$STAGING_DIR/client/" "$CUR/dist/client/"
rsync -a --delete "$STAGING_DIR/server/" "$CUR/dist/server/"
# 顶层静态文件副本（现状结构）：只增不删，保护 node_modules/package.json/client/server
rsync -a "$STAGING_DIR/client/" "$CUR/dist/"
# 2026-11-27 R3/R6 加固：确保生产环境密钥文件权限收敛，且非 root astro 用户可读 dist
if id -u astro >/dev/null 2>&1; then
  chown -R root:astro "$CUR/dist" 2>/dev/null || true
  chmod -R g+rX "$CUR/dist" 2>/dev/null || true
fi
for env_file in "$CUR/.env" "$CUR/.env.ssr"; do
  if [ -f "$env_file" ]; then
    chmod 600 "$env_file" 2>/dev/null || true
  fi
done
echo "dist OK"

echo ""
echo "=== 4. 重启 SSR 服务 ==="
systemctl restart blog-astro-ssr
sleep 4
systemctl is-active blog-astro-ssr
systemctl status blog-astro-ssr --no-pager | head -5

echo ""
echo "=== 5. 冒烟：SSR 回环（首页 / 文章详情 / 公开 API） ==="
# 部署路径同样执行完整冒烟：拿到真实响应但不符预期 → 立即非零并保留证据。
# 服务刚重启，这里不重试也不 sleep 等待，避免用等待掩盖真实故障。
smoke_run

echo ""
echo "=== 6. 冒烟：静态资产（经 Caddy，本机回环） ==="
curl -s -o /dev/null -w 'Caddy 源站: %{http_code}\n' "${SMOKE_API_BASE:-http://127.0.0.1:18080}/"

echo ""
echo "=== 7. 冒烟：外网（信息性） ==="
# 公网可达的硬门禁在 CI 远端步骤（curl -fsS https://hlydwz.com/）：
# 这里只打印一次，避免边缘/CDN 的瞬时抖动把已经切好的源站判成部署失败。
curl -s -o /dev/null -w '外网首页: %{http_code}\n' https://hlydwz.com/ || true

echo ""
echo "=== 8. 清理 ESA 边缘缓存 ==="
# 源站已换新，但边缘仍可能返回旧 HTML（其引用的旧 _astro 资源在源站已 404）。
# 本脚本常以 `ssh ... 'bash -s' < deploy-ssr.sh` 执行，$0 不是脚本路径，
# 因此这里内联调用容器内的 ESA 客户端，不依赖脚本文件位置。
# 清理失败不回滚部署：服务已经起来，只是边缘可能短暂滞后；这里只告警。
ESA_CONTAINER="${ESA_CONTAINER:-$(docker ps --format '{{.Names}}' 2>/dev/null | grep -m1 'admin-auth' || true)}"
if [ -n "${ESA_CONTAINER}" ] && docker exec "${ESA_CONTAINER}" printenv ESA_ACCESS_KEY_ID >/dev/null 2>&1; then
  docker exec -e PURGE_URLS="https://hlydwz.com/
https://hlydwz.com/posts/
https://hlydwz.com/tags/
https://hlydwz.com/archive/
https://hlydwz.com/about/
https://hlydwz.com/links/
https://hlydwz.com/guestbook/
https://hlydwz.com/gallery/
https://hlydwz.com/status/
https://hlydwz.com/stats/
https://hlydwz.com/login
https://hlydwz.com/feed.xml
https://hlydwz.com/sitemap-index.xml
https://hlydwz.com/sitemap-0.xml
https://hlydwz.com/robots.txt" "${ESA_CONTAINER}" node --input-type=module -e '
import { purgeCaches } from "/app/src/esa/client.mjs";
const urls = String(process.env.PURGE_URLS || "").split("\n").map((v) => v.trim()).filter(Boolean);
const credentials = {
  accessKeyId: process.env.ESA_ACCESS_KEY_ID,
  accessKeySecret: process.env.ESA_ACCESS_KEY_SECRET,
  siteId: process.env.ESA_SITE_ID,
};
try {
  const result = await purgeCaches({ credentials, type: "file", urls });
  console.log(`[purge] 已提交 ${urls.length} 条 URL，TaskId=${result.taskId}`);
} catch (error) {
  console.error(`[purge] ESA 清理失败：${error?.code || error?.name || "unknown"}`);
  process.exit(1);
}
' || echo "WARN: ESA 缓存清理失败，请人工确认边缘是否仍返回旧版本"
else
  echo "WARN: 未找到可用的 admin-auth/ESA 配置，跳过边缘缓存清理"
fi


echo ""
echo "=== 清理（由 EXIT trap 只清理本次目录 ${STAGING_DIR}） ==="
echo "ALL DONE"
