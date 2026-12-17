'use strict';

// 后台 Agent 令牌与全局熔断开关管理模块（全部受 TOTP Step-Up + 已验证邮箱保护）。
//
// 权限边界：
//   - GET  /api/blog-admin/agent/status            admin / super_admin + verified + TOTP
//   - PUT  /api/blog-admin/agent/settings          super_admin + verified + TOTP
//   - POST /api/blog-admin/agent/tokens            admin / super_admin + verified + TOTP
//   - POST /api/blog-admin/agent/tokens/:id/revoke admin(仅本人) / super_admin(任意) + TOTP
//   - POST /api/blog-admin/agent/tokens/revoke-all super_admin + verified + TOTP

var stepUp = require('./admin_step_up.js');
var auth = require('./agent_auth.js');
var requestBody = require('./request_body.js');

var MANAGE_ROLES = ['admin', 'super_admin'];
var MAX_LABEL_LEN = 64;

function readJsonBody(c) {
  var body = requestBody.readRequestBody(c);
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw auth.apiError(400, 'INVALID_REQUEST');
  }
  return body;
}

function requireManageStepUp(c, options) {
  options = options || {};
  var verified = stepUp.requireAdminStepUp(c, {
    requireVerifiedEmail: true,
    requireSuperAdmin: !!options.requireSuperAdmin,
  });
  var role = verified && verified.actor ? String(verified.actor.getString('role') || '').trim() : '';
  if (MANAGE_ROLES.indexOf(role) === -1) {
    throw new ForbiddenError('ADMIN_ROLE_REQUIRED');
  }
  verified.role = role;
  verified.isSuperAdmin = role === 'super_admin';
  return verified;
}

function writeAdminAudit(c, verified, action, targetId, summary) {
  try {
    var dao = $app.dao();
    var col = dao.findCollectionByNameOrId('audit_logs');
    var rec = new Record(col);
    var ua = '';
    try { ua = String(c.request().header.get('User-Agent') || '').trim().slice(0, 500); } catch (_) {}
    rec.set('actor', verified.actorId);
    rec.set('action', action);
    rec.set('target_collection', 'agent_tokens');
    rec.set('target_id', String(targetId || ''));
    rec.set('summary', ('[' + verified.role + '] ' + String(summary || '')).slice(0, 500));
    rec.set('ip', auth.redactIp(verified.clientIp));
    rec.set('user_agent', ua);
    dao.saveRecord(rec);
  } catch (_) {
    console.error('[agent-admin-audit-failed] action=' + String(action || 'unknown'));
  }
}

function computeTokenStatus(record, nowMs) {
  var revokedAt = String(record.getString('revoked_at') || '').trim();
  if (revokedAt) return 'revoked';
  var expiresAt = String(record.getString('expires_at') || '').trim();
  var expiresMs = Date.parse(expiresAt.replace(' ', 'T'));
  if (!isFinite(expiresMs) || expiresMs <= nowMs) return 'expired';
  return 'active';
}

function loadOwnerNameMap(dao, ownerIds) {
  var map = {};
  var seen = {};
  for (var i = 0; i < ownerIds.length; i++) {
    var oid = String(ownerIds[i] || '').trim();
    if (!oid || seen[oid]) continue;
    seen[oid] = true;
    try {
      var u = dao.findRecordById('users', oid);
      map[oid] = String(u.getString('name') || u.getString('email') || oid);
    } catch (_) {
      map[oid] = oid;
    }
  }
  return map;
}

function formatTokenDto(record, ownerNameMap, nowMs) {
  var ownerId = String(record.getString('owner') || '');
  var selector = String(record.getString('selector') || '');
  return {
    id: record.id,
    owner: ownerId,
    owner_name: (ownerNameMap && ownerNameMap[ownerId]) || ownerId,
    label: String(record.getString('label') || ''),
    selector_prefix: selector ? ('hba_v1.' + selector.slice(0, 8) + '...') : '',
    scopes: auth.parseJsonArrayField(record, 'scopes'),
    allowed_ips: auth.parseJsonArrayField(record, 'allowed_ips'),
    status: computeTokenStatus(record, nowMs),
    expires_at: String(record.getString('expires_at') || ''),
    revoked_at: String(record.getString('revoked_at') || '') || null,
    last_used_at: String(record.getString('last_used_at') || '') || null,
    last_used_ip: String(record.getString('last_used_ip') || '') || null,
    created: String(record.getString('created') || ''),
  };
}

function getStatus(c) {
  var verified = requireManageStepUp(c);
  var dao = $app.dao();
  var nowMs = Date.now();
  var enabled = auth.isAgentApiEnabled(dao);

  var records = [];
  try {
    if (verified.isSuperAdmin) {
      records = dao.findRecordsByFilter('agent_tokens', 'id != ""', '-created', 200, 0);
    } else {
      records = dao.findRecordsByFilter('agent_tokens', 'owner = {:owner}', '-created', 100, 0, {
        owner: verified.actorId,
      });
    }
  } catch (_) {
    records = [];
  }

  var ownerIds = [];
  for (var i = 0; i < records.length; i++) {
    ownerIds.push(records[i].getString('owner'));
  }
  var ownerMap = loadOwnerNameMap(dao, ownerIds);

  var tokens = [];
  var activeCount = 0;
  for (var j = 0; j < records.length; j++) {
    var dto = formatTokenDto(records[j], ownerMap, nowMs);
    if (dto.status === 'active') activeCount++;
    tokens.push(dto);
  }

  return c.json(200, {
    enabled: enabled,
    can_toggle_global: verified.isSuperAdmin,
    can_revoke_all: verified.isSuperAdmin,
    max_ttl_days: auth.MAX_TTL_DAYS,
    max_active_tokens: auth.MAX_ACTIVE_TOKENS_PER_OWNER,
    active_count: activeCount,
    allowed_scopes: auth.ALLOWED_SCOPES,
    tokens: tokens,
  });
}

function updateSettings(c) {
  var verified = requireManageStepUp(c, { requireSuperAdmin: true });
  var body = readJsonBody(c);
  if (typeof body.enabled !== 'boolean') {
    throw auth.apiError(400, 'INVALID_ENABLED_FLAG');
  }

  var dao = $app.dao();
  var nextEnabled = body.enabled;

  dao.runInTransaction(function (txDao) {
    var rec = null;
    try {
      rec = txDao.findFirstRecordByFilter('settings', 'key = {:key}', { key: auth.KILL_SWITCH_KEY });
    } catch (_) {
      rec = null;
    }
    if (!rec) {
      var col = txDao.findCollectionByNameOrId('settings');
      rec = new Record(col);
      rec.set('key', auth.KILL_SWITCH_KEY);
      rec.set('description', '是否启用 Gemini Agent 远程受限接口（全局熔断开关，默认关闭）');
    }
    rec.set('value', nextEnabled);
    txDao.saveRecord(rec);
  });

  writeAdminAudit(
    c,
    verified,
    'agent_settings_update',
    auth.KILL_SWITCH_KEY,
    'set agent_api_enabled=' + String(nextEnabled),
  );

  return c.json(200, { enabled: nextEnabled });
}

function createToken(c) {
  var verified = requireManageStepUp(c);
  var body = readJsonBody(c);

  var label = String(body.label == null ? '' : body.label).trim();
  if (!label || label.length > MAX_LABEL_LEN) {
    throw auth.apiError(400, 'INVALID_TOKEN_LABEL');
  }

  var scopes = auth.normalizeScopes(body.scopes);
  if (!scopes) {
    throw auth.apiError(400, 'INVALID_SCOPES');
  }

  var ttlDays = auth.normalizeTtlDays(body.ttl_days);
  if (ttlDays === null) {
    throw auth.apiError(400, 'INVALID_TTL_DAYS');
  }

  var allowedIps = auth.normalizeAllowedIps(body.allowed_ips);
  if (allowedIps === null) {
    throw auth.apiError(400, 'INVALID_ALLOWED_IPS');
  }

  if (!auth.getHashSecret()) {
    throw auth.apiError(503, 'AGENT_API_UNAVAILABLE');
  }

  var dao = $app.dao();
  var nowMs = Date.now();
  var expiresAt = new Date(nowMs + ttlDays * 24 * 60 * 60 * 1000).toISOString();

  // 检查单账号有效 Token 数量上限
  var existing = [];
  try {
    existing = dao.findRecordsByFilter('agent_tokens', 'owner = {:owner}', '', 100, 0, {
      owner: verified.actorId,
    });
  } catch (_) {
    existing = [];
  }
  var activeForOwner = 0;
  for (var i = 0; i < existing.length; i++) {
    if (computeTokenStatus(existing[i], nowMs) === 'active') activeForOwner++;
  }
  if (activeForOwner >= auth.MAX_ACTIVE_TOKENS_PER_OWNER) {
    throw auth.apiError(409, 'MAX_ACTIVE_TOKENS_REACHED');
  }

  var pair = auth.issueTokenPair();
  var createdId = '';
  dao.runInTransaction(function (txDao) {
    var col = txDao.findCollectionByNameOrId('agent_tokens');
    var rec = new Record(col);
    rec.set('owner', verified.actorId);
    rec.set('label', label);
    rec.set('selector', pair.selector);
    rec.set('secret_hmac', pair.secret_hmac);
    rec.set('scopes', scopes);
    rec.set('allowed_ips', allowedIps);
    rec.set('expires_at', expiresAt);
    rec.set('revoked_at', '');
    rec.set('last_used_at', '');
    rec.set('last_used_ip', '');
    txDao.saveRecord(rec);
    createdId = rec.id;
  });

  var fresh = dao.findRecordById('agent_tokens', createdId);
  var ownerMap = loadOwnerNameMap(dao, [verified.actorId]);

  writeAdminAudit(
    c,
    verified,
    'agent_token_create',
    createdId,
    'issue agent token "' + label + '" ttl=' + ttlDays + 'd scopes=' + scopes.join(','),
  );

  // 明文 token 仅此一次返回，不落库也不写日志
  return c.json(201, {
    token: pair.token,
    record: formatTokenDto(fresh, ownerMap, nowMs),
  });
}

function revokeToken(c) {
  var verified = requireManageStepUp(c);
  var dao = $app.dao();
  var id = String(c.pathParam('id') || '').trim();
  if (!id) throw auth.apiError(404, 'TOKEN_NOT_FOUND');

  var existing = null;
  try { existing = dao.findRecordById('agent_tokens', id); } catch (_) { existing = null; }
  if (!existing) throw auth.apiError(404, 'TOKEN_NOT_FOUND');

  if (!verified.isSuperAdmin && String(existing.getString('owner') || '') !== verified.actorId) {
    throw new ForbiddenError('TOKEN_OWNER_MISMATCH');
  }

  var nowIso = new Date().toISOString();
  var alreadyRevoked = !!String(existing.getString('revoked_at') || '').trim();
  if (!alreadyRevoked) {
    dao.runInTransaction(function (txDao) {
      var rec = txDao.findRecordById('agent_tokens', id);
      rec.set('revoked_at', nowIso);
      txDao.saveRecord(rec);
    });
    writeAdminAudit(
      c,
      verified,
      'agent_token_revoke',
      id,
      'revoke agent token "' + String(existing.getString('label') || id) + '"',
    );
  }

  return c.json(200, { revoked: true, id: id, revoked_at: alreadyRevoked ? existing.getString('revoked_at') : nowIso });
}

function revokeAllTokens(c) {
  var verified = requireManageStepUp(c, { requireSuperAdmin: true });
  var body = {};
  try {
    var parsed = requestBody.readRequestBody(c);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) body = parsed;
  } catch (_) {}

  var disableApi = body.disable_api === true;
  var dao = $app.dao();
  var nowIso = new Date().toISOString();
  var revokedCount = 0;

  dao.runInTransaction(function (txDao) {
    var activeRows = [];
    try {
      activeRows = txDao.findRecordsByFilter('agent_tokens', 'revoked_at = ""', '', 500, 0);
    } catch (_) {
      activeRows = [];
    }
    for (var i = 0; i < activeRows.length; i++) {
      activeRows[i].set('revoked_at', nowIso);
      txDao.saveRecord(activeRows[i]);
      revokedCount++;
    }

    if (disableApi) {
      var settingRec = null;
      try {
        settingRec = txDao.findFirstRecordByFilter('settings', 'key = {:key}', { key: auth.KILL_SWITCH_KEY });
      } catch (_) {
        settingRec = null;
      }
      if (settingRec) {
        settingRec.set('value', false);
        txDao.saveRecord(settingRec);
      }
    }
  });

  writeAdminAudit(
    c,
    verified,
    'agent_token_revoke_all',
    'all',
    'revoke all agent tokens count=' + revokedCount + ' disable_api=' + String(disableApi),
  );

  return c.json(200, { revoked_count: revokedCount, disabled_api: disableApi });
}

module.exports = {
  getStatus: getStatus,
  updateSettings: updateSettings,
  createToken: createToken,
  revokeToken: revokeToken,
  revokeAllTokens: revokeAllTokens,
};
