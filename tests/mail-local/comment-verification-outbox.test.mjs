// B7（计划第 7 项）验证码与发信入队可靠性：真实 PB 0.22.48 隔离实例集成测试。
//
// 运行：
//   node --test tests/mail-local/comment-verification-outbox.test.mjs
//   PB_BINARY=/path/to/pocketbase node --test tests/mail-local/comment-verification-outbox.test.mjs
//
// 断言口径（对应计划第 60-65 行）：
//   * 同一邮箱旧码替换、新码保存、mail_outbox 入队在同一事务；
//   * queued / limited / 异常三态；只有确认入队才返回成功与到期时间；
//   * 类别配额满、总配额满、队列写失败时：旧码仍有效、新码未持久化、返回状态与实际投递一致；
//   * 恢复后的下一次正常发码使旧码失效，新码可完成一次合法编辑；
//   * 邮箱归属校验与对外隐私语义不变；日志只收集状态与计数。

import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { MailLocalHarness, dateMillis, errorCodeOf } from './harness.mjs';

const CODE_PATTERN = /^[0-9]{6}$/;

let harness;

const EMAIL_QUEUED = 'b7-queued@example.test';
const EMAIL_CATEGORY = 'b7-category-limit@example.test';
const EMAIL_GLOBAL = 'b7-global-limit@example.test';
const EMAIL_WRITE_FAILURE = 'b7-write-failure@example.test';
const EMAIL_PRIVATE = 'b7-private-owner@example.test';
const EMAIL_STRANGER = 'b7-private-stranger@example.test';
const EMAIL_CANCELLED = 'b7-cancelled@example.test';

before(async () => {
  harness = new MailLocalHarness();
  await harness.start();
}, { timeout: 180000 });

after(async () => {
  if (harness) await harness.stop();
});

function assertQueued(response, label) {
  assert.equal(response.status, 200, `${label}: expected 200, got ${response.status} ${response.text}`);
  const body = response.json || {};
  assert.equal(body.ok, true, `${label}: body.ok must be true, got ${JSON.stringify(body)}`);
  assert.equal(body.status, 'queued', `${label}: body.status must be "queued", got ${JSON.stringify(body)}`);
  assert.ok(body.expiresAt, `${label}: queued response must carry expiresAt, got ${JSON.stringify(body)}`);
  assert.equal(body.outboxId, undefined, `${label}: internal outbox id must not leak to clients`);
  return body;
}

function assertRejected(response, expectedStatus, expectedCode, label) {
  assert.equal(
    response.status,
    expectedStatus,
    `${label}: expected HTTP ${expectedStatus}, got ${response.status} ${response.text}`,
  );
  assert.equal(
    errorCodeOf(response.json),
    expectedCode,
    `${label}: expected error code ${expectedCode}, got ${JSON.stringify(response.json)}`,
  );
  const body = response.json || {};
  assert.equal(body.ok, undefined, `${label}: failure response must not carry ok:true (${JSON.stringify(body)})`);
  assert.equal(body.expiresAt, undefined, `${label}: failure response must not carry expiresAt (${JSON.stringify(body)})`);
}

function assertRendered(message, email, code) {
  const body = message && message.body ? message.body : {};
  assert.equal(String(body.to || '').toLowerCase(), email, `inbox recipient mismatch: ${JSON.stringify(body.to)}`);
  assert.equal(body.category, 'comment_verification', `inbox category is ${JSON.stringify(body.category)}`);
  assert.ok(
    String(body.subject || '').indexOf('验证码') !== -1,
    `inbox subject is missing the verification wording: ${JSON.stringify(body.subject)}`,
  );
  assert.ok(String(body.html || '').indexOf(code) !== -1, 'rendered HTML must contain the persisted verification code');
  assert.ok(String(body.text || '').indexOf(code) !== -1, 'rendered text must contain the persisted verification code');
}

async function latestInbox(email) {
  const messages = harness.inboxFor(email);
  assert.ok(messages.length > 0, `local inbox has no message for ${email}`);
  return messages[messages.length - 1];
}

/** 发码 -> 拿到持久化旧码 -> 排空队列，返回 {commentId, oldCode}。 */
async function establishOldCode(email) {
  const seeded = await harness.seedComment(email, `B7 fixture ${email}`);
  const sent = await harness.sendCode(email, seeded.commentId);
  assertQueued(sent, 'establish old code');
  const state = await harness.state(email);
  assert.equal(state.codes.length, 1, 'a successful send must persist exactly one verification code');
  const oldCode = state.codes[0].code;
  assert.match(oldCode, CODE_PATTERN);
  assert.equal(
    dateMillis(state.codes[0].expires_at),
    dateMillis(sent.json.expiresAt),
    'expiresAt must equal the persisted code expiry',
  );
  const inboxBefore = harness.inboxFor(email).length;
  await harness.drainOutbox();
  assert.equal(harness.inboxFor(email).length, inboxBefore + 1, 'queued mail must reach the local inbox exactly once');
  return { commentId: seeded.commentId, oldCode };
}

/**
 * 失败模式（limited / 队列写失败）的公共断言 + 恢复：
 *   1) 失败返回，且没有新码、没有新入队、没有新投递；
 *   2) 旧码仍能完成一次合法编辑；
 *   3) 恢复后的下一次正常发码替换旧码（旧码失效），新码只可完成一次合法编辑。
 */
async function assertRecoveredAfterFailure({ email, commentId, oldCode, failedResponse, expectedStatus, expectedCode }) {
  assertRejected(failedResponse, expectedStatus, expectedCode, 'failure mode');

  const failedState = await harness.state(email);
  assert.equal(failedState.codes.length, 1, `failure must not persist a second code: ${JSON.stringify(failedState.codes)}`);
  assert.equal(failedState.codes[0].code, oldCode, 'failure must keep the previous verification code unchanged');
  assert.equal(
    failedState.outbox.filter((row) => row.status === 'pending').length,
    0,
    `failure must not enqueue a new outbox row: ${JSON.stringify(failedState.outbox)}`,
  );

  // 旧码仍有效：一次合法编辑。
  const oldEdit = await harness.editComment(commentId, email, `B7 old code still valid ${Date.now()}`, oldCode);
  assert.equal(oldEdit.status, 200, `old code must still authorize an edit: ${oldEdit.status} ${oldEdit.text}`);

  // 恢复：下一次正常发码。
  await harness.resetRate();
  const recovered = await harness.sendCode(email, commentId);
  assertQueued(recovered, 'recovery send');
  const recoveredState = await harness.state(email);
  assert.equal(recoveredState.codes.length, 1, 'recovery must persist exactly one code');
  const newCode = recoveredState.codes[0].code;
  assert.match(newCode, CODE_PATTERN);
  assert.notEqual(newCode, oldCode, 'recovery must replace the previous code');
  assert.equal(
    dateMillis(recoveredState.codes[0].expires_at),
    dateMillis(recovered.json.expiresAt),
    'recovery expiresAt must equal the persisted expiry',
  );

  // 旧码在恢复后失效（它在恢复前刚成功过一次）。
  const staleEdit = await harness.editComment(commentId, email, 'B7 stale code must fail', oldCode);
  assert.equal(staleEdit.status, 403, `old code must be invalid after recovery: ${staleEdit.status} ${staleEdit.text}`);

  // 恢复后的投递先落到本地收件箱，内容包含新码，随后用户持新码完成一次合法编辑（且只能用一次）。
  await harness.drainOutbox();
  assertRendered(await latestInbox(email), email, newCode);

  const legalEdit = await harness.editComment(commentId, email, `B7 legal edit ${Date.now()}`, newCode);
  assert.equal(legalEdit.status, 200, `new code must authorize one edit: ${legalEdit.status} ${legalEdit.text}`);
  const reuseEdit = await harness.editComment(commentId, email, 'B7 code reuse must fail', newCode);
  assert.equal(reuseEdit.status, 403, `a consumed code must not authorize a second edit: ${reuseEdit.status} ${reuseEdit.text}`);
}

test('queued：只有确认入队才返回成功与到期时间，旧码替换且模板渲染进本地收件箱', async () => {
  await harness.resetRate();
  const seeded = await harness.seedComment(EMAIL_QUEUED, 'B7 queued fixture');
  const first = await harness.sendCode(EMAIL_QUEUED, seeded.commentId);
  assertQueued(first, 'first send');

  let state = await harness.state(EMAIL_QUEUED);
  assert.equal(state.codes.length, 1);
  const code = state.codes[0].code;
  assert.match(code, CODE_PATTERN);
  assert.equal(dateMillis(state.codes[0].expires_at), dateMillis(first.json.expiresAt));
  assert.equal(state.outbox.length, 1, `expected exactly one outbox row, got ${JSON.stringify(state.outbox)}`);
  const queuedRow = state.outbox[0];
  assert.equal(queuedRow.category, 'comment_verification');
  assert.equal(queuedRow.template_key, 'comment_verification');
  if (queuedRow.status === 'pending') {
    assert.equal(queuedRow.variables.code, code, 'pending outbox variables must carry the persisted code');
  } else {
    assert.equal(queuedRow.status, 'sent', `unexpected outbox status ${queuedRow.status}`);
  }

  await harness.drainOutbox();
  assertRendered(await latestInbox(EMAIL_QUEUED), EMAIL_QUEUED, code);
  state = await harness.state(EMAIL_QUEUED);
  assert.equal(state.outbox[0].status, 'sent', 'drained outbox row must be sent');
  assert.equal(state.outbox[0].recipient, '', 'sent rows must be sanitized (recipient cleared)');

  // 第二次正常发码替换旧码（旧码失效），新码可完成一次合法编辑。
  await harness.resetRate();
  const second = await harness.sendCode(EMAIL_QUEUED, seeded.commentId);
  assertQueued(second, 'second send');
  const secondState = await harness.state(EMAIL_QUEUED);
  assert.equal(secondState.codes.length, 1, 'the replacement must leave exactly one code row');
  const secondCode = secondState.codes[0].code;
  assert.notEqual(secondCode, code, 'a new send must replace the old code');
  const oldEdit = await harness.editComment(seeded.commentId, EMAIL_QUEUED, 'B7 old code after replacement', code);
  assert.equal(oldEdit.status, 403, 'replaced code must not authorize an edit');
  const legalEdit = await harness.editComment(seeded.commentId, EMAIL_QUEUED, 'B7 queued legal edit', secondCode);
  assert.equal(legalEdit.status, 200, `replacement code must authorize one edit: ${legalEdit.text}`);
  const reuse = await harness.editComment(seeded.commentId, EMAIL_QUEUED, 'B7 queued reuse', secondCode);
  assert.equal(reuse.status, 403, 'a consumed code must not authorize a second edit');
});

test('limited（类别配额满）：429，旧码仍有效、新码未持久化、无新投递', async () => {
  const email = EMAIL_CATEGORY;
  await harness.resetRate();
  const { commentId, oldCode } = await establishOldCode(email);

  await harness.resetRate();
  const fill = await harness.fillQuota('comment_verification');
  assert.equal(fill.ok, true, `fill-quota failed: ${JSON.stringify(fill)}`);
  assert.equal(fill.allowed, false, `comment_verification quota was not exhausted: ${JSON.stringify(fill)}`);
  assert.ok(fill.filled >= 1, `expected at least one consumed quota event, got ${JSON.stringify(fill)}`);

  const inboxBefore = harness.inboxFor(email).length;
  const limited = await harness.sendCode(email, commentId);
  assertRejected(limited, 429, 'VERIFICATION_RATE_LIMITED', 'category quota full');

  await harness.drainOutbox();
  assert.equal(harness.inboxFor(email).length, inboxBefore, 'a limited send must not deliver any mail');

  await assertRecoveredAfterFailure({
    email,
    commentId,
    oldCode,
    failedResponse: limited,
    expectedStatus: 429,
    expectedCode: 'VERIFICATION_RATE_LIMITED',
  });
});

test('limited（总配额满）：429，旧码仍有效、新码未持久化、无新投递', async () => {
  const email = EMAIL_GLOBAL;
  await harness.resetRate();
  const { commentId, oldCode } = await establishOldCode(email);

  await harness.resetRate();
  const fill = await harness.fillQuota('outbound_global');
  assert.equal(fill.ok, true, `fill-quota failed: ${JSON.stringify(fill)}`);
  assert.equal(fill.allowed, false, `outbound_global quota was not exhausted: ${JSON.stringify(fill)}`);
  assert.ok(fill.filled >= 1, `expected at least one consumed quota event, got ${JSON.stringify(fill)}`);

  const inboxBefore = harness.inboxFor(email).length;
  const limited = await harness.sendCode(email, commentId);
  assertRejected(limited, 429, 'VERIFICATION_RATE_LIMITED', 'global quota full');

  await harness.drainOutbox();
  assert.equal(harness.inboxFor(email).length, inboxBefore, 'a limited send must not deliver any mail');

  await assertRecoveredAfterFailure({
    email,
    commentId,
    oldCode,
    failedResponse: limited,
    expectedStatus: 429,
    expectedCode: 'VERIFICATION_RATE_LIMITED',
  });
});

test('异常（队列写失败）：503，旧码仍有效、新码未持久化、恢复后旧码失效且新码可编辑一次', async () => {
  const email = EMAIL_WRITE_FAILURE;
  await harness.resetRate();
  const { commentId, oldCode } = await establishOldCode(email);

  await harness.setOutboxFailure(true, email);
  await harness.resetRate();
  const inboxBefore = harness.inboxFor(email).length;
  const failed = await harness.sendCode(email, commentId);
  assertRejected(failed, 503, 'VERIFICATION_MAIL_FAILED', 'outbox write failure');
  await harness.setOutboxFailure(false);

  await harness.drainOutbox();
  assert.equal(harness.inboxFor(email).length, inboxBefore, 'a failed enqueue must not deliver any mail');

  await assertRecoveredAfterFailure({
    email,
    commentId,
    oldCode,
    failedResponse: failed,
    expectedStatus: 503,
    expectedCode: 'VERIFICATION_MAIL_FAILED',
  });
});

test('隐私：他人邮箱 + 他人评论仍返回同构 200，零验证码、零入队、零投递', async () => {
  await harness.resetRate();
  const seeded = await harness.seedComment(EMAIL_PRIVATE, 'B7 privacy fixture');

  const response = await harness.sendCode(EMAIL_STRANGER, seeded.commentId);
  assert.equal(response.status, 200, `unauthorized send must stay indistinguishable: ${response.status} ${response.text}`);
  assert.equal(response.json && response.json.ok, true, 'unauthorized send must keep the same ok:true envelope');
  assert.equal(response.json && response.json.expiresAt, '', 'unauthorized send must return an empty expiresAt');

  const strangerState = await harness.state(EMAIL_STRANGER);
  assert.equal(strangerState.codes.length, 0, 'no verification code may be issued for an unowned email');
  assert.equal(strangerState.outbox.length, 0, 'no outbox row may be created for an unowned email');

  const ownerState = await harness.state(EMAIL_PRIVATE);
  assert.equal(ownerState.codes.length, 0, 'the owner must not get a code from a stranger request');
  await harness.drainOutbox();
  assert.equal(harness.inboxFor(EMAIL_STRANGER).length, 0, 'no mail may be delivered to a stranger email');
  assert.equal(harness.inboxFor(EMAIL_PRIVATE).length, 0, 'the owner must not receive mail from a stranger request');
});

test('过期/已替换/已消费的验证码在出队时自动取消且清空收件人，不再补发旧码', async () => {
  await harness.resetRate();
  const seeded = await harness.seedComment(EMAIL_CANCELLED, 'B7 cancel fixture');
  const first = await harness.sendCode(EMAIL_CANCELLED, seeded.commentId);
  assertQueued(first, 'first send before replacement');
  const firstState = await harness.state(EMAIL_CANCELLED);
  const firstCode = firstState.codes[0].code;
  const firstOutboxId = firstState.outbox[0].id;

  // 在 worker 出队前再次发码：旧码被替换，队列中现在有两条 pending。
  await harness.resetRate();
  const second = await harness.sendCode(EMAIL_CANCELLED, seeded.commentId);
  assertQueued(second, 'second send replacing first');
  const secondState = await harness.state(EMAIL_CANCELLED);
  const secondCode = secondState.codes[0].code;
  assert.notEqual(secondCode, firstCode);

  const inboxBefore = harness.inboxFor(EMAIL_CANCELLED).length;
  await harness.drainOutbox();
  const inboxAfter = harness.inboxFor(EMAIL_CANCELLED);
  assert.equal(inboxAfter.length, inboxBefore + 1, 'only the active replacement code may be delivered');
  assertRendered(inboxAfter[inboxAfter.length - 1], EMAIL_CANCELLED, secondCode);

  const afterState = await harness.state(EMAIL_CANCELLED);
  const cancelledRow = afterState.outbox.find((row) => row.id === firstOutboxId);
  assert.ok(cancelledRow, 'replaced outbox row must remain recorded');
  assert.equal(cancelledRow.status, 'cancelled', `replaced outbox row must be cancelled, got ${cancelledRow.status}`);
  assert.equal(cancelledRow.recipient, '', 'cancelled outbox row must clear recipient PII');
});

test('日志：只记录状态与计数，不含邮箱或验证码', async () => {
  await new Promise((resolve) => setTimeout(resolve, 100));
  const text = await harness.readLog();
  const lines = text.split(/\r?\n/).filter((line) => line.indexOf('[comment-verification]') !== -1);
  assert.ok(lines.length > 0, 'expected [comment-verification] status lines in the PocketBase log');

  const statuses = new Set();
  for (const line of lines) {
    const marker = line.slice(line.indexOf('[comment-verification]')).trim();
    const match = /^\[comment-verification\] operation=send status=([a-z_]+) count=(\d+)$/.exec(marker);
    assert.ok(match, `unexpected log shape (only status/count allowed): ${marker}`);
    statuses.add(match[1]);
    for (const email of [EMAIL_QUEUED, EMAIL_CATEGORY, EMAIL_GLOBAL, EMAIL_WRITE_FAILURE, EMAIL_PRIVATE, EMAIL_STRANGER, EMAIL_CANCELLED]) {
      assert.equal(marker.indexOf(email), -1, `log line must not contain an email address: ${marker}`);
    }
    assert.equal(marker.indexOf('@'), -1, `log line must not contain an email address: ${marker}`);
  }
  assert.ok(statuses.has('queued'), `missing queued status, saw ${JSON.stringify([...statuses])}`);
  assert.ok(statuses.has('limited'), `missing limited status, saw ${JSON.stringify([...statuses])}`);
  assert.ok(statuses.has('mail_failed'), `missing mail_failed status, saw ${JSON.stringify([...statuses])}`);
});
