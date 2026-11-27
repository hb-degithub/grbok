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
  if (typeof e.next === 'function') e.next();
}, 'guestbook_messages');
