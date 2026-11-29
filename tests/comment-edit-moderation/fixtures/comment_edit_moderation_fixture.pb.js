/// <reference path="../../../pb_local/pb/pb_data/types.d.ts" />

// A4（2026-11-28 后端可靠性与性能计划 第 4 项）评论编辑复审夹具 —— 仅测试实例加载。
//
// 由 scripts/test-comment-edit-moderation.mjs 复制到隔离实例的 pb_hooks 目录，
// 生产 PocketBase 不会加载本文件（tests/ 不属于部署产物）。
//
// 职责：
//   * 造验证过的 Lv1/Lv3 users 账号（Lv3 代表既有“可信作者免审核”策略）；
//   * 用内部 DAO 写入任意 status/deleted/ai 字段的评论，构造编辑前的四种状态；
//   * 写入 settings / ai_settings（人工审核开关、AI 审核档位、违禁词）；
//   * 写入一次性邮箱验证码，让编辑入口免发信即可完成身份校验；
//   * 安装 SQLite 触发器，强制指定评论在“转为 pending”的 UPDATE 上失败，
//     用于证明正文与审核状态在同一事务内回滚（失败保留原文）；
//   * 暴露 worker.processOneReply，证明编辑后不会产生第二条 AI 回复。
//
// PB 0.22 JSVM 陷阱：routerAdd 回调按源码字符串在请求级 runtime 重新 eval，
// 访问不到本文件 IIFE 的闭包变量，因此每个 handler 必须完全自包含。
(function () {
  // 清空限流桶：用例之间隔离。只删桶，不改策略阈值。
  routerAdd('POST', '/api/test/comment-edit-moderation/reset-rate', function (c) {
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
  routerAdd('POST', '/api/test/comment-edit-moderation/seed-user', function (c) {
    var body = {};
    try {
      body = JSON.parse(readerToString(c.request().body, 8192) || '{}') || {};
    } catch (_) {
      body = {};
    }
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
      record.set('username', 'a4_' + $security.randomString(10).toLowerCase());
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

  // 内部 DAO 写一条评论（绕过请求钩子；status/deleted/ai 字段均可指定）。
  routerAdd('POST', '/api/test/comment-edit-moderation/comment', function (c) {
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
    record.set('author_name', String(body.authorName || 'A4 DAO'));
    record.set('author_email', String(body.authorEmail || ''));
    record.set('content', String(body.content || 'A4 dao comment'));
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
  routerAdd('GET', '/api/test/comment-edit-moderation/comment', function (c) {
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
        edited: record.getBool('edited'),
        editedAt: record.getString('edited_at'),
        isAi: record.getBool('is_ai'),
        aiModerated: record.getBool('ai_moderated'),
        aiVerdict: record.getString('ai_verdict'),
        aiReason: record.getString('ai_reason'),
        aiReplied: record.getBool('ai_replied'),
      },
    });
  });

  // 写入 settings（json 字段按前端同款字符串形态保存）。
  routerAdd('POST', '/api/test/comment-edit-moderation/setting', function (c) {
    var body = {};
    try {
      body = JSON.parse(readerToString(c.request().body, 8192) || '{}') || {};
    } catch (_) {
      body = {};
    }
    var key = String(body.key || '').trim();
    if (!key) return c.json(400, { ok: false, error: 'KEY_REQUIRED' });
    var value = String(body.value === undefined || body.value === null ? '' : body.value);
    var dao = $app.dao();
    var record = null;
    try {
      record = dao.findFirstRecordByFilter('settings', 'key = {:key}', { key: key });
    } catch (_) {
      record = null;
    }
    if (!record) record = new Record(dao.findCollectionByNameOrId('settings'));
    record.set('key', key);
    record.set('value', value);
    dao.saveRecord(record);
    return c.json(200, { ok: true, key: key, value: record.getString('value') });
  });

  // 写入 ai_settings：评论 AI 档位 + 违禁词（不启用 AI 端点，不发起外部请求）。
  routerAdd('POST', '/api/test/comment-edit-moderation/ai', function (c) {
    var body = {};
    try {
      body = JSON.parse(readerToString(c.request().body, 16384) || '{}') || {};
    } catch (_) {
      body = {};
    }
    var dao = $app.dao();
    var rows = dao.findRecordsByFilter('ai_settings', '1=1', '', 1, 0, {});
    var record = rows && rows.length ? rows[0] : null;
    if (!record) record = new Record(dao.findCollectionByNameOrId('ai_settings'));
    record.set('enabled', false);
    record.set('comment_mode', String(body.commentMode || 'off'));
    record.set('banned_words_enabled', body.bannedWordsEnabled === true);
    record.set('banned_words', body.bannedWords || []);
    dao.saveRecord(record);
    return c.json(200, {
      ok: true,
      commentMode: record.getString('comment_mode'),
      bannedWordsEnabled: record.getBool('banned_words_enabled'),
    });
  });

  // 写入一次性邮箱验证码（绕过发信；编辑入口只校验 verificationCodes）。
  routerAdd('POST', '/api/test/comment-edit-moderation/code', function (c) {
    var body = {};
    try {
      body = JSON.parse(readerToString(c.request().body, 8192) || '{}') || {};
    } catch (_) {
      body = {};
    }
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

  // 运行时读取共享审核策略（编辑入口必须与创建入口使用同一套策略来源）。
  routerAdd('GET', '/api/test/comment-edit-moderation/policy', function (c) {
    var moderation = null;
    try {
      moderation = require(__hooks + '/lib/comment_moderation.js');
    } catch (_) {
      return c.json(501, { ok: false, error: 'MISSING_COMMENT_MODERATION_MODULE' });
    }
    var policy = moderation.readModerationPolicy($app.dao());
    return c.json(200, {
      ok: true,
      commentsEnabled: policy.commentsEnabled,
      moderationEnabled: policy.moderationEnabled,
      aiMode: policy.aiMode,
      bannedWordsEnabled: policy.bannedWordsEnabled,
      bannedWords: policy.bannedWords,
      maxContentLength: moderation.MAX_CONTENT_LENGTH,
      trustedLevel: moderation.TRUSTED_LEVEL,
    });
  });

  // 安装 SQLite 触发器：目标评论转为 pending 的那次 UPDATE 强制失败。
  // 用于证明“正文 + 审核状态 + AI 字段”在同一事务内，失败回滚保留原文。
  routerAdd('POST', '/api/test/comment-edit-moderation/trigger', function (c) {
    var body = {};
    try {
      body = JSON.parse(readerToString(c.request().body, 8192) || '{}') || {};
    } catch (_) {
      body = {};
    }
    var id = String(body.id || '').trim();
    if (!/^[a-zA-Z0-9]+$/.test(id)) return c.json(400, { ok: false, error: 'INVALID_ID' });
    var dao = $app.dao();
    try {
      dao.db().newQuery('DROP TRIGGER IF EXISTS a4_force_update_failure').execute();
    } catch (_) {}
    dao.db().newQuery(
      "CREATE TRIGGER a4_force_update_failure BEFORE UPDATE ON comments " +
      "WHEN NEW.id = '" + id + "' AND NEW.status = 'pending' " +
      "BEGIN SELECT RAISE(ABORT, 'A4_FORCED_UPDATE_FAILURE'); END"
    ).execute();
    return c.json(200, { ok: true, id: id, trigger: 'a4_force_update_failure' });
  });

  routerAdd('POST', '/api/test/comment-edit-moderation/drop-trigger', function (c) {
    try {
      $app.dao().db().newQuery('DROP TRIGGER IF EXISTS a4_force_update_failure').execute();
    } catch (_) {}
    return c.json(200, { ok: true });
  });

  // 走 worker 的单条回复路径（cutoff=-1 = 管理员手动触发的语义）。
  // 未配置 AI 时，只有通过状态/ai_replied/父链检查的评论才会走到 aiClient 并失败；
  // skipped + reason=state 证明编辑后不会被再次回复。
  routerAdd('POST', '/api/test/comment-edit-moderation/worker-reply', function (c) {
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
    var stats = { moderated: 0, replied: 0, errors: 0 };
    var cfg = {
      commentMode: 'manual',
      replyName: 'A4 AI',
      replyPersona: '',
      bannedWordsEnabled: false,
      bannedWords: [],
    };
    var outcome;
    try {
      outcome = worker.processOneReply(dao, cfg, record, stats, -1) || {};
    } catch (error) {
      return c.json(500, { ok: false, error: String(error && error.message ? error.message : error) });
    }
    return c.json(200, {
      ok: true,
      outcome: String(outcome.outcome || ''),
      reason: String(outcome.reason || ''),
      replyId: outcome.replyId ? String(outcome.replyId) : '',
      status: outcome.status ? String(outcome.status) : '',
      stats: stats,
      aiReplied: record.getBool('ai_replied'),
    });
  });
})();
