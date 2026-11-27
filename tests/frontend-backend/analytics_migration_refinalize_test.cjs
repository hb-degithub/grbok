'use strict';

// 回归测试：历史 post_id 回填迁移
// pb_migrations/20261127120000_backfill_page_views_post_id.pb.js 的失败语义。
//
// 背景（最终审查发现）：该迁移在回填之后会对「受影响且已日结」的日期重算
// dimension=post 行（DELETE 本日 post 维度 → 逐条 INSERT）。旧实现把整段重算包在
// try/catch 里只 console.error，于是 INSERT 失败会被吞掉：DELETE 已执行、INSERT
// 缺失，而迁移仍然提交 —— 结果是该日 post 维度丢失且迁移记录为已应用。
//
// 这里用 node:vm 加载真实的迁移源码，提供最小化的假 DAO/假 SQL 执行器（不加载
// PocketBase，也不伪造「已在真实 PB 上运行」的结论）。假 SQL 执行器按迁移实际
// 使用的语句做严格匹配：遇到未知 SQL 直接抛错，避免夹具悄悄漂移。
//
// 「PB 把整批 pending 迁移放在一个事务里」由真实 PB 0.22.48 实测并用源码确认
// （tools/migrate/runner.go 的 Runner.Up 使用 db.Transactional；插入后抛错 →
// 行回滚、_migrations 不写入）。测试里的 runLikePocketBaseRunner 按同样语义
// 在失败时整体回滚假状态。
//
// 运行：node --test tests/frontend-backend/analytics_migration_refinalize_test.cjs

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const MIGRATION_PATH = path.join(
  __dirname,
  '..',
  '..',
  'pb_migrations',
  '20261127120000_backfill_page_views_post_id.pb.js',
);

const DAY = '2026-11-20';
const DAY_START_MS = Date.UTC(2026, 10, 20) - 8 * 3600000;
const HOUR = 3600000;

const P1 = 'p1postaaaaaaaaa';
const P2 = 'p2postbbbbbbbbb';

function stamp(ms) {
  return new Date(ms).toISOString().replace('T', ' ').slice(0, 19) + '.000Z';
}

function seedState() {
  return {
    posts: [
      { id: P1, slug: 'hello-world', status: 'published' },
      { id: P2, slug: 'archived-post', status: 'archived' },
    ],
    pageViews: [
      // 空 post_id 的 /posts/<slug> 历史行（迁移的目标）。
      { id: 'v1aaaaaaaaaaaaa', created: stamp(DAY_START_MS + 9 * HOUR), path: '/posts/hello-world', event: 'pageview', post_id: '', visitor_hash: 'vh1' },
      { id: 'v2aaaaaaaaaaaaa', created: stamp(DAY_START_MS + 10 * HOUR), path: '/posts/archived-post', event: 'pageview', post_id: '', visitor_hash: 'vh2' },
      // 已有 post_id：绝不能被 path 的 slug 改写（cascadeDelete=false 语义）。
      { id: 'v3aaaaaaaaaaaaa', created: stamp(DAY_START_MS + 11 * HOUR), path: '/posts/hello-world', event: 'pageview', post_id: P2, visitor_hash: 'vh3' },
      // slug 指向不存在的文章：保持空，进入 unavailable。
      { id: 'v4aaaaaaaaaaaaa', created: stamp(DAY_START_MS + 12 * HOUR), path: '/posts/deleted-post', event: 'pageview', post_id: '', visitor_hash: 'vh4' },
    ],
    daily: [{ day: DAY, finalized_at: '2026-11-21 00:00:00.000Z' }],
    dimensions: [
      // 迁移前已存在的日结 post 行：数量故意与重算结果（unavailable=3）不同，
      // 只有真正回滚才会恢复成 2，借此区分「回滚」与「重算恰好相同」。
      { id: 'd1aaaaaaaaaaaaa', day: DAY, dimension: 'post', value_key: 'unavailable', page_views: 2, visitor_days: 2, finalized_at: '2026-11-21 00:00:00.000Z' },
      // 非 post 维度：迁移只重算 post，任何情况下都不能被动到。
      { id: 'd2aaaaaaaaaaaaa', day: DAY, dimension: 'path', value_key: '/posts/hello-world', page_views: 9, visitor_days: 9, finalized_at: '2026-11-21 00:00:00.000Z' },
    ],
  };
}

function cloneState(state) {
  return {
    posts: state.posts.map((row) => Object.assign({}, row)),
    pageViews: state.pageViews.map((row) => Object.assign({}, row)),
    daily: state.daily.map((row) => Object.assign({}, row)),
    dimensions: state.dimensions.map((row) => Object.assign({}, row)),
  };
}

function limitOf(sql) {
  const match = /LIMIT\s+(\d+)/.exec(sql);
  return match ? Number(match[1]) : Infinity;
}

// 按迁移实际 SQL 计算 dimension=post 的桶，口径与迁移内的 CASE/join 一致：
// post_id 非空且文章 status='published' → 文章；其余（含空 post_id 的 /posts/ 行）
// → unavailable。
function postBuckets(state, from, to) {
  const byId = new Map();
  for (const post of state.posts) byId.set(post.id, post);
  const buckets = new Map();
  for (const row of state.pageViews) {
    if (row.event !== 'pageview') continue;
    if (!(row.created >= from && row.created < to)) continue;
    const hasPost = row.post_id !== '' && row.post_id !== null && row.post_id !== undefined;
    if (!hasPost && !String(row.path).startsWith('/posts/')) continue;
    const post = hasPost ? byId.get(row.post_id) : null;
    const key = hasPost && post && post.status === 'published' ? row.post_id : 'unavailable';
    const bucket = buckets.get(key) || { value_key: key, visitors: new Set(), page_views: 0 };
    bucket.page_views += 1;
    bucket.visitors.add(row.visitor_hash);
    buckets.set(key, bucket);
  }
  const out = [];
  for (const bucket of buckets.values()) {
    out.push({ value_key: bucket.value_key, page_views: bucket.page_views, visitor_days: bucket.visitors.size });
  }
  out.sort((a, b) => (b.page_views - a.page_views) || (a.value_key < b.value_key ? -1 : a.value_key > b.value_key ? 1 : 0));
  return out;
}

function createHarness() {
  const harness = {
    state: seedState(),
    executed: 0,
    statements: [],
    insertCalls: 0,
    failInsertAt: 0,
    insertError: null,
  };

  function failInsert(sql) {
    harness.statements.push('INSERT');
    harness.insertCalls += 1;
    if (harness.failInsertAt && harness.insertCalls === harness.failInsertAt) {
      throw new Error(harness.insertError || 'forced-insert-failure');
    }
  }

  function select(sql, params) {
    if (sql.includes('SELECT DISTINCT path FROM page_views')) {
      const cursor = String(params.cursor || '');
      const seen = new Set();
      const paths = [];
      for (const row of harness.state.pageViews) {
        if (row.event !== 'pageview') continue;
        if (row.post_id !== '' && row.post_id !== null && row.post_id !== undefined) continue;
        if (!String(row.path).startsWith('/posts/')) continue;
        if (!(row.path > cursor)) continue;
        if (seen.has(row.path)) continue;
        seen.add(row.path);
        paths.push(row.path);
      }
      paths.sort();
      const limit = limitOf(sql);
      return paths.slice(0, Number.isFinite(limit) ? limit : undefined).map((p) => ({ path: p }));
    }

    if (sql.includes('SELECT id, created FROM page_views')) {
      const out = [];
      for (const row of harness.state.pageViews) {
        if (row.path !== params.path) continue;
        if (row.event !== 'pageview') continue;
        if (row.post_id !== '' && row.post_id !== null && row.post_id !== undefined) continue;
        out.push({ id: row.id, created: row.created });
        if (out.length >= limitOf(sql)) break;
      }
      return out;
    }

    if (sql.includes('SELECT id FROM posts WHERE slug')) {
      const out = [];
      for (const post of harness.state.posts) {
        if (post.slug !== params.slug) continue;
        out.push({ id: post.id });
        if (out.length >= limitOf(sql)) break;
      }
      return out;
    }

    if (sql.includes('SELECT finalized_at FROM analytics_daily')) {
      const out = [];
      for (const row of harness.state.daily) {
        if (row.day === params.day) out.push({ finalized_at: row.finalized_at });
      }
      return out;
    }

    if (sql.includes('SELECT COUNT(*) AS total FROM page_views')) {
      let total = 0;
      for (const row of harness.state.pageViews) {
        if (row.event !== 'pageview') continue;
        if (!(row.created >= params.from && row.created < params.to)) continue;
        total += 1;
      }
      return [{ total }];
    }

    if (sql.includes('AS value_key')) {
      return postBuckets(harness.state, params.from, params.to);
    }

    throw new Error('unexpected SELECT in migration (fake SQL drift): ' + sql);
  }

  function write(sql, params) {
    if (sql.includes('INSERT INTO analytics_daily_dimensions')) {
      failInsert(sql);
      harness.state.dimensions.push({
        id: params.id,
        day: params.day,
        dimension: 'post',
        value_key: params.key,
        page_views: Number(params.pv),
        visitor_days: Number(params.vd),
        finalized_at: params.fin,
      });
      return;
    }

    if (sql.includes('DELETE FROM analytics_daily_dimensions')) {
      const kept = [];
      for (const row of harness.state.dimensions) {
        if (row.day === params.day && row.dimension === 'post') continue;
        kept.push(row);
      }
      harness.state.dimensions = kept;
      return;
    }

    if (sql.includes('UPDATE page_views SET post_id')) {
      const ids = [];
      for (const key of Object.keys(params)) {
        if (/^id\d+$/.test(key)) ids.push(String(params[key]));
      }
      for (const row of harness.state.pageViews) {
        if (row.post_id !== '' && row.post_id !== null && row.post_id !== undefined) continue;
        if (ids.indexOf(String(row.id)) === -1) continue;
        row.post_id = String(params.postId);
      }
      return;
    }

    throw new Error('unexpected write in migration (fake SQL drift): ' + sql);
  }

  class FakeQuery {
    constructor(sql) { this.sql = sql; this.params = {}; }
    bind(params) { this.params = params || {}; return this; }
    all(rows) {
      harness.executed += 1;
      harness.statements.push('SELECT');
      const out = select(this.sql, this.params);
      if (rows && typeof rows.push === 'function') {
        for (const row of out) rows.push(row);
      }
      return rows;
    }
    execute() {
      harness.executed += 1;
      write(this.sql, this.params);
      return { changes: 1 };
    }
  }

  class FakeBuilder {
    newQuery(sql) { return new FakeQuery(sql); }
  }

  harness.builder = new FakeBuilder();

  // 与真实 PB Runner.Up 同语义：整批迁移处于一个事务中，任何抛出都整体回滚
  // （含已执行的 UPDATE/DELETE/INSERT），迁移也不会被记为已应用。
  harness.runLikePocketBaseRunner = function runLikePocketBaseRunner(up) {
    const snapshot = cloneState(harness.state);
    try {
      up(harness.builder);
      return { ok: true };
    } catch (error) {
      harness.state = snapshot;
      return { ok: false, error };
    }
  };

  return harness;
}

function loadMigration() {
  const source = fs.readFileSync(MIGRATION_PATH, 'utf8');
  const logs = [];
  let captured = null;

  const sandbox = {
    console: {
      log: (...args) => logs.push(['log'].concat(args.map(String))),
      error: (...args) => logs.push(['error'].concat(args.map(String))),
      warn: (...args) => logs.push(['warn'].concat(args.map(String))),
    },
    Dao: class Dao {
      constructor(builder) { this.builder = builder; }
      db() { return this.builder; }
      findCollectionByNameOrId(name) {
        if (name === 'page_views' || name === 'posts') {
          return {
            schema: {
              getFieldByName(field) {
                return field === 'post_id' ? { name: 'post_id' } : null;
              },
            },
          };
        }
        return null;
      }
      runInTransaction(fn) { return fn(this); }
    },
    DynamicModel: function DynamicModel(fields) { return fields; },
    arrayOf: function arrayOf() { return []; },
    migrate: function migrate(up, down) { captured = { up, down }; },
  };
  sandbox.globalThis = sandbox;

  vm.createContext(sandbox);
  vm.runInContext(source, sandbox, { filename: MIGRATION_PATH });
  assert.ok(captured, 'the migration file must register migrate(up, down)');
  return { up: captured.up, down: captured.down, logs };
}

function postRows(state, day) {
  return state.dimensions
    .filter((row) => row.day === day && row.dimension === 'post')
    .map((row) => ({ key: row.value_key, pageViews: row.page_views, visitorDays: row.visitor_days }))
    .sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
}

function pageViewPostId(state, id) {
  for (const row of state.pageViews) if (row.id === id) return row.post_id;
  throw new Error('missing seeded page view ' + id);
}

test('a failed post-dimension INSERT throws instead of being swallowed', () => {
  const { up } = loadMigration();
  const harness = createHarness();
  const before = cloneState(harness.state);

  // unavailable 桶先插入（成功），随后 p1 桶插入失败：这正是旧实现会留下
  // 「DELETE 已执行 + INSERT 缺行」的中间状态。
  harness.failInsertAt = 2;
  const result = harness.runLikePocketBaseRunner(up);

  assert.equal(result.ok, false, 'the migration must fail instead of swallowing the INSERT error');
  assert.match(String(result.error && result.error.message), /analytics-post-id-backfill/);
  assert.match(String(result.error && result.error.message), /2026-11-20/);
  assert.match(String(result.error && result.error.message), /forced-insert-failure/);
  assert.ok(harness.insertCalls >= 2, 'the failure must happen after at least one dimension INSERT');

  // 整迁移回滚：DELETE 被撤销，迁移前已存在的 post 行原样保留。
  assert.deepEqual(postRows(harness.state, DAY), postRows(before, DAY));
  const unavailable = postRows(harness.state, DAY).find((row) => row.key === 'unavailable');
  assert.equal(unavailable.pageViews, 2, 'the pre-existing unavailable row must be restored (not recomputed)');
  // 非 post 维度从未被删除。
  assert.deepEqual(
    harness.state.dimensions.filter((row) => row.dimension === 'path'),
    before.dimensions.filter((row) => row.dimension === 'path'),
  );
  // 回填 UPDATE 也一并回滚：重跑才会重新收集受影响日期。
  for (const view of harness.state.pageViews) {
    const seeded = before.pageViews.find((row) => row.id === view.id);
    assert.equal(view.post_id, seeded.post_id, `page_views.post_id for ${view.id} must be rolled back`);
  }
});

test('restart after a rolled-back failure is idempotent and commits the attribution', () => {
  const { up } = loadMigration();
  const harness = createHarness();

  harness.failInsertAt = 2;
  const failed = harness.runLikePocketBaseRunner(up);
  assert.equal(failed.ok, false);

  // 同一次部署重试（PB 会重跑未记录的迁移）：不再注入失败。
  harness.failInsertAt = 0;
  const retry = harness.runLikePocketBaseRunner(up);
  assert.equal(retry.ok, true, `retry failed: ${retry.error && retry.error.message}`);

  assert.equal(pageViewPostId(harness.state, 'v1aaaaaaaaaaaaa'), P1, 'published slug must resolve');
  assert.equal(pageViewPostId(harness.state, 'v2aaaaaaaaaaaaa'), P2, 'archived slug still resolves (any status)');
  assert.equal(pageViewPostId(harness.state, 'v3aaaaaaaaaaaaa'), P2, 'an existing post_id must never be rewritten');
  assert.equal(pageViewPostId(harness.state, 'v4aaaaaaaaaaaaa'), '', 'a deleted slug stays empty');

  const expected = [
    { key: P1, pageViews: 1, visitorDays: 1 },
    { key: 'unavailable', pageViews: 3, visitorDays: 3 },
  ];
  assert.deepEqual(postRows(harness.state, DAY), expected);
  assert.equal(
    postRows(harness.state, DAY).reduce((sum, row) => sum + row.pageViews, 0),
    4,
    'the post dimension must reconcile with the day total',
  );

  // 再次执行（幂等）：没有空 post_id 可回填 → 不再重算，维度保持唯一且不变。
  const again = harness.runLikePocketBaseRunner(up);
  assert.equal(again.ok, true, `second run failed: ${again.error && again.error.message}`);
  assert.deepEqual(postRows(harness.state, DAY), expected);
});

test('down is an explicit no-op that never touches the data', () => {
  const { up, down } = loadMigration();
  assert.equal(typeof down, 'function', 'the migration must register an explicit down function');

  const harness = createHarness();
  assert.equal(harness.runLikePocketBaseRunner(up).ok, true);
  const afterUp = cloneState(harness.state);
  const executedBefore = harness.executed;
  const statementsBefore = harness.statements.length;

  down(harness.builder);

  assert.equal(harness.executed, executedBefore, 'down must not execute any SQL');
  assert.equal(harness.statements.length, statementsBefore, 'down must not add statements');
  assert.deepEqual(harness.state, afterUp, 'down must not rewrite or clear any rows');
});
