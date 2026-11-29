/// <reference path="../pb_data/types.d.ts" />

onRecordBeforeCreateRequest(function (e) {
  var sanitize = require(__hooks + '/lib/text_sanitize.js');
  function stripTags(value) {
    return sanitize.stripHtmlToFixedPoint(value);
  }

  function validNickname(value) {
    return value.length >= 1 && value.length <= 30 && !/[\u0000-\u001f\u007f]/.test(value);
  }

  function validContent(value) {
    return value.length >= 1 && value.length <= 500;
  }

  function spam(value) {
    if (/[\u0000-\u001f\u007f]/.test(value)) return true;
    if ((value.match(/https?:\/\//gi) || []).length >= 3) return true;
    return /([\s\S])\1{24,}/.test(value);
  }

  function detailedError(status, code, retryAfter) {
    var data = {
      code: new ValidationError(code, code),
    };
    if (retryAfter) {
      data.retryAfter = new ValidationError('GUESTBOOK_RETRY_AFTER', String(retryAfter));
    }
    return new ApiError(status, code, data);
  }

  var rateLimit = require(__hooks + '/lib/security_rate_limit.js');
  var nickname = stripTags(e.record.get('nickname'));
  var content = stripTags(e.record.get('content'));
  if (!validNickname(nickname) || !validContent(content) || spam(content)) {
    throw detailedError(400, 'GUESTBOOK_INVALID');
  }

  var ip;
  try {
    ip = rateLimit.normalizeIp(require(__hooks + '/lib/client_ip.js').clientIp(e.httpContext));
  } catch (_) {
    throw detailedError(503, 'GUESTBOOK_UNAVAILABLE');
  }

  var decision;
  try {
    $app.dao().runInTransaction(function (txDao) {
      decision = rateLimit.consume(txDao, {
        nowMs: Date.now(),
        entries: [{ policyKey: 'guestbook_ip', subject: ip }],
      });
    });
    if (!decision || typeof decision.allowed !== 'boolean') throw new Error('invalid rate decision');
  } catch (_) {
    throw detailedError(503, 'GUESTBOOK_UNAVAILABLE');
  }

  if (!decision.allowed) {
    throw detailedError(429, 'GUESTBOOK_RATE_LIMITED', decision.retryAfterSeconds);
  }

  var isAdmin = false;
  try {
    var reqInfo = typeof $apis !== 'undefined' && e.httpContext ? $apis.requestInfo(e.httpContext) : null;
    var authed = e.auth || (reqInfo && (reqInfo.auth || reqInfo.authRecord)) || null;
    if (authed) {
      var role = String(authed.get('role') || '').trim();
      isAdmin = role === 'admin' || role === 'super_admin';
    }
  } catch (_) {}

  e.record.set('nickname', nickname);
  e.record.set('content', content);
  // 2026-11-27 F25 修复：普通留言强制落库 pending 进入审核队列，仅管理员自建直接展示。
  e.record.set('status', isAdmin ? 'show' : 'pending');
  // 2026-11-29 B9：审核字段由服务端初始化，客户端传入的 ai_* 一律被覆盖。
  // 新建记录尚未经过 AI/人工审核：ai_moderated=false、结论与理由为空；
  // 真实结果只由管理员审核入口（pb_hooks/lib/ai_admin.js 的 moderateGuestbook）写回。
  // 迁移未应用的旧库没有这三个字段，按 schema 探测跳过，避免创建请求失败。
  // 复审修正：探测**本身失败**时不得静默跳过——否则客户端可把伪造的 ai_* 落库，
  // 让 AI worker 跳过审核或误导管理员。只有字段确实不存在（旧库）才跳过；
  // 探测抛错一律 fail closed（503）。
  var hasAuditFields = false;
  try {
    var schema = e.record.collection().schema;
    hasAuditFields = !!(
      schema.getFieldByName('ai_moderated') &&
      schema.getFieldByName('ai_verdict') &&
      schema.getFieldByName('ai_reason')
    );
  } catch (probeError) {
    console.error('[guestbook] audit field probe failed', probeError);
    throw detailedError(503, 'GUESTBOOK_UNAVAILABLE');
  }
  if (hasAuditFields) {
    e.record.set('ai_moderated', false);
    e.record.set('ai_verdict', '');
    e.record.set('ai_reason', '');
  }
  if (typeof e.next === 'function') e.next();
}, 'guestbook_messages');

// 2026-11-29 #49 修复：PocketBase listRule/viewRule 仅作行级过滤，不做字段级投影；
// 对非管理员的 guestbook_messages 列表/单条读取彻底剥离 ai_moderated/ai_verdict/ai_reason，
// 防止未来启用留言 AI 审核后将内部审核理由与结论泄露给匿名访客。
onRecordsListRequest(function (e) {
  try {
    if (!e || !e.collection || e.collection.name !== 'guestbook_messages') return;
    var isAdmin = false;
    try {
      var reqInfo = typeof $apis !== 'undefined' && e.httpContext ? $apis.requestInfo(e.httpContext) : null;
      if (reqInfo && reqInfo.admin) {
        isAdmin = true;
      } else {
        var authed = (reqInfo && (reqInfo.auth || reqInfo.authRecord)) || null;
        if (authed) {
          var role = String(authed.get('role') || '').trim();
          isAdmin = role === 'admin' || role === 'super_admin';
        }
      }
    } catch (_) {}
    if (isAdmin) return;

    var records = e.records || [];
    var strippedItems = [];
    for (var i = 0; i < records.length; i++) {
      var rec = records[i];
      if (!rec) continue;
      try {
        rec.set('ai_moderated', false);
        rec.set('ai_verdict', '');
        rec.set('ai_reason', '');
      } catch (_) {}
      if (typeof rec.publicExport === 'function') {
        var exported = rec.publicExport();
        delete exported.ai_moderated;
        delete exported.ai_verdict;
        delete exported.ai_reason;
        strippedItems.push(exported);
      }
    }
    if (e.result && strippedItems.length === records.length) {
      e.result.items = strippedItems;
    }
  } catch (err) {
    console.error('[guestbook] strip ai fields on list failed', err);
  }
}, 'guestbook_messages');

onRecordViewRequest(function (e) {
  try {
    if (!e || !e.collection || e.collection.name !== 'guestbook_messages' || !e.record) return;
    var isAdmin = false;
    try {
      var reqInfo = typeof $apis !== 'undefined' && e.httpContext ? $apis.requestInfo(e.httpContext) : null;
      if (reqInfo && reqInfo.admin) {
        isAdmin = true;
      } else {
        var authed = (reqInfo && (reqInfo.auth || reqInfo.authRecord)) || null;
        if (authed) {
          var role = String(authed.get('role') || '').trim();
          isAdmin = role === 'admin' || role === 'super_admin';
        }
      }
    } catch (_) {}
    if (isAdmin) return;

    try {
      e.record.set('ai_moderated', false);
      e.record.set('ai_verdict', '');
      e.record.set('ai_reason', '');
    } catch (_) {}
    if (typeof e.record.publicExport === 'function' && e.httpContext && typeof e.httpContext.json === 'function') {
      var exported = e.record.publicExport();
      delete exported.ai_moderated;
      delete exported.ai_verdict;
      delete exported.ai_reason;
      e.httpContext.json(200, exported);
      if (typeof hook !== 'undefined' && hook && hook.StopPropagation) {
        return hook.StopPropagation;
      }
    }
  } catch (err) {
    console.error('[guestbook] strip ai fields on view failed', err);
  }
}, 'guestbook_messages');
