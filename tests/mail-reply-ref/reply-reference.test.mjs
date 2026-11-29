// B8（计划第 66-70 行）父评论引用可靠性：真实 PocketBase 0.22.48 隔离实例集成测试。
//
// 运行：
//   node --test tests/mail-reply-ref/reply-reference.test.mjs
//   PB_BINARY=/path/to/pocketbase node --test tests/mail-reply-ref/reply-reference.test.mjs
//
// 断言口径：
//   * 人工回复、已批准 AI 草稿、全自动回复三条路径在入队前生成 ≤500 的父评论引用；
//   * 子评论正文仍按 2000 长度校验，不被父引用裁剪影响；
//   * 父记录缺失与入队异常分别记录、不误报成功，评论/审核操作本身不受影响；
//   * 关闭回复通知的用户不入队、不收信；
//   * 队列字段 500/501/2000 与 emoji 的校验边界；
//   * 队列渲染出的邮件含可读引用（截断处有省略号），且日志不含邮箱。

import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { MailReplyRefHarness } from './harness.mjs';

const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?:^|[^\uD800-\uDBFF])[\uDC00-\uDFFF]/;

let harness;

before(async () => {
  harness = new MailReplyRefHarness();
  await harness.start();
}, { timeout: 180000 });

after(async () => {
  if (harness) await harness.stop();
});

function countOccurrences(text, needle) {
  return String(text).split(needle).length - 1;
}

/** 固定 2000 字（UTF-16 单元）的父评论正文，用于证明超长父评论仍能收到通知。 */
function longParent(tag) {
  const head = `父评论${tag}开头-`;
  const tail = `-父评论${tag}结尾`;
  const fill = '长'.repeat(2000 - head.length - tail.length);
  return head + fill + tail;
}

function rowsForDedupe(state, dedupeKey) {
  return state.outbox.filter((row) => row.dedupe_key === dedupeKey);
}

function assertClippedExcerpt(variables, original) {
  const excerpt = String(variables.parentContent || '');
  assert.ok(excerpt.length > 0, 'parentContent must be present');
  assert.ok(excerpt.length <= 500, `parentContent must be <= 500 code units, got ${excerpt.length}`);
  assert.ok(excerpt.endsWith('\u2026'), `clipped excerpt must end with an ellipsis: ${JSON.stringify(excerpt.slice(-8))}`);
  assert.ok(!LONE_SURROGATE.test(excerpt), 'clipped excerpt must not contain lone surrogates');
  assert.ok(original.indexOf(excerpt.slice(0, 40)) === 0, 'excerpt must be a prefix of the original parent comment');
}

function assertInboxReply(message, { parentEmail, childContent, excerpt }) {
  const body = message && message.body ? message.body : {};
  assert.equal(String(body.to || '').toLowerCase(), String(parentEmail).toLowerCase(), 'inbox recipient mismatch');
  assert.equal(body.category, 'comment_reply_notification', `inbox category is ${JSON.stringify(body.category)}`);
  assert.ok(String(body.subject || '').indexOf('评论回复') !== -1, `inbox subject is ${JSON.stringify(body.subject)}`);
  assert.ok(String(body.html || '').indexOf(childContent) !== -1, 'rendered HTML must contain the child comment content');
  assert.ok(String(body.text || '').indexOf(childContent) !== -1, 'rendered text must contain the child comment content');
  assert.ok(String(body.html || '').indexOf(excerpt) !== -1, 'rendered HTML must contain the parent excerpt');
  assert.ok(String(body.text || '').indexOf(excerpt) !== -1, 'rendered text must contain the parent excerpt');
}

function logLinesWith(text, marker) {
  return text.split(/\r?\n/).filter((line) => line.indexOf(marker) !== -1);
}

test('人工回复：2000 字父评论入队前裁剪为 ≤500 的引用，子评论正文与邮件可读性不变', async () => {
  await harness.resetRate();
  const parentContent = longParent('manual');
  const scenario = await harness.scenario({ parentContent, parentNotify: true });
  const token = await harness.login(scenario.replyEmail);
  const childContent = '感谢分享，我补充一个想法：这篇关于可靠性的文章很实用。';

  const created = await harness.createComment(token, {
    post_id: scenario.postId,
    author_name: 'B8 Reply',
    author_email: scenario.replyEmail,
    content: childContent,
    parent_id: scenario.parentCommentId,
  });
  assert.equal(created.status, 200, `manual reply create failed: ${created.status} ${created.text}`);
  const childId = String(created.json.id);

  const state = await harness.state();
  const rows = rowsForDedupe(state, `comment_reply:${childId}:parent:${scenario.parentCommentId}`);
  assert.equal(rows.length, 1, `expected exactly one reply notification row, got ${JSON.stringify(state.outbox)}`);
  const row = rows[0];
  assert.equal(row.category, 'comment_reply_notification');
  assert.equal(row.template_key, 'comment_reply');
  assert.equal(row.recipient, scenario.parentEmail);
  assertClippedExcerpt(row.variables, parentContent);
  assert.equal(row.variables.content, childContent, 'child comment content must be preserved unchanged');
  assert.equal(row.variables.parentCommenter, 'B8 Parent');

  await harness.drainOutbox();
  const messages = harness.inboxFor(scenario.parentEmail);
  assert.equal(messages.length, 1, `expected one delivered mail, got ${messages.length}`);
  assertInboxReply(messages[0], {
    parentEmail: scenario.parentEmail,
    childContent,
    excerpt: row.variables.parentContent.slice(0, 80),
  });
  const body = messages[0].body;
  assert.ok(String(body.html).indexOf('父评论manual结尾') === -1, 'the tail of the oversized parent comment must not be emailed wholesale');
  assert.ok(String(body.html).indexOf('\u2026') !== -1, 'delivered HTML must show the clipping ellipsis');
});

test('人工回复：正好 500 字的父评论不裁剪、原样入队', async () => {
  await harness.resetRate();
  const parentContent = 'Q'.repeat(500);
  const scenario = await harness.scenario({ parentContent, parentNotify: true });
  const token = await harness.login(scenario.replyEmail);
  const created = await harness.createComment(token, {
    post_id: scenario.postId,
    author_name: 'B8 Reply',
    author_email: scenario.replyEmail,
    content: '正好 500 字的父评论',
    parent_id: scenario.parentCommentId,
  });
  assert.equal(created.status, 200, `create failed: ${created.status} ${created.text}`);
  const childId = String(created.json.id);

  const state = await harness.state();
  const rows = rowsForDedupe(state, `comment_reply:${childId}:parent:${scenario.parentCommentId}`);
  assert.equal(rows.length, 1, `expected one row, got ${JSON.stringify(state.outbox)}`);
  assert.equal(rows[0].variables.parentContent, parentContent, 'a 500-char parent comment must pass through unchanged');

  await harness.drainOutbox();
  const messages = harness.inboxFor(scenario.parentEmail);
  assert.equal(messages.length, 1);
  assert.ok(String(messages[0].body.html).indexOf(parentContent) !== -1, 'the full 500-char parent comment must be rendered');
  assert.ok(String(messages[0].body.html).indexOf('\u2026') === -1, 'an unclipped reference must not gain an ellipsis');
});

test('人工回复：子评论正文 2000 字完整入队，父引用裁剪不收紧正文契约', async () => {
  await harness.resetRate();
  const scenario = await harness.scenario({ parentContent: '短父评论', parentNotify: true });
  const token = await harness.login(scenario.replyEmail);
  const childContent = '可靠性与性能验证。'.repeat(300).slice(0, 2000);
  assert.equal(childContent.length, 2000);
  const created = await harness.createComment(token, {
    post_id: scenario.postId,
    author_name: 'B8 Reply',
    author_email: scenario.replyEmail,
    content: childContent,
    parent_id: scenario.parentCommentId,
  });
  assert.equal(created.status, 200, `2000-char child comment must be accepted: ${created.status} ${created.text}`);
  const childId = String(created.json.id);

  const state = await harness.state();
  const rows = rowsForDedupe(state, `comment_reply:${childId}:parent:${scenario.parentCommentId}`);
  assert.equal(rows.length, 1, `expected one row, got ${JSON.stringify(state.outbox)}`);
  assert.equal(rows[0].variables.content.length, 2000, 'the child content must keep its 2000-character contract');
  assert.equal(rows[0].variables.parentContent, '短父评论', 'a short parent reference must not be clipped');

  await harness.drainOutbox();
  const messages = harness.inboxFor(scenario.parentEmail);
  assert.equal(messages.length, 1);
  assert.ok(String(messages[0].body.html).indexOf(childContent) !== -1, 'the full 2000-char child content must be rendered');
});

test('人工回复：emoji 父评论按码点安全截断，收件箱无孤立代理项', async () => {
  await harness.resetRate();
  const parentContent = '\u{1F600}'.repeat(300) + '-emoji尾部';
  const scenario = await harness.scenario({ parentContent, parentNotify: true });
  const token = await harness.login(scenario.replyEmail);
  const childContent = 'emoji 父评论的回复';
  const created = await harness.createComment(token, {
    post_id: scenario.postId,
    author_name: 'B8 Reply',
    author_email: scenario.replyEmail,
    content: childContent,
    parent_id: scenario.parentCommentId,
  });
  assert.equal(created.status, 200, `create failed: ${created.status} ${created.text}`);
  const childId = String(created.json.id);

  const state = await harness.state();
  const rows = rowsForDedupe(state, `comment_reply:${childId}:parent:${scenario.parentCommentId}`);
  assert.equal(rows.length, 1, `expected one row, got ${JSON.stringify(state.outbox)}`);
  const excerpt = String(rows[0].variables.parentContent || '');
  assert.ok(excerpt.length <= 500, `emoji excerpt must be <= 500 code units, got ${excerpt.length}`);
  assert.ok(excerpt.endsWith('\u2026'), 'emoji excerpt must end with an ellipsis');
  assert.ok(!LONE_SURROGATE.test(excerpt), 'emoji excerpt must not contain lone surrogates');
  assert.equal(countOccurrences(excerpt, '\u{1F600}'), 249, 'only whole emoji may survive clipping');

  await harness.drainOutbox();
  const messages = harness.inboxFor(scenario.parentEmail);
  assert.equal(messages.length, 1);
  const html = String(messages[0].body.html || '');
  assert.ok(!LONE_SURROGATE.test(html), 'rendered HTML must not contain lone surrogates');
  assert.ok(countOccurrences(html, '\u{1F600}') > 0, 'rendered HTML must keep whole emoji');
  assert.ok(html.indexOf('-emoji尾部') === -1, 'the parent tail beyond the excerpt must not be rendered');
});

test('通知组装：父记录缺失为 parent_missing（不是 enqueue_error/成功），零入队、零投递', async () => {
  await harness.resetRate();
  const scenario = await harness.scenario({ parentContent: '父记录缺失场景的父评论', parentNotify: true });
  const draft = await harness.seedAiDraft({ parentId: scenario.parentCommentId, content: '父记录缺失场景的草稿' });

  // 夹具先删除父评论，再调用 worker 真实的 notifyReplyAuthor：重读父记录必然失败，
  // 与入队异常（下一用例）可以确定地区分。
  const result = await harness.notifyStale({ commentId: scenario.parentCommentId, replyId: draft.replyId });
  assert.equal(result.status, 'parent_missing', `expected parent_missing, got ${JSON.stringify(result)}`);

  const state = await harness.state();
  assert.equal(
    rowsForDedupe(state, `comment_reply:${draft.replyId}:parent:${scenario.parentCommentId}`).length,
    0,
    `a missing parent must not produce an outbox row: ${JSON.stringify(state.outbox)}`,
  );
  await harness.drainOutbox();
  assert.equal(harness.inboxFor(scenario.parentEmail).length, 0, 'no mail may be delivered when the parent record is gone');

  const log = await harness.readLog();
  assert.ok(
    log.indexOf('[ai-comment-worker] notify status=parent_missing') !== -1,
    'a missing parent must be logged as parent_missing, not swallowed or reported as success',
  );
  for (const line of logLinesWith(log, '[comment-mail]')) {
    assert.equal(line.indexOf('@'), -1, `comment-mail log lines must not contain an email address: ${line}`);
  }
});

test('人工回复：入队异常可区分（enqueue_error），零入队、零投递、评论创建仍 200', async () => {
  await harness.resetRate();
  const scenario = await harness.scenario({ parentContent: '入队异常场景的父评论', parentNotify: true });
  const token = await harness.login(scenario.replyEmail);
  await harness.setOutboxFailure(true, scenario.parentEmail);
  try {
    const created = await harness.createComment(token, {
      post_id: scenario.postId,
      author_name: 'B8 Reply',
      author_email: scenario.replyEmail,
      content: '入队异常场景的人工回复',
      parent_id: scenario.parentCommentId,
    });
    assert.equal(created.status, 200, `comment create must not fail with the notification: ${created.status} ${created.text}`);
    const childId = String(created.json.id);

    const state = await harness.state();
    assert.equal(
      rowsForDedupe(state, `comment_reply:${childId}:parent:${scenario.parentCommentId}`).length,
      0,
      `a failed enqueue must not leave a row behind: ${JSON.stringify(state.outbox)}`,
    );
    await harness.drainOutbox();
    assert.equal(harness.inboxFor(scenario.parentEmail).length, 0, 'a failed enqueue must not deliver mail');

    const log = await harness.readLog();
    assert.ok(
      log.indexOf('[comment-mail] operation=reply result=enqueue_error') !== -1,
      'an enqueue exception must be logged as enqueue_error and must not be mistaken for parent_missing or success',
    );
  } finally {
    await harness.setOutboxFailure(false);
  }
});

test('人工回复：关闭回复通知的用户不入队、不收信', async () => {
  await harness.resetRate();
  const scenario = await harness.scenario({ parentContent: '关闭通知场景的父评论', parentNotify: false });
  const token = await harness.login(scenario.replyEmail);
  const created = await harness.createComment(token, {
    post_id: scenario.postId,
    author_name: 'B8 Reply',
    author_email: scenario.replyEmail,
    content: '关闭通知场景的回复',
    parent_id: scenario.parentCommentId,
  });
  assert.equal(created.status, 200, `create failed: ${created.status} ${created.text}`);
  const childId = String(created.json.id);

  const state = await harness.state();
  assert.equal(
    rowsForDedupe(state, `comment_reply:${childId}:parent:${scenario.parentCommentId}`).length,
    0,
    `notify_comment_reply=false must not enqueue: ${JSON.stringify(state.outbox)}`,
  );
  await harness.drainOutbox();
  assert.equal(harness.inboxFor(scenario.parentEmail).length, 0, 'notify_comment_reply=false must not deliver mail');
});

test('已批准 AI 草稿：管理员批准后入队裁剪引用并投递', async () => {
  await harness.resetRate();
  const parentContent = longParent('draft');
  const scenario = await harness.scenario({ parentContent, parentNotify: true });
  const draftContent = 'B8 AI 草稿回复正文';
  const draft = await harness.seedAiDraft({ parentId: scenario.parentCommentId, content: draftContent });
  const admin = await harness.ensureAdmin();
  await harness.resetRate();

  const approved = await harness.updateComment(admin.token, draft.replyId, { status: 'approved' });
  assert.equal(approved.status, 200, `admin approve failed: ${approved.status} ${approved.text}`);

  const state = await harness.state();
  const rows = rowsForDedupe(state, `comment_reply:${draft.replyId}:parent:${scenario.parentCommentId}`);
  assert.equal(rows.length, 1, `expected one row after approval, got ${JSON.stringify(state.outbox)}`);
  assert.equal(rows[0].category, 'comment_reply_notification');
  assert.equal(rows[0].recipient, scenario.parentEmail);
  assertClippedExcerpt(rows[0].variables, parentContent);
  assert.equal(rows[0].variables.content, draftContent, 'AI draft content must be preserved');

  await harness.drainOutbox();
  const messages = harness.inboxFor(scenario.parentEmail);
  assert.equal(messages.length, 1, `expected one delivered mail, got ${messages.length}`);
  assertInboxReply(messages[0], {
    parentEmail: scenario.parentEmail,
    childContent: draftContent,
    excerpt: rows[0].variables.parentContent.slice(0, 80),
  });
});

test('全自动回复：worker 入队裁剪引用，notify 状态为 queued 而非未入队的成功', async () => {
  await harness.resetRate();
  const parentContent = longParent('auto');
  const scenario = await harness.scenario({ parentContent, parentNotify: true });
  await harness.resetRate();
  const llmBefore = harness.llmRequestCount();

  const result = await harness.workerReply({ commentId: scenario.parentCommentId });
  assert.equal(result.outcome, 'created', `worker did not create a reply: ${JSON.stringify(result)}`);
  assert.equal(result.status, 'approved', `full_auto reply must be approved immediately: ${JSON.stringify(result)}`);
  assert.equal(result.notify, 'queued', `full_auto notification must report queued, got ${JSON.stringify(result.notify)}`);
  assert.ok(harness.llmRequestCount() > llmBefore, 'full_auto path must have called the mock LLM endpoint');

  const state = await harness.state();
  const rows = rowsForDedupe(state, `comment_reply:${result.replyId}:parent:${scenario.parentCommentId}`);
  assert.equal(rows.length, 1, `expected one row, got ${JSON.stringify(state.outbox)}`);
  assertClippedExcerpt(rows[0].variables, parentContent);
  assert.equal(rows[0].variables.content, harness.llmReplyText, 'AI reply content must be preserved');

  await harness.drainOutbox();
  const messages = harness.inboxFor(scenario.parentEmail);
  assert.equal(messages.length, 1, `expected one delivered mail, got ${messages.length}`);
  assertInboxReply(messages[0], {
    parentEmail: scenario.parentEmail,
    childContent: harness.llmReplyText,
    excerpt: rows[0].variables.parentContent.slice(0, 80),
  });
});

test('全自动回复：入队异常时 notify 为 enqueue_error，回复仍落库但不误报已通知', async () => {
  await harness.resetRate();
  const scenario = await harness.scenario({ parentContent: '全自动入队异常场景的父评论', parentNotify: true });
  await harness.setOutboxFailure(true, scenario.parentEmail);
  try {
    await harness.resetRate();
    const result = await harness.workerReply({ commentId: scenario.parentCommentId });
    assert.equal(result.outcome, 'created', `reply must still be created: ${JSON.stringify(result)}`);
    assert.equal(result.status, 'approved', `full_auto reply must stay approved: ${JSON.stringify(result)}`);
    assert.equal(result.notify, 'enqueue_error', `a failed enqueue must be reported as enqueue_error, got ${JSON.stringify(result.notify)}`);

    const state = await harness.state();
    assert.equal(
      rowsForDedupe(state, `comment_reply:${result.replyId}:parent:${scenario.parentCommentId}`).length,
      0,
      `a failed enqueue must not leave a row behind: ${JSON.stringify(state.outbox)}`,
    );
    await harness.drainOutbox();
    assert.equal(harness.inboxFor(scenario.parentEmail).length, 0, 'a failed enqueue must not deliver mail');

    const log = await harness.readLog();
    assert.ok(
      log.indexOf('[ai-comment-worker] notify status=enqueue_error') !== -1,
      'the worker must log enqueue_error instead of claiming success',
    );
  } finally {
    await harness.setOutboxFailure(false);
  }
});

test('队列长度契约：500/501/2000 与 emoji 的 mail_outbox 校验边界', async () => {
  async function enqueue(parentContent, contentLength) {
    await harness.resetRate();
    return harness.enqueueParent({ parentContent, contentLength });
  }

  // 500 字父引用：接受，原样保存。
  const accepted = await enqueue('a'.repeat(500), 7);
  assert.equal(accepted.ok, true, `500-char parentContent must be accepted: ${JSON.stringify(accepted)}`);
  assert.equal(accepted.result.queued, true);
  let state = await harness.state();
  let row = state.outbox.find((item) => item.dedupe_key === accepted.dedupeKey);
  assert.ok(row, 'accepted 500-char row must exist');
  assert.equal(row.variables.parentContent.length, 500);

  // 501 字父引用：拒绝（调用方必须在入队前裁剪）。
  const rejected501 = await enqueue('a'.repeat(501), 7);
  assert.equal(rejected501.ok, false, `501-char parentContent must be rejected: ${JSON.stringify(rejected501)}`);
  assert.ok(String(rejected501.error).indexOf('invalid parentContent') !== -1, `unexpected error: ${rejected501.error}`);

  // 2000 字父引用：同样拒绝，父引用上限不是子评论正文上限。
  const rejected2000 = await enqueue('a'.repeat(2000), 7);
  assert.equal(rejected2000.ok, false, `2000-char parentContent must be rejected: ${JSON.stringify(rejected2000)}`);
  assert.ok(String(rejected2000.error).indexOf('invalid parentContent') !== -1, `unexpected error: ${rejected2000.error}`);

  // 子评论正文 2000：接受（父引用裁剪不得收紧正文契约）。
  const content2000 = await enqueue('short parent', 2000);
  assert.equal(content2000.ok, true, `2000-char child content must be accepted: ${JSON.stringify(content2000)}`);
  state = await harness.state();
  row = state.outbox.find((item) => item.dedupe_key === content2000.dedupeKey);
  assert.ok(row, 'accepted 2000-char content row must exist');
  assert.equal(row.variables.content.length, 2000);

  // 子评论正文 2001：拒绝。
  const content2001 = await enqueue('short parent', 2001);
  assert.equal(content2001.ok, false, `2001-char child content must be rejected: ${JSON.stringify(content2001)}`);
  assert.ok(String(content2001.error).indexOf('invalid content') !== -1, `unexpected error: ${content2001.error}`);

  // 250 个 emoji = 500 个 UTF-16 单元：接受且不产生孤立代理项。
  const emoji500 = await enqueue('\u{1F600}'.repeat(250), 7);
  assert.equal(emoji500.ok, true, `250 whole emoji (500 code units) must be accepted: ${JSON.stringify(emoji500)}`);
  state = await harness.state();
  row = state.outbox.find((item) => item.dedupe_key === emoji500.dedupeKey);
  assert.ok(row, 'accepted 250-emoji row must exist');
  assert.equal(countOccurrences(row.variables.parentContent, '\u{1F600}'), 250);
  assert.ok(!LONE_SURROGATE.test(row.variables.parentContent));

  // 251 个 emoji = 502 个 UTF-16 单元：超限拒绝，调用方必须先用 clipText。
  const emoji502 = await enqueue('\u{1F600}'.repeat(251), 7);
  assert.equal(emoji502.ok, false, `251 emoji must be rejected before clipping: ${JSON.stringify(emoji502)}`);
  assert.ok(String(emoji502.error).indexOf('invalid parentContent') !== -1, `unexpected error: ${emoji502.error}`);
});
