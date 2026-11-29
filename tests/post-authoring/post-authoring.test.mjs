// A1 回归：真实 PocketBase 0.22.48 记录 API 下的发文/编辑身份与计数固化。
//
// 背景（docs/superpowers/plans/2026-11-28-backend-reliability-and-performance.md A1）：
// 旧 guard_post_fields.pb.js 只读 e.auth；PB 0.22.48 的 record 请求事件没有该字段，
// 集合账号在 $apis.requestInfo(e.httpContext).authRecord。结果是「有 posts 写权限的
// 作者/集合管理员」全部被 400 "Invalid post author." 拒绝。
//
// 本套件断言的是修复后的目标行为，因此在修复前运行应当 RED（可通过
// scripts/test-post-authoring.mjs 复现），修复后 GREEN。夹具说明见
// tests/post-authoring/fixtures/ 与 harness.mjs。

import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ACCOUNT_PASSWORD, NATIVE_ADMIN, PostAuthoringHarness } from './harness.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const harness = new PostAuthoringHarness({ keep: process.env.POST_AUTHORING_KEEP === '1' });

before(async () => {
  await harness.start();
}, { timeout: 180000 });

after(async () => {
  await harness.stop();
}, { timeout: 60000 });

function recordResponse(response) {
  return response.json && typeof response.json === 'object' ? response.json : response.text;
}

test('A1: author creates own draft, hook binds author and zeroes views/likes', async () => {
  const payload = harness.postPayload({
    title: 'A1 author own draft',
    author: harness.ids.author,
    status: 'draft',
    views: 41,
    likes: 9,
  });
  const response = await harness.request('POST', '/api/collections/posts/records', {
    body: payload,
    token: harness.tokens.author,
  });
  assert.equal(response.status, 200, `author create failed: ${response.status} ${JSON.stringify(recordResponse(response))}`);
  assert.equal(response.json.author, harness.ids.author, 'create must bind the post to the authenticated author');
  assert.equal(response.json.views, 0, 'author-created post must start with views=0');
  assert.equal(response.json.likes, 0, 'author-created post must start with likes=0');

  const stored = await harness.readPost(response.json.id);
  assert.deepEqual(
    { author: stored.author, views: stored.views, likes: stored.likes, status: stored.status },
    { author: harness.ids.author, views: 0, likes: 0, status: 'draft' },
    'persisted post must match the pinned server-side fields',
  );
});

test('A1: author updates own draft, hook restores stored author and counters', async () => {
  const fixture = await harness.createPostAsNativeAdmin({
    title: 'A1 before author edit',
    author: harness.ids.author,
    status: 'draft',
    views: 17,
    likes: 5,
  });

  const response = await harness.request('PATCH', `/api/collections/posts/records/${fixture.id}`, {
    body: {
      title: 'A1 after author edit',
      author: harness.ids.author,
      views: 999,
      likes: 999,
    },
    token: harness.tokens.author,
  });
  assert.equal(response.status, 200, `author update failed: ${response.status} ${JSON.stringify(recordResponse(response))}`);
  assert.equal(response.json.author, harness.ids.author);
  assert.equal(response.json.views, 17, 'stored views must be restored on author update');
  assert.equal(response.json.likes, 5, 'stored likes must be restored on author update');
  assert.equal(response.json.title, 'A1 after author edit');

  const stored = await harness.readPost(fixture.id);
  assert.equal(stored.views, 17);
  assert.equal(stored.likes, 5);
  assert.equal(stored.title, 'A1 after author edit');
});

test('A1: author cannot transfer author through an update payload', async () => {
  const fixture = await harness.createPostAsNativeAdmin({
    title: 'A1 ownership fixture',
    author: harness.ids.author,
    status: 'draft',
    views: 3,
    likes: 1,
  });

  const response = await harness.request('PATCH', `/api/collections/posts/records/${fixture.id}`, {
    body: {
      title: 'A1 spoof attempt',
      author: harness.ids.admin,
      views: 500,
      likes: 500,
    },
    token: harness.tokens.author,
  });

  const stored = await harness.readPost(fixture.id);
  assert.equal(stored.author, harness.ids.author, 'author ownership must never transfer to another account');
  if (response.status === 200) {
    assert.equal(stored.views, 3, 'a successful edit must still restore stored views');
    assert.equal(stored.likes, 1, 'a successful edit must still restore stored likes');
  } else {
    assert.ok(
      [400, 403].includes(response.status),
      `unexpected status for a rejected author transfer: ${response.status} ${JSON.stringify(recordResponse(response))}`,
    );
  }
});

test('A1: reader creates are denied and persist nothing', async () => {
  const slug = harness.uniqueSlug('reader-denied');
  const response = await harness.request('POST', '/api/collections/posts/records', {
    body: {
      title: 'A1 reader must not publish',
      slug,
      content: '<p>reader</p>',
      status: 'draft',
      author: harness.ids.reader,
    },
    token: harness.tokens.reader,
  });
  // PB 0.22.48 对 createRule 的 DrySubmit 拒绝返回 400（"Failed to create record."），
  // 不是 403；两者都表示规则拒绝，关键是没有落库。
  assert.ok(
    [400, 403].includes(response.status),
    `reader create must be denied by the collection rule: ${response.status} ${JSON.stringify(recordResponse(response))}`,
  );

  const found = await harness.findPostsBySlug(slug);
  assert.equal(found.totalItems, 0, 'denied reader create must not leave a post behind');
});

test('A1: reader updates of existing posts are denied and leave the row untouched', async () => {
  const fixture = await harness.createPostAsNativeAdmin({
    title: 'A1 reader target',
    author: harness.ids.author,
    status: 'draft',
  });
  const response = await harness.request('PATCH', `/api/collections/posts/records/${fixture.id}`, {
    body: { title: 'A1 reader hacked title' },
    token: harness.tokens.reader,
  });
  // PB 对 updateRule 不匹配返回 404（记录不可见），不是 403。
  assert.ok(
    [403, 404].includes(response.status),
    `reader update must be denied: ${response.status} ${JSON.stringify(recordResponse(response))}`,
  );

  const stored = await harness.readPost(fixture.id);
  assert.equal(stored.title, 'A1 reader target', 'denied reader update must not change the row');
});

test('A1: author can publish own draft without step-up while counters stay pinned', async () => {
  const fixture = await harness.createPostAsNativeAdmin({
    title: 'A1 publish fixture',
    author: harness.ids.author,
    status: 'draft',
    views: 8,
    likes: 2,
  });
  const response = await harness.request('PATCH', `/api/collections/posts/records/${fixture.id}`, {
    body: { status: 'published', author: harness.ids.author, views: 999, likes: 999 },
    token: harness.tokens.author,
  });
  assert.equal(response.status, 200, `author publish failed: ${response.status} ${JSON.stringify(recordResponse(response))}`);
  assert.equal(response.json.status, 'published');
  assert.equal(response.json.author, harness.ids.author);
  assert.equal(response.json.views, 8);
  assert.equal(response.json.likes, 2);

  const stored = await harness.readPost(fixture.id);
  assert.deepEqual(
    { status: stored.status, author: stored.author, views: stored.views, likes: stored.likes },
    { status: 'published', author: harness.ids.author, views: 8, likes: 2 },
  );
});

test('A1: native admin creates published posts and the supplied author is honored', async () => {
  const payload = harness.postPayload({
    title: 'A1 native admin published',
    author: harness.ids.author,
    status: 'published',
    views: 33,
    likes: 3,
  });
  const response = await harness.request('POST', '/api/collections/posts/records', {
    body: payload,
    token: harness.nativeToken,
  });
  assert.equal(response.status, 200, `native admin create failed: ${response.status} ${JSON.stringify(recordResponse(response))}`);
  assert.equal(response.json.author, harness.ids.author, 'native admin may assign the author explicitly');
  assert.equal(response.json.views, 33, 'native admin keeps existing admin semantics for views');
  assert.equal(response.json.likes, 3, 'native admin keeps existing admin semantics for likes');
});

test('A1: native admin update bypasses pinning (existing admin semantics)', async () => {
  const fixture = await harness.createPostAsNativeAdmin({
    title: 'A1 native admin update fixture',
    author: harness.ids.author,
    status: 'draft',
    views: 1,
    likes: 1,
  });
  const response = await harness.request('PATCH', `/api/collections/posts/records/${fixture.id}`, {
    body: { title: 'A1 native admin updated', author: harness.ids.author, views: 77, likes: 7 },
    token: harness.nativeToken,
  });
  assert.equal(response.status, 200, `native admin update failed: ${response.status} ${JSON.stringify(recordResponse(response))}`);
  assert.equal(response.json.views, 77, 'native admin keeps existing admin semantics on update');
  assert.equal(response.json.likes, 7);
});

test('A1: author create without author in the payload is refused by the collection rule', async () => {
  // createRule 使用 @request.data.author（规则先于钩子执行）：作者必须显式提交
  // author=自己。本钩子无法替一个未通过规则的请求补字段，这里锁定该组合语义。
  const payload = harness.postPayload({ title: 'A1 author create without author' });
  delete payload.author;
  const response = await harness.request('POST', '/api/collections/posts/records', {
    body: payload,
    token: harness.tokens.author,
  });
  assert.ok(
    [400, 403].includes(response.status),
    `author create without author must be refused: ${response.status} ${JSON.stringify(recordResponse(response))}`,
  );
  const found = await harness.findPostsBySlug(payload.slug);
  assert.equal(found.totalItems, 0, 'refused create must not leave a post behind');
});

test('A1: collection admin keeps existing role rules on draft create', async () => {
  const payload = harness.postPayload({
    title: 'A1 collection admin draft',
    author: harness.ids.author,
    status: 'draft',
    views: 12,
    likes: 2,
  });
  const response = await harness.request('POST', '/api/collections/posts/records', {
    body: payload,
    token: harness.tokens.admin,
  });
  assert.equal(response.status, 200, `collection admin create failed: ${response.status} ${JSON.stringify(recordResponse(response))}`);
  assert.equal(response.json.author, harness.ids.author);
  assert.equal(response.json.views, 12);
  assert.equal(response.json.likes, 2);
});

test('A1: collection admin publishing still requires step-up (existing guard preserved)', async () => {
  const payload = harness.postPayload({
    title: 'A1 collection admin publish needs step-up',
    author: harness.ids.author,
    status: 'published',
  });
  const response = await harness.request('POST', '/api/collections/posts/records', {
    body: payload,
    token: harness.tokens.admin,
  });
  assert.equal(
    response.status,
    403,
    `collection admin publish without step-up must be refused: ${response.status} ${JSON.stringify(recordResponse(response))}`,
  );
});

test('A1: author cannot update a post owned by another account', async () => {
  const fixture = await harness.createPostAsNativeAdmin({
    title: 'A1 admin owned post',
    author: harness.ids.admin,
    status: 'draft',
  });
  const response = await harness.request('PATCH', `/api/collections/posts/records/${fixture.id}`, {
    body: { title: 'A1 author cross-edit' },
    token: harness.tokens.author,
  });
  assert.ok(
    [403, 404].includes(response.status),
    `cross-author update must be denied: ${response.status} ${JSON.stringify(recordResponse(response))}`,
  );

  const stored = await harness.readPost(fixture.id);
  assert.equal(stored.title, 'A1 admin owned post');
});

test('A1: PB 0.22.48 identity probe — record events carry the account in requestInfo.authRecord', async () => {
  // 用 author 的 PATCH 触发探针：旧实现在更新分支同样不抛错，因此 RED 阶段也能
  // 拿到「e.auth 为空、requestInfo.authRecord 有值」的身份证据（不依赖 hook 顺序）。
  const fixture = await harness.createPostAsNativeAdmin({
    title: 'A1 probe fixture',
    author: harness.ids.author,
    status: 'draft',
  });
  await harness.request('PATCH', `/api/collections/posts/records/${fixture.id}`, {
    body: { title: 'A1 probe fixture edited' },
    token: harness.tokens.author,
  });

  const lines = await harness.probeLines();
  console.log(`[probe] ${JSON.stringify(lines.map((line) => ({
    op: line.op,
    eAuthId: line.eAuthId,
    infoAuthRecordId: line.infoAuthRecordId,
    infoAdminEmail: line.infoAdminEmail,
    contextAdmin: line.contextAdmin,
  })))}`);
  assert.ok(lines.length > 0, 'identity probe must record at least one posts write');

  const authorLine = lines.find((line) => line.infoAuthRecordId === harness.ids.author);
  assert.ok(authorLine, `probe must observe the author authRecord via requestInfo; got ${JSON.stringify(lines)}`);
  assert.equal(authorLine.eAuthId, null, 'PB 0.22.48 record request events must not expose e.auth');
  assert.equal(authorLine.infoAuthRecordId, harness.ids.author);

  const adminLine = lines.find((line) => line.infoAdminEmail === NATIVE_ADMIN.email);
  assert.ok(adminLine, `probe must observe the native admin through requestInfo.admin; got ${JSON.stringify(lines)}`);
  assert.equal(adminLine.infoAuthRecordId, null, 'native admin requests must not carry a users authRecord');
  assert.equal(adminLine.contextAdmin, true, 'native admin is still discoverable through the request context');
});

test('A1: collection rules stay restrictive alongside the request hook', async () => {
  const contract = await harness.request('GET', '/api/test/post-authoring/contract');
  assert.equal(contract.status, 200, `contract endpoint failed: ${contract.status} ${contract.text}`);
  const posts = contract.json.posts;
  assert.match(posts.createRule, /@request\.auth\.role = "author"/, 'create rule must keep the author self-binding clause');
  assert.match(posts.updateRule, /@request\.auth\.role = "author"/, 'update rule must keep the author self-binding clause');
  // createRule 自 20260812110000 起改用 @request.data.author（创建时记录尚未落库）；
  // updateRule 使用 author.id。
  assert.match(posts.createRule, /@request\.data\.author = @request\.auth\.id/, 'author role cannot create for another account');
  assert.match(posts.updateRule, /author\.id = @request\.auth\.id/, 'author role cannot update another account post');
  assert.doesNotMatch(posts.createRule, /^@request\.auth\.id != ""$/, 'create rule must not degrade to any authenticated user');
  assert.doesNotMatch(posts.deleteRule, /^\s*$/, 'delete rule must not be empty');
  for (const field of ['author', 'views', 'likes', 'status']) {
    assert.ok(contract.json.fields.includes(field), `posts must keep the ${field} field`);
  }
});
