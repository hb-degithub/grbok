'use strict';

// Gemini Agent 受限接口核心鉴权、IP/CIDR 校验、Scope 判定、全局熔断与审计模块。
//
// 安全基线：
//   - 凭证格式 hba_v1.<selector:24>.<secret:43>，数据库仅存 selector + HS256(secret)
//   - 与 PocketBase 原生 JWT / /api/collections/* / /api/blog-admin/* 物理隔离
//   - 所有异常分支 Fail-Closed（缺少 ADMIN_AUTH_HASH_SECRET、读取开关失败、限流桶异常一律拒绝）

var rateLimit = require('./security_rate_limit.js');
var clientIpModule = require('./client_ip.js');

var TOKEN_PREFIX = 'hba_v1';
var TOKEN_ALPHABET = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789_-';
var TOKEN_PATTERN = /^hba_v1\.([A-Za-z0-9_-]{24})\.([A-Za-z0-9_-]{43})$/;
var SELECTOR_LEN = 24;
var SECRET_LEN = 43;

var ALLOWED_SCOPES = [
  'posts:read',
  'posts:write',
  'comments:read',
  'comments:moderate',
  'comments:reply',
  'tags:write',
];

var MIN_TTL_DAYS = 1;
var MAX_TTL_DAYS = 90;
var MAX_ACTIVE_TOKENS_PER_OWNER = 10;
var MAX_ALLOWED_IPS = 32;
var KILL_SWITCH_KEY = 'agent_api_enabled';
var OWNER_ALLOWED_ROLES = ['admin', 'super_admin'];
var LAST_USED_TOUCH_INTERVAL_MS = 60 * 1000;

function apiError(status, code, extra) {
  var data = {
    code: new ValidationError(code, code),
  };
  if (extra && typeof extra === 'object') {
    var keys = Object.keys(extra);
    for (var i = 0; i < keys.length; i++) {
      data[keys[i]] = new ValidationError(String(keys[i]), String(extra[keys[i]]));
    }
  }
  return new ApiError(status, code, data);
}

function getHashSecret(explicit) {
  var secret = String(explicit != null ? explicit : ($os.getenv('ADMIN_AUTH_HASH_SECRET') || ''));
  return secret.length >= 32 ? secret : '';
}

function hashTokenSecret(rawSecret, secretKey) {
  var key = getHashSecret(secretKey);
  if (!key) throw new Error('ADMIN_AUTH_HASH_SECRET_UNAVAILABLE');
  return $security.hs256('agent-token-secret:' + String(rawSecret || ''), key);
}

function parseBearerToken(authHeader) {
  var raw = String(authHeader || '').trim();
  if (!raw) return null;
  var space = raw.indexOf(' ');
  if (space <= 0) return null;
  var scheme = raw.slice(0, space).trim().toLowerCase();
  if (scheme !== 'bearer') return null;
  var token = raw.slice(space + 1).trim();
  var match = TOKEN_PATTERN.exec(token);
  if (!match) return null;
  return {
    selector: match[1],
    secret: match[2],
    token: token,
  };
}

function issueTokenPair(options) {
  options = options || {};
  var key = getHashSecret(options.hashSecret);
  if (!key) throw new Error('ADMIN_AUTH_HASH_SECRET_UNAVAILABLE');
  var selector = $security.randomStringWithAlphabet(SELECTOR_LEN, TOKEN_ALPHABET);
  var rawSecret = $security.randomStringWithAlphabet(SECRET_LEN, TOKEN_ALPHABET);
  var secretHmac = hashTokenSecret(rawSecret, key);
  return {
    token: TOKEN_PREFIX + '.' + selector + '.' + rawSecret,
    selector: selector,
    secret_hmac: secretHmac,
  };
}

function normalizeScopes(input) {
  if (!Array.isArray(input) || input.length === 0) return null;
  var out = [];
  var seen = {};
  for (var i = 0; i < input.length; i++) {
    var s = String(input[i] || '').trim();
    if (!s || ALLOWED_SCOPES.indexOf(s) === -1) return null;
    if (!seen[s]) {
      seen[s] = true;
      out.push(s);
    }
  }
  return out.length > 0 ? out : null;
}

function normalizeTtlDays(input) {
  var n = Number(input);
  if (!Number.isSafeInteger(n) || n < MIN_TTL_DAYS || n > MAX_TTL_DAYS) return null;
  return n;
}

function parseIpv4ToUint32(ip) {
  var parts = String(ip || '').trim().split('.');
  if (parts.length !== 4) return null;
  var num = 0;
  for (var i = 0; i < 4; i++) {
    if (!/^\d{1,3}$/.test(parts[i])) return null;
    var octet = Number(parts[i]);
    if (octet < 0 || octet > 255) return null;
    num = ((num * 256) + octet) >>> 0;
  }
  return num >>> 0;
}

function expandIpv6ToWords(ip) {
  var s = String(ip || '').trim().toLowerCase();
  if (!s || s.indexOf('%') !== -1 || s.indexOf(':::') !== -1) return null;
  if (s.charAt(0) === '[' && s.charAt(s.length - 1) === ']') s = s.slice(1, -1);
  var halves = s.split('::');
  if (halves.length > 2) return null;

  function parsePart(part) {
    if (!part) return [];
    var segs = part.split(':');
    var words = [];
    for (var i = 0; i < segs.length; i++) {
      var seg = segs[i];
      if (seg.indexOf('.') !== -1) {
        if (i !== segs.length - 1) return null;
        var v4 = parseIpv4ToUint32(seg);
        if (v4 === null) return null;
        words.push((v4 >>> 16) & 0xffff, v4 & 0xffff);
      } else {
        if (!/^[0-9a-f]{1,4}$/.test(seg)) return null;
        words.push(parseInt(seg, 16));
      }
    }
    return words;
  }

  var left = parsePart(halves[0]);
  var right = halves.length === 2 ? parsePart(halves[1]) : [];
  if (left === null || right === null) return null;
  if (halves.length === 1) {
    return left.length === 8 ? left : null;
  }
  var missing = 8 - (left.length + right.length);
  if (missing < 1) return null;
  var full = [];
  for (var a = 0; a < left.length; a++) full.push(left[a]);
  for (var z = 0; z < missing; z++) full.push(0);
  for (var b = 0; b < right.length; b++) full.push(right[b]);
  return full.length === 8 ? full : null;
}

function normalizeIpLiteral(ip) {
  var s = String(ip || '').trim().toLowerCase();
  if (!s) return null;
  if (s.charAt(0) === '[' && s.charAt(s.length - 1) === ']') s = s.slice(1, -1);
  if (s.indexOf('::ffff:') === 0) {
    var mapped = s.slice(7);
    if (parseIpv4ToUint32(mapped) !== null) return { family: 4, v4: parseIpv4ToUint32(mapped) };
  }
  var v4 = parseIpv4ToUint32(s);
  if (v4 !== null) return { family: 4, v4: v4 };
  var v6 = expandIpv6ToWords(s);
  if (v6 !== null) {
    // 识别 IPv4-mapped IPv6 (::ffff:a.b.c.d)
    if (v6[0] === 0 && v6[1] === 0 && v6[2] === 0 && v6[3] === 0 && v6[4] === 0 && v6[5] === 0xffff) {
      return { family: 4, v4: (((v6[6] << 16) | v6[7]) >>> 0) };
    }
    return { family: 6, v6: v6 };
  }
  return null;
}

function parseIpOrCidr(entry) {
  var raw = String(entry || '').trim();
  if (!raw || raw.length > 64) return null;
  var slash = raw.indexOf('/');
  var addrPart = slash === -1 ? raw : raw.slice(0, slash);
  var prefixPart = slash === -1 ? null : raw.slice(slash + 1);
  var parsed = normalizeIpLiteral(addrPart);
  if (!parsed) return null;

  var maxBits = parsed.family === 4 ? 32 : 128;
  var prefix = maxBits;
  if (prefixPart !== null) {
    if (!/^\d{1,3}$/.test(prefixPart)) return null;
    prefix = Number(prefixPart);
    if (prefix < 0 || prefix > maxBits) return null;
  }
  return {
    family: parsed.family,
    v4: parsed.v4,
    v6: parsed.v6,
    prefix: prefix,
    raw: raw,
  };
}

function normalizeAllowedIps(input) {
  if (input == null || input === '') return [];
  if (!Array.isArray(input)) return null;
  if (input.length > MAX_ALLOWED_IPS) return null;
  var out = [];
  var seen = {};
  for (var i = 0; i < input.length; i++) {
    var item = String(input[i] || '').trim();
    if (!item) continue;
    var parsed = parseIpOrCidr(item);
    if (!parsed) return null;
    if (!seen[parsed.raw]) {
      seen[parsed.raw] = true;
      out.push(parsed.raw);
    }
  }
  return out;
}

function ipMatchesEntry(clientParsed, entry) {
  var rule = parseIpOrCidr(entry);
  if (!rule || !clientParsed || rule.family !== clientParsed.family) return false;
  if (rule.family === 4) {
    if (rule.prefix === 0) return true;
    var mask = rule.prefix === 32 ? 0xffffffff : ((0xffffffff << (32 - rule.prefix)) >>> 0);
    return ((clientParsed.v4 & mask) >>> 0) === ((rule.v4 & mask) >>> 0);
  }
  var bitsRemaining = rule.prefix;
  for (var i = 0; i < 8; i++) {
    if (bitsRemaining <= 0) return true;
    if (bitsRemaining >= 16) {
      if (clientParsed.v6[i] !== rule.v6[i]) return false;
      bitsRemaining -= 16;
    } else {
      var wMask = (0xffff << (16 - bitsRemaining)) & 0xffff;
      if ((clientParsed.v6[i] & wMask) !== (rule.v6[i] & wMask)) return false;
      bitsRemaining = 0;
    }
  }
  return true;
}

function ipMatchesAllowedList(clientIp, allowedIps) {
  if (!Array.isArray(allowedIps) || allowedIps.length === 0) return true;
  var parsed = normalizeIpLiteral(clientIp);
  if (!parsed) return false;
  for (var i = 0; i < allowedIps.length; i++) {
    if (ipMatchesEntry(parsed, allowedIps[i])) return true;
  }
  return false;
}

function parseJsonArrayField(record, fieldName) {
  if (!record) return [];
  var raw = '';
  try {
    if (typeof record.getString === 'function') {
      raw = String(record.getString(fieldName) || '').trim();
    } else if (typeof record.get === 'function') {
      var val = record.get(fieldName);
      if (Array.isArray(val)) return val;
      raw = String(val || '').trim();
    }
  } catch (_) {
    return [];
  }
  if (!raw) return [];
  try {
    var parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch (_) {
    return [];
  }
}

function isAgentApiEnabled(dao) {
  try {
    var target = dao || $app.dao();
    var rec = target.findFirstRecordByFilter('settings', 'key = {:key}', { key: KILL_SWITCH_KEY });
    if (!rec) return false;
    var raw = typeof rec.getString === 'function' ? rec.getString('value') : String(rec.get('value'));
    var parsed = JSON.parse(String(raw || 'false'));
    return parsed === true || parsed === 'true';
  } catch (_) {
    return false;
  }
}

function redactIp(ip, hashSecretOverride) {
  var value = String(ip || '').trim();
  if (!value) return 'unknown';
  var parts = value.split('.');
  if (parts.length === 4) return parts[0] + '.' + parts[1] + '.*.*';
  var secret = getHashSecret(hashSecretOverride);
  if (!secret) return 'unknown';
  try {
    return 'hmac:' + $security.hs256('admin-audit-ip:' + value, secret).slice(0, 16);
  } catch (_) {
    return 'unknown';
  }
}

function readHeader(c, name) {
  try {
    return String(c.request().header.get(name) || '').trim();
  } catch (_) {
    return '';
  }
}

function resolveClientIp(c) {
  try {
    var ip = clientIpModule.clientIp(c);
    return ip ? rateLimit.normalizeIp(ip) : 'unknown';
  } catch (_) {
    return 'unknown';
  }
}

function consumeRateBucket(policyKey, subject) {
  var decision = null;
  try {
    $app.dao().runInTransaction(function (txDao) {
      decision = rateLimit.consume(txDao, {
        nowMs: Date.now(),
        entries: [{ policyKey: policyKey, subject: String(subject || 'unknown') }],
      });
    });
  } catch (_) {
    throw apiError(503, 'AGENT_RATE_LIMIT_UNAVAILABLE');
  }
  if (!decision || typeof decision.allowed !== 'boolean') {
    throw apiError(503, 'AGENT_RATE_LIMIT_UNAVAILABLE');
  }
  return decision;
}

function recordAuthFailure(ip) {
  var decision;
  try {
    decision = consumeRateBucket('agent_auth_fail_ip', ip);
  } catch (err) {
    // 限流表异常仍返回 401，不暴露内部存储错误给匿名探测者
    throw apiError(401, 'AUTH_REQUIRED');
  }
  if (!decision.allowed) {
    throw apiError(429, 'AGENT_RATE_LIMITED', { retryAfter: decision.retryAfterSeconds || 60 });
  }
  throw apiError(401, 'AUTH_REQUIRED');
}

function touchLastUsed(dao, tokenRecord, ip, nowMs) {
  try {
    var prevIso = String(tokenRecord.getString('last_used_at') || '').trim();
    var prevMs = prevIso ? Date.parse(prevIso) : 0;
    if (isFinite(prevMs) && nowMs - prevMs < LAST_USED_TOUCH_INTERVAL_MS) return;
    tokenRecord.set('last_used_at', new Date(nowMs).toISOString());
    tokenRecord.set('last_used_ip', redactIp(ip));
    dao.saveRecord(tokenRecord);
  } catch (_) {
    // 非关键留痕失败不阻断业务请求
  }
}

function authenticateAgent(c, options) {
  options = options || {};
  var ip = resolveClientIp(c);
  var ua = readHeader(c, 'User-Agent').slice(0, 500);
  var authHeader = readHeader(c, 'Authorization');
  var parsed = parseBearerToken(authHeader);

  if (!parsed) {
    // 若携带了 Authorization 但格式非法，同样计入暴力探测失败桶
    if (authHeader) {
      recordAuthFailure(ip);
    }
    throw apiError(401, 'AUTH_REQUIRED');
  }

  var hashSecret = getHashSecret();
  if (!hashSecret) {
    throw apiError(503, 'AGENT_API_UNAVAILABLE');
  }

  var dao = $app.dao();
  var tokenRecord = null;
  try {
    tokenRecord = dao.findFirstRecordByFilter(
      'agent_tokens',
      'selector = {:selector}',
      { selector: parsed.selector },
    );
  } catch (_) {
    tokenRecord = null;
  }

  var nowMs = Date.now();
  var expectedHmac = hashTokenSecret(parsed.secret, hashSecret);
  var validSecret = !!(tokenRecord && $security.equal(tokenRecord.getString('secret_hmac'), expectedHmac));
  var revokedAt = tokenRecord ? String(tokenRecord.getString('revoked_at') || '').trim() : '';
  var expiresAtStr = tokenRecord ? String(tokenRecord.getString('expires_at') || '').trim() : '';
  var expiresMs = Date.parse(expiresAtStr.replace(' ', 'T'));
  var notExpired = isFinite(expiresMs) && expiresMs > nowMs;

  if (!tokenRecord || !validSecret || revokedAt || !notExpired) {
    recordAuthFailure(ip);
  }

  // 全局熔断开关（在令牌合法后判定，避免匿名枚举总开关状态）
  if (!isAgentApiEnabled(dao)) {
    throw apiError(503, 'AGENT_API_DISABLED');
  }

  // 归属账号联动校验：必须存在、为 admin/super_admin 且邮箱已验证
  var ownerId = String(tokenRecord.getString('owner') || '').trim();
  var owner = null;
  try {
    if (ownerId) owner = dao.findRecordById('users', ownerId);
  } catch (_) {
    owner = null;
  }
  var ownerRole = owner ? String(owner.getString('role') || '').trim() : '';
  var ownerVerified = !!(owner && typeof owner.verified === 'function' && owner.verified());
  if (!owner || OWNER_ALLOWED_ROLES.indexOf(ownerRole) === -1 || !ownerVerified) {
    throw apiError(401, 'AUTH_REQUIRED');
  }

  // 可选来源 IP / CIDR 白名单
  var allowedIps = parseJsonArrayField(tokenRecord, 'allowed_ips');
  if (!ipMatchesAllowedList(ip, allowedIps)) {
    throw apiError(403, 'AGENT_IP_DENIED');
  }

  // Scope 校验
  var scopes = parseJsonArrayField(tokenRecord, 'scopes');
  if (options.requiredScope && scopes.indexOf(options.requiredScope) === -1) {
    throw apiError(403, 'AGENT_SCOPE_DENIED', { requiredScope: options.requiredScope });
  }

  // Token 级读写限流
  var policyKey = options.kind === 'write' ? 'agent_api_write' : 'agent_api_read';
  var rateDecision = consumeRateBucket(policyKey, tokenRecord.id);
  if (!rateDecision.allowed) {
    try {
      c.response().header().set('Retry-After', String(rateDecision.retryAfterSeconds || 60));
    } catch (_) {}
    throw apiError(429, 'AGENT_RATE_LIMITED', { retryAfter: rateDecision.retryAfterSeconds || 60 });
  }

  touchLastUsed(dao, tokenRecord, ip, nowMs);

  return {
    token: tokenRecord,
    tokenId: tokenRecord.id,
    tokenLabel: String(tokenRecord.getString('label') || ''),
    scopes: scopes,
    expiresAt: expiresAtStr,
    owner: owner,
    ownerId: owner.id,
    ownerName: String(owner.getString('name') || owner.getString('email') || 'Author').trim(),
    ownerEmail: String(owner.getString('email') || '').trim(),
    clientIp: ip,
    userAgent: ua,
  };
}

function writeAgentAudit(authCtx, fields) {
  try {
    var dao = $app.dao();
    var auditCol = dao.findCollectionByNameOrId('audit_logs');
    var rec = new Record(auditCol);
    var label = String((authCtx && authCtx.tokenLabel) || 'agent').slice(0, 64);
    var detail = String((fields && fields.summary) || '').trim();
    rec.set('actor', String((authCtx && authCtx.ownerId) || ''));
    rec.set('action', String((fields && fields.action) || 'agent_action').slice(0, 80));
    rec.set('target_collection', String((fields && fields.targetCollection) || '').slice(0, 64));
    rec.set('target_id', String((fields && fields.targetId) || '').slice(0, 64));
    rec.set('summary', ('[agent:' + label + '] ' + detail).slice(0, 500));
    rec.set('ip', redactIp(authCtx && authCtx.clientIp));
    rec.set('user_agent', String((authCtx && authCtx.userAgent) || '').slice(0, 500));
    dao.saveRecord(rec);
  } catch (_) {
    console.error('[agent-audit-failed] action=' + String((fields && fields.action) || 'unknown'));
  }
}

module.exports = {
  TOKEN_PREFIX: TOKEN_PREFIX,
  TOKEN_PATTERN: TOKEN_PATTERN,
  ALLOWED_SCOPES: ALLOWED_SCOPES,
  MIN_TTL_DAYS: MIN_TTL_DAYS,
  MAX_TTL_DAYS: MAX_TTL_DAYS,
  MAX_ACTIVE_TOKENS_PER_OWNER: MAX_ACTIVE_TOKENS_PER_OWNER,
  KILL_SWITCH_KEY: KILL_SWITCH_KEY,
  apiError: apiError,
  getHashSecret: getHashSecret,
  hashTokenSecret: hashTokenSecret,
  parseBearerToken: parseBearerToken,
  issueTokenPair: issueTokenPair,
  normalizeScopes: normalizeScopes,
  normalizeTtlDays: normalizeTtlDays,
  normalizeAllowedIps: normalizeAllowedIps,
  parseIpOrCidr: parseIpOrCidr,
  ipMatchesAllowedList: ipMatchesAllowedList,
  parseJsonArrayField: parseJsonArrayField,
  isAgentApiEnabled: isAgentApiEnabled,
  redactIp: redactIp,
  authenticateAgent: authenticateAgent,
  writeAgentAudit: writeAgentAudit,
};
