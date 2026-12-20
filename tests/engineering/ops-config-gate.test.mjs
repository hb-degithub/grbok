// 跨平台 Ops 安全配置硬门禁（Node 22 `node:test`，替代原 8 个 Windows PowerShell 5.1 检查脚本）。
// 覆盖：
//   1) Caddy 公网管理路由物理隔离、多重编码与 /_image 封堵；
//   2) ESA/SafeLine -> Caddy -> PocketBase 真实客户端 IP 信任链与伪造地理头剥离；
//   3) 原生账号/邮件入口封堵（Auth Facade Cutover）；
//   4) SMTP / 邮件网关 / 归档密钥与容器边界隔离；
//   5) 管理员 TOTP Step-up 路由与本地恢复脚本安全契约。

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

test('Ops Gate 1 — Caddy 生产管理路由物理隔离与多重编码封堵', () => {
  const caddy = read('Caddyfile');
  const localCaddy = read('Caddyfile.local');

  // 生产公网 :80 必须无条件封堵 /_ 与 /api/admins（不得重开 ADMIN_IP 白名单）
  assert.match(caddy, /@blocked_admin_access\s*\{[\s\S]*?path\s+\/_\s+\/_\/\*\s+\/api\/admins\s+\/api\/admins\/\*/);
  assert.doesNotMatch(caddy, /\{\$ADMIN_IP\}/, '生产 Caddyfile 公网监听不得恢复 ADMIN_IP 白名单豁免');
  assert.match(caddy, /^:8080\s*\{/m, '生产 Caddyfile 必须保留独立 :8080 SSH 隧道管理通道');

  // 多重百分号编码与 /_image 封堵
  assert.match(caddy, /@residual_escape_root/);
  assert.match(caddy, /handle\s+\/_image\*/);

  // 本地 Caddyfile.local 保持回环 ADMIN_IP 便利调试，但不依赖生产反代源
  assert.doesNotMatch(localCaddy, /OPENRESTY_TRUSTED_PROXY/);
  assert.match(localCaddy, /not\s+client_ip\s+\{\$ADMIN_IP\}/);
});

test('Ops Gate 2 — 真实客户端 IP 信任链（ESA/SafeLine -> Caddy -> PocketBase）', () => {
  const caddy = read('Caddyfile');
  const compose = read('docker-compose.yml');
  const composeLocal = read('docker-compose.local.yml');
  const envExample = read('.env.example');

  assert.equal(
    (caddy.match(/^\s*trusted_proxies\s+static\s+\{\$OPENRESTY_TRUSTED_PROXY\}\s*$/gm) ?? []).length,
    1,
    '生产 Caddyfile 必须且仅声明一次 trusted_proxies static {$OPENRESTY_TRUSTED_PROXY}',
  );
  assert.match(caddy, /client_ip_headers\s+Ali-Real-Client-Ip\s+X-Forwarded-For\s+X-Real-IP/);
  assert.match(caddy, /header_up\s+-Ali-Geo-Country/);
  assert.match(envExample, /^OPENRESTY_TRUSTED_PROXY=10\.255\.2\.1\r?$/m);
  assert.match(compose, /OPENRESTY_TRUSTED_PROXY=\$\{OPENRESTY_TRUSTED_PROXY\}/);
  assert.match(compose, /PB_TRUSTED_PROXY_IPS=\$\{PB_TRUSTED_PROXY_IPS:-\}/);
  assert.doesNotMatch(composeLocal, /OPENRESTY_TRUSTED_PROXY=/);
});

test('Ops Gate 3 — 原生认证/邮件入口封堵（Auth Facade Cutover）', () => {
  const caddy = read('Caddyfile');
  const localCaddy = read('Caddyfile.local');
  const requiredBlockedPaths = [
    '/api/collections/users/records',
    '/api/collections/users/request-password-reset',
    '/api/collections/users/request-verification',
    '/api/collections/users/request-email-change',
    '/api/collections/users/request-otp',
    '/api/collections/users/auth-with-otp',
    '/api/collections/_pb_users_auth_/records',
  ];

  assert.match(caddy, /@blockedAccountMailRequests/, 'Caddyfile 缺少 @blockedAccountMailRequests');
  assert.match(localCaddy, /@blockedNativeAuth/, 'Caddyfile.local 缺少 @blockedNativeAuth');
  for (const [label, content] of [['Caddyfile', caddy], ['Caddyfile.local', localCaddy]]) {
    for (const p of requiredBlockedPaths) {
      assert.ok(content.includes(p), `${label} 未封堵原生账号入口 ${p}`);
    }
  }
  assert.match(caddy, /handle\s+\/api\/blog-internal\/mail-archive\/\*\s*\{\s*respond\s+"Not Found"\s+404/);
});

test('Ops Gate 4 — SMTP / 邮件网关与归档密钥隔离边界', () => {
  const compose = read('docker-compose.yml');
  const gitignore = read('.gitignore');

  // PocketBase 容器绝不注入原始 SMTP 环境变量凭据
  const pbBlock = compose.split(/^\s{2}pocketbase:/m)[1] ?? '';
  assert.ok(pbBlock.length > 0, 'docker-compose.yml 未找到 pocketbase 服务块');
  for (const forbidden of ['SMTP_HOST=', 'SMTP_PASSWORD=', 'SMTP_USERNAME=', 'ALIYUN_SMTP_PASSWORD=']) {
    assert.ok(!pbBlock.includes(forbidden), `pocketbase 容器环境禁止直接注入 ${forbidden}`);
  }
  assert.match(pbBlock, /MAIL_INTERNAL_SECRET=\$\{MAIL_INTERNAL_SECRET\}/);
  assert.match(pbBlock, /MAIL_HASH_SECRET=\$\{MAIL_HASH_SECRET\}/);
  assert.match(pbBlock, /MAIL_ARCHIVE_HMAC_SECRET=\$\{MAIL_ARCHIVE_HMAC_SECRET\}/);

  // Compose 默认 ADMIN_IP 绝不允许回退到 0.0.0.0/0
  assert.doesNotMatch(compose, /ADMIN_IP:-0\.0\.0\.0/);
  assert.match(gitignore, /\.env/);
});

test('Ops Gate 5 — 管理员 TOTP Step-up 路由与本地恢复脚本安全契约', () => {
  const hook = read('pb_hooks/admin_security.pb.js');
  const requiredRoutes = [
    '/api/blog-admin/step-up/status',
    '/api/blog-admin/step-up/revoke',
    '/api/blog-admin/totp/setup',
    '/api/blog-admin/totp/confirm',
    '/api/blog-admin/totp/verify',
    '/api/blog-admin/totp/revoke',
    '/api/blog-admin/local-recovery',
  ];
  for (const route of requiredRoutes) {
    assert.ok(hook.includes(route), `pb_hooks/admin_security.pb.js 缺少必需路由 ${route}`);
  }

  const recoveryScript = read('scripts/admin-recovery.ps1');
  assert.match(recoveryScript, /\/api\/blog-admin\/local-recovery/);
  assert.match(recoveryScript, /-AsSecureString/);
  assert.doesNotMatch(recoveryScript, /\s-RecoveryCode\b/, '恢复脚本不得通过明文命令行参数接收恢复码');
  assert.doesNotMatch(recoveryScript, /X-Admin-Step-Up/, '本地恢复脚本不得伪造或透传 step-up 头');
});

test('Ops Gate 6 — ESA 回源秘钥头校验与内部回环通道隔离', () => {
  const caddy = read('Caddyfile');
  const compose = read('docker-compose.yml');
  const envExample = read('.env.example');

  // 1) 必须定义 (esa_origin_guard) 并在 img.hlydwz.com 与 :80 两个公网块中均 import
  assert.match(caddy, /^\(esa_origin_guard\)\s*\{/m, 'Caddyfile 缺少 (esa_origin_guard) snippet');
  assert.match(caddy, /X-Origin-Verify[\s\S]*\{\$ESA_ORIGIN_SECRET\}/, 'esa_origin_guard 必须校验 X-Origin-Verify 与 {$ESA_ORIGIN_SECRET}');
  assert.equal(
    (caddy.match(/^\s*import\s+esa_origin_guard\s*$/gm) ?? []).length,
    2,
    'http://img.hlydwz.com 与 :80 两个公网块都必须 import esa_origin_guard',
  );

  // 2) 向上游转发时剥离秘钥头，且访问日志过滤删除该头，防止秘钥泄露
  assert.match(caddy, /header_up\s+-X-Origin-Verify/, '反代上游必须剥离 X-Origin-Verify');
  assert.match(caddy, /request>headers>X-Origin-Verify\s+delete/, 'Caddy 访问日志必须删除 X-Origin-Verify');

  // 3) 独立内部回环通道 :8082 必须存在且仍无条件封堵 /_ 与 /api/admins
  assert.match(caddy, /^:8082\s*\{/m, 'Caddyfile 必须提供独立 :8082 内部回环通道');
  assert.match(caddy, /@internal_blocked_admin\s*\{[\s\S]*?path\s+\/_\s+\/_\/\*\s+\/api\/admins\s+\/api\/admins\/\*/);

  // 4) docker-compose.yml 与 .env.example 必须声明环境变量、18082 端口与 MONITOR_SITE_URL
  assert.match(compose, /127\.0\.0\.1:\$\{CADDY_INTERNAL_PORT:-18082\}:8082/);
  assert.match(compose, /ESA_ORIGIN_SECRET=\$\{ESA_ORIGIN_SECRET:-\}/);
  assert.match(compose, /MONITOR_SITE_URL=\$\{MONITOR_SITE_URL:-http:\/\/caddy:8082\/\}/);
  assert.match(envExample, /^ESA_ORIGIN_SECRET=\r?$/m);
});
