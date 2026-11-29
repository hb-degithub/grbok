// A5 集成用例：AI 模型等待期间不持有写事务；写回前重读状态/正文/删除标记；
// 人工已修改或删除则丢弃旧结果；回复与父标记同事务且查重；通知只入队一次。
//
// 全部用例跑在真实 PocketBase 0.22.48 隔离实例上（tests/ai-comment-race/harness.mjs）：
// 127.0.0.1 随机端口 + os.tmpdir() 临时数据目录 + 可暂停的 mock 模型
// （hold 挂起模型请求、release 决定返回时刻），因此“模型等待中的竞态”是可复现的，
// 不靠 sleep 猜时间窗口。
//
// 真实入口：
//   * 人工编辑 = POST /api/comments/:id/edit（A4 语义，正文变化后按策略复审）
//   * 人工删除 = POST /api/comments/:id/delete（软删除 deleted=true）
//   * 人工审核 = 原生 admin PATCH /api/collections/comments/records/:id（只能改 status）
//   * 自动入口 = worker.processOneReply / worker.moderateOne / worker.run（cron 回调体）

import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import {
  AiCommentRaceHarness,
  READER,
} from './harness.mjs';

describe('A5 AI 评论写回竞态（真实 PB 0.22.48）', () => {
  const h = new AiCommentRaceHarness();
  let post = null;
  let reader = null;
  let trusted = null;
  let seq = 0;

  before(async () => {
    await h.start();
    reader = h.users.reader;
    trusted = h.users.trusted;
  });

  after(async () => {
    await h.stop();
  });

  /** 每个用例一份独立的已发布文章，避免 post 级别状态互相影响。 */
  async function freshPost(title = 'A5 race post') {
    seq += 1;
    post = await h.createPost({ title: `${title} #${seq}`, author: trusted.id });
    return post;
  }

  async function approvedComment(options = {}) {
    const target = post || (await freshPost());
    return h.createComment({
      postId: target.id,
      status: 'approved',
      content: 'A5 默认评论正文',
      authorName: READER.name,
      authorEmail: READER.email,
      authorUserId: reader.id,
      ...options,
    });
  }

  /**
   * 进入“模型等待中”状态：先清掉上一用例可能残留的挂起请求，再打开 hold，
   * 返回本次的 arrivals 基线（mock 的 arrivals 是整轮套件的累计值）。
   */
  async function beginHold() {
    const drained = await h.llm.drain();
    assert.equal(drained, 0, '上一用例不得留下挂起的模型请求');
    await h.llm.hold(true);
    return h.llm.state.arrivals;
  }

  /**
   * 人工编辑/删除期间若有写事务被模型等待占住，这里会超时；用它证明
   * “模型等待期间不持有写事务”（阈值取远大于本地写入的 8s）。
   */
  function assertWriteNotBlocked(elapsedMs, label) {
    assert.ok(elapsedMs < 8000, `${label}不得被模型等待的写事务阻塞（实际 ${elapsedMs}ms）`);
  }

  test('模型等待中人工编辑：人工正文保留、旧 AI 结果丢弃、不产生回复', async () => {
    await h.setAiSettings({ enabled: false });
    const target = await freshPost('A5 edit during model wait');
    const comment = await approvedComment({
      postId: target.id,
      content: 'A5 原始正文（模型等待期间会被人工编辑）',
    });
    await h.issueCode(reader.email);

    let result;
    try {
      const since = await beginHold();
      await h.resetRate();
      const workerPromise = h.workerReply({ commentId: comment.id, mode: 'manual' });
      // worker 已进入模型等待（mock 收到请求且仍挂起）后，才开始人工编辑。
      await h.llm.waitForArrivals(1, { since });
      const editStartedAt = Date.now();
      const edit = await h.editComment({
        id: comment.id,
        content: 'A5 人工编辑后的新正文',
        email: reader.email,
      });
      const editElapsedMs = Date.now() - editStartedAt;
      await h.llm.release();
      const worker = await workerPromise;
      result = { edit, editElapsedMs, worker };
    } finally {
      await h.llm.drain();
    }

    assert.equal(result.edit.status, 200, `模型等待期间人工编辑必须成功: ${result.edit.status} ${result.edit.text}`);
    // 模型等待期间不得持有写事务：人工写入必须在模型返回前完成。
    assertWriteNotBlocked(result.editElapsedMs, '模型等待期间的人工编辑');
    assert.equal(result.worker.outcome, 'skipped', `旧 AI 结果必须丢弃: ${JSON.stringify(result.worker)}`);
    assert.equal(result.worker.reason, 'stale', '丢弃原因必须是快照已过期');

    const raw = await h.rawComment(comment.id);
    assert.equal(raw.content, 'A5 人工编辑后的新正文', '人工正文不得被旧快照覆盖');
    // 非信任作者（Lv1）+ 人工审核默认开启 → A4 语义把正文变化转 pending。
    // 关键点：旧快照里是 approved，worker 绝不能把人工的 pending 覆盖回去。
    assert.equal(raw.status, 'pending', '人工编辑后的复审状态必须保留（不能被旧快照的 approved 覆盖）');
    assert.equal(raw.aiReplied, false, '丢弃旧结果时不得把已处理标记写回');
    const children = await h.aiChildren(comment.id);
    assert.equal(children.total, 0, `不得为旧正文创建 AI 回复: ${JSON.stringify(children.items)}`);
  });

  test('模型等待中人工删除：不创建回复、删除标记不被旧快照复活', async () => {
    await h.setAiSettings({ enabled: false });
    const target = await freshPost('A5 delete during model wait');
    const comment = await approvedComment({
      postId: target.id,
      content: 'A5 即将被人工删除的评论',
    });
    await h.issueCode(reader.email);

    let worker;
    let removal;
    try {
      const since = await beginHold();
      const workerPromise = h.workerReply({ commentId: comment.id, mode: 'manual' });
      await h.llm.waitForArrivals(1, { since });
      const deleteStartedAt = Date.now();
      removal = await h.deleteComment({ id: comment.id, email: reader.email });
      const deleteElapsedMs = Date.now() - deleteStartedAt;
      assertWriteNotBlocked(deleteElapsedMs, '模型等待期间的人工删除');
      await h.llm.release();
      worker = await workerPromise;
    } finally {
      await h.llm.drain();
    }

    assert.equal(removal.status, 200, `人工删除必须成功: ${removal.status} ${removal.text}`);
    assert.equal(worker.outcome, 'skipped', `删除后必须丢弃旧结果: ${JSON.stringify(worker)}`);
    assert.equal(worker.reason, 'deleted', '丢弃原因必须是父评论已删除');

    const raw = await h.rawComment(comment.id);
    assert.equal(raw.deleted, true, '人工删除不得被旧快照的 deleted=false 复活');
    assert.equal(raw.aiReplied, false, '已删除评论不得被写回已处理标记');
    const children = await h.aiChildren(comment.id);
    assert.equal(children.total, 0, `已删除评论不得生成 AI 回复: ${JSON.stringify(children.items)}`);
  });

  test('模型等待中人工审核拒绝：人工结论保留，AI 不覆盖状态与判定', async () => {
    await h.setAiSettings({ enabled: false });
    const target = await freshPost('A5 human reject during moderation');
    const comment = await h.createComment({
      postId: target.id,
      status: 'pending',
      content: 'A5 待审核评论（等待期间被人工判为垃圾）',
      authorName: READER.name,
      authorEmail: READER.email,
      authorUserId: reader.id,
    });

    let result;
    let human;
    try {
      const since = await beginHold();
      const workerPromise = h.workerModerate({ commentId: comment.id, mode: 'assist' });
      await h.llm.waitForArrivals(1, { since });
      human = await h.moderateAsHuman(comment.id, 'spam');
      await h.llm.release();
      result = await workerPromise;
    } finally {
      await h.llm.drain();
    }

    assert.equal(human.status, 'spam', '人工审核必须生效');
    assert.equal(result.verdict, 'skipped', `人工拒绝后 AI 判定必须丢弃: ${JSON.stringify(result)}`);

    const raw = await h.rawComment(comment.id);
    assert.equal(raw.status, 'spam', '人工拒绝状态不得被 AI 改回 approved');
    assert.equal(raw.aiModerated, false, '丢弃旧判定时不得写 ai_moderated');
    assert.equal(raw.aiVerdict, '', '丢弃旧判定时不得写 ai_verdict');
    assert.equal(raw.aiReason, '', '丢弃旧判定时不得写 ai_reason');
  });

  test('模型等待中人工编辑正文：审核判定丢弃，不写回旧正文与 ai_* 字段', async () => {
    await h.setAiSettings({ enabled: false });
    const target = await freshPost('A5 edit during moderation');
    const comment = await h.createComment({
      postId: target.id,
      status: 'pending',
      content: 'A5 原待审核正文',
      authorName: READER.name,
      authorEmail: READER.email,
      authorUserId: reader.id,
    });
    await h.issueCode(reader.email);

    let result;
    let edit;
    try {
      const since = await beginHold();
      const workerPromise = h.workerModerate({ commentId: comment.id, mode: 'assist' });
      await h.llm.waitForArrivals(1, { since });
      edit = await h.editComment({
        id: comment.id,
        content: 'A5 编辑后的待审核正文',
        email: reader.email,
      });
      await h.llm.release();
      result = await workerPromise;
    } finally {
      await h.llm.drain();
    }

    assert.equal(edit.status, 200, `模型等待期间人工编辑必须成功: ${edit.status} ${edit.text}`);
    assert.equal(result.verdict, 'skipped', `正文变化后旧判定必须丢弃: ${JSON.stringify(result)}`);

    const raw = await h.rawComment(comment.id);
    assert.equal(raw.content, 'A5 编辑后的待审核正文', '人工正文不得被旧快照覆盖');
    assert.equal(raw.aiVerdict, '', 'A4 编辑语义必须保持（历史判定失效）');
    assert.equal(raw.aiModerated, false, '新正文仍需重新审核');
  });

  test('手动触发与 cron 同时完成：只一条回复、父标记一次、通知至多一封', async () => {
    const target = await freshPost('A5 manual vs cron race');
    // 评论者必须不是文章作者（否则命中 worker 的 post-author 跳过分支）。
    const comment = await approvedComment({
      postId: target.id,
      content: 'A5 手动触发与 cron 并发的评论',
    });
    // 只让当前用例的评论成为候选（run() 的候选查询是全局的）。
    await h.request('POST', '/api/test/ai-comment-race/quiesce', { body: { protect: [comment.id] } });
    await h.resetRate();
    await h.setAiSettings({ enabled: true, commentMode: 'full_auto' });

    let manual;
    try {
      const since = await beginHold();
      const manualPromise = h.workerReply({ commentId: comment.id, mode: 'full_auto' });
      const cronPromise = h.runCron();
      const state = await h.llm.waitForArrivals(2, { since });
      assert.ok(state.waiting >= 2, `两个入口必须同时处于模型等待: ${JSON.stringify(state)}`);
      await h.llm.release();
      [manual] = await Promise.all([manualPromise, cronPromise]);
    } finally {
      await h.llm.drain();
      await h.setAiSettings({ enabled: false });
    }

    assert.ok(
      manual.outcome === 'created' || manual.outcome === 'skipped',
      `手动入口必须正常返回: ${JSON.stringify(manual)}`,
    );

    const children = await h.aiChildren(comment.id);
    assert.equal(children.total, 1, `AI 回复必须只有一条: ${JSON.stringify(children.items)}`);

    const raw = await h.rawComment(comment.id);
    assert.equal(raw.aiReplied, true, '父评论 ai_replied 必须落库一次');

    const outbox = await h.outboxRows('comment_reply:');
    const forParent = outbox.items.filter((item) => item.dedupeKey.endsWith(':parent:' + comment.id));
    assert.equal(forParent.length, 1, `全自动模式通知必须只入队一次: ${JSON.stringify(forParent)}`);
    assert.equal(forParent[0].recipient, reader.email, '通知收件人必须是被回复者');
  });

  test('并发双 worker（草稿模式）：只一条 pending 草稿、不入队通知', async () => {
    const target = await freshPost('A5 draft race');
    const comment = await approvedComment({
      postId: target.id,
      content: 'A5 草稿模式并发评论',
    });
    await h.request('POST', '/api/test/ai-comment-race/quiesce', { body: { protect: [comment.id] } });
    await h.resetRate();
    await h.setAiSettings({ enabled: true, commentMode: 'assist' });

    try {
      const since = await beginHold();
      const manualPromise = h.workerReply({ commentId: comment.id, mode: 'assist' });
      const cronPromise = h.runCron();
      await h.llm.waitForArrivals(2, { since });
      await h.llm.release();
      await Promise.all([manualPromise, cronPromise]);
    } finally {
      await h.llm.drain();
      await h.setAiSettings({ enabled: false });
    }

    const children = await h.aiChildren(comment.id);
    assert.equal(children.total, 1, `草稿模式下 AI 回复也必须只有一条: ${JSON.stringify(children.items)}`);
    assert.equal(children.items[0].status, 'pending', 'assist 模式的回复必须是待审核草稿');

    const outbox = await h.outboxRows('comment_reply:');
    const forParent = outbox.items.filter((item) => item.dedupeKey.endsWith(':parent:' + comment.id));
    assert.equal(forParent.length, 0, '草稿模式不得入队回复通知');
  });

  test('已有 AI 子评论且父标记未落库：只补父标记，不产生第二条回复', async () => {
    await h.setAiSettings({ enabled: false });
    const target = await freshPost('A5 existing ai child');
    const comment = await approvedComment({
      postId: target.id,
      content: 'A5 父标记缺失但已有 AI 子评论',
      aiReplied: false,
    });
    const existing = await h.createComment({
      postId: target.id,
      parentId: comment.id,
      isAi: true,
      status: 'approved',
      content: 'A5 历史 AI 回复',
      aiModerated: true,
      aiReplied: true,
    });

    const result = await h.workerReply({ commentId: comment.id, mode: 'manual' });
    assert.equal(result.outcome, 'skipped', `不得重复生成回复: ${JSON.stringify(result)}`);
    assert.equal(result.reason, 'existing-ai-child', '跳过原因必须是已有 AI 子评论');

    const children = await h.aiChildren(comment.id);
    assert.equal(children.total, 1, 'AI 回复必须仍只有一条');
    assert.equal(children.items[0].id, existing.id);
    assert.equal((await h.rawComment(comment.id)).aiReplied, true, '父标记必须补齐');
  });

  test('模型失败时不覆盖等待期间的人工编辑', async () => {
    await h.setAiSettings({ enabled: false });
    const target = await freshPost('A5 model failure during wait');
    const comment = await approvedComment({
      postId: target.id,
      content: 'A5 模型失败前的正文',
    });
    await h.issueCode(reader.email);

    let worker;
    try {
      const since = await beginHold();
      const workerPromise = h.workerReply({ commentId: comment.id, mode: 'manual' });
      await h.llm.waitForArrivals(1, { since });
      const edit = await h.editComment({
        id: comment.id,
        content: 'A5 模型失败后仍保留的人工正文',
        email: reader.email,
      });
      assert.equal(edit.status, 200, `人工编辑必须成功: ${edit.status} ${edit.text}`);
      // 放行时让 mock 返回 500：worker 进入失败标记分支。
      await h.llm.fail(true);
      await h.llm.release();
      worker = await workerPromise;
    } finally {
      await h.llm.fail(false);
      await h.llm.drain();
    }

    assert.equal(worker.outcome, 'failed', `模型失败必须如实回报: ${JSON.stringify(worker)}`);
    const raw = await h.rawComment(comment.id);
    assert.equal(raw.content, 'A5 模型失败后仍保留的人工正文', '失败标记不得把旧正文写回');
    assert.equal(raw.aiReplied, false, '失败标记不得写到已变化的人工记录上');
    assert.equal(raw.aiReason, '', '失败原因不得覆盖人工编辑后的空 ai_reason');
    assert.equal((await h.aiChildren(comment.id)).total, 0, '失败时不得创建回复');
  });

  test('显式重试（force）才允许在 ai_replied 已置位时补回复，且仍受子评论查重约束', async () => {
    await h.setAiSettings({ enabled: false });
    const target = await freshPost('A5 forced retry');
    const comment = await approvedComment({
      postId: target.id,
      content: 'A5 曾被 cron 跳过、需要显式重试的评论',
      aiReplied: true,
    });

    const skipped = await h.workerReply({ commentId: comment.id, mode: 'manual' });
    assert.equal(skipped.outcome, 'skipped', '非显式重试必须沿用已处理语义');
    assert.equal(skipped.reason, 'state', '跳过原因必须是状态已处理');

    const forced = await h.workerReply({ commentId: comment.id, mode: 'manual', force: true });
    assert.equal(forced.outcome, 'created', `显式重试必须生成回复: ${JSON.stringify(forced)}`);
    const children = await h.aiChildren(comment.id);
    assert.equal(children.total, 1, '显式重试只允许一条回复');

    const again = await h.workerReply({ commentId: comment.id, mode: 'manual', force: true });
    assert.equal(again.outcome, 'skipped', '已有 AI 子评论时重试也不得再插入');
    assert.equal((await h.aiChildren(comment.id)).total, 1, '重试后仍只有一条 AI 回复');
  });

  test('跳过分支不写回过时父记录：人工删除不被 backlog 标记复活', async () => {
    await h.setAiSettings({ enabled: false });
    const target = await freshPost('A5 stale backlog marker');
    const comment = await approvedComment({
      postId: target.id,
      content: 'A5 旧快照 + 人工删除',
    });

    // 把评论改成 2020 年：cutoff=1 小时前 → 稳定命中 backlog 跳过分支
    // （该分支要写 ai_replied 标记；用同一毫秒的 Date.now() 会与 created 相等而落空）。
    await h.ageComment(comment.id, '2020-01-01 00:00:00.000Z');
    const result = await h.workerReplyStale({
      commentId: comment.id,
      mutate: 'delete',
      mode: 'manual',
      cutoffMs: Date.now() - 60 * 60 * 1000,
    });
    assert.equal(result.outcome, 'skipped', `backlog 必须跳过: ${JSON.stringify(result)}`);
    assert.equal(result.reason, 'backlog', '跳过原因必须是 backlog');

    const raw = await h.rawComment(comment.id);
    assert.equal(raw.deleted, true, '跳过分支不得把旧快照的 deleted=false 写回');
    assert.equal(raw.aiReplied, false, '已删除评论不得被写入已处理标记');
  });

  test('模型前就已过期的快照：模型返回后仍按新正文丢弃旧结果', async () => {
    await h.setAiSettings({ enabled: false });
    const target = await freshPost('A5 stale snapshot edit');
    const comment = await approvedComment({
      postId: target.id,
      content: 'A5 快照读取时的旧正文',
    });

    const result = await h.workerReplyStale({ commentId: comment.id, mutate: 'edit', mode: 'manual' });
    assert.equal(result.outcome, 'skipped', `旧快照结果必须丢弃: ${JSON.stringify(result)}`);
    assert.equal(result.reason, 'stale', '丢弃原因必须是快照已过期');

    const raw = await h.rawComment(comment.id);
    assert.equal(raw.content, '并发人工编辑后的正文', '并发人工正文必须保留');
    assert.equal((await h.aiChildren(comment.id)).total, 0, '不得为旧正文创建回复');
  });

  test('并发双审核：只有一次判定真正写回，另一条在事务内按状态跳过', async () => {
    await h.setAiSettings({ enabled: false });
    const target = await freshPost('A5 moderation race');
    const comment = await h.createComment({
      postId: target.id,
      status: 'pending',
      content: 'A5 双路并发审核评论',
      authorName: READER.name,
      authorEmail: READER.email,
      authorUserId: reader.id,
    });

    let first;
    let second;
    try {
      const since = await beginHold();
      const a = h.workerModerate({ commentId: comment.id, mode: 'assist' });
      const b = h.workerModerate({ commentId: comment.id, mode: 'assist' });
      await h.llm.waitForArrivals(2, { since });
      await h.llm.release();
      [first, second] = await Promise.all([a, b]);
    } finally {
      await h.llm.drain();
    }

    const verdicts = [first.verdict, second.verdict].sort();
    assert.deepEqual(verdicts, ['approve', 'skipped'], `只有一次判定允许写回: ${JSON.stringify(verdicts)}`);

    const raw = await h.rawComment(comment.id);
    assert.equal(raw.aiModerated, true, '审核结论必须落库');
    assert.equal(raw.aiVerdict, 'approve', '落库结论来自真正写回的那次调用');
    assert.equal(raw.status, 'approved', 'assist 模式自动通过');
  });

  test('全自动回复通知复用去重键：重复触发不再新增队列行', async () => {
    await h.setAiSettings({ enabled: false });
    const target = await freshPost('A5 notify dedupe');
    const comment = await approvedComment({
      postId: target.id,
      content: 'A5 通知去重评论',
    });
    await h.resetRate();

    const first = await h.workerReply({ commentId: comment.id, mode: 'full_auto' });
    assert.equal(first.outcome, 'created', `首次必须生成回复: ${JSON.stringify(first)}`);
    assert.equal(first.notify, 'queued', '首次必须确认入队');
    const before = await h.outboxRows('comment_reply:');
    const firstRows = before.items.filter((item) => item.dedupeKey.endsWith(':parent:' + comment.id));
    assert.equal(firstRows.length, 1, `首次必须恰好一封通知: ${JSON.stringify(firstRows)}`);

    await h.workerReply({ commentId: comment.id, mode: 'full_auto', force: true });
    await h.workerReply({ commentId: comment.id, mode: 'full_auto', force: true });

    const after = await h.outboxRows('comment_reply:');
    const afterRows = after.items.filter((item) => item.dedupeKey.endsWith(':parent:' + comment.id));
    assert.equal(afterRows.length, 1, `重复触发不得新增通知: ${JSON.stringify(afterRows)}`);
    assert.equal(afterRows[0].dedupeKey, firstRows[0].dedupeKey, '必须复用同一去重键');
    assert.equal((await h.aiChildren(comment.id)).total, 1, '重复触发不得新增回复');
  });
});
