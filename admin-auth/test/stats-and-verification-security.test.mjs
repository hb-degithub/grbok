import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const ROOT = path.resolve(import.meta.dirname, '../..');

test('F43/L2: client_ip.isTrustedPeer 在非可信 peer 下拒绝地理头，stats_geo 校验代理与字符白名单', () => {
  const clientIp = require('../../pb_hooks/lib/client_ip.js');
  const statsGeo = require('../../pb_hooks/lib/stats_geo.js');

  assert.equal(typeof clientIp.isTrustedPeer, 'function', 'client_ip.js 必须导出 isTrustedPeer');

  // 模拟 PB_TRUSTED_PROXY_IPS=172.18.0.0/16
  globalThis.$os = { getenv: (k) => (k === 'PB_TRUSTED_PROXY_IPS' ? '172.18.0.0/16' : '') };
  delete globalThis.__pbTrustedProxyCache;

  const makeCtx = (remoteAddr, headers) => ({
    request: () => ({
      remoteAddr,
      header: { get: (name) => headers[name.toLowerCase()] || '' },
    }),
  });

  // 1. 直连源站（非可信 peer）伪造的地理头必须全部丢弃
  const untrustedCtx = makeCtx('203.0.113.55:44321', {
    'ali-ip-country': 'CN',
    'ali-geo-region': 'xgeo080r7f3a',
    'ali-geo-city': '<script>alert(1)</script>',
  });
  assert.equal(clientIp.isTrustedPeer(untrustedCtx), false);
  assert.equal(statsGeo._fromHeaders(untrustedCtx), null);

  // 2. 可信代理下，虚构国码 ZY 被拒绝
  const fakeCountryCtx = makeCtx('172.18.0.2:12345', {
    'ali-ip-country': 'ZY',
    'ali-geo-region': 'Beijing',
    'ali-geo-city': 'Beijing',
  });
  assert.equal(clientIp.isTrustedPeer(fakeCountryCtx), true);
  assert.equal(statsGeo._fromHeaders(fakeCountryCtx), null);

  // 3. 可信代理下，合法国码放行，但含 HTML/注入字符的 region/city 被清空
  const dirtyFieldsCtx = makeCtx('172.18.0.2:12345', {
    'ali-ip-country': 'CN',
    'ali-geo-region': '<script>x</script>',
    'ali-geo-city': 'XGEO"><img src=x>',
  });
  const res = statsGeo._fromHeaders(dirtyFieldsCtx);
  assert.equal(res.country, 'CN');
  assert.equal(res.region_code, '');
  assert.equal(res.city, '');

  // 4. 可信代理下，合法中文/英文城市正常保留
  const cleanCtx = makeCtx('172.18.0.2:12345', {
    'ali-ip-country': 'CN',
    'ali-geo-region': 'guangdong',
    'ali-geo-city': 'Shenzhen',
  });
  const clean = statsGeo._fromHeaders(cleanCtx);
  assert.equal(clean.country, 'CN');
  assert.equal(clean.region_code, '广东');
  assert.equal(clean.city, 'Shenzhen');

  delete globalThis.$os;
  delete globalThis.__pbTrustedProxyCache;
});

test('F21/F26/R8 & F37: stats_lib 匿名不泄露 regions、归一化 path 去重、原子更新 views 且 link_click 去重', () => {
  const statsLib = require('../../pb_hooks/lib/stats_lib.js');
  const src = fs.readFileSync(path.join(ROOT, 'pb_hooks/lib/stats_lib.js'), 'utf8');

  assert.equal(typeof statsLib.normalizeTrackPath, 'function', 'stats_lib.js 必须导出 normalizeTrackPath');
  assert.equal(statsLib.normalizeTrackPath('/posts/hello/?utm=1#top'), '/posts/hello');
  assert.equal(statsLib.normalizeTrackPath('/posts/hello///?a=1'), '/posts/hello');
  assert.equal(statsLib.normalizeTrackPath('/'), '/');

  // 原子 UPDATE posts SET views，避免 txDao.saveRecord 覆写 posts.updated
  assert.match(src, /UPDATE posts SET views = COALESCE\(views, 0\) \+ 1 WHERE id = \{:id\}/);
  // link_click 必须检查当日重复
  assert.match(src, /hasExistingLinkClick/);
  // 匿名 blog-stats?geo=1 只返回国家级离散热度，彻底不下发 regions/city 明细
  assert.match(src, /response\.geo\s*=\s*\{\s*countries:\s*countries\s*\}/);
  assert.doesNotMatch(src, /regions\s*:/);
});

test('F44: /api/comments/verification/send 强制校验 comment_id 归属或登录用户本人邮箱，防止向任意邮箱群发', () => {
  const src = fs.readFileSync(path.join(ROOT, 'pb_hooks/lib/comment_actions_lib.js'), 'utf8');
  assert.match(src, /body\.comment_id/);
  assert.match(src, /findComment\(commentId\)/);
  assert.match(src, /author_email/);

  const svc = fs.readFileSync(path.join(ROOT, 'astro/src/lib/services/commentService.ts'), 'utf8');
  assert.match(svc, /comment_id/);
});

test('F21: 存在确保 settings/posts 公开集合规则与真实 down 回滚的迁移', () => {
  const migPath = path.join(ROOT, 'pb_migrations/20261127101000_ensure_public_collection_rules.pb.js');
  assert.ok(fs.existsSync(migPath), '缺少 20261127101000_ensure_public_collection_rules.pb.js');
  const mig = fs.readFileSync(migPath, 'utf8');
  assert.match(mig, /status = "published"/);
  assert.match(mig, /PUBLIC_SETTINGS_RULE/);
});
