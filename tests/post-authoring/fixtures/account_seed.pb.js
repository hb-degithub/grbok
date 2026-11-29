/// <reference path="../../../pb_local/pb/pb_data/types.d.ts" />

// A1（2026-11-28 后端可靠性与性能计划）账号夹具 —— 仅测试实例加载。
//
// 由 scripts/test-post-authoring.mjs 复制到隔离实例的 pb_hooks 目录，
// 生产 PocketBase 不会加载本文件（tests/ 不属于部署产物）。
//
// 为什么用内部 DAO 造账号：users.createRule 只允许 super_admin 或自注册的
// reader，author/admin 角色无法从公开记录 API 创建。四类账号（原生 admin 由
// 官方 CLI 写入，users 里的 author/admin/reader 由本夹具写入）是 A1 的固定
// 测试基线。这是测试装置，不改变任何业务语义。
//
// PB 0.22 JSVM 陷阱：routerAdd 回调按源码字符串在请求级 runtime 重新 eval，
// 访问不到本文件 IIFE 的闭包变量，因此每个 handler 必须完全自包含。
(function () {
  // 造一个已验证的 users 记录（幂等：同邮箱则复用）。
  routerAdd('POST', '/api/test/post-authoring/seed-user', function (c) {
    var body = {};
    try {
      body = JSON.parse(readerToString(c.request().body, 8192) || '{}') || {};
    } catch (_) {
      body = {};
    }
    var email = String(body.email || '').trim().toLowerCase();
    var password = String(body.password || '');
    var role = String(body.role || 'reader');
    var name = String(body.name || email);
    if (!email || !password) return c.json(400, { ok: false, error: 'INVALID_REQUEST' });
    if (['reader', 'author', 'admin', 'super_admin'].indexOf(role) === -1) {
      return c.json(400, { ok: false, error: 'INVALID_ROLE' });
    }

    var dao = $app.dao();
    var collection = dao.findCollectionByNameOrId('users');
    var record = null;
    try {
      record = dao.findFirstRecordByFilter('users', 'email = {:email}', { email: email });
    } catch (_) {
      record = null;
    }
    if (!record) record = new Record(collection);
    record.set('email', email);
    record.set('name', name);
    // users 是 auth 集合，username 属于系统字段（不在 schema.fields() 里），
    // PB 0.22.48 保存 auth 记录时要求非空用户名。
    record.set('username', 'seed_' + $security.randomString(10).toLowerCase());
    record.set('role', role);
    record.set('verified', true);
    record.setPassword(password);
    try { record.refreshTokenKey(); } catch (_) {}
    dao.saveRecord(record);

    return c.json(200, {
      ok: true,
      id: record.id,
      email: String(record.get('email') || ''),
      role: String(record.get('role') || ''),
      verified: !!record.getBool('verified'),
      passwordValid: record.validatePassword(password),
    });
  });

  // 暴露被测集合的规则与字段，证明「请求钩子 + 集合规则」同时生效，
  // 而不是靠放宽规则让测试变绿。
  routerAdd('GET', '/api/test/post-authoring/contract', function (c) {
    var dao = $app.dao();
    var posts = dao.findCollectionByNameOrId('posts');
    var names = [];
    try {
      var fields = posts.schema.fields();
      for (var i = 0; i < fields.length; i++) names.push(String(fields[i].name));
    } catch (_) {}
    return c.json(200, {
      ok: true,
      posts: {
        listRule: posts.listRule === null ? null : String(posts.listRule),
        viewRule: posts.viewRule === null ? null : String(posts.viewRule),
        createRule: posts.createRule === null ? null : String(posts.createRule),
        updateRule: posts.updateRule === null ? null : String(posts.updateRule),
        deleteRule: posts.deleteRule === null ? null : String(posts.deleteRule),
      },
      fields: names,
    });
  });
})();
