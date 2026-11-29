'use strict';

// 评论编辑/删除邮箱验证码服务
// 使用 PocketBase 的 verificationCodes 集合存储验证码，通过 mail_outbox 异步投递。
//
// 发码事务边界（2026-11-28 计划第 7 项）：同一邮箱的旧码替换、新码保存与
// mail_outbox 入队必须在同一个 runInTransaction 内完成。对外语义只有三种：
//   * queued    —— 已确认入队，返回 { ok: true, status: 'queued', expiresAt }；
//   * limited   —— 类别/总配额已满（enqueue 未写行），429 VERIFICATION_RATE_LIMITED；
//   * 异常      —— 队列写失败等（事务回滚），503 VERIFICATION_MAIL_FAILED。
// 后两种都必须回滚旧码删除与新码写入，因此失败时旧码继续有效、新码不落库。
// 日志只记录状态与计数，不记录邮箱、验证码或 outbox id。

var rateLimit = require('./security_rate_limit.js');
var mailOutbox = require('./mail_outbox.js');

var CODE_LENGTH = 6;
var CODE_EXPIRY_MINUTES = 10;
var MAX_ATTEMPTS = 5;
var OUTBOX_CATEGORY = 'comment_verification';
var OUTBOX_TEMPLATE = 'comment_verification';

function detailedError(status, code, retryAfter) {
  var data = {
    code: new ValidationError(code, code),
  };
  if (retryAfter) {
    data.retryAfter = new ValidationError('VERIFICATION_RETRY_AFTER', String(retryAfter));
  }
  return new ApiError(status, code, data);
}

function getClientIP(e) {
  try {
    return rateLimit.normalizeIp(require('./client_ip.js').clientIp(e));
  } catch (_) {
    return 'unknown';
  }
}

function checkRateLimit(ip, policyKey) {
  var decision;
  try {
    $app.dao().runInTransaction(function (txDao) {
      decision = rateLimit.consume(txDao, {
        nowMs: Date.now(),
        entries: [{ policyKey: policyKey, subject: ip }],
      });
    });
    if (!decision || typeof decision.allowed !== 'boolean') throw new Error('invalid rate decision');
  } catch (_) {
    throw detailedError(503, 'VERIFICATION_UNAVAILABLE');
  }
  if (!decision.allowed) {
    throw detailedError(429, 'VERIFICATION_RATE_LIMITED', decision.retryAfterSeconds);
  }
}

/**
 * 生成并发送验证码
 *
 * 返回体只在确认入队后构造；失败一律抛 ApiError，由全局错误处理映射为 4xx/5xx。
 */
function sendVerificationCode(email, ip) {
  if (!email) throw new BadRequestError('Email is required');

  // 限流：同一邮箱每分钟最多 1 次
  checkRateLimit(email, 'comment_verification_email');
  checkRateLimit(ip, 'comment_verification_ip');

  // 生成 6 位数字验证码（CSPRNG，替代 Math.random() 防预测）
  var code = $security.randomStringWithAlphabet(CODE_LENGTH, '0123456789');

  // 存储验证码（10 分钟过期）
  var expiresAt = new Date(Date.now() + CODE_EXPIRY_MINUTES * 60 * 1000).toISOString();

  // 集合是迁移产物；只有本地未迁移的空库才会走惰性创建回退。
  // 建集合是 DDL，不能放进下面的写事务。
  try {
    ensureVerificationCollection();
  } catch (_) {
    console.error('[comment-verification] operation=send status=mail_failed count=1');
    throw detailedError(503, 'VERIFICATION_MAIL_FAILED');
  }

  var state = { queued: false, limited: false, duplicate: false, retryAfterSeconds: 0 };
  try {
    $app.dao().runInTransaction(function (txDao) {
      // 1) 删除该邮箱的旧验证码（与后续写入同事务，失败时自动恢复）
      var oldCodes = txDao.findRecordsByFilter('verificationCodes', 'email = {:email}', '', 10, 0, { email: email });
      for (var i = 0; i < oldCodes.length; i++) {
        txDao.deleteRecord(oldCodes[i]);
      }

      // 2) 保存新验证码
      var record = new Record(txDao.findCollectionByNameOrId('verificationCodes'));
      record.set('email', email);
      record.set('code', code);
      record.set('expires_at', expiresAt);
      record.set('attempts', 0);
      txDao.saveRecord(record);

      // 3) 同一事务内入队；只有 queued === true 才算投递成立
      var result = mailOutbox.enqueue(txDao, {
        dedupeKey: 'comment_verification:' + email + ':' + Date.now(),
        category: OUTBOX_CATEGORY,
        recipient: email,
        templateKey: OUTBOX_TEMPLATE,
        variables: { code: code },
      });
      if (!result || result.queued !== true) {
        state.limited = Boolean(result && result.limited === true);
        state.duplicate = Boolean(result && result.status === 'duplicate');
        state.retryAfterSeconds = Number(result && result.retryAfterSeconds) || 0;
        // 抛出以回滚旧码删除、新码写入与 outbox 配额消耗
        throw new Error('comment verification enqueue not queued');
      }
      state.queued = true;
    });
  } catch (_) {
    if (state.limited) {
      console.log('[comment-verification] operation=send status=limited count=1');
      throw detailedError(429, 'VERIFICATION_RATE_LIMITED', state.retryAfterSeconds);
    }
    if (state.duplicate) {
      console.error('[comment-verification] operation=send status=duplicate count=1');
    } else {
      console.error('[comment-verification] operation=send status=mail_failed count=1');
    }
    throw detailedError(503, 'VERIFICATION_MAIL_FAILED');
  }

  if (!state.queued) {
    console.error('[comment-verification] operation=send status=mail_failed count=1');
    throw detailedError(503, 'VERIFICATION_MAIL_FAILED');
  }

  console.log('[comment-verification] operation=send status=queued count=1');
  // 不返回 outboxId（内部标识）；客户端只需要到期时间。
  return { ok: true, status: 'queued', expiresAt: expiresAt };
}

/**
 * 确保 verificationCodes 集合存在（仅未迁移的本地空库需要）
 */
function ensureVerificationCollection() {
  try {
    return $app.dao().findCollectionByNameOrId('verificationCodes');
  } catch (_) {
    createVerificationCollection();
    return $app.dao().findCollectionByNameOrId('verificationCodes');
  }
}

/**
 * 验证验证码
 */
function verifyCode(email, code) {
  if (!email || !code) return false;

  try {
    // 按 email 查询最新验证码
    var records = $app.dao().findRecordsByFilter(
      'verificationCodes',
      'email = {:email}',
      '-created',
      1,
      0,
      { email: email }
    );

    if (!records || records.length === 0) return false;

    var record = records[0];
    var expiresAt = new Date(record.getString('expires_at'));
    var now = new Date();

    // 检查是否过期
    if (now > expiresAt) {
      $app.dao().deleteRecord(record);
      return false;
    }

    // 检查尝试次数
    var attempts = record.getInt('attempts') || 0;
    if (attempts >= MAX_ATTEMPTS) {
      $app.dao().deleteRecord(record);
      return false;
    }

    // 验证码不匹配，递增尝试次数
    if (record.getString('code') !== code) {
      record.set('attempts', attempts + 1);
      $app.dao().saveRecord(record);
      return false;
    }

    // 验证成功，删除验证码（一次性使用）
    $app.dao().deleteRecord(record);
    return true;
  } catch (_) {
    return false;
  }
}

/**
 * 创建 verificationCodes 集合（如果不存在）
 */
function createVerificationCollection() {
  try {
    $app.dao().findCollectionByNameOrId('verificationCodes');
  } catch (_) {
    var collection = new Collection({
      name: 'verificationCodes',
      type: 'base',
      system: false,
      schema: [
        { name: 'email', type: 'text', required: true, options: { min: 1, max: 320, pattern: '' } },
        { name: 'code', type: 'text', required: true, options: { min: 6, max: 6, pattern: '^[0-9]{6}$' } },
        { name: 'expires_at', type: 'date', required: true },
        { name: 'attempts', type: 'number', required: false, options: { min: 0, max: 10 } },
      ],
    });
    // 只有服务端可以访问
    collection.listRule = null;
    collection.viewRule = null;
    collection.createRule = null;
    collection.updateRule = null;
    collection.deleteRule = null;
    $app.dao().saveCollection(collection);
  }
}

module.exports = {
  sendVerificationCode: sendVerificationCode,
  verifyCode: verifyCode,
};
