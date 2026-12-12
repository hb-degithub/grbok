(function () {
/// <reference path="../pb_data/types.d.ts" />

// Comment report rate limiting — per-IP, persisted via security_rate_limit so
// limits survive restarts and stay consistent across instances.
onRecordBeforeCreateRequest((e) => {
  const record = e.record;
  if (!record) return;

  const rateLimit = require(__hooks + '/lib/security_rate_limit.js');

  // Detailed error shape mirroring validate_guestbook.pb.js so the frontend
  // can surface a server-provided message.
  const detailedError = (status, code, retryAfter) => {
    const data = {
      code: new ValidationError(code, code),
    };
    if (retryAfter) {
      data.retryAfter = new ValidationError('COMMENT_REPORT_RETRY_AFTER', String(retryAfter));
    }
    return new ApiError(status, code, data);
  };

  // Resolve real client IP through the shared client_ip helper (ESA
  // ali-real-client-ip header with realIP() fallback). Preserve the original
  // 'unknown' fallback subject when no IP can be resolved so reporters
  // behind a misconfigured proxy still share a single bucket instead of being
  // blocked outright.
  let ip;
  try {
    const raw = require(__hooks + '/lib/client_ip.js').clientIp(e.httpContext);
    ip = rateLimit.normalizeIp(raw);
  } catch (_) {
    ip = 'unknown';
  }

  let decision;
  try {
    $app.dao().runInTransaction(function (txDao) {
      decision = rateLimit.consume(txDao, {
        nowMs: Date.now(),
        entries: [{ policyKey: 'comment_report_ip', subject: ip }],
      });
    });
    if (!decision || typeof decision.allowed !== 'boolean') throw new Error('invalid rate decision');
  } catch (_) {
    // RateLimitUnavailableError — fail closed with 503.
    throw detailedError(503, 'COMMENT_REPORT_UNAVAILABLE');
  }

  if (!decision.allowed) {
    throw detailedError(429, 'COMMENT_REPORT_RATE_LIMITED', decision.retryAfterSeconds);
  }

  // 服务端写入真实客户端 IP（客户端不应也不能提供自己的 IP）
  record.set('reporter_ip', String(ip || 'unknown').slice(0, 45));

  // 审核状态属于管理端字段：创建阶段强制 pending，客户端提交的
  // dismissed/reviewed/actioned 一律丢弃。
  record.set('status', 'pending');

  // 2026-11-27 F22 修复：校验 comment_id 对应真实存在且未删除的已通过评论。
  const commentId = String(record.get('comment_id') || '').trim();
  if (!commentId) {
    throw new BadRequestError('目标评论不存在或不可举报');
  }
  let targetComment = null;
  try {
    targetComment = $app.dao().findRecordById('comments', commentId);
  } catch (_) {
    targetComment = null;
  }
  if (!targetComment || targetComment.get('status') !== 'approved' || targetComment.getBool('deleted')) {
    throw new BadRequestError('目标评论不存在或不可举报');
  }

  // 2026-11-27 F39/L1 修复：举报理由循环清洗至不动点后校验非空。
  const sanitize = require(__hooks + '/lib/text_sanitize.js');
  const cleanReason = sanitize.stripHtmlToFixedPoint(record.get('reason'));
  if (!cleanReason) {
    throw new BadRequestError('请填写举报理由');
  }
  record.set('reason', cleanReason.slice(0, 500));

  if (typeof e.next === 'function') e.next();
}, 'comment_reports');

// 举报创建后通知管理员
onRecordAfterCreateRequest((e) => {
  var record = e.record;
  if (!record) return;

  try {
    var commentId = record.getString('comment_id');
    var reason = record.getString('reason');
    var reporterIp = record.getString('reporter_ip');

    // 查找评论内容
    var comment = $app.dao().findRecordById('comments', commentId);
    var commentContent = comment ? comment.getString('content') : '(已删除)';
    var commentAuthor = comment ? comment.getString('author_name') : '未知';
    var postId = comment ? comment.getString('post_id') : '';

    // 查找文章标题
    var postTitle = '(未知文章)';
    var postUrl = '未提供';
    if (postId) {
      try {
        var post = $app.dao().findRecordById('posts', postId);
        postTitle = post.getString('title');
        var base = String($os.getenv('PUBLIC_SITE_URL') || $app.settings().meta.appUrl || 'https://hlydwz.com').replace(/\/$/, '');
        postUrl = base + '/posts/' + encodeURIComponent(post.getString('slug') || post.id);
      } catch (_) {}
    }

    // 查找所有管理员邮箱
    var admins = $app.dao().findRecordsByFilter('users', 'role = "admin" || role = "super_admin"', '', 10, 0);
    var recipients = [];
    for (var i = 0; i < admins.length; i++) {
      var email = String(admins[i].getString('email') || '').trim().toLowerCase();
      if (email) recipients.push({ id: admins[i].id, email: email });
    }

    if (recipients.length === 0) return;

    // 发送通知邮件给所有管理员
    var mailOutbox = require(__hooks + '/lib/mail_outbox.js');
    var safeVariables = {
      commenter: mailOutbox.clipText(String(commentAuthor || '').trim() || '未知', mailOutbox.QUEUE_FIELD_MAX),
      content: mailOutbox.clipText(String(commentContent || '').trim() || '(空)', 2000),
      reportReason: mailOutbox.clipText(String(reason || '').trim() || '(未填写)', mailOutbox.QUEUE_FIELD_MAX),
      reporterIp: mailOutbox.clipText(String(reporterIp || '').trim() || 'unknown', mailOutbox.QUEUE_FIELD_MAX),
      postTitle: mailOutbox.clipText(String(postTitle || '').trim() || '(未知文章)', mailOutbox.QUEUE_FIELD_MAX),
      postUrl: mailOutbox.clipText(String(postUrl || '').trim() || '未提供', mailOutbox.QUEUE_FIELD_MAX),
    };
    $app.dao().runInTransaction(function (txDao) {
      for (var i = 0; i < recipients.length; i++) {
        mailOutbox.enqueue(txDao, {
          dedupeKey: 'comment_report:' + record.id + ':admin:' + recipients[i].id,
          category: 'comment_report_notification',
          recipient: recipients[i].email,
          templateKey: 'comment_report',
          variables: safeVariables,
        });
      }
    });
  } catch (_) {
    console.error('[comment-report] operation=notify result=INTERNAL_ERROR');
  }

  if (typeof e.next === 'function') e.next();
}, 'comment_reports');
})();
