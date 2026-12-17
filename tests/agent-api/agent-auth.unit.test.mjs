import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import test from 'node:test';

const require = createRequire(import.meta.url);
const agentAuth = require('../../pb_hooks/lib/agent_auth.js');

test('parseBearerToken accepts valid hba_v1 bearer token and rejects malformed inputs', () => {
  const selector = 'A'.repeat(24);
  const secret = 'b'.repeat(43);
  const token = `hba_v1.${selector}.${secret}`;

  const parsed = agentAuth.parseBearerToken(`Bearer ${token}`);
  assert.deepEqual(parsed, { selector, secret, token });

  // Case-insensitive Bearer scheme
  assert.deepEqual(agentAuth.parseBearerToken(`bearer   ${token}  `), { selector, secret, token });

  // Reject wrong prefixes, PB JWTs, wrong lengths, missing scheme
  assert.equal(agentAuth.parseBearerToken(''), null);
  assert.equal(agentAuth.parseBearerToken(token), null);
  assert.equal(agentAuth.parseBearerToken('Basic abc'), null);
  assert.equal(agentAuth.parseBearerToken('Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.sig'), null);
  assert.equal(agentAuth.parseBearerToken(`Bearer hba_v1.${'A'.repeat(23)}.${secret}`), null);
  assert.equal(agentAuth.parseBearerToken(`Bearer hba_v1.${selector}.${'b'.repeat(42)}`), null);
  assert.equal(agentAuth.parseBearerToken(`Bearer hba_v2.${selector}.${secret}`), null);
});

test('normalizeScopes enforces allowlist, deduplicates, and rejects empty or unknown scopes', () => {
  assert.deepEqual(
    agentAuth.normalizeScopes(['posts:read', 'posts:write', 'posts:read']),
    ['posts:read', 'posts:write'],
  );
  assert.equal(agentAuth.normalizeScopes([]), null);
  assert.equal(agentAuth.normalizeScopes(null), null);
  assert.equal(agentAuth.normalizeScopes(['posts:delete']), null);
  assert.equal(agentAuth.normalizeScopes(['admin:all']), null);
  assert.equal(agentAuth.normalizeScopes(['posts:read', 'users:write']), null);
});

test('normalizeTtlDays enforces 1..90 integer bounds', () => {
  assert.equal(agentAuth.normalizeTtlDays(1), 1);
  assert.equal(agentAuth.normalizeTtlDays(30), 30);
  assert.equal(agentAuth.normalizeTtlDays(90), 90);
  assert.equal(agentAuth.normalizeTtlDays(0), null);
  assert.equal(agentAuth.normalizeTtlDays(-5), null);
  assert.equal(agentAuth.normalizeTtlDays(91), null);
  assert.equal(agentAuth.normalizeTtlDays(7.5), null);
  assert.equal(agentAuth.normalizeTtlDays('abc'), null);
});

test('normalizeAllowedIps & ipMatchesAllowedList handle IPv4, IPv6, CIDR, and IPv4-mapped IPv6', () => {
  assert.deepEqual(agentAuth.normalizeAllowedIps([]), []);
  assert.deepEqual(agentAuth.normalizeAllowedIps(null), []);
  assert.deepEqual(
    agentAuth.normalizeAllowedIps(['203.0.113.5', '198.51.100.0/24', '2001:db8::/32', '203.0.113.5']),
    ['203.0.113.5', '198.51.100.0/24', '2001:db8::/32'],
  );
  assert.equal(agentAuth.normalizeAllowedIps(['not-an-ip']), null);
  assert.equal(agentAuth.normalizeAllowedIps(['192.168.1.0/33']), null);
  assert.equal(agentAuth.normalizeAllowedIps(['2001:db8::/129']), null);

  // Empty allowlist allows any IP
  assert.equal(agentAuth.ipMatchesAllowedList('1.2.3.4', []), true);

  // Exact IPv4 & CIDR IPv4
  const rules = ['203.0.113.5', '198.51.100.0/24', '2001:db8:abcd::/48'];
  assert.equal(agentAuth.ipMatchesAllowedList('203.0.113.5', rules), true);
  assert.equal(agentAuth.ipMatchesAllowedList('203.0.113.6', rules), false);
  assert.equal(agentAuth.ipMatchesAllowedList('198.51.100.254', rules), true);
  assert.equal(agentAuth.ipMatchesAllowedList('198.51.101.1', rules), false);
  // IPv4-mapped IPv6 matches IPv4 rule
  assert.equal(agentAuth.ipMatchesAllowedList('::ffff:198.51.100.42', rules), true);
  // IPv6 CIDR match
  assert.equal(agentAuth.ipMatchesAllowedList('2001:db8:abcd:1234::9', rules), true);
  assert.equal(agentAuth.ipMatchesAllowedList('2001:db8:abce::1', rules), false);
  // Unknown / malformed client IP fails closed when allowlist is non-empty
  assert.equal(agentAuth.ipMatchesAllowedList('unknown', rules), false);
});

test('isAgentApiEnabled fails closed unless settings value is explicitly true', () => {
  const mockDao = (rawValue, shouldThrow = false) => ({
    findFirstRecordByFilter: () => {
      if (shouldThrow) throw new Error('not found');
      return { getString: () => rawValue };
    },
  });

  assert.equal(agentAuth.isAgentApiEnabled(mockDao('true')), true);
  assert.equal(agentAuth.isAgentApiEnabled(mockDao('"true"')), true);
  assert.equal(agentAuth.isAgentApiEnabled(mockDao('false')), false);
  assert.equal(agentAuth.isAgentApiEnabled(mockDao('')), false);
  assert.equal(agentAuth.isAgentApiEnabled(mockDao('invalid-json')), false);
  assert.equal(agentAuth.isAgentApiEnabled(mockDao('', true)), false);
});
