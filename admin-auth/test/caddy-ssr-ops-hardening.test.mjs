import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dirname, '../..');

test('F42/L3: Caddyfile 封堵双重及多重编码 /_image 绕过，Astro 配置显式禁用 Sharp ImageService', () => {
  const caddy = fs.readFileSync(path.join(ROOT, 'Caddyfile'), 'utf8');
  assert.match(caddy, /@residual_escape_root\s*\{[\s\S]*?path_regexp\s+\(\?i\)\^\/\[\^\/\]\*%\[0-9a-f\]\{2\}/);
  assert.match(caddy, /handle\s+\/_image\*\s*\{[\s\S]*?Cache-Control\s+"no-store"[\s\S]*?respond\s+"Not Found"\s+404/);

  const astroCfg = fs.readFileSync(path.join(ROOT, 'astro/astro.config.mjs'), 'utf8');
  assert.match(astroCfg, /passthroughImageService/);
});

test('F28: /posts/[slug].astro 区分 404 与后端取数错误（503 + 服务端日志），不再静默吞错', () => {
  const slugPage = fs.readFileSync(path.join(ROOT, 'astro/src/pages/posts/[slug].astro'), 'utf8');
  assert.match(slugPage, /status:\s*'error'/);
  assert.match(slugPage, /Astro\.response\.status\s*=\s*503/);
  assert.match(slugPage, /console\.error\('\[ssr:post\]/);
});

test('R3-R6: 非 root systemd 模板、强制加密备份、安全 mktemp 部署与 .env 600 校验', () => {
  const unitPath = path.join(ROOT, 'deploy/blog-astro-ssr.service');
  assert.ok(fs.existsSync(unitPath), '缺少 deploy/blog-astro-ssr.service');
  const unit = fs.readFileSync(unitPath, 'utf8');
  assert.match(unit, /^User=astro$/m);
  assert.match(unit, /^NoNewPrivileges=yes$/m);
  assert.match(unit, /^ProtectSystem=strict$/m);
  assert.match(unit, /^PrivateTmp=yes$/m);
  assert.doesNotMatch(unit, /^User=root$/m);

  const hardenScriptPath = path.join(ROOT, 'deploy/harden-astro-ssr-service.sh');
  assert.ok(fs.existsSync(hardenScriptPath), '缺少 deploy/harden-astro-ssr-service.sh');
  const hardenScript = fs.readFileSync(hardenScriptPath, 'utf8');
  assert.match(hardenScript, /useradd --system/);
  assert.match(hardenScript, /install -m 0600/);

  const backup = fs.readFileSync(path.join(ROOT, 'scripts/backup-pb-data.sh'), 'utf8');
  assert.match(backup, /BACKUP_ALLOW_UNENCRYPTED/);

  const deploy = fs.readFileSync(path.join(ROOT, 'scripts/deploy-ssr.sh'), 'utf8');
  assert.match(deploy, /mktemp -d/);
  assert.match(deploy, /\.env\.ssr/);
  assert.doesNotMatch(deploy, /rm -rf \/tmp\/dist_pkg && mkdir -p \/tmp\/dist_pkg/);

  const secCheck = fs.readFileSync(path.join(ROOT, 'security-check.sh'), 'utf8');
  assert.match(secCheck, /600/);
});
