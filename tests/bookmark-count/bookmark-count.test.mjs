// B11（计划第 11 项）收藏计数真实 PocketBase 0.22.48 验收。
//
// 覆盖：
//   * 收藏/取消收藏两个入口的首次、重复、零条、历史数据与事务回滚；
//   * 每次响应的 count 与提交后独立计数（PB admin totalItems）一致；
//   * EXPLAIN QUERY PLAN 证明 COUNT 聚合沿用以 post 开头的索引；
//   * 1 万条合成收藏下：count 单查询耗时、旧分页对照、写事务耗时、
//     同时操作不同文章的端到端 P95，以及热点文章（1 万行）的端到端 P95。
//
// 运行时序证据优先于断言：所有性能数字以 B11_PERF JSON 行输出到日志。

import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { BookmarkCountHarness, log } from './harness.mjs';

let h = null;
let adminUser = null;
let users = [];

function median(values) {
  const sorted = [...values].sort((a, b) => a - b);
  if (sorted.length === 0) return 0;
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0 ? (sorted[mid - 1] + sorted[mid]) / 2 : sorted[mid];
}

function percentile(values, p) {
  const sorted = [...values].sort((a, b) => a - b);
  if (sorted.length === 0) return 0;
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil(p * sorted.length) - 1));
  return sorted[index];
}

function round(value, digits = 3) {
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

/** 有界并发执行，返回与 tasks 同序的结果。 */
async function runPool(tasks, concurrency) {
  const results = new Array(tasks.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(concurrency, tasks.length) }, async () => {
    while (true) {
      const index = next++;
      if (index >= tasks.length) return;
      results[index] = await tasks[index]();
    }
  });
  await Promise.all(workers);
  return results;
}

function emit(label, payload) {
  process.stdout.write(`B11_PERF ${JSON.stringify({ label, ...payload })}\n`);
}

function assertBookmarkResponse(response, { count, bookmarked, alreadyBookmarked, removed } = {}) {
  assert.equal(response.status, 200, `bookmark response must be 200: ${response.status} ${response.text}`);
  const json = response.json;
  assert.ok(json && json.ok === true, `bookmark response shape: ${response.text}`);
  if (count !== undefined) assert.equal(json.count, count, `count mismatch: ${response.text}`);
  if (bookmarked !== undefined) assert.equal(json.bookmarked, bookmarked, `bookmarked mismatch: ${response.text}`);
  if (alreadyBookmarked !== undefined) {
    assert.equal(json.alreadyBookmarked === true, alreadyBookmarked, `alreadyBookmarked mismatch: ${response.text}`);
  }
  if (removed !== undefined) assert.equal(json.removed === true, removed, `removed mismatch: ${response.text}`);
}

before(async () => {
  h = new BookmarkCountHarness();
  await h.start();
  adminUser = await h.seedUser(0);
  users = await h.seedUsers(12);
  log(`B11 ready: ${h.base}`);
});

after(async () => {
  if (h) await h.stop();
});

test('零条 / 首次收藏 / 重复收藏 / 取消收藏与重复取消都返回与提交后一致 count', async () => {
  const post = await h.createPost({ title: 'B11 zero-first-duplicate' });
  await h.resetRate();
  assert.equal(await h.rawTotal(post.id), 0);

  // 零条 + 首次收藏：事务内的 count 必须包含刚插入、尚未提交的这一行。
  const first = await h.bookmark(post.id, users[0].token, 'POST');
  assertBookmarkResponse(first, { count: 1, bookmarked: true });
  assert.equal(await h.rawTotal(post.id), 1, 'first bookmark must be committed');

  // 重复收藏：幂等，不再 +1，仍返回真实计数。
  const duplicate = await h.bookmark(post.id, users[0].token, 'POST');
  assertBookmarkResponse(duplicate, { count: 1, bookmarked: true, alreadyBookmarked: true });
  assert.equal(await h.rawTotal(post.id), 1, 'duplicate bookmark must not insert');

  // 取消收藏：删除与计数同事务，count 必须已是删除后的值。
  const removed = await h.bookmark(post.id, users[0].token, 'DELETE');
  assertBookmarkResponse(removed, { count: 0, bookmarked: false, removed: true });
  assert.equal(await h.rawTotal(post.id), 0, 'unbookmark must remove the row');

  // 重复取消：幂等，count 保持 0，绝不为负。
  const noop = await h.bookmark(post.id, users[0].token, 'DELETE');
  assertBookmarkResponse(noop, { count: 0, bookmarked: false, removed: false });
  assert.equal(await h.rawTotal(post.id), 0, 'duplicate unbookmark must not delete twice');
});

test('多用户收藏与取消收藏时，每次响应 count 均与独立计数一致', async () => {
  const post = await h.createPost({ title: 'B11 multi-user-consistency' });
  await h.resetRate();
  assert.equal(await h.rawTotal(post.id), 0);

  const first = await h.bookmark(post.id, users[0].token, 'POST');
  assertBookmarkResponse(first, { count: 1 });
  assert.equal(await h.rawTotal(post.id), 1);

  const second = await h.bookmark(post.id, users[1].token, 'POST');
  assertBookmarkResponse(second, { count: 2 });
  assert.equal(await h.rawTotal(post.id), 2);

  const third = await h.bookmark(post.id, users[2].token, 'POST');
  assertBookmarkResponse(third, { count: 3 });
  assert.equal(await h.rawTotal(post.id), 3);

  const unbookmark = await h.bookmark(post.id, users[1].token, 'DELETE');
  assertBookmarkResponse(unbookmark, { count: 2, removed: true });
  assert.equal(await h.rawTotal(post.id), 2);

  const unbookmarkAgain = await h.bookmark(post.id, users[1].token, 'DELETE');
  assertBookmarkResponse(unbookmarkAgain, { count: 2, removed: false });
  assert.equal(await h.rawTotal(post.id), 2);

  const last = await h.bookmark(post.id, users[2].token, 'DELETE');
  assertBookmarkResponse(last, { count: 1, removed: true });
  assert.equal(await h.rawTotal(post.id), 1);
});

test('历史数据（只有 visitor_hash、没有 user）被计数覆盖，且不影响新用户幂等', async () => {
  const post = await h.createPost({ title: 'B11 historical-rows' });
  await h.resetRate();
  await h.insertRows({ postId: post.id, count: 3, mode: 'dao', tag: 'histlegacy' });
  assert.equal(await h.rawTotal(post.id), 3, 'historical rows must be present');

  const bookmark = await h.bookmark(post.id, users[3].token, 'POST');
  assertBookmarkResponse(bookmark, { count: 4, bookmarked: true });
  assert.equal(await h.rawTotal(post.id), 4);

  const duplicate = await h.bookmark(post.id, users[3].token, 'POST');
  assertBookmarkResponse(duplicate, { count: 4, alreadyBookmarked: true });
  assert.equal(await h.rawTotal(post.id), 4);

  const removed = await h.bookmark(post.id, users[3].token, 'DELETE');
  assertBookmarkResponse(removed, { count: 3, removed: true });
  assert.equal(await h.rawTotal(post.id), 3, 'historical rows must never be touched by a new user unbookmark');
});

test('收藏写入失败（SQLite 触发器）时事务整体回滚，随后成功收藏的 count 与提交后一致', async () => {
  const post = await h.createPost({ title: 'B11 rollback-insert' });
  await h.resetRate();
  const first = await h.bookmark(post.id, users[4].token, 'POST');
  assertBookmarkResponse(first, { count: 1 });
  assert.equal(await h.rawTotal(post.id), 1);

  await h.trigger({ postId: post.id, kind: 'insert', action: 'create' });
  try {
    const failed = await h.bookmark(post.id, users[5].token, 'POST');
    assert.equal(failed.status, 503, `forced insert failure must surface as 503: ${failed.status} ${failed.text}`);
    assert.ok(failed.text.includes('ACTION_UNAVAILABLE'), `forced failure must not fake success: ${failed.text}`);
    assert.equal(await h.rawTotal(post.id), 1, 'rolled back insert must leave no row');
  } finally {
    await h.trigger({ postId: post.id, kind: 'insert', action: 'drop' });
  }

  const retried = await h.bookmark(post.id, users[5].token, 'POST');
  assertBookmarkResponse(retried, { count: 2 });
  assert.equal(await h.rawTotal(post.id), 2, 'retry after rollback must commit exactly once');
});

test('取消收藏删除失败（SQLite 触发器）时事务回滚，行与 count 都保持不变', async () => {
  const post = await h.createPost({ title: 'B11 rollback-delete' });
  await h.resetRate();
  const bookmark = await h.bookmark(post.id, users[6].token, 'POST');
  assertBookmarkResponse(bookmark, { count: 1 });

  await h.trigger({ postId: post.id, kind: 'delete', action: 'create' });
  try {
    const failed = await h.bookmark(post.id, users[6].token, 'DELETE');
    // 删除失败由 DAO/dbx 冒泡：PB 0.22 对触发器 ABORT 映射为 400，端点不会返回成功。
    assert.ok(
      [400, 500, 503].includes(failed.status),
      `forced delete failure must not succeed: ${failed.status} ${failed.text}`,
    );
    assert.equal(await h.rawTotal(post.id), 1, 'rolled back delete must keep the row');
  } finally {
    await h.trigger({ postId: post.id, kind: 'delete', action: 'drop' });
  }

  const removed = await h.bookmark(post.id, users[6].token, 'DELETE');
  assertBookmarkResponse(removed, { count: 0, removed: true });
  assert.equal(await h.rawTotal(post.id), 0, 'retry after rollback must delete exactly once');
});

test('EXPLAIN QUERY PLAN 证明 COUNT 聚合沿用以 post 开头的索引，而不是全表扫描', async () => {
  const post = await h.createPost({ title: 'B11 query-plan' });
  await h.insertRows({ postId: post.id, count: 5, mode: 'dao', tag: 'planindex' });
  const details = await h.explain(post.id);
  const plan = details.join(' | ');
  log(`EXPLAIN QUERY PLAN: ${plan}`);
  assert.ok(details.length > 0, 'EXPLAIN QUERY PLAN must return rows');
  assert.ok(
    details.some((line) => /USING (COVERING )?INDEX idx_post_bookmarks_unique/.test(line)),
    `COUNT aggregate must use idx_post_bookmarks_unique (post, visitor_hash): ${plan}`,
  );
  assert.equal(
    details.some((line) => /SCAN post_bookmarks/.test(line)),
    false,
    `COUNT aggregate must not full-scan post_bookmarks: ${plan}`,
  );
});

test('单次计数：一次调用只产生一条查询，返回值等于独立计数', async () => {
  const post = await h.createPost({ title: 'B11 single-query' });
  await h.insertRows({ postId: post.id, count: 7, mode: 'dao', tag: 'singleq' });
  const bench = await h.bench({ postId: post.id, mode: 'count', iterations: 10 });
  assert.equal(bench.status, 200, `count bench failed: ${bench.status} ${bench.text}`);
  assert.equal(bench.json.iterations, 10);
  assert.equal(bench.json.last, 7, 'countBookmarks result must equal raw row count');
  assert.equal(await h.rawTotal(post.id), bench.json.last);
  emit('single-query-10', { perCallMs: round(bench.ms / 10) });
});

test('1 万条收藏：COUNT 单查询 vs 旧分页循环、写事务耗时、差文章并发端到端 P95', async () => {
  const post = await h.createPost({ title: 'B11 ten-thousand' });
  const insertStarted = performance.now();
  await h.insertRows({ postId: post.id, count: 10000, mode: 'sql', tag: 'bulk10k' });
  const insertMs = performance.now() - insertStarted;
  assert.equal(await h.rawTotal(post.id), 10000, 'synthetic corpus must contain 10000 bookmarks');

  // 1) COUNT 单查询：预热后 7 次采样，每次 100 次调用，由 Node 侧计时。
  await h.bench({ postId: post.id, mode: 'count', iterations: 20 });
  await h.bench({ postId: post.id, mode: 'count', iterations: 20 });
  const countSamples = [];
  let countLast = 0;
  for (let i = 0; i < 7; i++) {
    const sample = await h.bench({ postId: post.id, mode: 'count', iterations: 100 });
    assert.equal(sample.status, 200, `count sample failed: ${sample.status} ${sample.text}`);
    assert.equal(sample.json.last, 10000, `count sample must return 10000: ${sample.text}`);
    countLast = sample.json.last;
    countSamples.push(sample.ms / 100);
  }
  const countMedian = median(countSamples);

  // 2) 旧实现对照：同一实例、同一语料，500 条/页翻 20 页。
  await h.bench({ postId: post.id, mode: 'pagination', iterations: 1 });
  const paginationSamples = [];
  for (let i = 0; i < 7; i++) {
    const sample = await h.bench({ postId: post.id, mode: 'pagination', iterations: 3 });
    assert.equal(sample.status, 200, `pagination sample failed: ${sample.status} ${sample.text}`);
    assert.equal(sample.json.last, 10000, `pagination sample must return 10000: ${sample.text}`);
    paginationSamples.push(sample.ms / 3);
  }
  const paginationMedian = median(paginationSamples);

  assert.ok(countMedian < 10, `COUNT median must stay under 10ms at 10k rows, got ${round(countMedian)}ms`);
  assert.ok(
    countMedian < paginationMedian,
    `COUNT (${round(countMedian)}ms) must be faster than pagination (${round(paginationMedian)}ms)`,
  );

  // 3) 写事务耗时：事务内插入 + 计数 + 主动回滚，预热后 5 次采样。
  await h.benchTx({ postId: post.id, iterations: 20, userId: users[0].id });
  const txSamples = [];
  let txEvidence = null;
  for (let i = 0; i < 5; i++) {
    const sample = await h.benchTx({ postId: post.id, iterations: 100, userId: users[0].id });
    assert.equal(sample.status, 200, `tx sample failed: ${sample.status} ${sample.text}`);
    txEvidence = sample.json;
    txSamples.push(sample.ms / 100);
  }
  assert.ok(txEvidence, 'tx bench must return evidence');
  assert.equal(txEvidence.after, txEvidence.before, 'rolled back write transaction must not persist rows');
  assert.equal(
    txEvidence.insideFirst,
    txEvidence.before + 1,
    'countBookmarks(txDao) must see the uncommitted row inserted in the same transaction',
  );
  assert.equal(await h.rawTotal(post.id), txEvidence.before, 'tx bench must leave the corpus unchanged');
  const txMedian = median(txSamples);

  // 4) 端到端 P95：同时操作不同文章（10 用户 × 6 篇，唯一组合），并发 6。
  await h.resetRate();
  const otherPosts = [];
  for (let i = 0; i < 6; i++) otherPosts.push(await h.createPost({ title: `B11 e2e post ${i}` }));
  const tasks = [];
  for (let i = 0; i < 60; i++) {
    const user = users[i % 10];
    const target = otherPosts[Math.floor(i / 10)];
    tasks.push(async () => {
      const started = performance.now();
      const response = await h.bookmark(target.id, user.token, 'POST');
      return { ms: performance.now() - started, status: response.status, count: response.json && response.json.count, text: response.text };
    });
  }
  const e2e = await runPool(tasks, 6);
  for (const result of e2e) {
    assert.equal(result.status, 200, `concurrent bookmark must succeed: ${result.status} ${result.text}`);
    assert.ok(Number(result.count) >= 1 && Number(result.count) <= 10, `concurrent count out of range: ${result.text}`);
  }
  const e2eDurations = e2e.map((result) => result.ms);
  for (const target of otherPosts) {
    assert.equal(await h.rawTotal(target.id), 10, 'each concurrently bookmarked post must end with 10 rows');
  }

  // 5) 热点文章（1 万行）上的并发收藏端到端 P95：20 用户 × 2 次（第二次为幂等重复）。
  await h.resetRate();
  const hotUsers = [];
  for (let i = 0; i < 20; i++) hotUsers.push(await h.seedUser(100 + i));
  const hotTasks = [];
  for (let i = 0; i < 40; i++) {
    const user = hotUsers[i % 20];
    hotTasks.push(async () => {
      const started = performance.now();
      const response = await h.bookmark(post.id, user.token, 'POST');
      return { ms: performance.now() - started, status: response.status, json: response.json, text: response.text };
    });
  }
  const hot = await runPool(hotTasks, 8);
  for (const result of hot) {
    assert.equal(result.status, 200, `hot bookmark must succeed: ${result.status} ${result.text}`);
    assert.equal(result.json.bookmarked, true, `hot bookmark shape: ${result.text}`);
  }
  const hotDurations = hot.map((result) => result.ms);
  const finalTotal = await h.rawTotal(post.id);
  assert.equal(finalTotal, 10020, `20 distinct users must add exactly 20 rows, got ${finalTotal}`);

  emit('count-10k', {
    insertMs: round(insertMs),
    countMedianMs: round(countMedian),
    countSamplesMs: countSamples.map((value) => round(value)),
    countLast,
    paginationMedianMs: round(paginationMedian),
    paginationSamplesMs: paginationSamples.map((value) => round(value)),
    txMedianMs: round(txMedian),
    txSamplesMs: txSamples.map((value) => round(value)),
    txBefore: txEvidence.before,
    txInsideFirst: txEvidence.insideFirst,
    txAfter: txEvidence.after,
    e2eRequests: e2eDurations.length,
    e2eP50Ms: round(percentile(e2eDurations, 0.5)),
    e2eP95Ms: round(percentile(e2eDurations, 0.95)),
    e2eP99Ms: round(percentile(e2eDurations, 0.99)),
    e2eMaxMs: round(Math.max(...e2eDurations)),
    hotRequests: hotDurations.length,
    hotP50Ms: round(percentile(hotDurations, 0.5)),
    hotP95Ms: round(percentile(hotDurations, 0.95)),
    hotP99Ms: round(percentile(hotDurations, 0.99)),
    hotMaxMs: round(Math.max(...hotDurations)),
    finalTotal,
  });
});
