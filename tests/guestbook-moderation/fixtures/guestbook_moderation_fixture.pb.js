/// <reference path="../../../pb_local/pb/pb_data/types.d.ts" />

// B9（2026-11-28 计划第 9 项）留言审核字段夹具 —— 仅测试实例加载。
//
// 由 tests/guestbook-moderation/harness.mjs 复制到隔离实例的 pb_hooks 目录，
// 生产 PocketBase 不会加载本文件（tests/ 不属于部署产物）。
//
// 职责：
//   * 造已验证 users 账号（reader / super_admin），用于普通留言与管理员创建；
//   * 清空 guestbook_ip 限流桶，保证用例间互不影响（不改策略阈值）；
//   * 写入启用状态的 ai_settings，把 base_url 指向本进程 127.0.0.1 的 AI stub；
//   * 用与 pb_hooks/lib/admin_step_up.js 相同的 HMAC 算法铸造 step-up 会话，
//     让管理员创建/审核入口走真实鉴权路径，而不是绕过钩子。
//
// PB 0.22 JSVM 陷阱：routerAdd 回调按源码字符串在请求级 runtime 重新 eval，
// 访问不到本文件 IIFE 的闭包变量，因此每个 handler 必须完全自包含。
(function () {
  // 清空限流桶：用例之间隔离。只删桶，不改策略阈值。
  routerAdd('POST', '/api/test/guestbook-moderation/reset-rate', function (c) {
    var deleted = 0;
    $app.dao().runInTransaction(function (txDao) {
      var rows = txDao.findRecordsByFilter(
        'security_rate_buckets', 'policy = {:policy}', '', 500, 0, { policy: 'guestbook_ip' },
      );
      for (var i = 0; i < rows.length; i++) {
        txDao.deleteRecord(rows[i]);
        deleted++;
      }
    });
    return c.json(200, { ok: true, deleted: deleted });
  });

  // 造已验证 users 账号（幂等：同邮箱复用）。role 用于管理员创建/审核路径。
  routerAdd('POST', '/api/test/guestbook-moderation/seed-user', function (c) {
    var body = {};
    try {
      body = JSON.parse(readerToString(c.request().body, 8192) || '{}') || {};
    } catch (_) {
      body = {};
    }
    var email = String(body.email || '').trim().toLowerCase();
    var password = String(body.password || '');
    var name = String(body.name || email);
    var role = String(body.role || 'reader');
    var level = Number(body.level || 1);
    if (!email || !password) return c.json(400, { ok: false, error: 'INVALID_REQUEST' });
    if (['reader', 'author', 'admin', 'super_admin'].indexOf(role) === -1) {
      return c.json(400, { ok: false, error: 'INVALID_ROLE' });
    }
    if (!(level >= 0 && level <= 5)) return c.json(400, { ok: false, error: 'INVALID_LEVEL' });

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
    if (!String(record.getString('username') || '')) {
      record.set('username', 'b9_' + $security.randomString(10).toLowerCase());
    }
    record.set('role', role);
    record.set('verified', true);
    record.set('level', level);
    record.setPassword(password);
    try { record.refreshTokenKey(); } catch (_) {}
    dao.saveRecord(record);

    return c.json(200, {
      ok: true,
      id: record.id,
      email: String(record.get('email') || ''),
      role: String(record.get('role') || ''),
      verified: !!record.getBool('verified'),
      level: record.getInt('level'),
      passwordValid: record.validatePassword(password),
    });
  });

  // 写入启用状态的 ai_settings：base_url 指向本地 stub，api_key 用环境变量兜底。
  routerAdd('POST', '/api/test/guestbook-moderation/ai-settings', function (c) {
    var body = {};
    try {
      body = JSON.parse(readerToString(c.request().body, 8192) || '{}') || {};
    } catch (_) {
      body = {};
    }
    var baseUrl = String(body.baseUrl || '').trim();
    var model = String(body.model || 'b9-moderation-stub').trim();
    if (!baseUrl) return c.json(400, { ok: false, error: 'BASE_URL_REQUIRED' });

    var dao = $app.dao();
    var rows = dao.findRecordsByFilter('ai_settings', '1=1', '', 1, 0, {});
    var record = rows && rows.length ? rows[0] : null;
    if (!record) record = new Record(dao.findCollectionByNameOrId('ai_settings'));
    record.set('enabled', true);
    record.set('base_url', baseUrl);
    record.set('model', model);
    record.set('timeout_seconds', Number(body.timeoutSeconds || 10));
    record.set('article_publish_mode', 'draft');
    record.set('comment_mode', 'off');
    record.set('banned_words_enabled', false);
    record.set('banned_words', []);
    record.set('reply_name', 'AI 助手');
    record.set('reply_persona', '');
    record.set('updated_by', 'b9_fixture');
    record.set('updated_at', new Date().toISOString());
    dao.saveRecord(record);

    return c.json(200, { ok: true, enabled: record.getBool('enabled'), baseUrl: record.getString('base_url') });
  });

  // 铸造 step-up 会话：算法与 pb_hooks/lib/admin_step_up.js 的 hash/ipBindKey 对齐。
  // 仅隔离测试实例可用；生产不加载 tests/。
  routerAdd('POST', '/api/test/guestbook-moderation/step-up', function (c) {
    var body = {};
    try {
      body = JSON.parse(readerToString(c.request().body, 8192) || '{}') || {};
    } catch (_) {
      body = {};
    }
    var selector = String(body.selector || '').trim();
    var rawSecret = String(body.rawSecret || '').trim();
    var clientSession = String(body.clientSession || '').trim();
    var fingerprint = String(body.fingerprint || '').trim();
    var userAgent = String(body.userAgent || '').trim();
    var userId = String(body.userId || '').trim();
    if (!selector || !rawSecret || !clientSession || !fingerprint || !userAgent || !userId) {
      return c.json(400, { ok: false, error: 'INVALID_REQUEST' });
    }
    if (!/^[A-Za-z0-9_-]{24}$/.test(selector) || !/^[A-Za-z0-9_-]{43}$/.test(rawSecret)) {
      return c.json(400, { ok: false, error: 'INVALID_CREDENTIAL_SHAPE' });
    }

    var secret = String($os.getenv('ADMIN_AUTH_HASH_SECRET') || '');
    if (secret.length < 32) return c.json(503, { ok: false, error: 'HASH_SECRET_MISSING' });

    function hash(namespace, value) {
      return $security.hs256(namespace + ':' + String(value), secret);
    }
    function ipBindKey(ip) {
      var v = String(ip || '').trim();
      if (!v) return '';
      if (v.indexOf(':') === -1) {
        var parts = v.split('.');
        return parts.length === 4 ? 'v4:' + parts[0] + '.' + parts[1] + '.' + parts[2] + '.0/24' : '';
      }
      return '';
    }

    var ip = require(__hooks + '/lib/client_ip.js').clientIp(c);
    var dao = $app.dao();
    var user = null;
    try {
      user = dao.findRecordById('users', userId);
    } catch (_) {
      return c.json(404, { ok: false, error: 'USER_NOT_FOUND' });
    }
    var record = new Record(dao.findCollectionByNameOrId('admin_step_up_sessions'));
    record.set('user', user.id);
    record.set('selector', selector);
    record.set('secret_hmac', hash('step-up-secret', rawSecret));
    record.set('client_session_hmac', hash('step-up-client-session', clientSession));
    record.set('fingerprint_hash', hash('step-up-fingerprint', fingerprint));
    record.set('ip_hash', hash('step-up-ip', ipBindKey(ip)));
    record.set('user_agent_hash', hash('step-up-ua', userAgent));
    record.set('verified_at', new Date().toISOString());
    record.set('expires_at', new Date(Date.now() + 5 * 60 * 1000).toISOString());
    dao.saveRecord(record);

    return c.json(200, {
      ok: true,
      selector: selector,
      ip: ip,
      userId: user.id,
      expiresAt: record.getString('expires_at'),
    });
  });
})();
