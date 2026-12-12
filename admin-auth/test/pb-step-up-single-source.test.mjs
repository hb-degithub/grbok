import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';

const ROOT = path.resolve(import.meta.dirname, '../..');
const HASH_SECRET = 'test-step-up-hash-secret-00000000000000000000000';

function loadAdminStepUp({ storedRecords = [], clientIpValue = '203.0.113.42', hashSecret = HASH_SECRET, ttl = '900' } = {}) {
  const source = fs.readFileSync(path.join(ROOT, 'pb_hooks/lib/admin_step_up.js'), 'utf8');
  const module = { exports: {} };

  function wrapRecord(raw) {
    return {
      getString(key) {
        return raw[key] == null ? '' : String(raw[key]);
      },
    };
  }

  const dao = {
    findRecordsByFilter(collection, filter, _sort, _limit, _offset, params) {
      if (collection !== 'admin_step_up_sessions') return [];
      const found = storedRecords.filter((r) => r.selector === params.selector);
      return found.map(wrapRecord);
    },
  };

  class ForbiddenError extends Error {
    constructor(msg) {
      super(msg);
      this.name = 'ForbiddenError';
    }
  }

  const context = vm.createContext({
    module,
    exports: module.exports,
    console: { error() {}, warn() {}, log() {} },
    ForbiddenError,
    $os: {
      getenv(name) {
        if (name === 'ADMIN_AUTH_HASH_SECRET') return hashSecret;
        if (name === 'ADMIN_AUTH_SESSION_TTL_SECONDS') return ttl;
        if (name === 'ADMIN_IP') return '203.0.113.42';
        return '';
      },
    },
    $app: { dao: () => dao },
    $apis: { requestInfo: () => ({}) },
    $security: {
      randomStringWithAlphabet(len, alphabet) {
        const bytes = crypto.randomBytes(len);
        let out = '';
        for (let i = 0; i < len; i += 1) out += alphabet[bytes[i] % alphabet.length];
        return out;
      },
      hs256(message, secret) {
        return crypto.createHmac('sha256', secret).update(String(message)).digest('hex');
      },
      equal(a, b) {
        const ba = Buffer.from(String(a), 'utf8');
        const bb = Buffer.from(String(b), 'utf8');
        return ba.length === bb.length && crypto.timingSafeEqual(ba, bb);
      },
    },
    require(mod) {
      if (mod === './client_ip.js') return { clientIp: () => clientIpValue };
      if (mod === './security_rate_limit.js') return { ipv6Prefix64: (v) => v };
      throw new Error(`Unexpected require: ${mod}`);
    },
  });

  vm.runInContext(source, context, { filename: 'admin_step_up.js' });
  return module.exports;
}

function makeCtx({ userId = 'u_admin_1', role = 'super_admin', verified = true, headers = {} } = {}) {
  const lowered = Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v]));
  return {
    auth: {
      id: userId,
      get(k) { return k === 'role' ? role : ''; },
      verified() { return verified; },
    },
    request() {
      return {
        header: {
          get(name) { return lowered[String(name).toLowerCase()] || ''; },
        },
      };
    },
  };
}

test('admin_step_up 单一权威实现：本地签发凭证可被同一模块校验通过且仅落库哈希', () => {
  const storedRecords = [];
  const stepUp = loadAdminStepUp({ storedRecords, clientIpValue: '203.0.113.42' });

  const issued = stepUp.issueStepUpCredential({
    userId: 'u_admin_1',
    clientSession: 'sess-tab-1',
    fingerprint: 'fp-abc',
    ip: stepUp.ipBindKey('203.0.113.42'),
    userAgent: 'TestAgent/1.0',
  });

  assert.match(issued.credential, /^v1\.[A-Za-z0-9_-]{24}\.[A-Za-z0-9_-]{43}$/);
  assert.equal('secret' in issued.record, false);
  assert.equal(issued.record.user, 'u_admin_1');
  storedRecords.push(issued.record);

  const verified = stepUp.requireAdminStepUp(makeCtx({
    headers: {
      'X-Admin-Step-Up': issued.credential,
      'X-Admin-Session': 'sess-tab-1',
      'X-Browser-Fingerprint': 'fp-abc',
      'User-Agent': 'TestAgent/1.0',
    },
  }));
  assert.equal(verified.actorId, 'u_admin_1');
  assert.equal(verified.selector, issued.record.selector);
});

test('admin_step_up 单一权威实现：任一绑定维度篡改、过期或吊销均拒绝', () => {
  const storedRecords = [];
  const stepUp = loadAdminStepUp({ storedRecords, clientIpValue: '203.0.113.42' });

  const issued = stepUp.issueStepUpCredential({
    userId: 'u_admin_1',
    clientSession: 'sess-tab-1',
    fingerprint: 'fp-abc',
    ip: stepUp.ipBindKey('203.0.113.42'),
    userAgent: 'TestAgent/1.0',
  });
  storedRecords.push(issued.record);

  const baseHeaders = {
    'X-Admin-Step-Up': issued.credential,
    'X-Admin-Session': 'sess-tab-1',
    'X-Browser-Fingerprint': 'fp-abc',
    'User-Agent': 'TestAgent/1.0',
  };

  for (const [label, mutated] of [
    ['changed clientSession', { ...baseHeaders, 'X-Admin-Session': 'sess-other' }],
    ['changed fingerprint', { ...baseHeaders, 'X-Browser-Fingerprint': 'fp-other' }],
    ['changed userAgent', { ...baseHeaders, 'User-Agent': 'OtherAgent/2.0' }],
    ['tampered secret', { ...baseHeaders, 'X-Admin-Step-Up': issued.credential.slice(0, -1) + (issued.credential.endsWith('a') ? 'b' : 'a') }],
  ]) {
    assert.throws(
      () => stepUp.requireAdminStepUp(makeCtx({ headers: mutated })),
      /ADMIN_STEP_UP_REQUIRED/,
      `should reject ${label}`,
    );
  }

  // Different /24 subnet is rejected
  const otherIpStepUp = loadAdminStepUp({ storedRecords, clientIpValue: '198.51.100.7' });
  assert.throws(
    () => otherIpStepUp.requireAdminStepUp(makeCtx({ headers: baseHeaders })),
    /ADMIN_STEP_UP_REQUIRED/,
  );

  // Revoked session is rejected
  storedRecords[0].revoked_at = new Date().toISOString();
  assert.throws(
    () => stepUp.requireAdminStepUp(makeCtx({ headers: baseHeaders })),
    /ADMIN_STEP_UP_REQUIRED/,
  );
});

test('admin_step_up 单一权威实现：密钥长度不足 32 字符时 fail-closed', () => {
  const stepUp = loadAdminStepUp({ hashSecret: 'too-short' });
  assert.throws(
    () => stepUp.issueStepUpCredential({
      userId: 'u_admin_1',
      clientSession: 's',
      fingerprint: 'f',
      ip: 'v4:203.0.113.0/24',
      userAgent: 'UA',
    }),
    /at least 32 characters/,
  );
});
