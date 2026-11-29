// A2 集成测试：真实 PocketBase 0.22.48 隔离实例上的排期发布契约。
//
// 覆盖（对应计划 2026-11-28-backend-reliability-and-performance.md §2）：
//   * scheduled_at 可空迁移；旧 schema（只有 published_at）的存量草稿不被自动公开；
//   * 未来排期不提前发布；到点只发布一次（含审计日志唯一）；
//   * UTC 比较 + Asia/Shanghai 时区的同日/跨日边界；
//   * 撤稿（published→draft / archived）跨两个 cron 周期不复活、取消排期不发布；
//   * 立即发布、归档、AI/DAO 直接写入都清除 scheduled_at；
//   * 并发两次运行只发布一次；
//   * 真实 cron 注册并按分钟触发；
//   * down 迁移可回滚（字段移除后文章仍可读），再 up 恢复。
//
// 运行：node scripts/test-scheduled-publish.mjs --pb /tmp/o2-verify-tools/pb/pocketbase

import assert from 'node:assert/strict';
import test, { after, before, describe } from 'node:test';

import { ScheduledPublishHarness, pbUtc } from './harness.mjs';

const harness = new ScheduledPublishHarness();

/** ISO 输入 → PocketBase 存储的 UTC 空格格式。 */
const AT = (iso) => iso.replace('T', ' ');

before(async () => {
  await harness.start();
}, { timeout: 240000 });

after(async () => {
  await harness.stop();
});

describe('迁移与旧 schema 兼容', () => {
  test('scheduled_at 为可空 date 字段，旧客户端不传也能创建', async () => {
    const collection = await harness.getCollection('posts');
    const field = (collection.schema || []).find((item) => item.name === 'scheduled_at');
    assert.ok(field, 'posts.scheduled_at 字段缺失：scheduled_at 迁移未应用');
    assert.equal(field.type, 'date');
    assert.equal(field.required, false);

    const post = await harness.createPost({ status: 'draft' });
    assert.equal(post.scheduled_at, '', '未提供排期的旧客户端写入后应为空值');
  });

  test('旧 schema 数据：draft + 历史 published_at（过去）不会被新 cron 公开', async () => {
    const pastPublishedAt = '2026-01-05T08:00:00.000Z';
    const post = await harness.createPost({
      status: 'draft',
      published_at: pastPublishedAt,
    });
    // 旧记录没有 scheduled_at（新字段为空）。
    assert.equal(post.scheduled_at, '');

    const summary = await harness.runScheduledPublish('2026-12-31T00:00:00.000Z');
    assert.equal(summary.published.includes(post.id), false, '旧 schema 的历史 published_at 草稿不得被自动公开');

    const stored = await harness.getPost(post.id);
    assert.equal(stored.status, 'draft');
    assert.equal(stored.published_at, AT(pastPublishedAt), 'published_at 必须原样保留供归档/展示');
    assert.equal(stored.scheduled_at, '');
  });
});

describe('未来排期不提前发布', () => {
  test('now 早于 scheduled_at 时保持草稿并保留排期', async () => {
    const due = '2026-12-01T02:30:00.000Z';
    const post = await harness.createPost({ status: 'draft', scheduled_at: due });

    const summary = await harness.runScheduledPublish('2026-12-01T02:29:59.999Z');
    assert.equal(summary.published.includes(post.id), false);

    const stored = await harness.getPost(post.id);
    assert.equal(stored.status, 'draft');
    assert.equal(stored.scheduled_at, AT(due), '未到点不得清除排期');
    assert.equal(stored.published_at, '');

    // 公开读取仍然看不到草稿（RSS/归档/详情只认 published）。
    const anonymous = await harness.getPostAsAnonymous(post.id);
    assert.equal(anonymous.status, 404);
  });
});

describe('到点发布一次（幂等）', () => {
  test('边界时刻发布，第二次运行不重复发布且审计只有一条', async () => {
    const due = '2026-12-02T03:15:00.000Z';
    const post = await harness.createPost({ status: 'draft', scheduled_at: due });

    const first = await harness.runScheduledPublish(due);
    assert.equal(first.published.filter((id) => id === post.id).length, 1, `第一次运行应发布到点文章: ${JSON.stringify(first)}`);

    const stored = await harness.getPost(post.id);
    assert.equal(stored.status, 'published');
    assert.equal(stored.scheduled_at, '', '发布后必须清除排期');
    assert.equal(stored.published_at, AT(due), 'published_at 应取计划发布时间（UTC）');

    const second = await harness.runScheduledPublish(due);
    assert.equal(second.published.includes(post.id), false, '重复运行不得再次发布（幂等）');
    assert.equal(second.failed, 0);

    const again = await harness.getPost(post.id);
    assert.equal(again.published_at, AT(due), '幂等运行不得改写 published_at');

    const audit = await harness.listAuditLogs(`action = "scheduled_publish" && target_id = "${post.id}"`);
    assert.equal(audit.totalItems, 1, `定时发布审计应恰好一条: ${JSON.stringify(audit.items)}`);

    // 已发布文章匿名可读。
    const anonymous = await harness.getPostAsAnonymous(post.id);
    assert.equal(anonymous.status, 200);
    assert.equal(anonymous.json.status, 'published');
  });
});

describe('时区边界（UTC 存储 + Asia/Shanghai 展示）', () => {
  test('跨日边界：UTC 16:30（上海次日 00:30）不得按本地时间提前发布', async () => {
    // 计划在上海时间 2026-11-30 08:30 发布 = UTC 2026-11-30 00:30。
    // 若实现误用本地时间比较，UTC 2026-11-29 16:30（上海 11-30 00:30）会被误判为到点。
    const due = '2026-11-30T00:30:00.000Z';
    const post = await harness.createPost({ status: 'draft', scheduled_at: due });

    const early = await harness.runScheduledPublish('2026-11-29T16:30:00.000Z');
    assert.equal(early.published.includes(post.id), false, '跨日边界前不得发布（本地时区误用会在这里失败）');
    assert.equal((await harness.getPost(post.id)).status, 'draft');

    const dueRun = await harness.runScheduledPublish(due);
    assert.equal(dueRun.published.includes(post.id), true, 'UTC 到点后应发布');
    const stored = await harness.getPost(post.id);
    assert.equal(stored.published_at, AT(due));
  });

  test('同日早晚边界：UTC 01:00 的计划不在 00:59:59.999 发布', async () => {
    const due = '2026-12-03T01:00:00.000Z';
    const post = await harness.createPost({ status: 'draft', scheduled_at: due });

    const early = await harness.runScheduledPublish('2026-12-03T00:59:59.999Z');
    assert.equal(early.published.includes(post.id), false);
    assert.equal((await harness.getPost(post.id)).status, 'draft');

    const onTime = await harness.runScheduledPublish(due);
    assert.equal(onTime.published.includes(post.id), true);
  });
});

describe('撤稿与取消排期不被 cron 复活', () => {
  test('发布后撤稿为 draft：跨两个 cron 周期仍是草稿', async () => {
    const post = await harness.createPost({
      status: 'published',
      published_at: '2026-11-20T10:00:00.000Z',
    });

    const withdrawn = await harness.updatePost(post.id, { status: 'draft' });
    assert.equal(withdrawn.status, 'draft');

    const first = await harness.runScheduledPublish('2026-12-04T00:00:00.000Z');
    assert.equal(first.published.includes(post.id), false, '撤稿后第一个周期不得复活');
    const second = await harness.runScheduledPublish('2026-12-04T00:01:00.000Z');
    assert.equal(second.published.includes(post.id), false, '撤稿后第二个周期不得复活');

    const stored = await harness.getPost(post.id);
    assert.equal(stored.status, 'draft');
    assert.equal(stored.published_at, '2026-11-20 10:00:00.000Z', '撤稿保留 published_at 供展示/归档');
    assert.equal((await harness.getPostAsAnonymous(post.id)).status, 404);
  });

  test('归档（archived）不被发布，且归档时清除残留排期', async () => {
    const due = '2026-12-05T00:00:00.000Z';
    const post = await harness.createPost({ status: 'draft', scheduled_at: due });

    const archived = await harness.updatePost(post.id, { status: 'archived' });
    assert.equal(archived.status, 'archived');
    assert.equal(archived.scheduled_at, '', '归档必须清除 scheduled_at');

    const summary = await harness.runScheduledPublish(due);
    assert.equal(summary.published.includes(post.id), false);
    assert.equal((await harness.getPost(post.id)).status, 'archived');
    assert.equal((await harness.getPostAsAnonymous(post.id)).status, 404);
  });

  test('取消排期：清空 scheduled_at 后到点也不发布', async () => {
    const due = '2026-12-06T00:00:00.000Z';
    const post = await harness.createPost({ status: 'draft', scheduled_at: due });

    const cancelled = await harness.updatePost(post.id, { status: 'draft', scheduled_at: '' });
    assert.equal(cancelled.scheduled_at, '');

    const summary = await harness.runScheduledPublish(due);
    assert.equal(summary.published.includes(post.id), false);
    const stored = await harness.getPost(post.id);
    assert.equal(stored.status, 'draft');
    assert.equal(stored.published_at, '');
  });
});

describe('后台与 AI/DAO 写路径不绕过规则', () => {
  test('立即发布（status→published）清除排期，之后 cron 不再改写', async () => {
    const post = await harness.createPost({
      status: 'draft',
      scheduled_at: '2026-12-07T04:00:00.000Z',
    });

    const publishedAt = '2026-11-29T02:00:00.000Z';
    const published = await harness.updatePost(post.id, {
      status: 'published',
      published_at: publishedAt,
    });
    assert.equal(published.status, 'published');
    assert.equal(published.scheduled_at, '', '立即发布必须清除 scheduled_at');
    assert.equal(published.published_at, AT(publishedAt));

    const summary = await harness.runScheduledPublish('2026-12-08T00:00:00.000Z');
    assert.equal(summary.published.includes(post.id), false);
    assert.equal((await harness.getPost(post.id)).published_at, AT(publishedAt));
  });

  test('DAO 直接写入（AI 发文路径同构）：published/archived 清排期，draft 保留排期', async () => {
    const post = await harness.createPost({
      status: 'draft',
      scheduled_at: '2026-12-09T00:00:00.000Z',
    });

    // 直接 DAO 写入 status=published（绕过 record 请求钩子）→ 模型级不变量清排期。
    const published = await harness.daoWrite({ id: post.id, status: 'published' });
    assert.equal(published.status, 'published');
    assert.equal(published.scheduled_at, '', 'DAO 直接发布也必须清除 scheduled_at');

    // draft 明确携带排期 → 保留（排期本身是合法状态）。
    const rescheduled = await harness.daoWrite({
      id: post.id,
      status: 'draft',
      scheduled_at: '2026-12-10T00:00:00.000Z',
    });
    assert.equal(rescheduled.status, 'draft');
    assert.equal(rescheduled.scheduled_at, '2026-12-10 00:00:00.000Z', '草稿排期必须保留');

    // DAO 直接归档 → 清排期。
    const archived = await harness.daoWrite({ id: post.id, status: 'archived' });
    assert.equal(archived.status, 'archived');
    assert.equal(archived.scheduled_at, '', 'DAO 直接归档也必须清除 scheduled_at');
  });
});

describe('并发与真实 cron', () => {
  test('并发两次运行只发布一次', async () => {
    const due = '2026-12-11T00:00:00.000Z';
    const post = await harness.createPost({ status: 'draft', scheduled_at: due });

    const [a, b] = await Promise.all([
      harness.runScheduledPublish(due),
      harness.runScheduledPublish(due),
    ]);
    const publishedIds = [...(a.published || []), ...(b.published || [])].filter((id) => id === post.id);
    assert.deepEqual(publishedIds, [post.id], '并发运行必须恰好发布一次');

    const stored = await harness.getPost(post.id);
    assert.equal(stored.status, 'published');
    assert.equal(stored.scheduled_at, '');

    const audit = await harness.listAuditLogs(`action = "scheduled_publish" && target_id = "${post.id}"`);
    assert.equal(audit.totalItems, 1, '并发下审计也恰好一条');
  });

  test('真实 cron 注册：到点草稿在下个分钟周期被发布一次', { timeout: 150000 }, async () => {
    const due = pbUtc(new Date(Date.now() - 120000));
    const post = await harness.createPost({ status: 'draft', scheduled_at: due });

    const published = await harness.waitFor(async () => {
      const stored = await harness.getPost(post.id);
      return stored.status === 'published' ? stored : null;
    }, 120000, 2000);

    assert.equal(published.scheduled_at, '', 'cron 发布后清除排期');
    assert.equal(published.published_at, due, 'cron 发布保留计划时间');

    // 再跑一次手动判定（使用当前时刻）证明不会重复发布。
    const summary = await harness.runScheduledPublish();
    assert.equal(summary.published.includes(post.id), false, 'cron 已发布后不得重复');
    const audit = await harness.listAuditLogs(`action = "scheduled_publish" && target_id = "${post.id}"`);
    assert.equal(audit.totalItems, 1);
  });
});

// 必须放在最后：会 down 掉最新一条迁移（本任务的 scheduled_at 迁移）再恢复。
describe('回滚：down 迁移可移除可空字段且不丢文章', () => {
  test('down 移除 scheduled_at，文章仍可读；up 重新加回', { timeout: 150000 }, async () => {
    const due = '2026-12-12T00:00:00.000Z';
    const post = await harness.createPost({
      status: 'draft',
      scheduled_at: due,
      published_at: '2026-11-01T00:00:00.000Z',
    });

    // PB 0.22 的 migrate down 按「最后应用时间」回退；apply_security_rules.pb.js
    // 在全新实例里可能晚于本迁移应用，因此由 harness 计算需回退的条数。
    await harness.migrateDown('20261129130000_add_posts_scheduled_at.pb.js');

    const reverted = await harness.getCollection('posts');
    assert.equal(
      (reverted.schema || []).some((item) => item.name === 'scheduled_at'),
      false,
      'down 迁移必须移除 scheduled_at',
    );

    const stored = await harness.getPost(post.id);
    assert.equal(stored.title, post.title, 'down 迁移不得丢文章');
    assert.equal(stored.status, 'draft');
    assert.equal(stored.published_at, '2026-11-01 00:00:00.000Z');

    await harness.migrateUp();
    const restored = await harness.getCollection('posts');
    assert.ok(
      (restored.schema || []).some((item) => item.name === 'scheduled_at'),
      'up 迁移必须重新加回 scheduled_at',
    );
    assert.equal((await harness.getPost(post.id)).title, post.title);

    // 恢复后字段可写、旧数据不受影响。
    const fresh = await harness.createPost({ status: 'draft', scheduled_at: '2026-12-13T00:00:00.000Z' });
    assert.equal(fresh.scheduled_at, '2026-12-13 00:00:00.000Z');
  });
});
