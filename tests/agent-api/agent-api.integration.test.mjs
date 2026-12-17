// Real PocketBase 0.22.48 isolated integration & security test suite for Gemini Agent API.
// Tests end-to-end lifecycle + security invariants (zero mocks).

import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  REPO_ROOT,
  buildBasePbEnv,
  copyRepoHooksAndMigrations,
  errorCodeOf,
  getFreePort,
  httpRequest,
  readTail,
  resolvePbBinary,
  startPbInstance,
  stopChild,
} from '../_shared/pb-harness.mjs';

function decodeBase32(input) {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  const clean = String(input || '').toUpperCase().replace(/=+$/g, '').replace(/\s+/g, '');
  let bits = 0;
  let value = 0;
  const out = [];
  for (let i = 0; i < clean.length; i++) {
    const idx = alphabet.indexOf(clean[i]);
    if (idx === -1) throw new Error(`Invalid base32 char: ${clean[i]}`);
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return Buffer.from(out);
}

function generateTotp(base32Secret, nowMs = Date.now()) {
  const key = decodeBase32(base32Secret);
  const counter = Math.floor(nowMs / 1000 / 30);
  const buf = Buffer.alloc(8);
  buf.writeUInt32BE(Math.floor(counter / 0x100000000), 0);
  buf.writeUInt32BE(counter >>> 0, 4);
  const digest = crypto.createHmac('sha256', key).update(buf).digest();
  const offset = digest[digest.length - 1] & 0x0f;
  const code = (
    ((digest[offset] & 0x7f) << 24)
    | ((digest[offset + 1] & 0xff) << 16)
    | ((digest[offset + 2] & 0xff) << 8)
    | (digest[offset + 3] & 0xff)
  ) % 1000000;
  return String(code).padStart(6, '0');
}

async function createVerifiedUser(base, { email, password, name, role }) {
  const created = await httpRequest(base, 'POST', '/api/test/post-authoring/seed-user', {
    body: { email, password, name, role },
  });
  assert.equal(created.status, 200, `seed user failed: ${created.text}`);
  const auth = await httpRequest(base, 'POST', '/api/collections/users/auth-with-password', {
    body: { identity: email, password },
  });
  assert.equal(auth.status, 200, `login user failed: ${auth.text}`);
  return { record: created.json, token: auth.json.token };
}

async function setupStepUpHeaders(base, userToken) {
  const clientSession = 'sess-' + crypto.randomBytes(16).toString('hex');
  const fingerprint = 'fp-' + crypto.randomBytes(16).toString('hex');
  const baseHeaders = {
    'X-Admin-Session': clientSession,
    'X-Browser-Fingerprint': fingerprint,
    'User-Agent': 'AgentApiTest/1.0',
  };

  const setup = await httpRequest(base, 'POST', '/api/blog-admin/totp/setup', {
    token: userToken,
    headers: baseHeaders,
  });
  assert.equal(setup.status, 200, `totp setup failed: ${setup.text}`);

  const code = generateTotp(setup.json.base32);
  const confirm = await httpRequest(base, 'POST', '/api/blog-admin/totp/confirm', {
    token: userToken,
    headers: baseHeaders,
    body: { code },
  });
  assert.equal(confirm.status, 200, `totp confirm failed: ${confirm.text}`);
  assert.ok(confirm.json.credential, 'expected step-up credential');

  return {
    ...baseHeaders,
    'X-Admin-Step-Up': confirm.json.credential,
  };
}

test('Gemini Agent API full lifecycle & security invariants on real PocketBase 0.22.48', async () => {
  const bin = await resolvePbBinary();
  const root = await mkdtemp(path.join(os.tmpdir(), 'pb-agent-api-'));
  const port = await getFreePort();
  const base = `http://127.0.0.1:${port}`;
  const logFile = path.join(root, 'pb.log');
  let child = null;

  try {
    // Stage 1: bootstrap system tables (_collections, _admins) with empty hooks/migrations
    const emptyHooks = path.join(root, '_bootstrap_empty', 'pb_hooks');
    const emptyMigrations = path.join(root, '_bootstrap_empty', 'pb_migrations');
    await mkdir(emptyHooks, { recursive: true });
    await mkdir(emptyMigrations, { recursive: true });
    const bootPort = await getFreePort();
    const bootChild = await startPbInstance({
      bin,
      root,
      port: bootPort,
      hooksDir: emptyHooks,
      migrationsDir: emptyMigrations,
      logFile,
      label: 'bootstrap',
      env: buildBasePbEnv(bootPort),
    });
    await stopChild(bootChild);

    // Stage 2: start real PocketBase with repo pb_migrations & pb_hooks + test user seed fixture
    const { hooksDir, migrationsDir } = await copyRepoHooksAndMigrations(root, [
      {
        source: path.join(REPO_ROOT, 'tests', 'post-authoring', 'fixtures', 'account_seed.pb.js'),
        target: 'test_account_seed.pb.js',
      },
    ]);
    const env = buildBasePbEnv(port);
    child = await startPbInstance({ bin, root, port, hooksDir, migrationsDir, logFile, label: 'agent-api', env });

    // 1. Bootstrap PB super admin & verified blog super_admin + author
    const pbAdminCreate = await httpRequest(base, 'POST', '/api/admins', {
      body: { email: 'pbadmin@example.com', password: 'PbAdminPassword123!', passwordConfirm: 'PbAdminPassword123!' },
    });
    assert.equal(pbAdminCreate.status, 200, `create pb admin failed: ${pbAdminCreate.text}`);

    const pbAdminAuth = await httpRequest(base, 'POST', '/api/admins/auth-with-password', {
      body: { identity: 'pbadmin@example.com', password: 'PbAdminPassword123!' },
    });
    assert.equal(pbAdminAuth.status, 200, `auth pb admin failed: ${pbAdminAuth.text}`);
    const pbAdminToken = pbAdminAuth.json.token;

    const owner = await createVerifiedUser(base, {
      email: 'owner@example.com',
      password: 'OwnerPassword123!',
      name: '胡巴博主',
      role: 'super_admin',
    });
    const authorOnly = await createVerifiedUser(base, {
      email: 'author@example.com',
      password: 'AuthorPassword123!',
      name: '普通作者',
      role: 'author',
    });
    const stepUpHeaders = await setupStepUpHeaders(base, owner.token);

    // 2. Security check: agent_tokens collection is completely closed on PB native API
    const directReadTokens = await httpRequest(base, 'GET', '/api/collections/agent_tokens/records', {
      token: owner.token,
    });
    assert.equal(directReadTokens.status, 403, `direct collection read must be 403, got ${directReadTokens.status}`);

    // 3. Security check: author role cannot access /api/blog-admin/agent/status
    const authorStatus = await httpRequest(base, 'GET', '/api/blog-admin/agent/status', {
      token: authorOnly.token,
    });
    assert.equal(authorStatus.status, 403, `author must be rejected on agent admin API, got ${authorStatus.status}`);

    // 4. Security check: unauthenticated requests to known & unknown /api/agent/* return uniform 401
    const unauthKnown = await httpRequest(base, 'GET', '/api/agent/v1/me');
    const unauthUnknown = await httpRequest(base, 'GET', '/api/agent/v1/does-not-exist');
    const unauthDelete = await httpRequest(base, 'DELETE', '/api/agent/v1/posts/abc');
    assert.equal(unauthKnown.status, 401);
    assert.equal(unauthUnknown.status, 401);
    assert.equal(unauthDelete.status, 401);
    assert.equal(errorCodeOf(unauthKnown.json), 'AUTH_REQUIRED');
    assert.equal(errorCodeOf(unauthUnknown.json), 'AUTH_REQUIRED');

    // 5. Admin status starts fail-closed (enabled === false)
    const initialStatus = await httpRequest(base, 'GET', '/api/blog-admin/agent/status', {
      token: owner.token,
      headers: stepUpHeaders,
    });
    assert.equal(initialStatus.status, 200, `admin status failed: ${initialStatus.text}`);
    assert.equal(initialStatus.json.enabled, false);
    assert.equal(initialStatus.json.can_toggle_global, true);
    assert.deepEqual(initialStatus.json.tokens, []);

    // 6. Issue full-scope agent token & read-only agent token via TOTP step-up
    const issueFull = await httpRequest(base, 'POST', '/api/blog-admin/agent/tokens', {
      token: owner.token,
      headers: stepUpHeaders,
      body: {
        label: 'Gemini Full Helper',
        ttl_days: 30,
        scopes: ['posts:read', 'posts:write', 'comments:read', 'comments:moderate', 'comments:reply', 'tags:write'],
      },
    });
    assert.equal(issueFull.status, 201, `issue full token failed: ${issueFull.text}`);
    assert.match(issueFull.json.token, /^hba_v1\.[A-Za-z0-9_-]{24}\.[A-Za-z0-9_-]{43}$/);
    assert.equal(issueFull.json.record.secret_hmac, undefined);
    const fullToken = issueFull.json.token;
    const fullTokenId = issueFull.json.record.id;

    const issueReadOnly = await httpRequest(base, 'POST', '/api/blog-admin/agent/tokens', {
      token: owner.token,
      headers: stepUpHeaders,
      body: {
        label: 'Gemini ReadOnly',
        ttl_days: 7,
        scopes: ['posts:read'],
      },
    });
    assert.equal(issueReadOnly.status, 201, `issue readonly token failed: ${issueReadOnly.text}`);
    const readOnlyToken = issueReadOnly.json.token;

    // 7. Fail-closed kill switch: valid token gets 503 AGENT_API_DISABLED while disabled
    const meWhileDisabled = await httpRequest(base, 'GET', '/api/agent/v1/me', {
      token: `Bearer ${fullToken}`,
    });
    assert.equal(meWhileDisabled.status, 503);
    assert.equal(errorCodeOf(meWhileDisabled.json), 'AGENT_API_DISABLED');

    // 8. Enable global switch
    const enableRes = await httpRequest(base, 'PUT', '/api/blog-admin/agent/settings', {
      token: owner.token,
      headers: stepUpHeaders,
      body: { enabled: true },
    });
    assert.equal(enableRes.status, 200, `enable failed: ${enableRes.text}`);
    assert.equal(enableRes.json.enabled, true);

    // 9. GET /api/agent/v1/me works and reports capabilities
    const me = await httpRequest(base, 'GET', '/api/agent/v1/me', {
      token: `Bearer ${fullToken}`,
    });
    assert.equal(me.status, 200, `me failed: ${me.text}`);
    assert.equal(me.json.author.id, owner.record.id);
    assert.equal(me.json.author.name, '胡巴博主');
    assert.equal(me.json.capabilities.can_delete, false);
    assert.equal(me.json.capabilities.triggers_outbound_mail, false);

    // 10. Security isolation: Agent token CANNOT call PB native API or /api/blog-admin/*
    const nativeAttempt = await httpRequest(base, 'POST', '/api/collections/posts/records', {
      token: `Bearer ${fullToken}`,
      body: { title: 'hijack', slug: 'hijack', content: 'x', status: 'draft', author: owner.record.id },
    });
    assert.ok(nativeAttempt.status === 401 || nativeAttempt.status === 403 || nativeAttempt.status === 400,
      `agent token must NOT create via native PB API, got ${nativeAttempt.status}: ${nativeAttempt.text}`);

    const adminAttempt = await httpRequest(base, 'GET', '/api/blog-admin/agent/status', {
      token: `Bearer ${fullToken}`,
    });
    assert.equal(adminAttempt.status, 401, `agent token must be rejected on /api/blog-admin/*, got ${adminAttempt.status}`);

    // 11. Tags: create, list, update, duplicate conflict, no DELETE
    const createTag = await httpRequest(base, 'POST', '/api/agent/v1/tags', {
      token: `Bearer ${fullToken}`,
      body: { name: 'Gemini测试', slug: 'gemini-test', description: 'AI 标签测试' },
    });
    assert.equal(createTag.status, 201, `create tag failed: ${createTag.text}`);
    const tagId = createTag.json.id;

    const dupTag = await httpRequest(base, 'POST', '/api/agent/v1/tags', {
      token: `Bearer ${fullToken}`,
      body: { name: '另一个名', slug: 'gemini-test' },
    });
    assert.equal(dupTag.status, 409);

    const patchTag = await httpRequest(base, 'PATCH', `/api/agent/v1/tags/${tagId}`, {
      token: `Bearer ${fullToken}`,
      body: { description: '更新后的标签简介' },
    });
    assert.equal(patchTag.status, 200, `patch tag failed: ${patchTag.text}`);
    assert.equal(patchTag.json.description, '更新后的标签简介');

    const deleteTagAttempt = await httpRequest(base, 'DELETE', `/api/agent/v1/tags/${tagId}`, {
      token: `Bearer ${fullToken}`,
    });
    assert.equal(deleteTagAttempt.status, 404, 'DELETE tag must not exist');

    // 12. Posts: create (author/views/likes spoof attempt ignored), get, patch (creates post_versions snapshot), status transition, no DELETE
    const createPost = await httpRequest(base, 'POST', '/api/agent/v1/posts', {
      token: `Bearer ${fullToken}`,
      body: {
        title: 'Agent 首篇测试文章',
        slug: 'agent-first-post',
        content: '# Hello Gemini\n初始正文内容',
        excerpt: '初始摘要',
        status: 'draft',
        author: authorOnly.record.id, // spoof attempt
        views: 9999,                  // spoof attempt
        likes: 8888,                  // spoof attempt
        tag_slugs: ['gemini-test'],
      },
    });
    assert.equal(createPost.status, 201, `create post failed: ${createPost.text}`);
    const postId = createPost.json.id;
    assert.equal(createPost.json.author, owner.record.id, 'author must be locked to token owner');
    assert.equal(createPost.json.views, 0, 'views must be forced to 0');
    assert.equal(createPost.json.likes, 0, 'likes must be forced to 0');
    assert.equal(createPost.json.tags.length, 1);
    assert.equal(createPost.json.tags[0].slug, 'gemini-test');

    // Scope enforcement: read-only token cannot write posts or read comments
    const roWritePost = await httpRequest(base, 'POST', '/api/agent/v1/posts', {
      token: `Bearer ${readOnlyToken}`,
      body: { title: 'denied', content: 'denied' },
    });
    assert.equal(roWritePost.status, 403);
    assert.equal(errorCodeOf(roWritePost.json), 'AGENT_SCOPE_DENIED');

    const roReadComments = await httpRequest(base, 'GET', '/api/agent/v1/comments', {
      token: `Bearer ${readOnlyToken}`,
    });
    assert.equal(roReadComments.status, 403);

    // Patch post content -> should create a post_versions snapshot with previous content
    const patchPost = await httpRequest(base, 'PATCH', `/api/agent/v1/posts/${postId}`, {
      token: `Bearer ${fullToken}`,
      body: {
        title: 'Agent 首篇测试文章（修订版）',
        content: '# Hello Gemini\n更新后的正文内容',
      },
    });
    assert.equal(patchPost.status, 200, `patch post failed: ${patchPost.text}`);
    assert.equal(patchPost.json.title, 'Agent 首篇测试文章（修订版）');

    const versions = await httpRequest(base, 'GET', `/api/collections/post_versions/records?filter=post_id='${postId}'`, {
      token: pbAdminToken,
    });
    assert.equal(versions.status, 200);
    assert.equal(versions.json.items.length, 1, 'PATCH content must automatically snapshot previous version');
    assert.equal(versions.json.items[0].title, 'Agent 首篇测试文章');
    assert.match(versions.json.items[0].content, /初始正文内容/);

    // Publish post via dedicated status endpoint
    const publishPost = await httpRequest(base, 'POST', `/api/agent/v1/posts/${postId}/status`, {
      token: `Bearer ${fullToken}`,
      body: { status: 'published' },
    });
    assert.equal(publishPost.status, 200, `publish post failed: ${publishPost.text}`);
    assert.equal(publishPost.json.status, 'published');
    assert.ok(publishPost.json.published_at, 'published_at should be auto-populated');

    // Archive post works, DELETE post is impossible
    const deletePostAttempt = await httpRequest(base, 'DELETE', `/api/agent/v1/posts/${postId}`, {
      token: `Bearer ${fullToken}`,
    });
    assert.equal(deletePostAttempt.status, 404, 'DELETE post must not exist');

    // Verify tag post_count reflects published post
    const listTagsRes = await httpRequest(base, 'GET', '/api/agent/v1/tags', {
      token: `Bearer ${readOnlyToken}`,
    });
    assert.equal(listTagsRes.status, 200);
    const createdTagItem = listTagsRes.json.items.find((t) => t.id === tagId);
    assert.equal(createdTagItem.post_count, 1);

    // 13. Comments: seed a reader comment (with ip_address & email), test list/moderate/reply
    const seedComment = await httpRequest(base, 'POST', '/api/collections/comments/records', {
      token: pbAdminToken,
      body: {
        post_id: postId,
        author_name: '热心读者',
        author_email: 'reader@example.com',
        content: '写得很棒！请问有示例代码吗？',
        status: 'pending',
        ip_address: '203.0.113.77',
      },
    });
    assert.equal(seedComment.status, 200, `seed comment failed: ${seedComment.text}`);
    const readerCommentId = seedComment.json.id;

    const listComments = await httpRequest(base, 'GET', '/api/agent/v1/comments?status=pending', {
      token: `Bearer ${fullToken}`,
    });
    assert.equal(listComments.status, 200, `list comments failed: ${listComments.text}`);
    assert.equal(listComments.json.items.length, 1);
    const listedComment = listComments.json.items[0];
    assert.equal(listedComment.author_name, '热心读者');
    assert.equal(listedComment.author_email, 'reader@example.com', 'commenter email should be visible');
    assert.equal(listedComment.ip_address, undefined, 'raw ip_address must NOT be exposed');

    // Moderate comment: approve (and verify content tampering is ignored)
    const modComment = await httpRequest(base, 'PATCH', `/api/agent/v1/comments/${readerCommentId}/moderate`, {
      token: `Bearer ${fullToken}`,
      body: { status: 'approved', content: 'TAMPERED CONTENT' },
    });
    assert.equal(modComment.status, 200, `moderate comment failed: ${modComment.text}`);
    assert.equal(modComment.json.status, 'approved');
    assert.equal(modComment.json.content, '写得很棒！请问有示例代码吗？', 'original comment content must remain untouched');

    // Reply as owner (HTML sanitized, no outbound mail enqueued)
    const replyRes = await httpRequest(base, 'POST', `/api/agent/v1/comments/${readerCommentId}/reply`, {
      token: `Bearer ${fullToken}`,
      body: { content: '<b>感谢支持</b>！示例代码已在仓库中更新。<script>alert(1)</script>' },
    });
    assert.equal(replyRes.status, 201, `reply comment failed: ${replyRes.text}`);
    assert.equal(replyRes.json.author_name, '胡巴博主');
    assert.equal(replyRes.json.author_email, 'owner@example.com');
    assert.equal(replyRes.json.status, 'approved');
    assert.equal(replyRes.json.is_ai, false);
    assert.equal(replyRes.json.parent_id, readerCommentId);
    assert.ok(!replyRes.json.content.includes('<script>'), 'HTML tags must be stripped');

    // Verify zero outbound mail enqueued by agent reply
    const outbox = await httpRequest(base, 'GET', '/api/collections/mail_outbox/records', {
      token: pbAdminToken,
    });
    assert.equal(outbox.status, 200);
    assert.equal(outbox.json.items.length, 0, 'agent replies must NOT trigger outbound SMTP emails');

    // 14. Audit logs recorded all agent mutations with [agent:<label>]
    const audits = await httpRequest(base, 'GET', '/api/collections/audit_logs/records?perPage=50', {
      token: pbAdminToken,
    });
    assert.equal(audits.status, 200);
    const agentAudits = audits.json.items.filter((a) => String(a.action).startsWith('agent_'));
    assert.ok(agentAudits.length >= 6, `expected >= 6 agent audit logs, got ${agentAudits.length}`);
    assert.ok(
      agentAudits.some((a) => a.action === 'agent_create_posts' && a.summary.includes('[agent:Gemini Full Helper]')),
      'expected agent_create_posts audit summary with token label',
    );

    // 15. Optional IP whitelist enforcement
    const issueIpLocked = await httpRequest(base, 'POST', '/api/blog-admin/agent/tokens', {
      token: owner.token,
      headers: stepUpHeaders,
      body: {
        label: 'IP Locked Token',
        ttl_days: 7,
        scopes: ['posts:read'],
        allowed_ips: ['198.51.100.0/24'],
      },
    });
    assert.equal(issueIpLocked.status, 201);
    const ipDenied = await httpRequest(base, 'GET', '/api/agent/v1/me', {
      token: `Bearer ${issueIpLocked.json.token}`,
    });
    assert.equal(ipDenied.status, 403);
    assert.equal(errorCodeOf(ipDenied.json), 'AGENT_IP_DENIED');

    // 16. Single token revocation immediately blocks calls
    const revokeRes = await httpRequest(base, 'POST', `/api/blog-admin/agent/tokens/${fullTokenId}/revoke`, {
      token: owner.token,
      headers: stepUpHeaders,
    });
    assert.equal(revokeRes.status, 200);
    assert.equal(revokeRes.json.revoked, true);

    const afterRevoke = await httpRequest(base, 'GET', '/api/agent/v1/me', {
      token: `Bearer ${fullToken}`,
    });
    assert.equal(afterRevoke.status, 401);

    // 17. Revoke-all + disable_api emergency kill switch
    const revokeAll = await httpRequest(base, 'POST', '/api/blog-admin/agent/tokens/revoke-all', {
      token: owner.token,
      headers: stepUpHeaders,
      body: { disable_api: true },
    });
    assert.equal(revokeAll.status, 200);
    assert.ok(revokeAll.json.revoked_count >= 2);
    assert.equal(revokeAll.json.disabled_api, true);

    const afterRevokeAll = await httpRequest(base, 'GET', '/api/agent/v1/me', {
      token: `Bearer ${readOnlyToken}`,
    });
    assert.equal(afterRevokeAll.status, 401);

    // 18. Brute-force protection: repeated invalid tokens from same IP trigger 429 AGENT_RATE_LIMITED
    let hitRateLimit = false;
    const fakeToken = `hba_v1.${'Z'.repeat(24)}.${'y'.repeat(43)}`;
    for (let attempt = 0; attempt < 15; attempt++) {
      const res = await httpRequest(base, 'GET', '/api/agent/v1/me', {
        token: `Bearer ${fakeToken}`,
      });
      if (res.status === 429) {
        assert.equal(errorCodeOf(res.json), 'AGENT_RATE_LIMITED');
        hitRateLimit = true;
        break;
      }
      assert.equal(res.status, 401);
    }
    assert.equal(hitRateLimit, true, 'expected 429 AGENT_RATE_LIMITED after repeated bad tokens');
  } catch (err) {
    const tail = await readTail(logFile, 80);
    throw new Error(`${err.message}\n\n--- PocketBase log tail ---\n${tail}`);
  } finally {
    await stopChild(child);
    await rm(root, { recursive: true, force: true });
  }
});
