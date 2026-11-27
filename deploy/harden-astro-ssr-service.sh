#!/bin/bash
# 2026-11-27 渗透测试 R3 加固：幂等切换 blog-astro-ssr.service 为非 root（User=astro）最小权限运行
# 用法（宿主机 root 执行）：
#   bash deploy/harden-astro-ssr-service.sh
# 回滚：
#   cp /etc/systemd/system/blog-astro-ssr.service.bak.<timestamp> /etc/systemd/system/blog-astro-ssr.service
#   systemctl daemon-reload && systemctl restart blog-astro-ssr
set -euo pipefail

if [ "$(id -u)" -ne 0 ]; then
  echo "ERROR: 请以 root 身份在宿主机运行本脚本" >&2
  exit 1
fi

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
UNIT_SRC="${UNIT_SRC:-${SCRIPT_DIR}/blog-astro-ssr.service}"
UNIT_DST="/etc/systemd/system/blog-astro-ssr.service"
CUR="${CUR:-/opt/hlydwz-blog/current}"
ENV_SSR="${CUR}/.env.ssr"
BACKUP_TS="$(date +%Y%m%d%H%M%S)"

if [ ! -f "$UNIT_SRC" ]; then
  echo "ERROR: 未找到服务模板 $UNIT_SRC" >&2
  exit 1
fi

echo "=== 1. 创建低权系统用户 astro（如不存在）==="
if ! id -u astro >/dev/null 2>&1; then
  useradd --system --no-create-home --shell /usr/sbin/nologin astro
  echo "已创建系统用户 astro"
else
  echo "系统用户 astro 已存在"
fi

echo "=== 2. 迁移现有 Environment= 到 ${ENV_SSR}（仅首次）==="
if [ ! -f "$ENV_SSR" ]; then
  TMP_ENV="$(mktemp /tmp/env_ssr.XXXXXX)"
  chmod 600 "$TMP_ENV"
  trap 'rm -f "$TMP_ENV"' EXIT
  if [ -f "$UNIT_DST" ]; then
    # 提取旧 unit 中的 Environment= 项，保留线上 HOST/PORT/PUBLIC_POCKETBASE_URL 等配置
    grep -E '^[[:space:]]*Environment=' "$UNIT_DST" \
      | sed -E 's/^[[:space:]]*Environment=//; s/^"//; s/"$//' \
      | tr ' ' '\n' \
      | grep -E '^[A-Za-z_][A-Za-z0-9_]*=' \
      | grep -v '^NODE_ENV=' > "$TMP_ENV" || true
  fi
  if [ ! -s "$TMP_ENV" ]; then
    echo "WARN: 未在旧 unit 中提取到 Environment=，请确认并补充 ${ENV_SSR}（如 HOST/PORT/PUBLIC_POCKETBASE_URL）" >&2
    printf 'HOST=127.0.0.1\nPORT=4321\n' > "$TMP_ENV"
  fi
  install -m 0600 -o root -g root "$TMP_ENV" "$ENV_SSR"
  rm -f "$TMP_ENV"
  echo "已生成 ${ENV_SSR}（权限 0600）"
else
  chmod 600 "$ENV_SSR"
  chown root:root "$ENV_SSR"
  echo "${ENV_SSR} 已存在，已确认权限为 0600"
fi

echo "=== 3. 收敛应用目录与备份 env 权限（root:astro 只读）==="
if [ -d "${CUR}/dist" ]; then
  chown -R root:astro "${CUR}/dist/"
  chmod -R g+rX "${CUR}/dist/"
  echo "已设置 ${CUR}/dist 属组 astro 可读"
else
  echo "WARN: 目录 ${CUR}/dist 不存在，跳过目录权限设置" >&2
fi
for env_bak in "${CUR}"/.env.bak.*; do
  if [ -f "$env_bak" ]; then
    chmod 600 "$env_bak"
    chown root:root "$env_bak"
  fi
done

echo "=== 4. 备份并安装加固后的 systemd unit ==="
if [ -f "$UNIT_DST" ]; then
  cp -a "$UNIT_DST" "${UNIT_DST}.bak.${BACKUP_TS}"
  echo "已备份旧 unit 至 ${UNIT_DST}.bak.${BACKUP_TS}"
fi
install -m 0644 -o root -g root "$UNIT_SRC" "$UNIT_DST"

echo "=== 5. 重载并重启 blog-astro-ssr ==="
systemctl daemon-reload
systemctl enable blog-astro-ssr
systemctl restart blog-astro-ssr
sleep 3
systemctl is-active blog-astro-ssr

RUN_USER="$(systemctl show -p User --value blog-astro-ssr)"
echo "当前服务配置运行用户: ${RUN_USER}"
if [ "$RUN_USER" != "astro" ]; then
  echo "ERROR: 服务运行用户预期为 astro，实际为 ${RUN_USER}" >&2
  exit 1
fi
echo "ALL DONE: blog-astro-ssr 已降权为非 root（User=astro）并运行正常"
