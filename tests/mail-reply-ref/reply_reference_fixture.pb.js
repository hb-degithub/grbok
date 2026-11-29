/// <reference path="../../../pb_local/pb/pb_data/types.d.ts" />

// B8（2026-11-28 后端可靠性与性能计划 第 8 项）父评论引用夹具 —— 仅测试实例加载。
//
// 由 tests/mail-reply-ref/harness.mjs 以 aaa_ 前缀复制到隔离实例的 pb_hooks 目录；
// tests/ 不属于部署产物，生产 PocketBase 不会加载本文件。
//
// 职责（全部为准备状态/读取真值，不复制被测实现）：
//   * 清空限流桶，隔离用例；
//   * DAO 造文章、父评论作者（notify_comment_reply 可控）、父评论与回复者账号；
//   * DAO 造待批准的 AI 回复草稿（不经过请求钩子，供管理员批准路径使用）；
//   * 用真实 ai_comment_worker.processOneReply + 本地 mock LLM 走全自动回复路径；
//   * 直接调用 mail_outbox.enqueue 验证队列字段长度契约；
//   * 用临时 UNIQUE 索引制造真实的队列写失败；
//   * 读取 mail_outbox / comments 真值，并手动驱动 processBatch。
//
// PB 0.22 JSVM 陷阱：routerAdd 回调按源码字符串在请求级 runtime 重新 eval，
// 访问不到本文件 IIFE 的闭包变量，因此每个 handler 必须完全自包含。
(function () {
  // 删除全部限流桶（只删桶，不改策略/阈值）。用例之间隔离用。
  routerAdd('POST', '/api/test/mail-reply-ref/reset-rate', function (c) {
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

  // 场景：published 文章 + 父评论作者 + 父评论 + 回复者账号。
  // 文章不设 author，避免 create 路径额外给文章作者入队 comment_new。
  routerAdd('POST', '/api/test/mail-reply-ref/scenario', function (c) {
    try {
      var body = {};
      try { body = JSON.parse(readerToString(c.request().body, 16384) || '{}') || {}; } catch (_) { body = {}; }
      var parentContent = String(body.parentContent || 'B8 parent comment');
      var parentNotify = body.parentNotify !== false;
      if (!parentContent || parentContent.length > 2000) {
        return c.json(400, { ok: false, error: 'INVALID_PARENT_CONTENT' });
      }

      var suffix = $security.randomStringWithAlphabet(10, 'abcdefghijklmnopqrstuvwxyz0123456789');
      var parentEmail = 'b8-parent-' + suffix + '@example.test';
      var replyEmail = 'b8-reply-' + suffix + '@example.test';
      var dao = $app.dao();

      var posts = dao.findCollectionByNameOrId('posts');
      var post = new Record(posts);
      post.set('title', 'B8 reply reference fixture ' + suffix);
      post.set('slug', 'b8-fixture-' + suffix);
      post.set('content', '<p>fixture</p>');
      post.set('status', 'published');
      post.set('published_at', new Date().toISOString().replace('T', ' '));
      dao.saveRecord(post);

      var users = dao.findCollectionByNameOrId('users');
      var parentUser = new Record(users);
      parentUser.set('email', parentEmail);
      parentUser.set('username', 'b8_parent_' + suffix);
      parentUser.set('name', 'B8 Parent');
      parentUser.set('role', 'reader');
      parentUser.set('verified', true);
      parentUser.set('notify_comment_reply', parentNotify);
      parentUser.set('notify_post_comment', false);
      parentUser.setPassword('B8LocalPass123!');
      dao.saveRecord(parentUser);

      var replyUser = new Record(users);
      replyUser.set('email', replyEmail);
      replyUser.set('username', 'b8_reply_' + suffix);
      replyUser.set('name', 'B8 Reply');
      replyUser.set('role', 'reader');
      replyUser.set('verified', true);
      replyUser.set('notify_comment_reply', false);
      replyUser.set('notify_post_comment', false);
      replyUser.setPassword('B8LocalPass123!');
      dao.saveRecord(replyUser);

      var comments = dao.findCollectionByNameOrId('comments');
      var parent = new Record(comments);
      parent.set('post_id', post.id);
      parent.set('author_name', 'B8 Parent');
      parent.set('author_email', parentEmail);
      parent.set('author_user', parentUser.id);
      parent.set('content', parentContent);
      parent.set('status', 'approved');
      dao.saveRecord(parent);

      return c.json(200, {
        ok: true,
        postId: String(post.id),
        parentUserId: String(parentUser.id),
        parentCommentId: String(parent.id),
        parentEmail: parentEmail,
        parentNotify: parentNotify,
        replyEmail: replyEmail,
        replyPassword: 'B8LocalPass123!',
      });
    } catch (error) {
      return c.json(500, { ok: false, error: String(error && error.message || error).slice(0, 300) });
    }
  });

  // 原生 PocketBase admin（admins 集合）：管理员批准 AI 草稿时不受 users 角色
  // 与 step-up 写守卫影响，且能触发 comments update 请求钩子。
  routerAdd('POST', '/api/test/mail-reply-ref/admin', function (c) {
    try {
      var dao = $app.dao();
      var adminRecord = null;
      try { adminRecord = dao.findAdminByEmail('b8-native-admin@example.test'); } catch (_) { adminRecord = null; }
      if (!adminRecord) {
        adminRecord = new Admin();
        adminRecord.email = 'b8-native-admin@example.test';
      }
      adminRecord.setPassword('B8LocalPass123!');
      dao.saveAdmin(adminRecord);
      return c.json(200, { ok: true, email: 'b8-native-admin@example.test', password: 'B8LocalPass123!' });
    } catch (error) {
      return c.json(500, { ok: false, error: String(error && error.message || error).slice(0, 300) });
    }
  });

  // DAO 造一条待批准的 AI 回复草稿（不经过请求钩子）。
  routerAdd('POST', '/api/test/mail-reply-ref/seed-ai-draft', function (c) {
    try {
      var body = {};
      try { body = JSON.parse(readerToString(c.request().body, 8192) || '{}') || {}; } catch (_) { body = {}; }
      var parentId = String(body.parentId || '').trim();
      var content = String(body.content || 'B8 AI draft reply');
      if (!parentId) return c.json(400, { ok: false, error: 'PARENT_ID_REQUIRED' });
      var dao = $app.dao();
      var parent = null;
      try { parent = dao.findRecordById('comments', parentId); } catch (_) { parent = null; }
      if (!parent) return c.json(404, { ok: false, error: 'PARENT_NOT_FOUND' });

      var comments = dao.findCollectionByNameOrId('comments');
      var reply = new Record(comments);
      reply.set('post_id', parent.getString('post_id'));
      reply.set('parent_id', parent.id);
      reply.set('author_name', 'B8 AI');
      reply.set('author_email', '');
      reply.set('content', content);
      reply.set('status', 'pending');
      reply.set('is_ai', true);
      reply.set('ai_moderated', true);
      reply.set('ai_replied', true);
      reply.set('ip_address', '');
      dao.saveRecord(reply);
      return c.json(200, { ok: true, replyId: String(reply.id), parentId: String(parent.id) });
    } catch (error) {
      return c.json(500, { ok: false, error: String(error && error.message || error).slice(0, 300) });
    }
  });

  // 走 worker 的单条回复路径（cutoff=-1 = 管理员手动触发语义）。配置文件由
  // 调用方显式传入（mock LLM origin 已在 AI_ALLOWED_ORIGINS 中），不写 ai_settings，
  // 因此每分钟 cron 仍是 no-op，不会与显式调用竞争。
  routerAdd('POST', '/api/test/mail-reply-ref/worker-reply', function (c) {
    try {
      var body = {};
      try { body = JSON.parse(readerToString(c.request().body, 8192) || '{}') || {}; } catch (_) { body = {}; }
      var id = String(body.commentId || '').trim();
      var baseUrl = String(body.baseUrl || '').trim();
      if (!id) return c.json(400, { ok: false, error: 'ID_REQUIRED' });
      if (!baseUrl) return c.json(400, { ok: false, error: 'BASE_URL_REQUIRED' });
      var worker = require(__hooks + '/lib/ai_comment_worker.js');
      var dao = $app.dao();
      var record = null;
      try { record = dao.findRecordById('comments', id); } catch (_) { record = null; }
      if (!record) return c.json(404, { ok: false, error: 'COMMENT_NOT_FOUND' });

      var cfg = {
        commentMode: 'full_auto',
        baseUrl: baseUrl,
        apiKey: 'local-test-ai-key',
        model: 'b8-mock-model',
        timeoutSeconds: 20,
        replyName: 'B8 AI',
        replyPersona: '',
        bannedWordsEnabled: false,
        bannedWords: [],
      };
      var stats = { moderated: 0, replied: 0, errors: 0 };
      var outcome = {};
      try {
        outcome = worker.processOneReply(dao, cfg, record, stats, -1) || {};
      } catch (error) {
        return c.json(500, { ok: false, error: String(error && error.message || error).slice(0, 300), stats: stats });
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
    } catch (error) {
      return c.json(500, { ok: false, error: String(error && error.message || error).slice(0, 300) });
    }
  });

  // 直接调用 mail_outbox.enqueue，验证队列字段长度契约（500/501/2000/emoji）。
  // parentContent 原样传入：调用方是否截断不在这里补偿，便于证明校验边界。
  routerAdd('POST', '/api/test/mail-reply-ref/enqueue-parent', function (c) {
    try {
      var body = {};
      try { body = JSON.parse(readerToString(c.request().body, 32768) || '{}') || {}; } catch (_) { body = {}; }
      var parentContent = body.parentContent == null ? '' : String(body.parentContent);
      var contentLength = Number(body.contentLength || 7);
      if (!(contentLength >= 1 && contentLength <= 2001)) contentLength = 7;
      var content = '';
      for (var i = 0; i < contentLength; i++) content += 'x';
      var outbox = require(__hooks + '/lib/mail_outbox.js');
      var key = 'b8-contract:' + Date.now() + ':' + $security.randomStringWithAlphabet(8, 'abcdefghijklmnopqrstuvwxyz0123456789');
      var result = null;
      try {
        $app.dao().runInTransaction(function (txDao) {
          result = outbox.enqueue(txDao, {
            dedupeKey: key,
            category: 'comment_reply_notification',
            recipient: 'b8-contract@example.test',
            templateKey: 'comment_reply',
            variables: {
              postTitle: 'B8 queue contract',
              commenter: 'B8',
              content: content,
              postUrl: 'https://example.test/posts/b8',
              parentCommenter: 'B8 Parent',
              parentContent: parentContent,
            },
          });
        });
      } catch (enqueueError) {
        return c.json(200, { ok: false, error: String(enqueueError && enqueueError.message || enqueueError).slice(0, 300) });
      }
      return c.json(200, { ok: true, result: result, dedupeKey: key });
    } catch (error) {
      return c.json(500, { ok: false, error: String(error && error.message || error).slice(0, 300) });
    }
  });

  // DAO 硬删除一条评论（不触发请求钩子）：用于制造“父记录在通知组装前消失”。
  // 注意：comments.parent_id 的 cascadeDelete=false，子记录会保留悬空 parent_id，
  // 这正是父记录缺失路径需要覆盖的数据形态。
  routerAdd('POST', '/api/test/mail-reply-ref/delete-comment', function (c) {
    try {
      var body = {};
      try { body = JSON.parse(readerToString(c.request().body, 2048) || '{}') || {}; } catch (_) { body = {}; }
      var id = String(body.id || '').trim();
      if (!id) return c.json(400, { ok: false, error: 'ID_REQUIRED' });
      var dao = $app.dao();
      var record = null;
      try { record = dao.findRecordById('comments', id); } catch (_) { record = null; }
      if (!record) return c.json(404, { ok: false, error: 'COMMENT_NOT_FOUND' });
      dao.deleteRecord(record);
      return c.json(200, { ok: true, deleted: id });
    } catch (error) {
      return c.json(500, { ok: false, error: String(error && error.message || error).slice(0, 300) });
    }
  });

  // 用原生 SQL 把一条评论的 parent_id 指回已删除的父评论 id：DAO 删除父记录
  // 会清理子记录的关系字段，而“父记录缺失”路径需要悬空引用这一数据形态。
  routerAdd('POST', '/api/test/mail-reply-ref/set-parent', function (c) {
    try {
      var body = {};
      try { body = JSON.parse(readerToString(c.request().body, 2048) || '{}') || {}; } catch (_) { body = {}; }
      var id = String(body.id || '').trim();
      var parentId = String(body.parentId || '').trim();
      if (!id || !parentId) return c.json(400, { ok: false, error: 'INVALID_REQUEST' });
      $app.dao().db()
        .newQuery('UPDATE comments SET parent_id = {:parent} WHERE id = {:id}')
        .bind({ parent: parentId, id: id })
        .execute();
      return c.json(200, { ok: true, id: id, parentId: parentId });
    } catch (error) {
      return c.json(500, { ok: false, error: String(error && error.message || error).slice(0, 300) });
    }
  });

  // 通知组装的父缺失路径：先删父评论，再调用 worker 的真实 notifyReplyAuthor
  // （与 full_auto 路径同一个函数）。删父后再重读父记录必然失败，因此该用例
  // 不依赖 hook 线程池的执行顺序，结果确定。
  routerAdd('POST', '/api/test/mail-reply-ref/notify-stale', function (c) {
    try {
      var body = {};
      try { body = JSON.parse(readerToString(c.request().body, 2048) || '{}') || {}; } catch (_) { body = {}; }
      var commentId = String(body.commentId || '').trim();
      var replyId = String(body.replyId || '').trim();
      if (!commentId || !replyId) return c.json(400, { ok: false, error: 'INVALID_REQUEST' });
      var dao = $app.dao();
      var parent = null;
      var reply = null;
      try { parent = dao.findRecordById('comments', commentId); } catch (_) { parent = null; }
      try { reply = dao.findRecordById('comments', replyId); } catch (_) { reply = null; }
      if (!parent || !reply) return c.json(404, { ok: false, error: 'COMMENT_NOT_FOUND' });
      var post = null;
      try { post = dao.findRecordById('posts', parent.getString('post_id')); } catch (_) { post = null; }
      if (!post) return c.json(404, { ok: false, error: 'POST_NOT_FOUND' });

      dao.deleteRecord(parent);
      var worker = require(__hooks + '/lib/ai_comment_worker.js');
      var status = worker._internal.notifyReplyAuthor(dao, parent, reply, post);
      return c.json(200, { ok: true, status: String(status || '') });
    } catch (error) {
      return c.json(500, { ok: false, error: String(error && error.message || error).slice(0, 300) });
    }
  });

  // 读取真值：全部 outbox 行 + 评论（父/子/AI 草稿）。
  routerAdd('GET', '/api/test/mail-reply-ref/state', function (c) {
    try {
      var dao = $app.dao();
      var outbox = [];
      var rows = dao.findRecordsByFilter('mail_outbox', 'id != ""', '-created', 200, 0);
      for (var i = 0; i < rows.length; i++) {
        var rec = rows[i];
        var vars = {};
        try {
          var raw = rec.getString('variables_json');
          vars = raw ? JSON.parse(raw) : (rec.get('variables_json') || {});
          if (typeof vars === 'string') vars = JSON.parse(vars || '{}');
        } catch (_) {
          vars = {};
        }
        outbox.push({
          id: String(rec.id),
          status: rec.getString('status'),
          category: rec.getString('category'),
          template_key: rec.getString('template_key'),
          dedupe_key: rec.getString('dedupe_key'),
          recipient: rec.getString('recipient'),
          attempt: rec.getInt('attempt'),
          last_error_class: rec.getString('last_error_class'),
          variables: vars,
        });
      }
      var comments = [];
      var commentRows = dao.findRecordsByFilter('comments', 'id != ""', '-created', 100, 0);
      for (var j = 0; j < commentRows.length; j++) {
        var cm = commentRows[j];
        comments.push({
          id: String(cm.id),
          post_id: cm.getString('post_id'),
          parent_id: cm.getString('parent_id'),
          author_email: cm.getString('author_email'),
          author_user: cm.getString('author_user'),
          author_name: cm.getString('author_name'),
          is_ai: cm.getBool('is_ai'),
          status: cm.getString('status'),
          deleted: cm.getBool('deleted'),
          content_length: cm.getString('content').length,
          content: cm.getString('content'),
        });
      }
      return c.json(200, { ok: true, outbox: outbox, comments: comments });
    } catch (error) {
      return c.json(500, { ok: false, error: String(error && error.message || error).slice(0, 300) });
    }
  });

  // 等价 mail-outbox worker 的一次运行，但时序确定（不等待 cron）。
  routerAdd('POST', '/api/test/mail-reply-ref/drain-outbox', function (c) {
    var body = {};
    try { body = JSON.parse(readerToString(c.request().body, 1024) || '{}') || {}; } catch (_) { body = {}; }
    var limit = Number(body.limit || 10);
    if (!(limit >= 1 && limit <= 50)) limit = 10;
    try {
      var summary = require(__hooks + '/lib/mail_outbox.js').processBatch(Date.now(), limit);
      return c.json(200, { ok: true, summary: summary });
    } catch (error) {
      return c.json(500, { ok: false, error: String(error && error.message || error).slice(0, 300) });
    }
  });

  // 注入 mail_outbox 写入失败：给 recipient 临时加唯一索引，并预置一条占用
  // 目标邮箱的 failed 行；随后 enqueue 的 txDao.saveRecord 会命中 UNIQUE 约束
  // 而抛错 —— 这是 DAO 层真实的写入失败，不需要在被测代码里留测试钩子。
  routerAdd('POST', '/api/test/mail-reply-ref/outbox-failure', function (c) {
    var body = {};
    try { body = JSON.parse(readerToString(c.request().body, 2048) || '{}') || {}; } catch (_) { body = {}; }
    var enabled = body.enabled === true;
    var email = String(body.email || '').trim().toLowerCase();
    try {
      var dao = $app.dao();
      var collection = dao.findCollectionByNameOrId('mail_outbox');
      if (!enabled) {
        var indexes = collection.indexes || [];
        var kept = [];
        for (var i = 0; i < indexes.length; i++) {
          if (String(indexes[i]).indexOf('idx_mail_outbox_b8_failure') === -1) kept.push(indexes[i]);
        }
        collection.indexes = kept;
        dao.saveCollection(collection);
        var blockers = dao.findRecordsByFilter('mail_outbox', 'dedupe_key ~ "b8-failure-blocker:"', '', 50, 0);
        for (var b = 0; b < blockers.length; b++) dao.deleteRecord(blockers[b]);
        return c.json(200, { ok: true, enabled: false });
      }
      if (!email) return c.json(400, { ok: false, error: 'EMAIL_REQUIRED' });

      // 历史 sent/failed 行的 recipient 被清成 ''，会造成重复，先清空队列表。
      var all = dao.findRecordsByFilter('mail_outbox', 'id != ""', '', 500, 0);
      for (var a = 0; a < all.length; a++) dao.deleteRecord(all[a]);

      var blocker = new Record(collection);
      blocker.set('dedupe_key', 'b8-failure-blocker:' + Date.now());
      blocker.set('event_id', $security.randomStringWithAlphabet(22, 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789_-'));
      blocker.set('status', 'failed');
      blocker.set('category', 'comment_reply_notification');
      blocker.set('template_key', 'comment_reply');
      blocker.set('recipient', email);
      blocker.set('variables_json', {});
      blocker.set('attempt', 1);
      blocker.set('last_error_class', 'INTERNAL_ERROR');
      dao.saveRecord(blocker);

      var next = [];
      var current = collection.indexes || [];
      for (var j = 0; j < current.length; j++) next.push(current[j]);
      next[next.length] = 'CREATE UNIQUE INDEX idx_mail_outbox_b8_failure ON mail_outbox (recipient)';
      collection.indexes = next;
      dao.saveCollection(collection);
      return c.json(200, { ok: true, enabled: true, email: email });
    } catch (error) {
      return c.json(500, { ok: false, error: String(error && error.message || error).slice(0, 300) });
    }
  });

})();
