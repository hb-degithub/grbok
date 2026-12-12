'use strict';

var rateLimit = require('./security_rate_limit.js');
var gateway = require('./mail_gateway.js');
var logs = require('./mail_logs.js');
var templates = require('./mail_templates.js');
var ALPHABET = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789_-';
// 业务类别对应队列模板、共享额度、网关类别和日志来源。
var DELIVERY = {
  comment_notification: { template: 'comment_new', policy: 'comment_notification', source: 'comment' },
  comment_reply_notification: { template: 'comment_reply', policy: 'comment_reply_notification', source: 'comment' },
  comment_report_notification: { template: 'comment_report', policy: 'comment_notification', source: 'comment' },
  comment_verification: { template: 'comment_verification', policy: 'comment_verification', source: 'comment' },
  account_verification: { template: 'account_verification', policy: 'account_verification', source: 'registration' },
  account_retention_notice: { template: 'account_retention_notice', policy: 'account_retention_notice', source: 'retention' },
};
var BACKOFF_SECONDS = [60, 300, 1800, 7200, 43200];
var LEASE_MS = 180000;
var MAX_BATCH = 5;
// 队列字段长度契约（mail_outbox 集合 text.max = 500）。所有普通变量按该上限校验；
// content（子评论正文，集合上限 2000）与 actionUrl（含 token）单独放宽。
var QUEUE_FIELD_MAX = 500;
var PARENT_REFERENCE_MAX = QUEUE_FIELD_MAX;
var ELLIPSIS = '\u2026';

function invalid(message) { throw new Error(message || 'invalid outbox input'); }
function string(value, max, name) {
  var text = String(value || '').trim();
  if (!text || text.length > max) invalid('invalid ' + name);
  return text;
}
// Unicode 安全的队列文本裁剪：以 JS 字符串长度（UTF-16 code unit，与 string() 校验
// 同口径）为预算、按码点前进，绝不切开代理对（emoji）。截断时保留一个省略号，
// 保证返回值同时满足“≤ max”与“无孤立代理项”。调用方在入队前用它生成父评论引用；
// enqueue 自身的校验保持严格（超限直接拒绝），不静默改写调用方数据。
function clipText(value, max) {
  var text = String(value == null ? '' : value);
  var limit = Math.floor(Number(max));
  if (!(limit > 0)) limit = QUEUE_FIELD_MAX;
  if (text.length <= limit) return text;
  if (limit <= 1) return ELLIPSIS.slice(0, limit);
  var budget = limit - 1;
  var out = '';
  for (var i = 0; i < text.length;) {
    var width = 1;
    var code = text.charCodeAt(i);
    if (code >= 0xD800 && code <= 0xDBFF && i + 1 < text.length) {
      var next = text.charCodeAt(i + 1);
      if (next >= 0xDC00 && next <= 0xDFFF) width = 2;
    }
    if (out.length + width > budget) break;
    out += text.substr(i, width);
    i += width;
  }
  return out + ELLIPSIS;
}
function variables(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) invalid('invalid variables');
  // 变量白名单按模板分组：评论通知、保留通知、邮箱验证、评论回复通知、
  // 评论操作验证码（code：6 位数字，渲染前在 render() 里再严格校验）。
  var allowed = {
    postTitle: true, commenter: true, content: true, postUrl: true,
    displayName: true, cleanupDate: true, siteUrl: true,
    actionUrl: true, expiresMinutes: true,
    parentCommenter: true, parentContent: true,
    code: true, reportReason: true, reporterIp: true,
  };
  // 长字段单独放宽上限：content（子评论正文）、actionUrl（含 token 的验证链接）。
  // parentContent 是“父评论引用”，固定受队列字段 500 上限约束，调用方须先 clipText。
  var longFields = { content: 2000, actionUrl: 1000 };
  var referenceFields = { parentContent: PARENT_REFERENCE_MAX };
  var result = {};
  var keys = Object.keys(value);
  if (!keys.length || keys.length > 6) invalid('invalid variables');
  for (var i = 0; i < keys.length; i++) {
    if (!allowed[keys[i]]) invalid('invalid variable');
    var max = longFields[keys[i]] || referenceFields[keys[i]] || QUEUE_FIELD_MAX;
    result[keys[i]] = string(value[keys[i]], max, keys[i]);
  }
  if (JSON.stringify(result).length > 16384) invalid('variables too large');
  return result;
}
function findDedupe(dao, key) {
  var rows = dao.findRecordsByFilter('mail_outbox', 'dedupe_key = {:key}', '', 2, 0, { key: key });
  if (rows.length > 1) invalid('duplicate outbox state');
  return rows.length ? rows[0] : null;
}
// 入队（不自行开事务：调用方用 txDao 把它与自己的业务写入放在同一事务里）。
//
// 返回值明确三态，调用方据此决定对外语义：
//   { queued: true,  status: 'queued',    outboxId }  已确认写入队列行；
//   { queued: false, status: 'limited',   limited: true, retryAfterSeconds }  配额已满，未写行；
//   { queued: false, status: 'duplicate', outboxId }  同 dedupe_key 已存在（本次未写行）；
// 其余错误（schema/DB/variables 校验）直接抛出，由调用方事务回滚。
function enqueue(txDao, input) {
  if (!txDao || !input || typeof input !== 'object') invalid();
  var dedupeKey = string(input.dedupeKey, 180, 'dedupeKey');
  var existing = findDedupe(txDao, dedupeKey);
  if (existing) return { queued: false, status: 'duplicate', outboxId: existing.id };
  var category = string(input.category, 64, 'category');
  if (!Object.prototype.hasOwnProperty.call(DELIVERY, category)) invalid('invalid category');
  var delivery = DELIVERY[category];
  var templateKey = string(input.templateKey, 64, 'templateKey');
  if (delivery.template !== templateKey) invalid('invalid template');
  var limit = rateLimit.consume(txDao, { nowMs: Date.now(), entries: [
    { policyKey: delivery.policy, subject: 'v1' }, { policyKey: 'outbound_global', subject: 'v1' },
  ] });
  if (!limit.allowed) return { queued: false, status: 'limited', outboxId: null, limited: true, retryAfterSeconds: limit.retryAfterSeconds };
  var record = new Record(txDao.findCollectionByNameOrId('mail_outbox'));
  record.set('dedupe_key', dedupeKey);
  record.set('event_id', $security.randomStringWithAlphabet(22, ALPHABET));
  record.set('status', 'pending'); record.set('category', category); record.set('template_key', templateKey);
  record.set('recipient', string(input.recipient, 320, 'recipient'));
  record.set('variables_json', variables(input.variables));
  record.set('attempt', 0); record.set('next_attempt_at', new Date().toISOString());
  record.set('lease_until', ''); record.set('lease_token', ''); record.set('last_error_class', '');
  try { txDao.saveRecord(record); }
  catch (error) {
    existing = findDedupe(txDao, dedupeKey);
    if (existing) return { queued: false, status: 'duplicate', outboxId: existing.id };
    throw error;
  }
  return { queued: true, status: 'queued', outboxId: record.id };
}
function leaseBatch(nowMs, limit) {
  var leased = [];
  var batchSize = Math.max(1, Math.min(MAX_BATCH, Number(limit) || MAX_BATCH));
  var now = new Date(nowMs).toISOString().replace('T', ' ');
  $app.dao().runInTransaction(function (txDao) {
    var due = '(status = "pending" || (status = "retry" && next_attempt_at <= {:now}) || (status = "processing" && lease_until <= {:now}))';
    // 先保留一个位置给验证码，其余位置按全队列 FIFO 领取。
    var priority = true;
    while (leased.length < batchSize) {
      var filter = priority ? due + ' && category = "comment_verification"' : due;
      var rows = txDao.findRecordsByFilter(
        'mail_outbox', filter, 'created,id', priority ? 1 : batchSize - leased.length, 0, { now: now }
      );
      if (!rows.length && !priority) break;
      priority = false;
      for (var i = 0; i < rows.length; i++) {
        if (rows[i].getInt('attempt') >= 5) {
          rows[i].set('status', 'failed'); rows[i].set('lease_until', ''); rows[i].set('lease_token', '');
          rows[i].set('recipient', ''); rows[i].set('variables_json', {}); rows[i].set('last_error_class', 'INTERNAL_ERROR');
          txDao.saveRecord(rows[i]);
          continue;
        }
        var leaseToken = $security.randomStringWithAlphabet(32, ALPHABET);
        rows[i].set('status', 'processing'); rows[i].set('lease_until', new Date(nowMs + LEASE_MS).toISOString()); rows[i].set('lease_token', leaseToken);
        rows[i].set('attempt', rows[i].getInt('attempt') + 1); txDao.saveRecord(rows[i]);
        leased.push({ id: rows[i].id, leaseToken: leaseToken });
      }
    }
  });
  return leased;
}
function renewLease(id, leaseToken, nowMs) {
  var renewed = false;
  $app.dao().runInTransaction(function (txDao) {
    var record;
    try { record = txDao.findRecordById('mail_outbox', id); } catch (_) { return; }
    if (record.getString('status') !== 'processing' || record.getString('lease_token') !== String(leaseToken || '')) return;
    record.set('lease_until', new Date(nowMs + LEASE_MS).toISOString()); txDao.saveRecord(record); renewed = true;
  });
  return renewed;
}
function recordVariables(record) {
  var raw = record.getString('variables_json');
  var value = raw ? JSON.parse(raw) : record.get('variables_json');
  if (typeof value === 'string') value = JSON.parse(value || '{}');
  return value || {};
}
function trustedLoginUrl(value) {
  var siteUrl = string(value, 500, 'siteUrl');
  var match = /^https:\/\/([^\/?#\s]+)\/?$/i.exec(siteUrl);
  if (!match || match[1].indexOf('@') !== -1) invalid('invalid siteUrl');
  return siteUrl.replace(/\/+$/, '') + '/login';
}
function render(record) {
  var vars = recordVariables(record);
  if (record.getString('template_key') === 'account_verification') {
    // 走共享模板引擎（mail_templates 集合的 account_verification 模板），
    // 与 auth_facade.forwardAccountMail 渲染路径一致；actionUrl 来源由
    // templates.render 校验 PUBLIC_SITE_URL 一致，避免被注入任意跳转。
    var displayName = string(vars.displayName, 80, 'displayName');
    var actionUrl = string(vars.actionUrl, 1000, 'actionUrl');
    var expiresMinutes = string(vars.expiresMinutes, 500, 'expiresMinutes');
    var rendered = templates.render('account_verification', {
      displayName: displayName,
      actionUrl: actionUrl,
      expiresMinutes: expiresMinutes,
    });
    return { subject: rendered.subject, html: rendered.html, text: rendered.text };
  }
  if (record.getString('template_key') === 'account_retention_notice') {
    var displayName = string(vars.displayName, 80, 'displayName');
    var cleanupDate = string(vars.cleanupDate, 80, 'cleanupDate');
    var loginUrl = trustedLoginUrl(vars.siteUrl);
    var message = {
      subject: '请验证你的博客账户',
      html: '<h2>账户验证提醒</h2><p>' + templates.escapeHtml(displayName) + '，你的账户仍未完成邮箱验证。</p><p>如不再需要，该账户预计将在 ' + templates.escapeHtml(cleanupDate) + ' 后按保留规则清理。</p>',
      text: '账户验证提醒\n' + displayName + '，你的账户仍未完成邮箱验证。\n如不再需要，该账户预计将在 ' + cleanupDate + ' 后按保留规则清理。',
    };
    message.html += '<p><a href="' + templates.escapeHtml(loginUrl) + '">Verify account</a></p>';
    message.text += '\n' + loginUrl;
    return message;
  }
  if (record.getString('template_key') === 'comment_verification') {
    // 评论编辑/删除验证码：走共享模板引擎（mail_templates 的
    // comment_verification 模板，由 20261116154000 迁移种下）。
    // variables 只有一个 code，渲染前强制 6 位数字校验 —— 避免把任意文本
    // 当成验证码发出去；验证码本身不写日志（只记 category/result）。
    var code = string(vars.code, 64, 'code');
    if (!/^[0-9]{6}$/.test(code)) invalid('invalid code');
    var codeRendered = templates.render('comment_verification', { code: code });
    return { subject: codeRendered.subject, html: codeRendered.html, text: codeRendered.text };
  }
  if (record.getString('template_key') === 'comment_report') {
    var lines = [
      '文章：' + vars.postTitle,
      '评论作者：' + vars.commenter,
      '评论内容：' + vars.content,
      '举报理由：' + vars.reportReason,
      '举报来源 IP：' + vars.reporterIp,
      '文章地址：' + vars.postUrl,
    ];
    var reportText = lines.join('\n');
    return { subject: '博客评论举报待审核', html: '<pre>' + templates.escapeHtml(reportText) + '</pre>', text: reportText };
  }
  if (record.getString('template_key') === 'comment_reply') {
    var subject = '评论回复: ' + string(vars.postTitle, 160, 'postTitle');
    // 校验与渲染之间再裁剪一次：历史行若来自旧版本/直接写库，也不会把超长父评论
    // 整段塞进邮件；clipText 同时保证按码点截断、不切开 emoji。
    var parentReference = clipText(vars.parentContent, PARENT_REFERENCE_MAX);
    var html = '<h2>你的评论收到回复</h2><p><strong>文章:</strong> ' + templates.escapeHtml(vars.postTitle) +
      '</p><p><strong>你的评论:</strong></p><blockquote>' + templates.escapeHtml(parentReference) +
      '</blockquote><p><strong>回复者:</strong> ' + templates.escapeHtml(vars.commenter) + '</p><blockquote>' +
      templates.escapeHtml(vars.content) + '</blockquote><p><a href="' + templates.escapeHtml(vars.postUrl) + '">查看文章</a></p>';
    var text = '你的评论收到回复\n文章: ' + vars.postTitle + '\n你的评论: ' + parentReference + '\n回复者: ' + vars.commenter + '\n\n' + vars.content + '\n\n' + vars.postUrl;
    return { subject: subject.slice(0, 255), html: html, text: text };
  }
  if (record.getString('template_key') !== 'comment_new') invalid('unsupported template');
  var subject = '新评论: ' + string(vars.postTitle, 160, 'postTitle');
  var html = '<h2>你的文章收到新评论</h2><p><strong>文章:</strong> ' + templates.escapeHtml(vars.postTitle) +
    '</p><p><strong>评论者:</strong> ' + templates.escapeHtml(vars.commenter) + '</p><blockquote>' +
    templates.escapeHtml(vars.content) + '</blockquote><p><a href="' + templates.escapeHtml(vars.postUrl) + '">查看文章</a></p>';
  var text = '你的文章收到新评论\n文章: ' + vars.postTitle + '\n评论者: ' + vars.commenter + '\n\n' + vars.content + '\n\n' + vars.postUrl;
  return { subject: subject.slice(0, 255), html: html, text: text };
}
function stableError(error) {
  var code = String(error && error.code || 'INTERNAL_ERROR').toUpperCase();
  var allowed = { MAIL_NOT_CONFIGURED: true, SMTP_AUTH: true, SMTP_CONNECTION: true, SMTP_TIMEOUT: true, RECIPIENT_TEMPORARY: true, RECIPIENT_PERMANENT: true, PAYLOAD_INVALID: true, RATE_LIMITED: true, INTERNAL_ERROR: true };
  return allowed[code] ? code : 'INTERNAL_ERROR';
}
function finish(id, leaseToken, nowMs, result, errorClass, retryable) {
  var finished = false;
  $app.dao().runInTransaction(function (txDao) {
    var record = txDao.findRecordById('mail_outbox', id);
    if (record.getString('status') !== 'processing' || record.getString('lease_token') !== String(leaseToken || '')) return;
    var attempt = record.getInt('attempt');
    if (result === 'sent' || result === 'cancelled') record.set('status', result);
    else if (retryable && attempt < 5) {
      record.set('status', 'retry'); record.set('next_attempt_at', new Date(nowMs + BACKOFF_SECONDS[attempt - 1] * 1000).toISOString());
    } else record.set('status', 'failed');
    record.set('lease_until', ''); record.set('lease_token', ''); record.set('last_error_class', errorClass);
    if (record.getString('status') !== 'retry') { record.set('recipient', ''); record.set('variables_json', {}); }
    txDao.saveRecord(record);
    if (result === 'sent' && record.getString('category') === 'account_retention_notice') {
      require('./account_retention.js').confirmReminderDelivery(txDao, record, Date.now());
    }
    finished = true;
  });
  return finished;
}
// 核验当前一条有效验证码，跳过已消费、替换或到期的队列项。
function currentVerification(record) {
  var rows = $app.dao().findRecordsByFilter(
    'verificationCodes', 'email = {:email}', '-created', 1, 0, { email: record.getString('recipient') }
  );
  if (!rows.length) return false;
  var deadline = Date.parse(rows[0].getString('expires_at').replace(' ', 'T'));
  return deadline > Date.now() && rows[0].getString('code') === recordVariables(record).code;
}
function processBatch(nowMs, limit) {
  var leases = leaseBatch(nowMs, limit); var summary = { leased: leases.length, sent: 0, failed: 0, retry: 0 };
  for (var i = 0; i < leases.length; i++) {
    if (!renewLease(leases[i].id, leases[i].leaseToken, Date.now())) continue;
    var record = $app.dao().findRecordById('mail_outbox', leases[i].id);
    var rendered; var result = 'failed'; var errorClass = 'INTERNAL_ERROR'; var retryable = false;
    try {
      if (record.getString('category') === 'comment_verification') {
        var current;
        try { current = currentVerification(record); }
        catch (_) { throw { code: 'INTERNAL_ERROR', retryable: true }; }
        if (!current) {
          finish(record.id, leases[i].leaseToken, Date.now(), 'cancelled', '', false);
          continue;
        }
      }
      rendered = render(record);
      var messageId = 'mail_' + record.getString('event_id');
      gateway.send({
        requestId: messageId + '_' + record.getInt('attempt'),
        messageId: messageId,
        category: DELIVERY[record.getString('category')].template,
        to: record.getString('recipient'),
        subject: rendered.subject, html: rendered.html, text: rendered.text,
      });
      result = 'sent'; errorClass = 'NONE'; summary.sent++;
    } catch (error) {
      errorClass = stableError(error); retryable = Boolean(error && error.retryable);
      if (retryable && record.getInt('attempt') < 5) summary.retry++; else summary.failed++;
    }
    if (finish(record.id, leases[i].leaseToken, nowMs, result, errorClass, retryable)) {
      try {
        var delivery = DELIVERY[record.getString('category')];
        logs.delivery({ event_id: $security.randomStringWithAlphabet(22, ALPHABET), category: delivery.template, source_kind: delivery.source, result: result, duration_ms: 0, attempt: record.getInt('attempt'), error_class: errorClass });
      } catch (_) {}
    }
  }
  return summary;
}
module.exports = {
  enqueue: enqueue,
  processBatch: processBatch,
  // 队列长度契约（三条回复通知路径共用，避免各写一套截断口径）
  clipText: clipText,
  PARENT_REFERENCE_MAX: PARENT_REFERENCE_MAX,
  QUEUE_FIELD_MAX: QUEUE_FIELD_MAX,
  _leaseBatch: leaseBatch, _renewLease: renewLease, _render: render,
};
