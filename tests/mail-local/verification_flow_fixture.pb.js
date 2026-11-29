/// <reference path="../../../pb_local/pb/pb_data/types.d.ts" />

// B7（2026-11-28 后端可靠性与性能计划 第 7 项）验证码/发信入队夹具 —— 仅测试实例加载。
//
// 由 tests/mail-local/harness.mjs 复制到隔离实例的 pb_hooks 目录；tests/ 不属于
// 部署产物，生产 PocketBase 不会加载本文件。
//
// 职责（全部为准备状态/读取真值，不复制被测实现）：
//   * 清空限流桶，隔离用例；
//   * 用真实 security_rate_limit.consume 把类别配额 / 总配额填满；
//   * 通过 onModelBeforeCreate 注入 mail_outbox 写入失败（事务回滚验证）；
//   * DAO 造已审核评论（跳过请求钩子，供验证码归属校验与合法编辑使用）；
//   * 读取 verificationCodes / mail_outbox / comments 真值，并手动驱动
//     mail_outbox.processBatch（等价 cron，但时序确定）。
//
// PB 0.22 JSVM 陷阱：routerAdd 回调按源码字符串在请求级 runtime 重新 eval，
// 访问不到本文件 IIFE 的闭包变量，因此每个 handler 必须完全自包含。
(function () {
  // 删除全部限流桶（只删桶，不改策略/阈值）。用例之间隔离用。
  routerAdd('POST', '/api/test/mail-local/reset-rate', function (c) {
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

  // 用真实 consume 把某个策略键填到拒绝为止，返回实际写入的事件数。
  // 只允许两个与被测行为相关的键，避免夹具扩大生产策略面。
  routerAdd('POST', '/api/test/mail-local/fill-quota', function (c) {
    var body = {};
    try { body = JSON.parse(readerToString(c.request().body, 4096) || '{}') || {}; } catch (_) { body = {}; }
    var policyKey = String(body.policyKey || '');
    if (policyKey !== 'comment_verification' && policyKey !== 'outbound_global') {
      return c.json(400, { ok: false, error: 'UNSUPPORTED_POLICY' });
    }
    var rateLimit = require(__hooks + '/lib/security_rate_limit.js');
    var filled = 0;
    var allowed = true;
    try {
      while (allowed && filled < 120) {
        var decision = null;
        $app.dao().runInTransaction(function (txDao) {
          decision = rateLimit.consume(txDao, {
            nowMs: Date.now(),
            entries: [{ policyKey: policyKey, subject: 'v1' }],
          });
        });
        allowed = !!(decision && decision.allowed);
        if (allowed) filled++;
      }
    } catch (error) {
      return c.json(500, { ok: false, error: String(error && error.message || error).slice(0, 200) });
    }
    return c.json(200, { ok: true, policyKey: policyKey, filled: filled, allowed: allowed });
  });

  // 注入 mail_outbox 写入失败：给 recipient 临时加一条唯一索引，并预置一条占用
  // 目标邮箱的 failed 行；随后 enqueue 的 txDao.saveRecord 会命中 UNIQUE 约束
  // 而抛错 —— 这是 DAO 层真实的写入失败，不需要在被测代码里留测试钩子。
  //
  // 不用 onModelBeforeCreate：PB 0.22.48 的 hooks 是 goja runtime 池
  //（--hooksPool 默认 25），请求级 runtime 与钩子 runtime 不共享 globalThis；
  // 在已打开写事务的模型钩子里再用 $app.dao() 读标志还有单连接死锁风险。
  routerAdd('POST', '/api/test/mail-local/outbox-failure', function (c) {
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
          if (String(indexes[i]).indexOf('idx_mail_outbox_b7_failure') === -1) kept.push(indexes[i]);
        }
        collection.indexes = kept;
        dao.saveCollection(collection);
        var blockers = dao.findRecordsByFilter('mail_outbox', 'dedupe_key ~ "b7-failure-blocker:"', '', 50, 0);
        for (var b = 0; b < blockers.length; b++) dao.deleteRecord(blockers[b]);
        return c.json(200, { ok: true, enabled: false });
      }
      if (!email) return c.json(400, { ok: false, error: 'EMAIL_REQUIRED' });

      // 历史 sent/failed 行的 recipient 被清成 ''，会造成重复，先清空队列表。
      var all = dao.findRecordsByFilter('mail_outbox', 'id != ""', '', 500, 0);
      for (var a = 0; a < all.length; a++) dao.deleteRecord(all[a]);

      var blocker = new Record(collection);
      blocker.set('dedupe_key', 'b7-failure-blocker:' + Date.now());
      blocker.set('event_id', $security.randomStringWithAlphabet(22, 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789_-'));
      blocker.set('status', 'failed');
      blocker.set('category', 'comment_verification');
      blocker.set('template_key', 'comment_verification');
      blocker.set('recipient', email);
      blocker.set('variables_json', {});
      blocker.set('attempt', 1);
      blocker.set('last_error_class', 'INTERNAL_ERROR');
      dao.saveRecord(blocker);

      var next = [];
      var current = collection.indexes || [];
      for (var j = 0; j < current.length; j++) next.push(current[j]);
      next[next.length] = 'CREATE UNIQUE INDEX idx_mail_outbox_b7_failure ON mail_outbox (recipient)';
      collection.indexes = next;
      dao.saveCollection(collection);
      return c.json(200, { ok: true, enabled: true, email: email });
    } catch (error) {
      return c.json(500, { ok: false, error: String(error && error.message || error).slice(0, 300) });
    }
  });

  routerAdd('GET', '/api/test/mail-local/outbox-failure', function (c) {
    try {
      var collection = $app.dao().findCollectionByNameOrId('mail_outbox');
      var indexes = collection.indexes || [];
      var enabled = false;
      for (var i = 0; i < indexes.length; i++) {
        if (String(indexes[i]).indexOf('idx_mail_outbox_b7_failure') !== -1) enabled = true;
      }
      return c.json(200, { ok: true, enabled: enabled });
    } catch (error) {
      return c.json(500, { ok: false, error: String(error && error.message || error).slice(0, 300) });
    }
  });

  // DAO 造一条已审核评论（不经过请求钩子），返回 post/comment id。
  routerAdd('POST', '/api/test/mail-local/seed-comment', function (c) {
    try {
      var body = {};
      try { body = JSON.parse(readerToString(c.request().body, 8192) || '{}') || {}; } catch (_) { body = {}; }
      var email = String(body.email || '').trim().toLowerCase();
      var content = String(body.content || 'B7 verification fixture comment');
      if (!email) return c.json(400, { ok: false, error: 'INVALID_REQUEST' });

      var dao = $app.dao();
      var posts = dao.findCollectionByNameOrId('posts');
      var post = new Record(posts);
      post.set('title', 'B7 verification fixture');
      post.set('slug', 'b7-fixture-' + $security.randomStringWithAlphabet(10, 'abcdefghijklmnopqrstuvwxyz0123456789'));
      post.set('content', '<p>fixture</p>');
      post.set('status', 'published');
      post.set('published_at', new Date().toISOString().replace('T', ' '));
      dao.saveRecord(post);

      var comments = dao.findCollectionByNameOrId('comments');
      var comment = new Record(comments);
      comment.set('post_id', post.id);
      comment.set('author_name', 'B7 Reader');
      comment.set('author_email', email);
      comment.set('content', content);
      comment.set('status', 'approved');
      dao.saveRecord(comment);

      return c.json(200, {
        ok: true,
        postId: String(post.id),
        commentId: String(comment.id),
        email: email,
        content: content,
      });
    } catch (error) {
      return c.json(500, { ok: false, error: String(error && error.message || error).slice(0, 300) });
    }
  });

  // 读取真值：验证码行、该邮箱的 outbox 行、该邮箱的评论。
  // 验证码是 10 分钟一次性凭据，且本接口只存在于本地隔离测试实例。
  routerAdd('GET', '/api/test/mail-local/state', function (c) {
    var email = String(c.queryParam('email') || '').trim().toLowerCase();
    var dao = $app.dao();
    var codes = [];
    var outbox = [];
    var comments = [];
    try {
      if (email) {
        var codeRows = dao.findRecordsByFilter('verificationCodes', 'email = {:email}', '-created', 50, 0, { email: email });
        for (var i = 0; i < codeRows.length; i++) {
          codes.push({
            id: String(codeRows[i].id),
            code: codeRows[i].getString('code'),
            expires_at: codeRows[i].getString('expires_at'),
            attempts: codeRows[i].getInt('attempts'),
          });
        }
      }
      var outboxRows = dao.findRecordsByFilter('mail_outbox', 'id != ""', '-created', 200, 0);
      for (var j = 0; j < outboxRows.length; j++) {
        var rec = outboxRows[j];
        var dedupeKey = rec.getString('dedupe_key');
        if (email && dedupeKey.indexOf('comment_verification:' + email + ':') !== 0) continue;
        if (!email && dedupeKey.indexOf('comment_verification:') !== 0) continue;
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
          dedupe_key: dedupeKey,
          recipient: rec.getString('recipient'),
          attempt: rec.getInt('attempt'),
          last_error_class: rec.getString('last_error_class'),
          variables: vars,
        });
      }
      if (email) {
        var commentRows = dao.findRecordsByFilter('comments', 'author_email = {:email}', '-created', 20, 0, { email: email });
        for (var k = 0; k < commentRows.length; k++) {
          comments.push({
            id: String(commentRows[k].id),
            content: commentRows[k].getString('content'),
            edited: commentRows[k].getBool('edited'),
            deleted: commentRows[k].getBool('deleted'),
            status: commentRows[k].getString('status'),
          });
        }
      }
      return c.json(200, { ok: true, email: email, codes: codes, outbox: outbox, comments: comments });
    } catch (error) {
      return c.json(500, { ok: false, error: String(error && error.message || error).slice(0, 300) });
    }
  });

  // 等价 mail-outbox worker 的一次运行，但时序确定（不等待 cron）。
  routerAdd('POST', '/api/test/mail-local/drain-outbox', function (c) {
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
})();
