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
set -euo pipefail

# 脚本契约版本（生产机 ↔ CI 的唯一握手依据）。
# 任何影响“CI 远端步骤如何调用本脚本”的改动（新的门禁、变量、串行语义）都必须递增此值，
# 并同步 .github/workflows/test.yml 的 EXPECTED_DEPLOY_SCRIPT_VERSION（有回归测试守住漂移）。
# 远端在调用前只做内容哈希比对；不得为探测版本执行旧脚本。
# 内容变化时必须同步更新 CI 的 EXPECTED_DEPLOY_SCRIPT_SHA256（测试守住漂移）。
DEPLOY_SCRIPT_VERSION="2026-11-28.1"
DEPLOY_SCRIPT_SHA256="21f018c337f94488865e78210e9397b2a0c7b5a703419e00258a1d68cdaa5b81"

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
echo "=== 5. 冒烟：SSR 首页 ==="
# SSR 的监听地址由 systemd 单元的 Environment 决定,并非总是 loopback:
# 生产实测为 HOST=10.255.0.1(见 .superpowers/sdd/task-production-prep-report.md),
# 此时按 loopback 访问 4321 会 connection refused,而本脚本是 set -e,
# 会在「文件已同步、服务已重启」之后误判为部署失败。故从 unit 里读取真实监听地址。
# systemctl show 失败(如 unit 名变更)不阻断脚本,退回 127.0.0.1 的保守缺省。
SSR_ENV=$(systemctl show -p Environment blog-astro-ssr 2>/dev/null || true)
# 输出形如 Environment=HOST=10.255.0.1 PORT=4321 ...:
# 先去掉整行的双/单引号(systemd 输出带引号时,引号会粘在 token 上导致 ^HOST= 失配;
# HOST 作为主机名/地址不含引号,删除引号不会损坏它),
# 再去掉行首的 "Environment=" (否则它会和第一个赋值粘成同一个空白分隔 token),
# 最后按空白拆词取 HOST= 的值;多行时取最后一个匹配。
SSR_HOST=$(printf '%s\n' "$SSR_ENV" | tr -d "\"'" | sed -n 's/^Environment=//p' \
  | tr ' ' '\n' | sed -n 's/^HOST=//p' | tail -1)
if [ -z "$SSR_HOST" ] && [ -f "$CUR/.env.ssr" ]; then
  SSR_HOST=$(sed -n 's/^[[:space:]]*HOST=[[:space:]]*//p' "$CUR/.env.ssr" | tr -d "\"'" | tail -1)
fi
# 空值或通配绑定(0.0.0.0/::/*)一律走 loopback 访问
case "$SSR_HOST" in ''|0.0.0.0|::|'*') SSR_HOST=127.0.0.1 ;; esac
echo "SSR 监听地址: ${SSR_HOST}:4321"
curl -s -o /dev/null -w 'SSR 首页: %{http_code}\n' "http://${SSR_HOST}:4321/"
curl -s "http://${SSR_HOST}:4321/" | grep -o 'PostActions\.[A-Za-z0-9_-]*\.js' | head -1 || true

echo ""
echo "=== 6. 冒烟：静态资产（经 Caddy）==="
curl -s -o /dev/null -w 'Caddy 源站: %{http_code}\n' http://127.0.0.1:18080/

echo ""
echo "=== 7. 冒烟：外网 ==="
curl -s -o /dev/null -w '外网首页: %{http_code}\n' https://hlydwz.com/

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
