/// <reference path="../../../pb_local/pb/pb_data/types.d.ts" />

// A3（2026-11-28 后端可靠性与性能计划 第 3 项）评论回复夹具 —— 仅测试实例加载。
//
// 由 scripts/test-comment-replies.mjs 复制到隔离实例的 pb_hooks 目录，
// 生产 PocketBase 不会加载本文件（tests/ 不属于部署产物）。
//
// 职责：
//   * 造验证过的 Lv3 users 账号（评论免审核，聚焦深度/父链语义）；
//   * 用内部 DAO 写入任意 status/deleted/父链的评论，构造多楼层与循环 parent_id
//     （请求钩子只覆盖 API 写入，DAO 写入是构造畸形历史数据的唯一途径）；
//   * 暴露 ai_comment_worker 的父链解析结果，证明两个入口共用同一实现。
//
// PB 0.22 JSVM 陷阱：routerAdd 回调按源码字符串在请求级 runtime 重新 eval，
// 访问不到本文件 IIFE 的闭包变量，因此每个 handler 必须完全自包含。
(function () {
  // 清空限流桶：用例之间隔离。只删桶，不改策略阈值。
  routerAdd('POST', '/api/test/comment-replies/reset-rate', function (c) {
    var deleted = 0;
    $app.dao().runInTransaction(function (txDao) {
      var rows = txDao.findRecordsByFilter('security_rate_buckets', 'id != ""', '', 500, 0);
      for (var i = 0; i < rows.length; i++) {
        txDao.deleteRecord(rows[i]);
        deleted++;
      }
    });
    return c.json(200, { ok: true, deleted: deleted });
  });

  // 造已验证 users 账号（幂等：同邮箱复用）。level 用于触发 Lv3 免审核路径。
  routerAdd('POST', '/api/test/comment-replies/seed-user', function (c) {
    var body = {};
    try {
      body = JSON.parse(readerToString(c.request().body, 8192) || '{}') || {};
    } catch (_) {
      body = {};
    }
    var email = String(body.email || '').trim().toLowerCase();
    var password = String(body.password || '');
    var name = String(body.name || email);
    var level = Number(body.level || 3);
    if (!email || !password) return c.json(400, { ok: false, error: 'INVALID_REQUEST' });
    if (!(level >= 1 && level <= 5)) return c.json(400, { ok: false, error: 'INVALID_LEVEL' });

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
      record.set('username', 'a3_' + $security.randomString(10).toLowerCase());
    }
    record.set('role', 'reader');
    record.set('verified', true);
    record.set('level', level);
    record.setPassword(password);
    try { record.refreshTokenKey(); } catch (_) {}
    dao.saveRecord(record);

    return c.json(200, {
      ok: true,
      id: record.id,
      email: String(record.get('email') || ''),
      verified: !!record.getBool('verified'),
      level: record.getInt('level'),
      passwordValid: record.validatePassword(password),
    });
  });

  // 内部 DAO 写一条评论（绕过请求钩子；status/deleted/parent 均可指定）。
  routerAdd('POST', '/api/test/comment-replies/comment', function (c) {
    var body = {};
    try {
      body = JSON.parse(readerToString(c.request().body, 16384) || '{}') || {};
    } catch (_) {
      body = {};
    }
    var postId = String(body.postId || '').trim();
    if (!postId) return c.json(400, { ok: false, error: 'POST_REQUIRED' });

    var dao = $app.dao();
    var collection = dao.findCollectionByNameOrId('comments');
    var record = new Record(collection);
    record.set('post_id', postId);
    if (body.parentId) record.set('parent_id', String(body.parentId));
    record.set('author_name', String(body.authorName || 'A3 DAO'));
    record.set('author_email', String(body.authorEmail || ''));
    record.set('content', String(body.content || 'A3 dao comment'));
    record.set('status', String(body.status || 'approved'));
    record.set('deleted', body.deleted === true);
    record.set('is_ai', body.isAi === true);
    record.set('ai_moderated', false);
    record.set('ai_replied', false);
    dao.saveRecord(record);

    return c.json(200, {
      ok: true,
      id: record.id,
      status: String(record.get('status') || ''),
      deleted: record.getBool('deleted'),
      parentId: String(record.get('parent_id') || ''),
    });
  });

  // 构造 depth 层（顶层=1）的已审核评论链，返回各层 id。DAO 写入不受钩子限制，
  // 可以一次性造出超过 5 层的历史数据，用来验证“读取/回复”侧不再生成第 7 层。
  routerAdd('POST', '/api/test/comment-replies/chain', function (c) {
    var body = {};
    try {
      body = JSON.parse(readerToString(c.request().body, 8192) || '{}') || {};
    } catch (_) {
      body = {};
    }
    var postId = String(body.postId || '').trim();
    var depth = Number(body.depth || 1);
    if (!postId) return c.json(400, { ok: false, error: 'POST_REQUIRED' });
    if (!(depth >= 1 && depth <= 10)) return c.json(400, { ok: false, error: 'INVALID_DEPTH' });

    var dao = $app.dao();
    var collection = dao.findCollectionByNameOrId('comments');
    var ids = [];
    var parentId = '';
    for (var i = 1; i <= depth; i++) {
      var record = new Record(collection);
      record.set('post_id', postId);
      if (parentId) record.set('parent_id', parentId);
      record.set('author_name', 'A3 chain L' + i);
      record.set('author_email', '');
      record.set('content', 'A3 chain level ' + i);
      record.set('status', 'approved');
      record.set('deleted', false);
      record.set('is_ai', false);
      record.set('ai_moderated', false);
      record.set('ai_replied', false);
      dao.saveRecord(record);
      ids.push(record.id);
      parentId = record.id;
    }
    return c.json(200, { ok: true, ids: ids });
  });

  // 改写 parent_id（仅测试实例；构造自环/双节点循环等畸形历史数据）。
  routerAdd('POST', '/api/test/comment-replies/set-parent', function (c) {
    var body = {};
    try {
      body = JSON.parse(readerToString(c.request().body, 8192) || '{}') || {};
    } catch (_) {
      body = {};
    }
    var id = String(body.id || '').trim();
    var parentId = String(body.parentId || '').trim();
    if (!id || !parentId) return c.json(400, { ok: false, error: 'INVALID_REQUEST' });
    var dao = $app.dao();
    var record = dao.findRecordById('comments', id);
    record.set('parent_id', parentId);
    dao.saveRecord(record);
    return c.json(200, { ok: true, id: record.id, parentId: String(record.get('parent_id') || '') });
  });

  // worker 侧的父链解析结果。resolveCommentThread 是 A3 要求两个入口共用的唯一实现；
  // 尚未实现时返回 501，让 RED 证据指向“缺少共享解析器”而不是笼统 500。
  routerAdd('GET', '/api/test/comment-replies/thread', function (c) {
    var worker = require(__hooks + '/lib/ai_comment_worker.js');
    if (typeof worker.resolveCommentThread !== 'function') {
      return c.json(501, { ok: false, error: 'MISSING_RESOLVE_COMMENT_THREAD' });
    }
    var id = String(c.queryParam('id') || '').trim();
    if (!id) return c.json(400, { ok: false, error: 'ID_REQUIRED' });
    var dao = $app.dao();
    var record = null;
    try {
      record = dao.findRecordById('comments', id);
    } catch (_) {
      return c.json(404, { ok: false, error: 'COMMENT_NOT_FOUND' });
    }
    var info = worker.resolveCommentThread(dao, record);
    return c.json(200, { ok: true, maxDepth: worker.MAX_NESTING_DEPTH, thread: info });
  });

  // worker 的深度上限 + 是否已导出共享解析器（运行时证据）。
  routerAdd('GET', '/api/test/comment-replies/policy', function (c) {
    var worker = require(__hooks + '/lib/ai_comment_worker.js');
    return c.json(200, {
      ok: true,
      maxDepth: typeof worker.MAX_NESTING_DEPTH === 'number' ? worker.MAX_NESTING_DEPTH : null,
      hasResolver: typeof worker.resolveCommentThread === 'function',
      ancestorScan: typeof (worker._internal && worker._internal.ancestorScan) === 'function',
    });
  });

  // 走 worker 的单条回复路径（cutoff=-1 = 管理员手动触发的语义）。
  // 未配置 AI 时，通过深度检查的评论会走到 aiClient 并因配置缺失失败——
  // 这正好区分“被深度/环检查跳过”和“通过检查、进入生成阶段”。
  routerAdd('POST', '/api/test/comment-replies/worker-reply', function (c) {
    var body = {};
    try {
      body = JSON.parse(readerToString(c.request().body, 8192) || '{}') || {};
    } catch (_) {
      body = {};
    }
    var id = String(body.id || '').trim();
    if (!id) return c.json(400, { ok: false, error: 'ID_REQUIRED' });
    var worker = require(__hooks + '/lib/ai_comment_worker.js');
    var dao = $app.dao();
    var record = null;
    try {
      record = dao.findRecordById('comments', id);
    } catch (_) {
      return c.json(404, { ok: false, error: 'COMMENT_NOT_FOUND' });
    }
    var started = Date.now();
    var stats = { moderated: 0, replied: 0, errors: 0 };
    var cfg = {
      commentMode: 'manual',
      replyName: 'A3 AI',
      replyPersona: '',
      bannedWordsEnabled: false,
      bannedWords: [],
    };
    var outcome;
    try {
      outcome = worker.processOneReply(dao, cfg, record, stats, -1) || {};
    } catch (error) {
      return c.json(500, {
        ok: false,
        error: String(error && error.message ? error.message : error),
        elapsedMs: Date.now() - started,
      });
    }
    return c.json(200, {
      ok: true,
      outcome: String(outcome.outcome || ''),
      reason: String(outcome.reason || ''),
      replyId: outcome.replyId ? String(outcome.replyId) : '',
      status: outcome.status ? String(outcome.status) : '',
      stats: stats,
      elapsedMs: Date.now() - started,
      aiReplied: record.getBool('ai_replied'),
    });
  });
})();

