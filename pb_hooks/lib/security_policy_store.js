'use strict';

var DEFAULTS = {
  account_mail_email: { limit: 2, windowSeconds: 900 },
  account_mail_ip: { limit: 5, windowSeconds: 900 },
  account_mail_global: { limit: 30, windowSeconds: 60 },
  // 验证邮件 category 级全局配额（mail_outbox.enqueue 按 category 名消耗）；
  // 按邮箱/IP 维度由 registration_facade 的 account_mail_* 三轴承担
  account_verification: { limit: 60, windowSeconds: 60 },
  // 评论编辑/删除验证码邮件的类别级配额（mail_outbox.enqueue 按 category 名消耗）。
  // 键名/阈值必须与 pb_migrations/20261116153000_add_comment_verification_rate_policy.pb.js
  // 一致，且迁移必须与本次代码同批上线：getRatePolicySet 要求行数 === DEFAULTS 键数。
  comment_verification: { limit: 60, windowSeconds: 60 },
  registration_ip: { limit: 3, windowSeconds: 3600 },
  registration_ipv6_64: { limit: 10, windowSeconds: 3600 },
  registration_global: { limit: 20, windowSeconds: 60 },
  guestbook_ip: { limit: 5, windowSeconds: 3600 },
  comment_ip: { limit: 5, windowSeconds: 60 },
  comment_email: { limit: 3, windowSeconds: 60 },
  comment_post: { limit: 12, windowSeconds: 60 },
  comment_report_ip: { limit: 5, windowSeconds: 600 },
  comment_like_ip: { limit: 10, windowSeconds: 60 },
  comment_edit_ip: { limit: 5, windowSeconds: 300 },
  comment_delete_ip: { limit: 3, windowSeconds: 300 },
  comment_verification_email: { limit: 1, windowSeconds: 60 },
  comment_verification_ip: { limit: 5, windowSeconds: 60 },
  post_like_ip: { limit: 10, windowSeconds: 60 },
  post_bookmark_ip: { limit: 10, windowSeconds: 60 },
  admin_test_actor: { limit: 3, windowSeconds: 3600 },
  admin_test_global: { limit: 10, windowSeconds: 86400 },
  admin_security_write: { limit: 5, windowSeconds: 3600 },
  // TOTP step-up 验证：5 次失败 / 5 分钟窗口（按管理员 actorId 计）
  admin_totp_verify: { limit: 5, windowSeconds: 300 },
  // 超限后锁定 15 分钟：锁定桶仅写入一次（limit=1 / 900s 窗口）
  admin_totp_lockout: { limit: 1, windowSeconds: 900 },
  comment_notification: { limit: 60, windowSeconds: 60 },
  comment_reply_notification: { limit: 60, windowSeconds: 60 },
  account_retention_notice: { limit: 10, windowSeconds: 60 },
  outbound_global: { limit: 60, windowSeconds: 60 },
  // AI 写作助手：按管理员 actorId 计（ai_admin.js 的 subject = actorId）
  ai_assist: { limit: 10, windowSeconds: 60 },
  // AI 一键成文：单次生成 token 成本高，配额更紧、窗口更宽
  ai_article: { limit: 5, windowSeconds: 300 },
  // 2026-10-14 渗透测试 #5：密码登录限流下沉到持久化策略表
  // （旧实现把桶键放在 ESA 注入的 ali-real-client-ip 上、且状态只存 globalThis 内存）。
  // 窗口固定 900s —— 与用户可见文案「登录尝试过于频繁，请15分钟后再试」一致。
  //   login_ip          按客户端 IP（IPv6 归一为 /64）计，保持原 10 次/15 分钟
  //   login_email_ip    按 email|ip 组合计，保持原 5 次/15 分钟
  //                     （故意不用纯 email：否则任意人可用受害者邮箱失败 5 次实施账号锁定 DoS）
  //   login_email_any   按 email 跨 IP 聚合计，30 次/15 分钟 —— 唯一不可被边缘 IP 轮换绕过的维度
  login_ip: { limit: 10, windowSeconds: 900 },
  login_email_ip: { limit: 5, windowSeconds: 900 },
  login_email_any: { limit: 30, windowSeconds: 900 },
  // 2026-10-14 渗透测试 #7：读者 OTP 校验 per-IP 限流。
  // 窗口固定 600s = challenge 有效期（auth_otp.js EXPIRES_SECONDS）；
  // challenge 级「5 次失败整条作废」仍由 auth_otp_challenges.attempts 持久化承担。
  otp_verify_ip: { limit: 20, windowSeconds: 600 },
  // 2026-10-14 渗透测试 #3：点赞/收藏改为「必须登录」后，限流主体从边缘 IP 换成
  // 已认证用户 id（action_auth_lib.js 的 USER_POLICY_KEYS 以这些键为首选维度，
  // 键缺失时回退到 *_ip）。键名与阈值必须与
  // pb_migrations/20261014120000_add_user_action_binding.pb.js 完全一致，
  // 否则 getRatePolicySet() 的行数/键数校验不通过 → 全站限流 fail-closed 503。
  post_like_user: { limit: 30, windowSeconds: 60 },
  post_bookmark_user: { limit: 30, windowSeconds: 60 },
  comment_like_user: { limit: 60, windowSeconds: 60 },
  // 2026-11-16 渗透测试 #24：匿名 /api/track-view 的持久化限流（按客户端 IP）。
  // 键名/阈值必须与 pb_migrations/20261116150000_add_view_rate_policy.pb.js 一致，
  // 且迁移必须与本次代码同批上线：getRatePolicySet 要求行数 === DEFAULTS 键数，
  // 缺行会让整组限流 fail-closed 降级。
  view_ip: { limit: 60, windowSeconds: 60 },
  // 2026-11-23 ALTCHA 人机校验：GET /api/captcha/challenge 的签发配额（按客户端 IP）。
  // 默认 60 次/60 秒 —— challenge 是纯内存 + 两次 SHA/HMAC 操作，60/min/IP 足够
  // 正常用户（每次提交发信请求前取一次），同时限制攻击者免费拿 challenge 刷 PoW 负载。
  // 键名/阈值必须与 pb_migrations/20261123150000_add_captcha_rate_policy.pb.js 一致，
  // 且迁移必须与 pb_hooks 改动同批上线，否则整组策略 fail-closed 降级。
  captcha_challenge_ip: { limit: 60, windowSeconds: 60 },
  // 一次性 challenge 去重（防重放）：subject = challenge hex，每个 challenge 只允许
  // 消耗 1 次；窗口 600s == challenge 有效期（altcha.js DEFAULT_TTL_SECONDS），
  // 覆盖 challenge 可用的整个时间窗。bucket 行由 security_rate_cleanup.pb.js 清理。
  captcha_challenge_use: { limit: 1, windowSeconds: 600 },
  // 2026-12-17 Gemini Agent 受限接口限流策略（与迁移 20261217120000 严格同步）：
  //   agent_auth_fail_ip  按客户端 IP 计，防暴力猜解 Token（10 次 / 15 分钟）
  //   agent_api_read      按 Token id 计，读取配额（60 次 / 分钟）
  //   agent_api_write     按 Token id 计，写入配额（20 次 / 分钟，防失控刷屏）
  agent_auth_fail_ip: { limit: 10, windowSeconds: 900 },
  agent_api_read: { limit: 60, windowSeconds: 60 },
  agent_api_write: { limit: 20, windowSeconds: 60 },
};

var BOUNDS = {
  account_mail_email: { minLimit: 1, maxLimit: 5, minWindow: 300, maxWindow: 3600 },
  account_mail_ip: { minLimit: 2, maxLimit: 20, minWindow: 300, maxWindow: 3600 },
  account_mail_global: { minLimit: 10, maxLimit: 120, minWindow: 60, maxWindow: 900 },
  account_verification: { minLimit: 60, maxLimit: 60, minWindow: 60, maxWindow: 60 },
  comment_verification: { minLimit: 60, maxLimit: 60, minWindow: 60, maxWindow: 60 },
  registration_ip: { minLimit: 1, maxLimit: 10, minWindow: 3600, maxWindow: 3600 },
  registration_ipv6_64: { minLimit: 2, maxLimit: 30, minWindow: 3600, maxWindow: 3600 },
  registration_global: { minLimit: 5, maxLimit: 60, minWindow: 60, maxWindow: 60 },
  guestbook_ip: { minLimit: 1, maxLimit: 10, minWindow: 3600, maxWindow: 3600 },
  comment_ip: { minLimit: 1, maxLimit: 30, minWindow: 60, maxWindow: 3600 },
  comment_email: { minLimit: 1, maxLimit: 20, minWindow: 60, maxWindow: 3600 },
  comment_post: { minLimit: 1, maxLimit: 60, minWindow: 60, maxWindow: 3600 },
  comment_report_ip: { minLimit: 1, maxLimit: 20, minWindow: 300, maxWindow: 3600 },
  comment_like_ip: { minLimit: 5, maxLimit: 30, minWindow: 60, maxWindow: 300 },
  comment_edit_ip: { minLimit: 1, maxLimit: 10, minWindow: 300, maxWindow: 3600 },
  comment_delete_ip: { minLimit: 1, maxLimit: 10, minWindow: 300, maxWindow: 3600 },
  comment_verification_email: { minLimit: 1, maxLimit: 5, minWindow: 60, maxWindow: 300 },
  comment_verification_ip: { minLimit: 1, maxLimit: 20, minWindow: 60, maxWindow: 300 },
  post_like_ip: { minLimit: 5, maxLimit: 30, minWindow: 60, maxWindow: 300 },
  post_bookmark_ip: { minLimit: 5, maxLimit: 30, minWindow: 60, maxWindow: 300 },
  admin_test_actor: { minLimit: 3, maxLimit: 3, minWindow: 3600, maxWindow: 3600 },
  admin_test_global: { minLimit: 10, maxLimit: 10, minWindow: 86400, maxWindow: 86400 },
  admin_security_write: { minLimit: 5, maxLimit: 5, minWindow: 3600, maxWindow: 3600 },
  admin_totp_verify: { minLimit: 5, maxLimit: 5, minWindow: 300, maxWindow: 300 },
  admin_totp_lockout: { minLimit: 1, maxLimit: 1, minWindow: 900, maxWindow: 900 },
  comment_notification: { minLimit: 60, maxLimit: 60, minWindow: 60, maxWindow: 60 },
  comment_reply_notification: { minLimit: 60, maxLimit: 60, minWindow: 60, maxWindow: 60 },
  account_retention_notice: { minLimit: 10, maxLimit: 10, minWindow: 60, maxWindow: 60 },
  outbound_global: { minLimit: 60, maxLimit: 60, minWindow: 60, maxWindow: 60 },
  ai_assist: { minLimit: 5, maxLimit: 30, minWindow: 60, maxWindow: 300 },
  ai_article: { minLimit: 2, maxLimit: 20, minWindow: 120, maxWindow: 1800 },
  // 窗口固定：login_* 必须 900s（文案承诺 15 分钟）；otp_verify_ip 必须 600s（对齐 challenge TTL）
  login_ip: { minLimit: 5, maxLimit: 30, minWindow: 900, maxWindow: 900 },
  login_email_ip: { minLimit: 3, maxLimit: 10, minWindow: 900, maxWindow: 900 },
  login_email_any: { minLimit: 10, maxLimit: 60, minWindow: 900, maxWindow: 900 },
  otp_verify_ip: { minLimit: 10, maxLimit: 60, minWindow: 600, maxWindow: 600 },
  // 用户维度互动配额：下限不低于对应 *_ip 维度，上限放宽（单用户正常使用远低于持证滥用的多账号场景）
  post_like_user: { minLimit: 10, maxLimit: 60, minWindow: 60, maxWindow: 300 },
  post_bookmark_user: { minLimit: 10, maxLimit: 60, minWindow: 60, maxWindow: 300 },
  comment_like_user: { minLimit: 20, maxLimit: 120, minWindow: 60, maxWindow: 300 },
  view_ip: { minLimit: 10, maxLimit: 120, minWindow: 60, maxWindow: 300 },
  // 与 view_ip 同量级：60/min 默认值落在 10..120 次 / 60..300 秒区间内。
  captcha_challenge_ip: { minLimit: 10, maxLimit: 120, minWindow: 60, maxWindow: 300 },
  // 一次性标记必须恒为 1 次，窗口恒为 600s（= challenge TTL），不允许后台调松。
  captcha_challenge_use: { minLimit: 1, maxLimit: 1, minWindow: 600, maxWindow: 600 },
  agent_auth_fail_ip: { minLimit: 5, maxLimit: 30, minWindow: 900, maxWindow: 900 },
  agent_api_read: { minLimit: 10, maxLimit: 180, minWindow: 60, maxWindow: 300 },
  agent_api_write: { minLimit: 5, maxLimit: 60, minWindow: 60, maxWindow: 300 },
};

function coded(code, message) {
  var error = new Error(message || code);
  error.code = code;
  return error;
}

function cloneDefaults() {
  var result = {};
  Object.keys(DEFAULTS).forEach(function (key) {
    result[key] = { limit: DEFAULTS[key].limit, windowSeconds: DEFAULTS[key].windowSeconds };
  });
  return result;
}

function readInt(record, field) {
  var value = Number(record.get(field));
  return Number.isSafeInteger(value) ? value : 0;
}

function getRatePolicySet(dao) {
  var records;
  try {
    records = dao.findRecordsByFilter('security_rate_policies', 'id != ""', 'key', 200, 0);
  } catch (_) {
    return { version: 0, policies: cloneDefaults(), degraded: true };
  }
  var policies = {};
  var version = null;
  var valid = records && records.length === Object.keys(DEFAULTS).length;
  for (var i = 0; valid && i < records.length; i++) {
    var key = String(records[i].get('key'));
    var bound = BOUNDS[key];
    var limit = readInt(records[i], 'limit');
    var windowSeconds = readInt(records[i], 'window_seconds');
    var rowVersion = readInt(records[i], 'version');
    if (!bound || policies[key] || rowVersion < 1 ||
        limit < bound.minLimit || limit > bound.maxLimit ||
        windowSeconds < bound.minWindow || windowSeconds > bound.maxWindow ||
        (version !== null && version !== rowVersion)) {
      valid = false;
      break;
    }
    version = rowVersion;
    policies[key] = { limit: limit, windowSeconds: windowSeconds };
  }
  if (!valid) return { version: 0, policies: cloneDefaults(), degraded: true };
  return { version: version || 1, policies: policies, degraded: false };
}

function normalizeInput(input) {
  var source = input;
  if (Array.isArray(source)) {
    source = {};
    for (var i = 0; i < input.length; i++) {
      if (!input[i] || typeof input[i] !== 'object') throw coded('POLICY_OUT_OF_SAFE_RANGE');
      source[String(input[i].key || '')] = input[i];
    }
  }
  if (!source || typeof source !== 'object' || Array.isArray(source)) {
    throw coded('POLICY_OUT_OF_SAFE_RANGE');
  }
  var keys = Object.keys(source);
  var fixedKeys = Object.keys(BOUNDS);
  if (keys.length !== fixedKeys.length) throw coded('POLICY_OUT_OF_SAFE_RANGE');
  var normalized = {};
  for (var j = 0; j < keys.length; j++) {
    var key = keys[j];
    var value = source[key];
    var bound = BOUNDS[key];
    var limit = Number(value && value.limit);
    var windowSeconds = Number(value && (value.windowSeconds !== undefined ? value.windowSeconds : value.window_seconds));
    if (!bound || !Number.isSafeInteger(limit) || !Number.isSafeInteger(windowSeconds) ||
        limit < bound.minLimit || limit > bound.maxLimit ||
        windowSeconds < bound.minWindow || windowSeconds > bound.maxWindow) {
      throw coded('POLICY_OUT_OF_SAFE_RANGE');
    }
    normalized[key] = { limit: limit, windowSeconds: windowSeconds };
  }
  return normalized;
}

function replaceRatePolicySet(txDao, input) {
  if (!input || typeof input !== 'object') throw coded('POLICY_OUT_OF_SAFE_RANGE');
  var current = getRatePolicySet(txDao);
  if (current.degraded || current.version !== Number(input.expectedVersion)) {
    throw coded('POLICY_VERSION_CONFLICT');
  }
  var normalized = normalizeInput(input.policies);
  var nextVersion = current.version + 1;
  var actorId = String(input.actorId || '').trim();
  if (!actorId || actorId.length > 100) throw coded('POLICY_OUT_OF_SAFE_RANGE');
  var now = input.now instanceof Date ? input.now.toISOString() : String(input.now || '');
  if (!now) throw coded('POLICY_OUT_OF_SAFE_RANGE');
  var records = txDao.findRecordsByFilter('security_rate_policies', 'id != ""', 'key', 200, 0);
  for (var i = 0; i < records.length; i++) {
    var key = String(records[i].get('key'));
    records[i].set('limit', normalized[key].limit);
    records[i].set('window_seconds', normalized[key].windowSeconds);
    records[i].set('version', nextVersion);
    records[i].set('updated_by', actorId);
    records[i].set('updated_at', now);
    txDao.saveRecord(records[i]);
  }
  return { version: nextVersion, policies: normalized };
}

module.exports = {
  DEFAULTS: DEFAULTS,
  BOUNDS: BOUNDS,
  getRatePolicySet: getRatePolicySet,
  replaceRatePolicySet: replaceRatePolicySet,
};
