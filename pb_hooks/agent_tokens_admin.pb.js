/// <reference path="../pb_data/types.d.ts" />

// 后台 Agent 令牌与全局熔断开关管理路由（薄壳）。
// 位于 /api/blog-admin/agent/*，自动受 admin_prefix_guard.pb.js（未登录统一 401）
// 与 lib/agent_tokens_admin.js（TOTP Step-Up + 已验证邮箱）双重保护。

(function () {
  routerAdd('GET', '/api/blog-admin/agent/status', function (c) {
    return require(__hooks + '/lib/agent_tokens_admin.js').getStatus(c);
  });

  routerAdd('PUT', '/api/blog-admin/agent/settings', function (c) {
    return require(__hooks + '/lib/agent_tokens_admin.js').updateSettings(c);
  }, $apis.bodyLimit(4096));

  routerAdd('POST', '/api/blog-admin/agent/tokens', function (c) {
    return require(__hooks + '/lib/agent_tokens_admin.js').createToken(c);
  }, $apis.bodyLimit(16384));

  routerAdd('POST', '/api/blog-admin/agent/tokens/:id/revoke', function (c) {
    return require(__hooks + '/lib/agent_tokens_admin.js').revokeToken(c);
  }, $apis.bodyLimit(4096));

  routerAdd('POST', '/api/blog-admin/agent/tokens/revoke-all', function (c) {
    return require(__hooks + '/lib/agent_tokens_admin.js').revokeAllTokens(c);
  }, $apis.bodyLimit(4096));
})();
