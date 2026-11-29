// A3 真实 PocketBase 0.22.48 回归：评论回复楼层深度、父评论约束与循环父链。
//
// 运行：node scripts/test-comment-replies.mjs --pb /tmp/o2-verify-tools/pb/pocketbase
//
// 口径（与计划 2026-11-28-backend-reliability-and-performance.md 第 35–39 行一致）：
//   * 顶层评论 = 第 1 层；子评论深度 = 父评论深度 + 1；
//   * 第 2–5 层回复必须可创建，第 6 层必须是明确的业务拒绝（4xx + 错误码），
//     不能是 500，也不能静默落库；
//   * 父评论必须与请求 post_id 同文章、status=approved、deleted=false；
//     待审核 / 垃圾 / 已删除 / 跨文章 / 不存在的父评论一律拒绝；
//   * 循环 parent_id 必须在有限时间内返回业务拒绝，不得卡死实例；
//   * ai_comment_worker 与 validate_comment 使用同一深度上限与同一父链解析实现。

import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { CommentRepliesHarness, errorCodeOf } from './harness.mjs';

describe('A3 评论回复：楼层深度与父链（真实 PB 0.22.48）', () => {
  /** @type {CommentRepliesHarness} */
  let h;
  let postA;
  let postB;

  before(async () => {
    h = new CommentRepliesHarness();
    await h.start();
    postA = await h.createPost({ title: 'A3 post A' });
    postB = await h.createPost({ title: 'A3 post B' });
  });

  after(async () => {
    if (h) await h.stop();
  });

  test('第 2–5 层回复逐层可创建（顶层为第 1 层）', async () => {
    await h.resetRate();
    const first = await h.submitComment({ postId: postA.id, content: 'A3 L1 顶层评论' });
    assert.equal(first.status, 200, `第 1 层创建失败: ${first.status} ${first.text}`);
    assert.equal(first.json.parent_id || '', '', '第 1 层不应有 parent_id');
    assert.equal(first.json.status, 'approved', 'Lv3 账号的评论应直接通过审核');

    let parentId = first.json.id;
    const chain = [first.json.id];
    for (let layer = 2; layer <= 5; layer++) {
      // 每个用例步骤前清零限流桶（策略阈值本身不改）：comment_email 为 3/60s，
      // 同邮箱连续 4 次评论会被限流，测试需要隔离桶而不是放宽策略。
      await h.resetRate();
      const reply = await h.submitComment({
        postId: postA.id,
        parentId,
        content: `A3 第 ${layer} 层回复`,
      });
      assert.equal(reply.status, 200, `第 ${layer} 层回复必须可创建: ${reply.status} ${reply.text}`);
      assert.equal(reply.json.parent_id, parentId, `第 ${layer} 层的 parent_id 必须指向上一层`);
      assert.equal(reply.json.status, 'approved', `第 ${layer} 层回复应直接通过审核`);
      parentId = reply.json.id;
      chain.push(parentId);
    }

    // 落库证据：每一层都真实存在且父链连续。
    const stored = await h.listComments(`post_id = "${postA.id}"`);
    const byId = new Map(stored.items.map((item) => [item.id, item]));
    assert.equal(chain.length, 5);
    for (let index = 0; index < chain.length; index++) {
      const record = byId.get(chain[index]);
      assert.ok(record, `第 ${index + 1} 层评论未落库: ${chain[index]}`);
      if (index === 0) assert.equal(record.parent_id || '', '', '第 1 层 parent_id 应为空');
      else assert.equal(record.parent_id, chain[index - 1], `第 ${index + 1} 层父链不连续`);
    }
  });

  test('第 6 层被业务拒绝（400 + COMMENT_DEPTH_LIMIT），不是 500', async () => {
    await h.resetRate();
    const ids = await h.createChain({ postId: postA.id, depth: 5 });
    const parentId = ids[4];
    const before = await h.listComments(`parent_id = "${parentId}"`);

    const response = await h.submitComment({
      postId: postA.id,
      parentId,
      content: 'A3 第 6 层回复（应被拒绝）',
    });

    assert.notEqual(response.status, 500, `第 6 层不能以 500 失败: ${response.text}`);
    assert.equal(response.status, 400, `第 6 层必须是业务校验拒绝: ${response.status} ${response.text}`);
    assert.equal(
      errorCodeOf(response.json),
      'COMMENT_DEPTH_LIMIT',
      `第 6 层必须返回稳定错误码 COMMENT_DEPTH_LIMIT，实际响应: ${response.text}`,
    );
    assert.ok(
      typeof response.json.message === 'string' && response.json.message.trim().length > 0,
      `第 6 层拒绝必须带可读信息: ${response.text}`,
    );

    const after = await h.listComments(`parent_id = "${parentId}"`);
    assert.equal(after.totalItems, before.totalItems, '第 6 层不得落库');
  });

  test('跨文章父评论被拒绝（COMMENT_PARENT_CROSS_POST）', async () => {
    await h.resetRate();
    const parentOnB = await h.createDaoComment({ postId: postB.id, status: 'approved' });
    const response = await h.submitComment({
      postId: postA.id,
      parentId: parentOnB.id,
      content: 'A3 跨文章回复（应被拒绝）',
    });
    assert.notEqual(response.status, 500, `跨文章父评论不能以 500 失败: ${response.text}`);
    assert.equal(response.status, 400, `跨文章父评论必须是业务拒绝: ${response.status} ${response.text}`);
    assert.equal(errorCodeOf(response.json), 'COMMENT_PARENT_CROSS_POST', `实际响应: ${response.text}`);
    const children = await h.listComments(`parent_id = "${parentOnB.id}"`);
    assert.equal(children.totalItems, 0, '跨文章回复不得落库');
  });

  test('未审核 / 垃圾 / 已删除父评论均被拒绝', async () => {
    const cases = [
      { status: 'pending', deleted: false, code: 'COMMENT_PARENT_NOT_APPROVED', label: '待审核' },
      { status: 'spam', deleted: false, code: 'COMMENT_PARENT_SPAM', label: '垃圾' },
      { status: 'approved', deleted: true, code: 'COMMENT_PARENT_DELETED', label: '已删除' },
    ];
    // 累积所有子用例的失败（而不是首个失败即停），RED 日志才能一次看到三类父评论的真实行为。
    const problems = [];
    for (const item of cases) {
      await h.resetRate();
      const parent = await h.createDaoComment({
        postId: postA.id,
        status: item.status,
        deleted: item.deleted,
      });
      const response = await h.submitComment({
        postId: postA.id,
        parentId: parent.id,
        content: `A3 回复${item.label}父评论（应被拒绝）`,
      });
      if (response.status === 500) {
        problems.push(`${item.label}父评论以 500 失败: ${response.text}`);
      } else if (response.status !== 400) {
        problems.push(`${item.label}父评论应为 400，实际 ${response.status}: ${response.text}`);
      } else if (errorCodeOf(response.json) !== item.code) {
        problems.push(`${item.label}父评论错误码应为 ${item.code}，实际 ${errorCodeOf(response.json)}: ${response.text}`);
      }
      const children = await h.listComments(`parent_id = "${parent.id}"`);
      if (children.totalItems !== 0) {
        problems.push(`${item.label}父评论下不得落库回复，实际 ${children.totalItems} 条`);
      }
    }
    assert.equal(problems.length, 0, problems.join('\n'));

    await h.resetRate();
    const missing = await h.submitComment({
      postId: postA.id,
      parentId: 'aaaaaaaaaaaaaaa',
      content: 'A3 回复不存在的父评论（应被拒绝）',
    });
    assert.notEqual(missing.status, 500, `不存在的父评论不能以 500 失败: ${missing.text}`);
    assert.equal(missing.status, 400, `不存在的父评论必须是 400: ${missing.status} ${missing.text}`);
    // PB 0.22 的 relation 字段校验先于 before-create 钩子执行，通常返回
    // validation_missing_rel_records；钩子里的 COMMENT_PARENT_NOT_FOUND 是同一约束的
    // 兜底（记录在校验与钩子之间被删除的竞态）。两者都是 400 业务拒绝。
    const missingCode = errorCodeOf(missing.json)
      || (missing.json && missing.json.data && missing.json.data.parent_id && missing.json.data.parent_id.code)
      || null;
    assert.ok(
      missingCode === 'COMMENT_PARENT_NOT_FOUND' || missingCode === 'validation_missing_rel_records',
      `不存在的父评论必须返回明确的校验码，实际: ${missing.text}`,
    );
    const missingChildren = await h.listComments(`parent_id = "aaaaaaaaaaaaaaa"`);
    assert.equal(missingChildren.totalItems, 0, '不存在的父评论下不得落库回复');
  });

  test('循环 parent_id 在时限内被业务拒绝且实例仍健康', async () => {
    await h.resetRate();
    const ids = await h.createChain({ postId: postA.id, depth: 2 });
    await h.setParent(ids[0], ids[1]);
    await h.setParent(ids[1], ids[0]);

    const startedAt = Date.now();
    const response = await h.submitComment({
      postId: postA.id,
      parentId: ids[0],
      content: 'A3 循环父链回复（应被拒绝）',
    });
    const elapsedMs = Date.now() - startedAt;

    assert.ok(elapsedMs < 10000, `循环 parent_id 必须在 10s 内返回（实际 ${elapsedMs}ms）`);
    assert.notEqual(response.status, 500, `循环 parent_id 不能以 500 失败: ${response.text}`);
    assert.equal(response.status, 400, `循环 parent_id 必须是业务拒绝: ${response.status} ${response.text}`);
    assert.equal(errorCodeOf(response.json), 'COMMENT_PARENT_CYCLE', `实际响应: ${response.text}`);
    assert.equal(await h.healthOk(), true, '循环 parent_id 不得拖垮实例');

    // 自环（parent_id 指向自身）同样必须被有限时间内的业务拒绝拦下。
    await h.resetRate();
    const self = await h.createDaoComment({ postId: postA.id, status: 'approved' });
    await h.setParent(self.id, self.id);
    const selfStartedAt = Date.now();
    const selfResponse = await h.submitComment({
      postId: postA.id,
      parentId: self.id,
      content: 'A3 自环父链回复（应被拒绝）',
    });
    const selfElapsedMs = Date.now() - selfStartedAt;
    assert.ok(selfElapsedMs < 10000, `自环 parent_id 必须在 10s 内返回（实际 ${selfElapsedMs}ms）`);
    assert.equal(selfResponse.status, 400, `自环 parent_id 必须是 400: ${selfResponse.status} ${selfResponse.text}`);
    assert.equal(errorCodeOf(selfResponse.json), 'COMMENT_PARENT_CYCLE', `实际响应: ${selfResponse.text}`);
  });

  test('ai_comment_worker 与 validate_comment 使用同一深度上限与父链解析', async () => {
    const policy = await h.workerPolicy();
    assert.equal(policy.maxDepth, 5, 'worker 必须导出共享的 MAX_NESTING_DEPTH=5');
    assert.equal(policy.hasResolver, true, 'worker 必须导出共享父链解析函数 resolveCommentThread');

    const chain = await h.createChain({ postId: postA.id, depth: 6 });

    const layer4 = await h.thread(chain[3]);
    assert.equal(layer4.status, 200, `父链解析失败: ${layer4.status} ${layer4.text}`);
    assert.equal(layer4.json.thread.depth, 4, '第 4 层评论的深度应为 4');
    assert.equal(layer4.json.thread.cycle, false);
    assert.equal(layer4.json.maxDepth, 5, '解析结果必须携带同一条深度上限');

    const layer5 = await h.thread(chain[4]);
    assert.equal(layer5.json.thread.depth, 5, '第 5 层评论的深度应为 5');

    const layer6 = await h.thread(chain[5]);
    assert.equal(layer6.json.thread.depth, 6, '第 6 层历史数据的深度应为 6');

    // 第 4 层仍可回复（生成第 5 层）：会进入 AI 阶段，因未配置 AI 而失败 ——
    // 关键证据是它没有被 depth-limit 跳过。
    const reply4 = await h.workerReply(chain[3]);
    assert.equal(reply4.outcome, 'failed', `第 4 层应通过深度检查进入生成阶段: ${JSON.stringify(reply4)}`);
    assert.notEqual(reply4.reason, 'depth-limit', '第 4 层不应被深度上限跳过');

    // 第 5、6 层生成回复会把楼层推到 6 层以上 → worker 必须跳过（与 validate 同一上限）。
    const reply5 = await h.workerReply(chain[4]);
    assert.equal(reply5.outcome, 'skipped', `第 5 层必须跳过: ${JSON.stringify(reply5)}`);
    assert.equal(reply5.reason, 'depth-limit', '第 5 层跳过原因应为 depth-limit');

    const reply6 = await h.workerReply(chain[5]);
    assert.equal(reply6.outcome, 'skipped', `第 6 层必须跳过: ${JSON.stringify(reply6)}`);
    assert.equal(reply6.reason, 'depth-limit', '第 6 层跳过原因应为 depth-limit');

    // 循环父链：worker 必须在深度上限内检测到环，而不是靠步数上限耗尽后误判深度。
    const cycle = await h.createChain({ postId: postA.id, depth: 2 });
    await h.setParent(cycle[0], cycle[1]);
    await h.setParent(cycle[1], cycle[0]);
    const cycleThread = await h.thread(cycle[0]);
    assert.equal(cycleThread.json.thread.cycle, true, `循环父链应被标记: ${cycleThread.text}`);
    assert.ok(cycleThread.json.thread.depth <= 6, '循环父链的深度必须收敛在深度上限附近');

    const cycleStartedAt = Date.now();
    const cycleReply = await h.workerReply(cycle[0]);
    assert.ok(Date.now() - cycleStartedAt < 10000, '循环父链的 worker 路径不得卡死');
    assert.equal(cycleReply.outcome, 'skipped', `循环父链必须跳过: ${JSON.stringify(cycleReply)}`);
    assert.equal(cycleReply.reason, 'cycle', '循环父链跳过原因应为 cycle');
  });
});
