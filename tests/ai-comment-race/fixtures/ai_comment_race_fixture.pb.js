/// <reference path="../../../pb_local/pb/pb_data/types.d.ts" />

// A5（2026-11-28 后端可靠性与性能计划第 5 项）AI 评论并发/竞态夹具 —— 仅测试实例加载。
//
// 由 scripts/test-ai-comment-race.mjs 复制到隔离实例的 pb_hooks 目录，
// 生产 PocketBase 不会加载本文件（tests/ 不属于部署产物）。
//
// 职责：
//   * 造已验证 users 账号（含 notify_comment_reply 开关）；
//   * 用内部 DAO 写入任意 status/deleted/ai 字段的评论，构造竞态起点；
//   * 写 ai_settings（comment_mode / 可停的 mock base_url），驱动真实 cron 回调体；
//   * 写一次性邮箱验证码，让真实编辑/删除端点免发信完成身份校验；
//   * 暴露 worker 的三条真实入口：processOneReply / moderateOne / run（cron 回调体）；
//   * 暴露“模型前就已过期的快照”入口，证明跳过/失败分支不写回旧父记录。
//
// PB 0.22 JSVM 陷阱（2026-11-29 实测）：routerAdd 回调按源码字符串在请求级 runtime
// 重新 eval，访问不到本文件 IIFE 的闭包变量与函数 —— 一般会报
// `ReferenceError: readJson is not defined`。因此每个 handler 必须完全自包含：
// 读写请求体、构造 worker 配置等都在回调内部就地声明。
(function () {
  // 清空限流桶：用例之间隔离。只删桶，不改策略阈值。
  routerAdd('POST', '/api/test/ai-comment-race/reset-rate', function (c) {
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

  // 造已验证 users 账号（幂等：同邮箱复用）。level 用于可信作者策略判定。
  routerAdd('POST', '/api/test/ai-comment-race/seed-user', function (c) {
    var body = {};
    try { body = JSON.parse(readerToString(c.request().body, 8192) || '{}') || {}; } catch (_) { body = {}; }
    var email = String(body.email || '').trim().toLowerCase();
    var password = String(body.password || '');
    var name = String(body.name || email);
    var level = Number(body.level || 1);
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
      record.set('username', 'a5_' + $security.randomString(10).toLowerCase());
    }
    record.set('role', 'reader');
    record.set('verified', true);
    record.set('level', level);
    try { record.set('notify_comment_reply', body.notifyReply !== false); } catch (_) {}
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

  // 内部 DAO 写一条评论（绕过请求钩子；status/deleted/ai 字段均可指定）。
  routerAdd('POST', '/api/test/ai-comment-race/comment', function (c) {
    var body = {};
    try { body = JSON.parse(readerToString(c.request().body, 16384) || '{}') || {}; } catch (_) { body = {}; }
    var postId = String(body.postId || '').trim();
    if (!postId) return c.json(400, { ok: false, error: 'POST_REQUIRED' });

    var dao = $app.dao();
    var record = new Record(dao.findCollectionByNameOrId('comments'));
    record.set('post_id', postId);
    if (body.parentId) record.set('parent_id', String(body.parentId));
    record.set('author_name', String(body.authorName || 'A5 DAO'));
    record.set('author_email', String(body.authorEmail || ''));
    record.set('content', String(body.content || 'A5 dao comment'));
    record.set('status', String(body.status || 'approved'));
    record.set('deleted', body.deleted === true);
    record.set('is_ai', body.isAi === true);
    record.set('ai_moderated', body.aiModerated === true);
    record.set('ai_verdict', String(body.aiVerdict || ''));
    record.set('ai_reason', String(body.aiReason || ''));
    record.set('ai_replied', body.aiReplied === true);
    if (body.authorUserId) record.set('author_user', String(body.authorUserId));
    dao.saveRecord(record);

    return c.json(200, {
      ok: true,
      id: record.id,
      status: String(record.get('status') || ''),
      deleted: record.getBool('deleted'),
    });
  });

  // 读取原始评论（含 status/deleted/ai 字段），用于落库证据。
  routerAdd('GET', '/api/test/ai-comment-race/comment', function (c) {
    var id = String(c.queryParam('id') || '').trim();
    if (!id) return c.json(400, { ok: false, error: 'ID_REQUIRED' });
    var record = null;
    try {
      record = $app.dao().findRecordById('comments', id);
    } catch (_) {
      return c.json(404, { ok: false, error: 'COMMENT_NOT_FOUND' });
    }
    return c.json(200, {
      ok: true,
      comment: {
        id: record.id,
        postId: String(record.get('post_id') || ''),
        parentId: String(record.get('parent_id') || ''),
        authorName: String(record.get('author_name') || ''),
        authorEmail: String(record.get('author_email') || ''),
        authorUserId: String(record.get('author_user') || ''),
        content: record.getString('content'),
        status: String(record.get('status') || ''),
        deleted: record.getBool('deleted'),
        isAi: record.getBool('is_ai'),
        aiModerated: record.getBool('ai_moderated'),
        aiVerdict: record.getString('ai_verdict'),
        aiReason: record.getString('ai_reason'),
        aiReplied: record.getBool('ai_replied'),
      },
    });
  });

  // 把 created 改到很久以前：录制 backlog 分支（不经过模型）。
  routerAdd('POST', '/api/test/ai-comment-race/age', function (c) {
    var body = {};
    try { body = JSON.parse(readerToString(c.request().body, 8192) || '{}') || {}; } catch (_) { body = {}; }
    var id = String(body.id || '').trim();
    if (!id) return c.json(400, { ok: false, error: 'ID_REQUIRED' });
    var created = String(body.created || '2020-01-01 00:00:00.000Z');
    $app.dao().db()
      .newQuery('UPDATE comments SET created = {:created} WHERE id = {:id}')
      .bind({ created: created, id: id })
      .execute();
    return c.json(200, { ok: true, id: id, created: created });
  });

  // 该父评论下的 AI 子评论（worker 真实生成的回复）。
  routerAdd('GET', '/api/test/ai-comment-race/ai-children', function (c) {
    var parentId = String(c.queryParam('parentId') || '').trim();
    if (!parentId) return c.json(400, { ok: false, error: 'PARENT_REQUIRED' });
    var rows = [];
    try {
      rows = $app.dao().findRecordsByFilter(
        'comments', 'parent_id = {:id} && is_ai = true', 'created', 50, 0, { id: parentId }
      ) || [];
    } catch (_) {
      rows = [];
    }
    var items = [];
    for (var i = 0; i < rows.length; i++) {
      items.push({
        id: rows[i].id,
        status: String(rows[i].get('status') || ''),
        content: rows[i].getString('content'),
        authorName: String(rows[i].get('author_name') || ''),
        parentId: String(rows[i].get('parent_id') || ''),
      });
    }
    return c.json(200, { ok: true, total: items.length, items: items });
  });

  // mail_outbox 行（dedupe_key 前缀过滤）：证明通知只入队一次。
  routerAdd('GET', '/api/test/ai-comment-race/outbox', function (c) {
    var prefix = String(c.queryParam('prefix') || 'comment_reply:').trim();
    var rows = [];
    try {
      rows = $app.dao().findRecordsByFilter(
        'mail_outbox', 'dedupe_key ~ {:prefix}', 'created', 50, 0, { prefix: prefix }
      ) || [];
    } catch (_) {
      rows = [];
    }
    var items = [];
    for (var i = 0; i < rows.length; i++) {
      var variables = '';
      try { variables = rows[i].getString('variables_json'); } catch (_) { variables = ''; }
      items.push({
        id: rows[i].id,
        dedupeKey: String(rows[i].get('dedupe_key') || ''),
        category: String(rows[i].get('category') || ''),
        templateKey: String(rows[i].get('template_key') || ''),
        recipient: String(rows[i].get('recipient') || ''),
        status: String(rows[i].get('status') || ''),
        variables: variables,
      });
    }
    return c.json(200, { ok: true, total: items.length, items: items });
  });

  // 写 ai_settings（enabled=false 时清成 no-op，避免每分钟 cron 干扰其它用例）。
  // model / timeout / 回复人设固定；base_url 由调用方传入 mock 端点。
  routerAdd('POST', '/api/test/ai-comment-race/ai-settings', function (c) {
    var body = {};
    try { body = JSON.parse(readerToString(c.request().body, 16384) || '{}') || {}; } catch (_) { body = {}; }
    var dao = $app.dao();
    var rows = dao.findRecordsByFilter('ai_settings', '1=1', '', 1, 0, {});
    var record = rows && rows.length ? rows[0] : null;
    if (!record) record = new Record(dao.findCollectionByNameOrId('ai_settings'));
    record.set('enabled', body.enabled === true);
    record.set('base_url', String(body.baseUrl || ''));
    record.set('model', String(body.model || 'a5-mock-model'));
    record.set('timeout_seconds', Number(body.timeoutSeconds || 30));
    record.set('comment_mode', String(body.commentMode || 'off'));
    record.set('article_publish_mode', 'draft');
    record.set('banned_words_enabled', false);
    record.set('banned_words', []);
    record.set('reply_name', 'A5 AI');
    record.set('reply_persona', '');
    dao.saveRecord(record);
    return c.json(200, {
      ok: true,
      enabled: record.getBool('enabled'),
      commentMode: String(record.get('comment_mode') || ''),
    });
  });

  // 写入一次性邮箱验证码（绕过发信；编辑/删除入口只校验 verificationCodes）。
  routerAdd('POST', '/api/test/ai-comment-race/code', function (c) {
    var body = {};
    try { body = JSON.parse(readerToString(c.request().body, 8192) || '{}') || {}; } catch (_) { body = {}; }
    var email = String(body.email || '').trim().toLowerCase();
    var code = String(body.code || '').trim();
    if (!email || !/^[0-9]{6}$/.test(code)) return c.json(400, { ok: false, error: 'INVALID_REQUEST' });
    var dao = $app.dao();
    var old = dao.findRecordsByFilter('verificationCodes', 'email = {:email}', '', 10, 0, { email: email });
    for (var i = 0; i < old.length; i++) dao.deleteRecord(old[i]);
    var record = new Record(dao.findCollectionByNameOrId('verificationCodes'));
    record.set('email', email);
    record.set('code', code);
    record.set('expires_at', new Date(Date.now() + 10 * 60 * 1000).toISOString());
    record.set('attempts', 0);
    dao.saveRecord(record);
    return c.json(200, { ok: true, email: email, code: code });
  });

  // worker 单条回复（管理员手动触发语义：cutoff=-1）。force=true 复刻
  // ai_admin.replyComment 的“显式重试”语义（忽略 ai_replied 旧标记）。
  routerAdd('POST', '/api/test/ai-comment-race/worker-reply', function (c) {
    var body = {};
    try { body = JSON.parse(readerToString(c.request().body, 8192) || '{}') || {}; } catch (_) { body = {}; }
    var id = String(body.commentId || '').trim();
    if (!id) return c.json(400, { ok: false, error: 'ID_REQUIRED' });
    var worker = require(__hooks + '/lib/ai_comment_worker.js');
    var dao = $app.dao();
    var record = null;
    try { record = dao.findRecordById('comments', id); } catch (_) { record = null; }
    if (!record) return c.json(404, { ok: false, error: 'COMMENT_NOT_FOUND' });
    var cfg = {
      commentMode: String(body.mode || 'full_auto'),
      baseUrl: String(body.baseUrl || ''),
      apiKey: 'local-test-ai-key',
      model: 'a5-mock-model',
      timeoutSeconds: 30,
      replyName: 'A5 AI',
      replyPersona: '',
      bannedWordsEnabled: false,
      bannedWords: [],
    };
    var stats = { moderated: 0, replied: 0, errors: 0 };
    var cutoff = String(body.cutoffMs) === '-1' ? -1 : Number(body.cutoffMs || -1);
    var outcome = {};
    try {
      outcome = worker.processOneReply(dao, cfg, record, stats, cutoff, { force: body.force === true }) || {};
    } catch (error) {
      return c.json(500, { ok: false, error: String(error && error.message ? error.message : error) });
    }
    return c.json(200, {
      ok: true,
      outcome: String(outcome.outcome || ''),
      reason: String(outcome.reason || ''),
      replyId: outcome.replyId ? String(outcome.replyId) : '',
      status: outcome.status ? String(outcome.status) : '',
      notify: outcome.notify ? String(outcome.notify) : '',
      stats: stats,
    });
  });

  // 用“模型前就已过期”的旧快照调用 processOneReply：先读旧记录，再模拟并发
  // 人工删除/编辑/审核，然后把旧记录交给 worker。用于证明跳过/失败分支不会把
  // 过时父记录写回库（旧实现会 resurrect deleted=false / 覆盖人工正文）。
  routerAdd('POST', '/api/test/ai-comment-race/worker-reply-stale', function (c) {
    var body = {};
    try { body = JSON.parse(readerToString(c.request().body, 8192) || '{}') || {}; } catch (_) { body = {}; }
    var id = String(body.commentId || '').trim();
    if (!id) return c.json(400, { ok: false, error: 'ID_REQUIRED' });
    var worker = require(__hooks + '/lib/ai_comment_worker.js');
    var dao = $app.dao();
    var stale = null;
    try { stale = dao.findRecordById('comments', id); } catch (_) { stale = null; }
    if (!stale) return c.json(404, { ok: false, error: 'COMMENT_NOT_FOUND' });

    // 并发人工操作：用新读到的记录写库（等价于另一个请求在同一时刻提交）。
    var fresh = $app.dao().findRecordById('comments', id);
    var mutate = String(body.mutate || 'delete');
    if (mutate === 'delete') {
      fresh.set('deleted', true);
    } else if (mutate === 'edit') {
      fresh.set('content', String(body.content || '并发人工编辑后的正文'));
      fresh.set('ai_moderated', false);
      fresh.set('ai_verdict', '');
      fresh.set('ai_reason', '');
    } else if (mutate === 'reject') {
      fresh.set('status', 'spam');
    }
    $app.dao().saveRecord(fresh);

    var cfg = {
      commentMode: String(body.mode || 'full_auto'),
      baseUrl: String(body.baseUrl || ''),
      apiKey: 'local-test-ai-key',
      model: 'a5-mock-model',
      timeoutSeconds: 30,
      replyName: 'A5 AI',
      replyPersona: '',
      bannedWordsEnabled: false,
      bannedWords: [],
    };
    var stats = { moderated: 0, replied: 0, errors: 0 };
    var cutoff = String(body.cutoffMs) === '-1' ? -1 : Number(body.cutoffMs || -1);
    var outcome = {};
    try {
      outcome = worker.processOneReply(dao, cfg, stale, stats, cutoff, { force: body.force === true }) || {};
    } catch (error) {
      return c.json(500, { ok: false, error: String(error && error.message ? error.message : error) });
    }
    var createdMs = NaN;
    try {
      var cv = stale.get('created');
      createdMs = (cv && typeof cv.getTime === 'function') ? cv.getTime() : Date.parse(String(cv).replace(' ', 'T'));
    } catch (_) { createdMs = NaN; }
    return c.json(200, {
      ok: true,
      mutate: mutate,
      cutoffMs: cutoff,
      createdMs: createdMs,
      nowMs: Date.now(),
      outcome: String(outcome.outcome || ''),
      reason: String(outcome.reason || ''),
      replyId: outcome.replyId ? String(outcome.replyId) : '',
      status: outcome.status ? String(outcome.status) : '',
      stats: stats,
    });
  });

  // worker 单条审核（cron 批量与手动审核按钮共用的入口）。
  routerAdd('POST', '/api/test/ai-comment-race/worker-moderate', function (c) {
    var body = {};
    try { body = JSON.parse(readerToString(c.request().body, 8192) || '{}') || {}; } catch (_) { body = {}; }
    var id = String(body.commentId || '').trim();
    if (!id) return c.json(400, { ok: false, error: 'ID_REQUIRED' });
    var worker = require(__hooks + '/lib/ai_comment_worker.js');
    var dao = $app.dao();
    var record = null;
    try { record = dao.findRecordById('comments', id); } catch (_) { record = null; }
    if (!record) return c.json(404, { ok: false, error: 'COMMENT_NOT_FOUND' });
    var cfg = {
      commentMode: String(body.mode || 'assist'),
      baseUrl: String(body.baseUrl || ''),
      apiKey: 'local-test-ai-key',
      model: 'a5-mock-model',
      timeoutSeconds: 30,
      replyName: 'A5 AI',
      replyPersona: '',
      bannedWordsEnabled: false,
      bannedWords: [],
    };
    var stats = { moderated: 0, replied: 0, errors: 0 };
    var verdict = '';
    try {
      verdict = worker.moderateOne(cfg, record, stats);
    } catch (error) {
      return c.json(500, { ok: false, error: String(error && error.message ? error.message : error) });
    }
    var after = null;
    try { after = $app.dao().findRecordById('comments', id); } catch (_) { after = null; }
    return c.json(200, {
      ok: true,
      verdict: String(verdict || ''),
      stats: stats,
      record: after ? {
        status: String(after.get('status') || ''),
        content: after.getString('content'),
        deleted: after.getBool('deleted'),
        aiModerated: after.getBool('ai_moderated'),
        aiVerdict: after.getString('ai_verdict'),
        aiReason: after.getString('ai_reason'),
      } : null,
    });
  });

  // 直接执行 cron 回调体（worker.run()），用于“手动触发与 cron 同时完成”的竞态。
  routerAdd('POST', '/api/test/ai-comment-race/run-cron', function (c) {
    var worker = require(__hooks + '/lib/ai_comment_worker.js');
    try {
      worker.run();
    } catch (error) {
      return c.json(500, { ok: false, error: String(error && error.message ? error.message : error) });
    }
    return c.json(200, { ok: true });
  });

  // 让库里既有的“候选评论”进入终态，保证 run() 的候选集合只包含当前用例目标。
  // protect 列出本次要保留的评论 id；ai_replied / ai_moderated 全部置位（仅测试实例）。
  routerAdd('POST', '/api/test/ai-comment-race/quiesce', function (c) {
    var body = {};
    try { body = JSON.parse(readerToString(c.request().body, 8192) || '{}') || {}; } catch (_) { body = {}; }
    var protect = {};
    var list = body.protect && typeof body.protect.length === 'number' ? body.protect : [];
    for (var p = 0; p < list.length; p++) protect[String(list[p])] = true;
    var touched = 0;
    $app.dao().runInTransaction(function (txDao) {
      var rows = txDao.findRecordsByFilter('comments', 'is_ai = false', '', 500, 0, {}) || [];
      for (var i = 0; i < rows.length; i++) {
        var record = rows[i];
        if (protect[record.id]) continue;
        var changed = false;
        if (!record.getBool('ai_replied')) { record.set('ai_replied', true); changed = true; }
        if (record.get('status') === 'pending' && !record.getBool('ai_moderated')) {
          record.set('ai_moderated', true);
          changed = true;
        }
        if (changed) { txDao.saveRecord(record); touched++; }
      }
    });
    return c.json(200, { ok: true, touched: touched });
  });
})();
