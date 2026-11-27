(function () {
const MAX_NESTING_DEPTH = 5;

onRecordBeforeCreateRequest((e) => {
  const sanitize = require(__hooks + '/lib/text_sanitize.js');
  const stripTags = (value) => sanitize.stripHtmlToFixedPoint(value);

  const rateLimit = require(__hooks + '/lib/security_rate_limit.js');

  // Detailed error shape mirroring validate_guestbook.pb.js so the frontend
  // can surface server-provided Chinese copy instead of a hardcoded fallback.
  // retryAfter is attached when the request is rate-limited (HTTP 429).
  const detailedError = (status, code, retryAfter) => {
    const data = {
      code: new ValidationError(code, code),
    };
    if (retryAfter) {
      data.retryAfter = new ValidationError('COMMENT_RETRY_AFTER', String(retryAfter));
    }
    return new ApiError(status, code, data);
  };

  const boolSetting = (key, fallback) => {
    try {
      let record = null;
      if ($app.findFirstRecordByFilter) {
        record = $app.findFirstRecordByFilter('settings', 'key = {:key}', { key: key });
      } else {
        record = $app.dao().findFirstRecordByFilter('settings', 'key = {:key}', { key: key });
      }
      // PB 0.22 JSVM：json 字段经 record.get() 返回字节数组（true 变成 [116,114,117,101]），
      // 永远 !== true/'true'。必须 getString 取 JSON 文本再解析（与 ai_config.readBannedWords 同款）。
      // 兼容两种存储形态：json 布尔 true（'true'）与字符串 true（'"true"'）。
      const value = JSON.parse(record.getString('value'));
      return value === true || value === 'true';
    } catch (_) {
      return fallback;
    }
  };

  const findRecord = (collection, id) => {
    if (!id) return null;
    if ($app.findRecordById) return $app.findRecordById(collection, id);
    return $app.dao().findRecordById(collection, id);
  };

  // Real client IP via the shared client_ip helper: prefers the ESA-injected
  // ali-real-client-ip header and falls back to realIP(). Returns '' when no
  // IP can be resolved.
  var ip;
  try {
    ip = rateLimit.normalizeIp(
      require(__hooks + '/lib/client_ip.js').clientIp(e.httpContext),
    );
  } catch (_) {
    // normalizeIp throws on empty/invalid input — keep the original "无法识别
    // 客户端" semantics so anonymous clients behind a misconfigured proxy
    // still get a clear, distinguishable rejection.
    throw new BadRequestError('无法识别客户端');
  }

  const hasSpamPattern = (content) => {
    const linkCount = (content.match(/https?:\/\//gi) || []).length;
    if (linkCount > 2) return true;
    if (/(.)\1{24,}/.test(content)) return true;
    if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(content)) return true;
    return false;
  };

  const record = e.record;
  const postId = String(record.get('post_id') || '').trim();
  const parentId = String(record.get('parent_id') || '').trim();
  const authorName = stripTags(record.get('author_name'));
  // 2026-11-27 F22 修复：已登录请求者强绑定自身账号邮箱，禁止客户端伪造任意第三方邮箱。
  let requesterAuth = e.auth || null;
  if (!requesterAuth) {
    try {
      if (typeof $apis !== 'undefined' && e.httpContext) {
        const reqInfo = $apis.requestInfo(e.httpContext);
        requesterAuth = reqInfo.auth || reqInfo.authRecord || null;
      }
    } catch (_) {}
  }
  const authedEmail = requesterAuth && typeof requesterAuth.email === 'function'
    ? String(requesterAuth.email() || '').trim()
    : requesterAuth ? String(requesterAuth.get('email') || '').trim() : '';
  const authorEmail = authedEmail || String(record.get('author_email') || '').trim();
  // #8（2026-10-14）：最终落库的邮箱。冒名评论（邮箱属于他人账号）会被剥离为空，
  // 因此不能用 const 的 authorEmail 直接落库（见下方 impersonationAttempt 分支）。
  let effectiveAuthorEmail = authorEmail;
  const content = stripTags(record.get('content'));

  if (!boolSetting('enable_comments', true)) throw new BadRequestError('Comments are disabled.');
  if (!authorName) throw new BadRequestError('Author name is required.');
  if (!content) throw new BadRequestError('Comment content is required.');
  if (!postId) throw new BadRequestError('Post does not exist.');
  if (authorName.length > 50) throw new BadRequestError('Author name is too long.');
  if (content.length > 2000) throw new BadRequestError('Comment content is too long.');
  // 邮箱可选：仅在提供时校验格式
  if (authorEmail) {
    if (authorEmail.length > 100) throw new BadRequestError('Author email is too long.');
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(authorEmail)) throw new BadRequestError('Invalid email format.');
  }
  if (hasSpamPattern(content)) throw new BadRequestError('Comment contains suspicious content.');

  // 违禁词本地拦截（独立开关，AI 未配置也生效；命中不透露具体词）
  // 词表经 ai_config.commentPolicy 读取（内部用 getString+JSON.parse 规避
  // PB 0.22 JSVM json 字段 record.get() 返回字节数组的坑）。
  const aiPolicy = require(__hooks + '/lib/ai_config.js').commentPolicy($app.dao());
  if (aiPolicy.bannedWordsEnabled && aiPolicy.bannedWords.length) {
    const lowerContent = content.toLowerCase();
    for (let wi = 0; wi < aiPolicy.bannedWords.length; wi++) {
      const word = String(aiPolicy.bannedWords[wi] || '').toLowerCase();
      if (word && lowerContent.indexOf(word) !== -1) {
        throw new BadRequestError('评论包含不适宜发布的内容，请修改后重试');
      }
    }
  }

  // H4/H5: anti-impersonation + side-channel elimination.
  // If author_email belongs to a registered user, the requester MUST be
  // authenticated as that exact user. An anonymous (or different) requester
  // using a registered user's email is an impersonation attempt — we must NOT
  // let it be published as that user. To avoid revealing that the email is
  // registered (which would let an attacker enumerate accounts), we do NOT
  // throw a distinguishable error: we silently accept the comment into the
  // pending moderation queue, with a response identical to the unregistered
  // anonymous path. The admin reviews it; it is never auto-published.
  let ownerUser = null;
  let authenticatedOwner = null;
  record.set('author_user', '');
  if (authorEmail) {
    try {
      ownerUser = $app.dao().findFirstRecordByFilter('users', 'email = {:email}', { email: authorEmail.toLowerCase() });
    } catch (_) {
      // No matching user — legitimate anonymous comment, fall through.
    }
  }

  let impersonationAttempt = false;
  if (ownerUser) {
    let authed = null;
    if (e.auth) {
      authed = e.auth;
    } else {
      try {
        if (typeof $apis !== 'undefined' && e.httpContext) {
          const info = $apis.requestInfo(e.httpContext);
          authed = info.auth || info.authRecord || null;
        }
      } catch (_) {}
    }

    if (!authed || authed.id !== ownerUser.id) {
      // Anonymous or wrong-user comment using a registered email. Silently
      // force into pending; response stays identical to the anonymous path.
      impersonationAttempt = true;

      // 2026-10-14 渗透测试 #8：该邮箱属于**他人**账号，剥离作者邮箱，
      // 避免以他人身份落库/展示（此前的实现会原样保存并仅置 pending）。
      // 响应仍与匿名路径同构（评审队列 pending），不额外泄露邮箱是否已注册。
      try {
        $app.logger().warn(
          '[validate-comment] stripped author_email owned by another account',
          'postId', String(postId || ''),
          'ownerUserId', String(ownerUser.id || ''),
          'attemptedEmail', String(authorEmail || '')
        );
      } catch (_) {}
      effectiveAuthorEmail = '';
      record.set('author_email', '');
      record.set('author_user', '');
    } else if (!ownerUser.verified()) {
      // Authenticated owner but email not verified — keep the verification
      // gate. No side-channel: the requester is the account owner and
      // already knows the email is registered.
      throw new BadRequestError('请先验证你的邮箱后再发表评论');
    } else {
      authenticatedOwner = authed;
    }
  }

  if (authenticatedOwner) {
    record.set('author_user', ownerUser.id);
  }

  const post = findRecord('posts', postId);
  if (!post || post.get('status') !== 'published') {
    throw new BadRequestError('Only published posts can be commented on.');
  }

  if (parentId) {
    const parent = findRecord('comments', parentId);
    if (!parent || parent.get('post_id') !== postId || parent.get('status') !== 'approved') {
      throw new BadRequestError('Replies must target an approved comment on the same post.');
    }

    let depth = 1;
    let ancestorId = parent.get('parent_id');
    while (ancestorId) {
      depth++;
      if (depth > MAX_NESTING_DEPTH) break;
      const ancestor = findRecord('comments', ancestorId);
      ancestorId = ancestor ? ancestor.get('parent_id') : null;
    }
    if (depth > MAX_NESTING_DEPTH) {
      throw new BadRequestError('评论嵌套深度不能超过5层');
    }
  }

  // Three-axis rate limiting (IP / email / post) using the persistent,
  // multi-instance-safe limiter. Thresholds align with the prior in-memory
  // buckets' per-minute axes (the per-hour IP axis was strictly weaker than
  // the per-minute axis and is subsumed by it). All three entries are
  // consumed atomically inside a single transaction so a partial write can
  // never leak a quota decrement.
  // 邮箱可选：未提供时跳过 email 维度限流
  let normalizedEmail = null;
  if (authorEmail) {
    try {
      normalizedEmail = rateLimit.normalizeEmail(authorEmail);
    } catch (_) {
      // Email shape was already validated above; treat normalization failure
      // as a transient store error rather than a leak.
      throw detailedError(503, 'COMMENT_UNAVAILABLE');
    }
  }

  const limitEntries = [
    { policyKey: 'comment_ip', subject: ip },
    { policyKey: 'comment_post', subject: postId },
  ];
  if (normalizedEmail) {
    limitEntries.push({ policyKey: 'comment_email', subject: normalizedEmail });
  }

  let decision;
  try {
    $app.dao().runInTransaction(function (txDao) {
      decision = rateLimit.consume(txDao, {
        nowMs: Date.now(),
        entries: limitEntries,
      });
    });
    if (!decision || typeof decision.allowed !== 'boolean') throw new Error('invalid rate decision');
  } catch (_) {
    // RateLimitUnavailableError (degraded store / corrupt bucket / write
    // failure) — fail closed with 503 so the operator is alerted without
    // silently dropping the request.
    throw detailedError(503, 'COMMENT_UNAVAILABLE');
  }

  if (!decision.allowed) {
    throw detailedError(429, 'COMMENT_RATE_LIMITED', decision.retryAfterSeconds);
  }

  record.set('author_name', authorName);
  record.set('author_email', effectiveAuthorEmail);
  record.set('content', content);

  // AI 管线字段只能由服务端 worker 写入，客户端提交一律清零
  record.set('is_ai', false); record.set('ai_moderated', false); record.set('ai_replied', false);
  record.set('ai_verdict', ''); record.set('ai_reason', '');

  // 服务端管理字段：点赞数、编辑/删除标记只能由点赞与验证码编辑/删除流程写入，
  // 客户端在创建时提交的值一律丢弃。
  record.set('likes', 0);
  record.set('edited', false);
  record.set('edited_at', '');
  record.set('deleted', false);
  
  // 等级权限：Lv3+ 用户评论免审核
  var authorLevel = 1;
  if (authenticatedOwner) {
    try {
      var authorUser = $app.dao().findRecordById('users', authenticatedOwner.id);
      authorLevel = authorUser.getInt('level') || 1;
    } catch (_) {}
  }
  
  // Impersonation attempts are never auto-published, even when moderation is
  // disabled — they must pass admin review. Legitimate comments respect the
  // moderation setting as before.
  // Lv3+ 用户评论免审核（除非 moderation 强制开启）
  // AI 审核档位开启时，非信任用户评论一律先 pending，交给 AI worker 判定
  const aiNeedsReview = aiPolicy.commentMode !== 'off' && authorLevel < 3;
  const baseStatus = (boolSetting('comment_moderation', true) || aiNeedsReview) && authorLevel < 3 ? 'pending' : 'approved';
  record.set('status', impersonationAttempt ? 'pending' : baseStatus);
  record.set('ip_address', ip || '');

  if (typeof e.next === 'function') e.next();
}, 'comments');

// 隐私：创建评论的公开 API 响应不回显真实 IP（与本文件顶部注释承诺一致）。
// PB 0.22 中 onRecordAfterCreateRequest 在记录已落库后、响应序列化前触发，
// 这里只清空内存中 e.record 的 ip_address（不再二次 save），因此只影响响应体，
// 数据库仍保留真实 IP 供审核/限流使用。
onRecordAfterCreateRequest((e) => {
  try {
    if (e.record) e.record.set('ip_address', '');
  } catch (_) {}
  if (typeof e.next === 'function') e.next();
}, 'comments');

onRecordBeforeUpdateRequest((e) => {
  if (!e.record || !e.record.id) return;
  const persisted = $app.dao().findRecordById('comments', e.record.id);
  const originalAuthorUser = String(persisted.get('author_user') || '');
  e.record.set('author_user', originalAuthorUser);
  // 服务端管理字段：点赞计数、编辑/删除标记、编辑时间与真实客户端 IP
  // 只能由点赞 / 验证码编辑 / 验证码删除 / 审核流程在服务端写入，
  // 客户端（含管理端请求体）提交的值一律恢复为库中已持久化的值。
  e.record.set('likes', persisted.getInt('likes') || 0);
  e.record.set('edited', persisted.getBool('edited'));
  e.record.set('edited_at', persisted.getString('edited_at') || '');
  e.record.set('deleted', persisted.getBool('deleted'));
  e.record.set('ip_address', persisted.getString('ip_address') || '');
  // AI 管线字段同样只由服务端 worker（DAO 写入，不经过请求钩子）维护。
  e.record.set('is_ai', persisted.getBool('is_ai'));
  e.record.set('ai_moderated', persisted.getBool('ai_moderated'));
  e.record.set('ai_replied', persisted.getBool('ai_replied'));
  e.record.set('ai_verdict', persisted.getString('ai_verdict') || '');
  e.record.set('ai_reason', persisted.getString('ai_reason') || '');
  if (typeof e.next === 'function') e.next();
}, 'comments');
})();
