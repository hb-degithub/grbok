/// <reference path="../pb_data/types.d.ts" />

// Gemini Agent 受限远程接口薄壳入口（/api/agent/v1/*）。
//
// 安全设计：
//   1. 前缀防枚举：任何未携带合法 Bearer hba_v1.<24>.<43> 的请求访问 /api/agent/*
//      均统一返回 401 AUTH_REQUIRED，不暴露端点存在性；
//   2. 严格白名单能力：不注册任何 DELETE 路由，不暴露用户/设置/邮件/AI/安全集合；
//   3. PB 0.22 JSVM 约定：每个回调内按需 require(__hooks + '/lib/...')，不依赖顶层闭包。

(function () {
  var POST_BODY_LIMIT = 2 * 1024 * 1024; // 2MB，匹配 Caddyfile @agent_post_api
  var SMALL_BODY_LIMIT = 32 * 1024;      // 32KB

  // 1) 身份自检
  routerAdd('GET', '/api/agent/v1/me', function (c) {
    var auth = require(__hooks + '/lib/agent_auth.js');
    var ctx = auth.authenticateAgent(c, { kind: 'read' });
    return c.json(200, {
      token: {
        id: ctx.tokenId,
        label: ctx.tokenLabel,
        scopes: ctx.scopes,
        expires_at: ctx.expiresAt,
      },
      author: {
        id: ctx.ownerId,
        name: ctx.ownerName,
      },
      capabilities: {
        can_delete: false,
        triggers_outbound_mail: false,
      },
    });
  });

  // 2) 文章管理（无 DELETE）
  routerAdd('GET', '/api/agent/v1/posts', function (c) {
    return require(__hooks + '/lib/agent_posts.js').listPosts(c);
  });
  routerAdd('GET', '/api/agent/v1/posts/:id', function (c) {
    return require(__hooks + '/lib/agent_posts.js').getPost(c);
  });
  routerAdd('POST', '/api/agent/v1/posts', function (c) {
    return require(__hooks + '/lib/agent_posts.js').createPost(c);
  }, $apis.bodyLimit(POST_BODY_LIMIT));
  routerAdd('PATCH', '/api/agent/v1/posts/:id', function (c) {
    return require(__hooks + '/lib/agent_posts.js').updatePost(c);
  }, $apis.bodyLimit(POST_BODY_LIMIT));
  routerAdd('POST', '/api/agent/v1/posts/:id/status', function (c) {
    return require(__hooks + '/lib/agent_posts.js').updatePostStatus(c);
  }, $apis.bodyLimit(SMALL_BODY_LIMIT));

  // 3) 评论管理（无 DELETE、不触发外发邮件）
  routerAdd('GET', '/api/agent/v1/comments', function (c) {
    return require(__hooks + '/lib/agent_comments.js').listComments(c);
  });
  routerAdd('PATCH', '/api/agent/v1/comments/:id/moderate', function (c) {
    return require(__hooks + '/lib/agent_comments.js').moderateComment(c);
  }, $apis.bodyLimit(SMALL_BODY_LIMIT));
  routerAdd('POST', '/api/agent/v1/comments/:id/reply', function (c) {
    return require(__hooks + '/lib/agent_comments.js').replyComment(c);
  }, $apis.bodyLimit(SMALL_BODY_LIMIT));
  routerAdd('POST', '/api/agent/v1/posts/:id/comments', function (c) {
    return require(__hooks + '/lib/agent_comments.js').createPostComment(c);
  }, $apis.bodyLimit(SMALL_BODY_LIMIT));

  // 4) 标签管理（无 DELETE）
  routerAdd('GET', '/api/agent/v1/tags', function (c) {
    return require(__hooks + '/lib/agent_tags.js').listTags(c);
  });
  routerAdd('POST', '/api/agent/v1/tags', function (c) {
    return require(__hooks + '/lib/agent_tags.js').createTag(c);
  }, $apis.bodyLimit(SMALL_BODY_LIMIT));
  routerAdd('PATCH', '/api/agent/v1/tags/:id', function (c) {
    return require(__hooks + '/lib/agent_tags.js').updateTag(c);
  }, $apis.bodyLimit(SMALL_BODY_LIMIT));

  // 5) 前缀兜底（防未注册路径或 DELETE 路由枚举）：未带合法 Token 均统一返 401
  routerAdd('GET', '/api/agent/*', function (c) {
    require(__hooks + '/lib/agent_auth.js').authenticateAgent(c, { kind: 'read' });
    return c.json(404, { code: 404, message: 'Not Found.', data: {} });
  });
  routerAdd('POST', '/api/agent/*', function (c) {
    require(__hooks + '/lib/agent_auth.js').authenticateAgent(c, { kind: 'read' });
    return c.json(404, { code: 404, message: 'Not Found.', data: {} });
  });
  routerAdd('PUT', '/api/agent/*', function (c) {
    require(__hooks + '/lib/agent_auth.js').authenticateAgent(c, { kind: 'read' });
    return c.json(404, { code: 404, message: 'Not Found.', data: {} });
  });
  routerAdd('PATCH', '/api/agent/*', function (c) {
    require(__hooks + '/lib/agent_auth.js').authenticateAgent(c, { kind: 'read' });
    return c.json(404, { code: 404, message: 'Not Found.', data: {} });
  });
  routerAdd('DELETE', '/api/agent/*', function (c) {
    require(__hooks + '/lib/agent_auth.js').authenticateAgent(c, { kind: 'read' });
    return c.json(404, { code: 404, message: 'Not Found.', data: {} });
  });
  routerAdd('HEAD', '/api/agent/*', function (c) {
    require(__hooks + '/lib/agent_auth.js').authenticateAgent(c, { kind: 'read' });
    return c.json(404, { code: 404, message: 'Not Found.', data: {} });
  });
})();
