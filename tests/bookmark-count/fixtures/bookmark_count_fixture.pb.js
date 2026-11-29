/// <reference path="../../../pb_local/pb/pb_data/types.d.ts" />

// B11（2026-11-28 后端可靠性与性能计划第 11 项）收藏计数夹具 —— 仅隔离测试实例加载。
//
// 由 tests/bookmark-count/harness.mjs 复制进临时实例的 pb_hooks 目录，
// 生产 PocketBase 不会加载本文件（tests/ 不属于部署产物）。
//
// 职责：
//   * 造原生 admin / 已验证 reader 账号并直接签发 token（绕开密码登录限流）；
//   * 生成历史收藏行（只有 visitor_hash、没有 user）与 1 万条合成收藏行；
//   * 暴露 EXPLAIN QUERY PLAN，验证 COUNT 聚合沿用以 post 开头的索引；
//   * 暴露新旧两种计数实现的分时基准（COUNT 单查询 vs 旧分页循环）；
//   * 暴露“事务内插入 → 计数 → 回滚”时序，证明 countBookmarks 使用调用方 txDao；
//   * 用 SQLite 触发器制造真实的插入/删除回滚，验证端点失败后没有半写入。
//
// PB 0.22 JSVM 陷阱（与 tests/ai-comment-race、tests/security-rate 一致）：
//   routerAdd 回调按源码字符串在请求级 runtime 重新 eval，访问不到本文件 IIFE
//   的闭包变量与函数，因此每个 handler 必须完全自包含。
(function () {
  // 原生 admin：用 DAO 创建，token 由 $tokens.adminAuthToken 签发（不依赖 CLI）。
  // 常量必须写在回调内部：PB 0.22 的 routerAdd 回调按源码字符串重新 eval，
  // 访问不到本 IIFE 的文件级变量。
  routerAdd('POST', '/api/test/bookmark-count/bootstrap', function (c) {
    var adminEmail = 'b11-native-admin@example.local';
    var adminPassword = 'B11Test12345!';
    var dao = $app.dao();
    var adminRecord = null;
    try {
      adminRecord = dao.findAdminByEmail(adminEmail);
    } catch (_) {
      adminRecord = null;
    }
    if (!adminRecord) adminRecord = new Admin();
    adminRecord.email = adminEmail;
    adminRecord.setPassword(adminPassword);
    dao.saveAdmin(adminRecord);
    return c.json(200, {
      ok: true,
      adminId: String(adminRecord.id),
      adminToken: String($tokens.adminAuthToken($app, adminRecord)),
      adminEmail: adminEmail,
    });
  });

  // 造已验证 reader 账号（幂等：同邮箱复用），返回可直接用于 Authorization 的 token。
  routerAdd('POST', '/api/test/bookmark-count/seed-user', function (c) {
    var body = {};
    try { body = JSON.parse(readerToString(c.request().body, 8192) || '{}') || {}; } catch (_) { body = {}; }
    var email = String(body.email || '').trim().toLowerCase();
    var name = String(body.name || email);
    if (!email) return c.json(400, { ok: false, error: 'EMAIL_REQUIRED' });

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
      record.set('username', 'b11_' + $security.randomString(10).toLowerCase());
    }
    record.set('role', 'reader');
    record.set('verified', true);
    record.setPassword('B11Test12345!');
    try { record.refreshTokenKey(); } catch (_) {}
    dao.saveRecord(record);

    return c.json(200, {
      ok: true,
      id: String(record.id),
      email: String(record.get('email') || ''),
      verified: !!record.getBool('verified'),
      token: String($tokens.recordAuthToken($app, record)),
    });
  });

  // 清空限流桶：用例之间隔离。只删桶，不改策略阈值。
  routerAdd('POST', '/api/test/bookmark-count/reset-rate', function (c) {
    var deleted = 0;
    $app.dao().runInTransaction(function (txDao) {
      var rows = txDao.findRecordsByFilter('security_rate_buckets', 'id != ""', '', 500, 0, {}) || [];
      for (var i = 0; i < rows.length; i++) {
        txDao.deleteRecord(rows[i]);
        deleted++;
      }
    });
    return c.json(200, { ok: true, deleted: deleted });
  });

  // 合成收藏行（直接落库，绕过请求钩子）。
  //   mode=dao：逐条 saveRecord（历史数据用例，行数很少）
  //   mode=sql：一条递归 CTE 批量插入（1 万条合成场景）
  routerAdd('POST', '/api/test/bookmark-count/rows', function (c) {
    var body = {};
    try { body = JSON.parse(readerToString(c.request().body, 8192) || '{}') || {}; } catch (_) { body = {}; }
    var postId = String(body.postId || '').trim();
    var count = Number(body.count || 0);
    var mode = String(body.mode || 'dao');
    var tag = String(body.tag || 'hist');
    if (!/^[A-Za-z0-9]{1,31}$/.test(postId)) return c.json(400, { ok: false, error: 'INVALID_POST' });
    if (!(count >= 1 && count <= 20000)) return c.json(400, { ok: false, error: 'INVALID_COUNT' });
    if (!/^[A-Za-z0-9]{1,16}$/.test(tag)) return c.json(400, { ok: false, error: 'INVALID_TAG' });

    var inserted = 0;
    if (mode === 'sql') {
      var insertSql = 'WITH RECURSIVE seq(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM seq WHERE n < {:count})'
        + ' INSERT INTO post_bookmarks (id, created, updated, post, visitor_hash, user)'
        + " SELECT printf('b11%s%06d', {:tag}, n),"
        + "        strftime('%Y-%m-%d %H:%M:%fZ','now'),"
        + "        strftime('%Y-%m-%d %H:%M:%fZ','now'),"
        + '        {:post},'
        + "        printf('b11-%s-%06d-xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx', {:tag}, n),"
        + "        ''"
        + ' FROM seq';
      $app.dao().runInTransaction(function (txDao) {
        txDao.db().newQuery(insertSql).bind({ count: count, tag: tag, post: postId }).execute();
        inserted = count;
      });
    } else {
      $app.dao().runInTransaction(function (txDao) {
        var collection = txDao.findCollectionByNameOrId('post_bookmarks');
        for (var i = 1; i <= count; i++) {
          var record = new Record(collection);
          record.set('post', postId);
          // 历史行：只有 visitor_hash，没有 user 绑定（加固前的旧数据形状）。
          record.set('visitor_hash', 'b11-' + tag + '-' + i + '-xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx');
          txDao.saveRecord(record);
          inserted++;
        }
      });
    }

    return c.json(200, { ok: true, inserted: inserted, mode: mode });
  });

  // EXPLAIN QUERY PLAN：直接解释 countBookmarks 使用的同一条参数化聚合。
  // 静态契约（count-shape.test.mjs）已固定实现体内 SQL 与本处完全一致。
  routerAdd('GET', '/api/test/bookmark-count/explain', function (c) {
    var postId = String(c.queryParam('post') || '').trim();
    if (!/^[A-Za-z0-9]{1,31}$/.test(postId)) return c.json(400, { ok: false, error: 'INVALID_POST' });
    var sql = 'EXPLAIN QUERY PLAN SELECT COUNT(*) AS total FROM post_bookmarks WHERE post = {:post}';
    var rows = arrayOf(new DynamicModel({ id: 0, parent: 0, notused: 0, detail: '' }));
    $app.dao().db().newQuery(sql).bind({ post: postId }).all(rows);
    var details = [];
    for (var i = 0; i < rows.length; i++) details.push(String(rows[i].detail || ''));
    return c.json(200, { ok: true, details: details });
  });

  // 计数实现分时基准（由 Node 侧计时，避免 PB JSVM 只有毫秒级 Date.now）：
  //   mode=count      调用真实 countBookmarks（单查询实现）
  //   mode=pagination 复刻旧实现的 500 条/页分页循环（对照基线）
  routerAdd('POST', '/api/test/bookmark-count/bench', function (c) {
    var body = {};
    try { body = JSON.parse(readerToString(c.request().body, 8192) || '{}') || {}; } catch (_) { body = {}; }
    var postId = String(body.postId || '').trim();
    var mode = String(body.mode || 'count');
    var iterations = Number(body.iterations || 1);
    if (!/^[A-Za-z0-9]{1,31}$/.test(postId)) return c.json(400, { ok: false, error: 'INVALID_POST' });
    if (!(iterations >= 1 && iterations <= 5000)) return c.json(400, { ok: false, error: 'INVALID_ITERATIONS' });

    var dao = $app.dao();
    var last = 0;
    if (mode === 'count') {
      var lib = require(__hooks + '/lib/post_actions_lib.js');
      if (typeof lib.countBookmarks !== 'function') {
        return c.json(500, { ok: false, error: 'COUNT_NOT_EXPORTED' });
      }
      for (var i = 0; i < iterations; i++) last = lib.countBookmarks(dao, postId);
    } else if (mode === 'pagination') {
      // 旧实现复刻：500/页翻到底，行数累加。
      for (var j = 0; j < iterations; j++) {
        var total = 0;
        var page = 0;
        while (true) {
          var rows = dao.findRecordsByFilter(
            'post_bookmarks',
            'post = {:post}',
            'created',
            500,
            page * 500,
            { post: postId },
          );
          total += rows.length;
          if (rows.length < 500) break;
          page++;
        }
        last = total;
      }
    } else {
      return c.json(400, { ok: false, error: 'INVALID_MODE' });
    }

    return c.json(200, { ok: true, mode: mode, iterations: iterations, last: last });
  });

  // 写事务时序：事务内插入一条收藏 → countBookmarks(txDao) → 主动抛错回滚。
  // 返回 before/insideFirst/after 三个计数：
  //   insideFirst 必须等于 before + 1（计数看到同一事务内未提交的写入）
  //   after 必须等于 before（回滚后没有残留行）
  routerAdd('POST', '/api/test/bookmark-count/bench-tx', function (c) {
    var body = {};
    try { body = JSON.parse(readerToString(c.request().body, 8192) || '{}') || {}; } catch (_) { body = {}; }
    var postId = String(body.postId || '').trim();
    var iterations = Number(body.iterations || 1);
    var userId = String(body.userId || '');
    if (!/^[A-Za-z0-9]{1,31}$/.test(postId)) return c.json(400, { ok: false, error: 'INVALID_POST' });
    if (!(iterations >= 1 && iterations <= 2000)) return c.json(400, { ok: false, error: 'INVALID_ITERATIONS' });

    var lib = require(__hooks + '/lib/post_actions_lib.js');
    if (typeof lib.countBookmarks !== 'function') {
      return c.json(500, { ok: false, error: 'COUNT_NOT_EXPORTED' });
    }

    var dao = $app.dao();
    var before = lib.countBookmarks(dao, postId);
    var insideFirst = -1;
    var completed = 0;
    for (var i = 0; i < iterations; i++) {
      (function (iteration) {
        try {
          dao.runInTransaction(function (txDao) {
            var record = new Record(txDao.findCollectionByNameOrId('post_bookmarks'));
            record.set('post', postId);
            record.set('visitor_hash', 'b11-tx-' + iteration + '-' + $security.randomString(24));
            if (userId) {
              try { record.set('user', userId); } catch (_) {}
            }
            txDao.saveRecord(record);
            var inside = lib.countBookmarks(txDao, postId);
            if (iteration === 0) insideFirst = inside;
            completed++;
            // 主动回滚：验证计数与写入同属调用方事务，失败不留半写。
            throw new Error('b11_forced_rollback');
          });
        } catch (_) {
          /* 预期回滚 */
        }
      })(i);
    }
    var after = lib.countBookmarks(dao, postId);

    return c.json(200, {
      ok: true,
      iterations: iterations,
      before: before,
      insideFirst: insideFirst,
      after: after,
      committed: 0,
      attempted: completed,
    });
  });

  // SQLite 触发器：让下一次真实端点写入/删除在该文章上必然失败，用来验证事务回滚。
  routerAdd('POST', '/api/test/bookmark-count/trigger', function (c) {
    var body = {};
    try { body = JSON.parse(readerToString(c.request().body, 8192) || '{}') || {}; } catch (_) { body = {}; }
    var postId = String(body.postId || '').trim();
    var kind = String(body.kind || 'insert');
    var action = String(body.action || 'create');
    if (!/^[A-Za-z0-9]{1,31}$/.test(postId)) return c.json(400, { ok: false, error: 'INVALID_POST' });
    if (kind !== 'insert' && kind !== 'delete') return c.json(400, { ok: false, error: 'INVALID_KIND' });
    if (action !== 'create' && action !== 'drop') return c.json(400, { ok: false, error: 'INVALID_ACTION' });

    var name = 'b11_rollback_' + kind;
    var sql;
    if (action === 'drop') {
      sql = 'DROP TRIGGER IF EXISTS ' + name;
    } else if (kind === 'insert') {
      sql = 'CREATE TRIGGER ' + name + ' AFTER INSERT ON post_bookmarks'
        + " WHEN NEW.post = '" + postId + "'"
        + " BEGIN SELECT RAISE(ABORT, 'b11_forced_rollback'); END";
    } else {
      sql = 'CREATE TRIGGER ' + name + ' AFTER DELETE ON post_bookmarks'
        + " WHEN OLD.post = '" + postId + "'"
        + " BEGIN SELECT RAISE(ABORT, 'b11_forced_rollback'); END";
    }
    $app.dao().db().newQuery('DROP TRIGGER IF EXISTS ' + name).execute();
    if (action === 'create') $app.dao().db().newQuery(sql).execute();
    return c.json(200, { ok: true, name: name, action: action });
  });
})();
