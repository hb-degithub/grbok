'use strict';

// Task 4 纯函数测试：分析查询规划（raw / rollup / mixed-daily 矩阵）、公开国家
// 等级、CSV 转义与分页。不加载 PocketBase 全局，只依赖 Node 内置模块。
//
// 运行：node --test tests/frontend-backend/analytics_query_test.cjs
//
// 这些用例锁定的是「接口之外的决策逻辑」：请求该走 raw 还是 rollup、什么时候
// 只能返回能力代码（POLICY_LIMITED / CROSS_FILTER_REQUIRES_RAW）、哪些日算缺口、
// CSV 单元格如何防公式注入。真实 PB 的行为由 scripts/test-analytics-local.mjs
// 的 [api] 套件覆盖。

const test = require('node:test');
const assert = require('node:assert/strict');

const query = require('../../pb_hooks/lib/analytics_query.js');

const TODAY = '2026-11-26';
// 成熟站点：数据起点远早于 90 天 raw 保留边界。
const MATURE = {
  today: TODAY,
  sourceMinDay: '2026-06-30',
  lastFinalizedDay: '2026-11-25',
};

function base(overrides) {
  return Object.assign({
    range: '30d',
    filters: {},
    compare: false,
    page: 1,
    limit: 20,
  }, overrides || {});
}

test('overview without filters is mixed-daily and never raw-only', () => {
  const plan = query.planQuery(base({ range: '30d' }), 'overview', MATURE);
  assert.equal(plan.mode, 'mixed-daily');
  assert.equal(plan.detail, 'available');
  assert.equal(plan.monthly, false);
  assert.equal(plan.rawFromDay, '2026-08-29');
  assert.equal(plan.windowStartDay, '2026-10-28');
  assert.equal(plan.coveredStartDay, '2026-10-28');
  assert.equal(plan.windowEndDay, TODAY);
  assert.equal(plan.effectiveEndDay, '2026-11-25');

  const ninety = query.planQuery(base({ range: '90d' }), 'overview', MATURE);
  assert.equal(ninety.mode, 'mixed-daily');
  assert.equal(ninety.windowStartDay, '2026-08-29');
  assert.equal(ninety.detail, 'available');
});

test('any overview filter plans raw for the entire request', () => {
  const plan = query.planQuery(base({ filters: { postId: 'p1' } }), 'overview', MATURE);
  assert.equal(plan.mode, 'raw');
  assert.equal(plan.detail, 'available');

  const path = query.planQuery(base({ filters: { path: '/about' } }), 'overview', MATURE);
  assert.equal(path.mode, 'raw');
});

test('drilldown and export always plan raw inside the raw retention window', () => {
  assert.equal(query.planQuery(base({}), 'drilldown', MATURE).mode, 'raw');
  assert.equal(query.planQuery(base({}), 'export', MATURE).mode, 'raw');
  assert.equal(query.planQuery(base({ range: '90d' }), 'drilldown', MATURE).mode, 'raw');
});

test('1y and all stay rollup-only and policy-limit the object drilldown', () => {
  const year = query.planQuery(base({ range: '1y' }), 'overview', MATURE);
  assert.equal(year.mode, 'rollup');
  assert.equal(year.monthly, true);
  assert.equal(year.detail, 'available');
  assert.equal(year.windowStartDay, '2025-11-27');
  assert.equal(year.coveredStartDay, '2026-06-30');
  assert.equal(year.effectiveEndDay, '2026-11-25');

  const limited = query.planQuery(base({ range: '1y' }), 'drilldown', MATURE);
  assert.equal(limited.mode, 'rollup');
  assert.equal(limited.detail, 'POLICY_LIMITED');

  const limitedExport = query.planQuery(base({ range: 'all' }), 'export', MATURE);
  assert.equal(limitedExport.detail, 'POLICY_LIMITED');

  const all = query.planQuery(base({ range: 'all' }), 'overview', MATURE);
  assert.equal(all.mode, 'rollup');
  assert.equal(all.detail, 'available');
  assert.equal(all.windowStartDay, '2026-06-30');
});

test('filters older than the raw coverage return CROSS_FILTER_REQUIRES_RAW', () => {
  const yearFiltered = query.planQuery(base({ range: '1y', filters: { postId: 'p1' } }), 'overview', MATURE);
  assert.equal(yearFiltered.mode, 'rollup');
  assert.equal(yearFiltered.detail, 'CROSS_FILTER_REQUIRES_RAW');

  const allFiltered = query.planQuery(base({ range: 'all', filters: { country: 'CN' } }), 'overview', MATURE);
  assert.equal(allFiltered.detail, 'CROSS_FILTER_REQUIRES_RAW');

  // 站点只有 72 天数据时，90d 下钻的窗口起点早于可核验的 raw 起点。
  const youngSite = { today: TODAY, sourceMinDay: '2026-09-15', lastFinalizedDay: '2026-11-25' };
  const ninety = query.planQuery(base({ range: '90d' }), 'drilldown', youngSite);
  assert.equal(ninety.mode, 'raw');
  assert.equal(ninety.detail, 'CROSS_FILTER_REQUIRES_RAW');
  assert.equal(ninety.rawStartDay, '2026-09-15');

  const thirty = query.planQuery(base({ range: '30d' }), 'drilldown', youngSite);
  assert.equal(thirty.detail, 'available');
});

test('compare eligibility excludes 90d/1y/all and requires complete previous coverage', () => {
  assert.equal(query.planQuery(base({ compare: true }), 'overview', MATURE).compareEligible, true);
  assert.equal(query.planQuery(base({ compare: true }), 'drilldown', MATURE).compareEligible, true);

  const ninety = query.planQuery(base({ range: '90d', compare: true }), 'overview', MATURE);
  assert.equal(ninety.compareEligible, false);
  assert.equal(query.planQuery(base({ range: '1y', compare: true }), 'overview', MATURE).compareEligible, false);
  assert.equal(query.planQuery(base({ range: 'all', compare: true }), 'overview', MATURE).compareEligible, false);
  assert.equal(query.planQuery(base({ compare: false }), 'overview', MATURE).compareEligible, false);

  // 上周期起点早于可核验数据起点 → 不可比（不能拿假 0 当基线）。
  const youngSite = { today: TODAY, sourceMinDay: '2026-10-15', lastFinalizedDay: '2026-11-25' };
  assert.equal(query.planQuery(base({ compare: true }), 'overview', youngSite).compareEligible, false);
  // 30d 的上周期起点 = 2026-09-29，晚于 2026-08-29 的 raw 边界。
  assert.equal(query.planQuery(base({ compare: true }), 'drilldown', MATURE).previousStartDay, '2026-09-29');
});

test('classifyDays separates finalized, missing and unfinalized days', () => {
  const result = query.classifyDays({
    days: ['2026-11-20', '2026-11-21', '2026-11-22', '2026-11-23'],
    rollupDays: { '2026-11-20': true, '2026-11-22': true },
    lastFinalizedDay: '2026-11-22',
  });
  assert.deepEqual(result.finalized, ['2026-11-20', '2026-11-22']);
  assert.deepEqual(result.missing, ['2026-11-21']);
  assert.deepEqual(result.unfinalized, ['2026-11-23']);
  assert.equal(result.finalizedCount, 2);
});

test('public country levels use fixed thresholds and suppress small cohorts', () => {
  assert.equal(query.countryLevel(4, 4), '');
  assert.equal(query.countryLevel(5, 1), 'low');
  assert.equal(query.countryLevel(49, 49), 'low');
  assert.equal(query.countryLevel(50, 1), 'medium');
  assert.equal(query.countryLevel(499, 1), 'medium');
  assert.equal(query.countryLevel(500, 1), 'high');
  assert.equal(query.countryLevel(1, 500), 'high');
  assert.equal(query.countryLevel(null, 500), 'high');
  assert.equal(query.countryLevel('x', 500), 'high');

  const result = query.publicCountryLevels([
    { key: 'US', views: 12, visitorDays: 12 },
    { key: 'CN', views: 640, visitorDays: 300 },
    { key: 'DE', views: 2, visitorDays: 2 },
    { key: 'JP', views: 60, visitorDays: 5 },
    { key: 'unknown', views: 999, visitorDays: 999 },
    { key: 'other', views: 500, visitorDays: 500 },
    { key: '', views: 999, visitorDays: 999 },
  ]);
  assert.deepEqual(result.countries, [
    { key: 'CN', level: 'high' },
    { key: 'JP', level: 'medium' },
    { key: 'US', level: 'low' },
  ]);
  assert.equal(result.smallCountryCount, 1, 'unknown/other buckets are never counted as small countries');
  const text = JSON.stringify(result.countries);
  assert.equal(text.indexOf('views'), -1, 'public country DTO must not carry exact counts');
  assert.equal(text.indexOf('visitorDays'), -1, 'public country DTO must not carry exact visitor days');
});

test('pagination is bounded and explicit for out-of-range pages', () => {
  assert.deepEqual(query.paginate(0, 1, 20), { total: 0, page: 1, limit: 20, totalPages: 0 });
  assert.deepEqual(query.paginate(45, 1, 20), { total: 45, page: 1, limit: 20, totalPages: 3 });
  assert.deepEqual(query.paginate(45, 9, 20), { total: 45, page: 9, limit: 20, totalPages: 3 });
});

test('mergeRankings sums both sources and keeps a stable views-desc/key-asc order', () => {
  const merged = query.mergeRankings([
    [{ key: 'a', views: 5, visitorDays: 5 }, { key: 'b', views: 3, visitorDays: 3 }],
    [{ key: 'b', views: 2, visitorDays: 2 }, { key: 'c', views: 9, visitorDays: 9 }],
  ], 2);
  assert.deepEqual(merged, [
    { key: 'c', views: 9, visitorDays: 9 },
    { key: 'a', views: 5, visitorDays: 5 },
  ]);
});

test('CSV cells escape quotes, commas, newlines and formula prefixes', () => {
  assert.equal(query.csvCell('plain'), 'plain');
  assert.equal(query.csvCell('a,b'), '"a,b"');
  assert.equal(query.csvCell('a"b'), '"a""b"');
  assert.equal(query.csvCell('a\nb'), '"a\nb"');
  assert.equal(query.csvCell('a\r\nb'), '"a\r\nb"');
  assert.equal(query.csvCell('=1+1'), "'=1+1");
  assert.equal(query.csvCell('+1'), "'+1");
  assert.equal(query.csvCell('-1'), "'-1");
  assert.equal(query.csvCell('@cmd'), "'@cmd");
  assert.equal(query.csvCell('\tcmd'), "'\tcmd");
  assert.equal(query.csvCell('=SUM(1,2) "x"'), `"'=SUM(1,2) ""x"""`);
  // 数字（含负数）不是字符串，不能加前缀破坏数值列。
  assert.equal(query.csvCell(-1), '-1');
  assert.equal(query.csvCell(0), '0');
  assert.equal(query.csvCell(null), '');
  assert.equal(query.csvCell(undefined), '');
  assert.equal(query.csvLine(['a', 'b,c']), 'a,"b,c"');
  assert.equal(query.buildCsv(['a,b']), 'a,b\r\n');
});

test('month buckets use the Asia/Shanghai day label', () => {
  assert.equal(query.monthOf('2026-11-26'), '2026-11');
  assert.equal(query.monthOf('2026-01-01'), '2026-01');
});

// ---------------------------------------------------------------- 2026-11-27 独立审查修复

test('1y/all filters on drilldown/export require raw instead of unfiltered totals', () => {
  const yearFiltered = query.planQuery(base({ range: '1y', filters: { postId: 'p1' } }), 'drilldown', MATURE);
  assert.equal(yearFiltered.mode, 'rollup');
  assert.equal(yearFiltered.detail, 'CROSS_FILTER_REQUIRES_RAW');

  const allExport = query.planQuery(
    base({ range: 'all', filters: { referrerOrigin: 'https://ref.example' } }),
    'export',
    MATURE,
  );
  assert.equal(allExport.mode, 'rollup');
  assert.equal(allExport.detail, 'CROSS_FILTER_REQUIRES_RAW');

  // 无筛选时 1y/all 仍然只是「不提供对象下钻」，不能退化成「必须 raw」。
  assert.equal(query.planQuery(base({ range: '1y' }), 'drilldown', MATURE).detail, 'POLICY_LIMITED');
  assert.equal(query.planQuery(base({ range: 'all' }), 'export', MATURE).detail, 'POLICY_LIMITED');
  assert.equal(query.planQuery(base({ range: '1y' }), 'overview', MATURE).detail, 'available');
});

test('range=all without a readable source_min_day never degrades to a one-day window', () => {
  const missing = { today: TODAY, sourceMinDay: '', lastFinalizedDay: '' };
  const plan = query.planQuery(base({ range: 'all' }), 'overview', missing);
  assert.equal(plan.metaUnavailable, true);
  assert.equal(plan.windowStartDay, '');
  assert.equal(plan.coveredStartDay, '');
  assert.notEqual(plan.windowStartDay, plan.today, 'all must never fall back to today');

  // 固定窗口不依赖 meta：30d 仍然可用，不因为 meta 缺失而 503。
  assert.equal(query.planQuery(base({ range: '30d' }), 'overview', missing).metaUnavailable, false);
  assert.equal(query.planQuery(base({ range: 'all' }), 'overview', MATURE).metaUnavailable, false);
});

test('classifyDays reports days before the raw tail as missing instead of zero', () => {
  const stalled = query.classifyDays({
    days: ['2026-11-01', '2026-11-02', '2026-11-03', '2026-11-20'],
    rollupDays: { '2026-11-03': true },
    lastFinalizedDay: '2026-11-03',
    // 水位之后 raw 只从 20 号开始可核验：11-04..11-19 无法重建。
    rawStartDay: '2026-11-20',
  });
  assert.deepEqual(stalled.finalized, ['2026-11-03']);
  assert.deepEqual(stalled.missing, ['2026-11-01', '2026-11-02']);
  assert.deepEqual(stalled.unfinalized, ['2026-11-20']);
});

test('path and post dimensions reject their mutually exclusive filter at planning time', () => {
  assert.equal(
    query.dimensionFilterConflict({ dimension: 'path', filters: { postId: 'p1' } }),
    'DIMENSION_FILTER_CONFLICT',
  );
  assert.equal(
    query.dimensionFilterConflict({ dimension: 'post', filters: { path: '/about' } }),
    'DIMENSION_FILTER_CONFLICT',
  );
  assert.equal(query.dimensionFilterConflict({ dimension: 'path', filters: { path: '/about' } }), '');
  assert.equal(query.dimensionFilterConflict({ dimension: 'post', filters: { postId: 'p1' } }), '');
  assert.equal(query.dimensionFilterConflict({ dimension: 'country', filters: { postId: 'p1' } }), '');
  assert.equal(query.dimensionFilterConflict({ filters: { postId: 'p1' } }), '');
});

test('interactions are only filterable by postId', () => {
  assert.equal(query.interactionsFilterable({}), true);
  assert.equal(query.interactionsFilterable({ postId: 'p1' }), true);
  assert.equal(query.interactionsFilterable({ postId: 'p1', country: 'CN' }), true);
  assert.equal(query.interactionsFilterable({ postId: 'p1', path: '/about' }), true);
  const unsupported = ['path', 'referrerOrigin', 'country', 'region', 'device'];
  for (const name of unsupported) {
    const filters = {};
    filters[name] = 'x';
    assert.equal(query.interactionsFilterable(filters), false, `${name} must not scope interactions`);
  }
});

test('anonymous overview rate limiter is a per-subject sliding window', () => {
  const buckets = {};
  const start = 1_700_000_000_000;
  const limit = query.OVERVIEW_RATE_LIMIT_PER_MIN;
  assert.equal(limit, 30);
  for (let i = 0; i < limit; i++) {
    assert.equal(query.rateLimitDecision(buckets, 'k', start + i, limit, 60000).allowed, true);
  }
  const denied = query.rateLimitDecision(buckets, 'k', start + 1000, limit, 60000);
  assert.equal(denied.allowed, false);
  assert.ok(denied.retryAfterSeconds >= 1 && denied.retryAfterSeconds <= 60, `retryAfter=${denied.retryAfterSeconds}`);
  // 另一个 subject（不同 IP 哈希）独立计数，不共享桶。
  assert.equal(query.rateLimitDecision(buckets, 'other', start + 1000, limit, 60000).allowed, true);
  // 窗口滑过最早的请求之后恢复。
  assert.equal(query.rateLimitDecision(buckets, 'k', start + 60002, 30, 60000).allowed, true);
});

test('ranking totals are only requested by drilldown pagination', () => {
  // 「只取榜单」与「需要分页总数」的唯一判定点：overview 的排行只取前 N，
  // CSV 导出用实际行数（X-Exported-Rows），只有下钻的分页 DTO 需要精确 total。
  assert.equal(query.rankingNeedsTotal('drilldown'), true);
  assert.equal(query.rankingNeedsTotal('overview'), false);
  assert.equal(query.rankingNeedsTotal('export'), false);
  assert.equal(query.rankingNeedsTotal(''), false);
});

test('ranking page SQL aggregates once and only adds COUNT(*) OVER() for totals', () => {
  const subquery = 'SELECT k, d, COUNT(*) AS v, COUNT(DISTINCT x) AS u FROM t GROUP BY d, k';

  // 只取榜单：一次分组聚合，没有任何 total 聚合 / 窗口函数。
  const plain = query.rankingPageSql(subquery, false);
  assert.equal(plain.indexOf('OVER'), -1);
  assert.equal(plain.indexOf(' AS total'), -1);
  assert.equal(plain.split('GROUP BY k').length, 2, 'the page query must aggregate exactly once');
  assert.ok(plain.indexOf('ORDER BY SUM(v) DESC, k ASC') !== -1, 'tie order must stay views DESC, key ASC');
  assert.ok(plain.indexOf('LIMIT {:limit} OFFSET {:offset}') !== -1);

  // 需要总数：同一次最终分组上挂 COUNT(*) OVER ()，行与总数一起返回。
  const withTotal = query.rankingPageSql(subquery, true);
  assert.ok(withTotal.indexOf('COUNT(*) OVER () AS total') !== -1);
  assert.equal(withTotal.indexOf('COUNT(*) OVER ()'), withTotal.lastIndexOf('COUNT(*) OVER ()'));
  assert.equal(withTotal.split('GROUP BY k').length, 2, 'the total must ride on the single final aggregation');

  // 越界空页才使用这条兜底 COUNT：它同样是 distinct key 的数量，不是「日 × key」。
  const totalSql = query.rankingTotalSql(subquery);
  assert.equal(totalSql, `SELECT COUNT(*) AS total FROM (SELECT k FROM (${subquery}) GROUP BY k)`);
  assert.equal(totalSql.indexOf('OVER'), -1);
});

test('missingPostKeys asks only for unknown, non-unavailable post keys', () => {
  const index = { a: { title: 'A', slug: 'a' } };
  assert.deepEqual(query.missingPostKeys(index, ['a', 'b', 'b', 'unavailable', '', null]), ['b']);
  assert.deepEqual(query.missingPostKeys({}, []), []);
});

test('post labels are read in bounded batches, never as one giant export IN (...)', () => {
  assert.equal(query.POST_LABEL_TTL_MS, 60_000);
  assert.ok(query.POST_LABEL_BATCH_SIZE >= 1 && query.POST_LABEL_BATCH_SIZE <= 500);
  // 10001 行的导出（MAX_EXPORT_ROWS + 1）必须拆成多批，而不是一条巨型 IN (...)。
  const batches = Math.ceil((query.MAX_EXPORT_ROWS + 1) / query.POST_LABEL_BATCH_SIZE);
  assert.ok(batches >= 20, `a 10001-row export must be split, got ${batches} batch(es)`);
  assert.ok(query.POST_LABEL_BATCH_SIZE * batches >= query.MAX_EXPORT_ROWS + 1);
});

// ---------------------------------------------------------------- 上一周期序列（previousSeries）

test('previous window is the adjacent equal-length complete-day segment', () => {
  const time = require('../../pb_hooks/lib/analytics_time.js');
  const thirty = query.planQuery(base({ compare: true }), 'overview', MATURE);
  // 当前窗口 T-29..T；当前完整日 = T-29..T-1（29 天）；上一周期 = 紧邻的 T-58..T-30。
  assert.equal(thirty.previousStartDay, time.shiftDay(TODAY, -58));
  assert.equal(thirty.previousEndDay, time.shiftDay(TODAY, -30));
  assert.equal(thirty.previousEndDay, '2026-10-27');
  assert.equal(thirty.windowStartDay, '2026-10-28');
  assert.equal(time.shiftDay(thirty.previousEndDay, 1), thirty.windowStartDay);
  assert.equal(query.daysBetween(thirty.previousStartDay, thirty.previousEndDay).length, 29);
  assert.equal(thirty.previousEndDay < thirty.windowStartDay, true);
  assert.ok(thirty.previousEndDay < TODAY, 'the previous window never reaches today');

  const seven = query.planQuery(base({ range: '7d', compare: true }), 'overview', MATURE);
  assert.equal(seven.previousStartDay, time.shiftDay(TODAY, -12));
  assert.equal(seven.previousEndDay, time.shiftDay(TODAY, -7));
  assert.equal(query.daysBetween(seven.previousStartDay, seven.previousEndDay).length, 6);
  assert.equal(seven.previousEndDay < seven.windowStartDay, true);

  // 90d / 1y / all 没有「等长可核验的上一周期」：绝不生成边界。
  for (const range of ['90d', '1y', 'all']) {
    const plan = query.planQuery(base({ range, compare: true }), 'overview', MATURE);
    assert.equal(plan.compareEligible, false, `${range} must not be comparable`);
    assert.equal(plan.previousStartDay, '');
    assert.equal(plan.previousEndDay, '');
  }
});

test('previousSeries keeps finalized zero-view days and never fabricates missing ones', () => {
  const plan = { monthly: false, yesterday: '2026-12-30', mode: 'mixed-daily', today: '2026-12-31' };
  const collected = {
    rows: [
      { day: '2026-12-01', pageViews: 5, visitorDays: 4, source: 'rollup' },
      { day: '2026-12-02', pageViews: 0, visitorDays: 0, source: 'rollup' },
      { day: '2026-12-03', pageViews: 9, visitorDays: 9, source: 'rollup' },
    ],
    missing: ['2026-12-04'],
  };
  const series = query.buildPreviousSeries(plan, collected);
  assert.deepEqual(series, [
    { bucket: '2026-12-01', pageViews: 5, visitorDays: 4, complete: true },
    { bucket: '2026-12-02', pageViews: 0, visitorDays: 0, complete: true },
    { bucket: '2026-12-03', pageViews: 9, visitorDays: 9, complete: true },
  ]);
  // 缺口不补 0：缺失日绝不出现（更不允许变成 0 浏览的 complete 桶）。
  assert.equal(series.some((point) => point.bucket === '2026-12-04'), false);
  assert.equal(query.buildPreviousSeries(plan, { rows: [], missing: [] }).length, 0);
});

test('previousSeries marks raw days final only when raw is the planned source', () => {
  const rows = [{ day: '2026-12-20', pageViews: 3, visitorDays: 3, source: 'raw' }];
  // raw 覆盖起点（保留期 + source_min_day）必须真实覆盖该日，才允许标 complete。
  const rawPlan = {
    monthly: false,
    yesterday: '2026-12-30',
    mode: 'raw',
    today: '2026-12-31',
    rawFromDay: '2026-10-03',
    sourceMinDay: '2026-11-01',
  };
  assert.deepEqual(query.buildPreviousSeries(rawPlan, { rows, missing: [] }), [
    { bucket: '2026-12-20', pageViews: 3, visitorDays: 3, complete: true },
  ]);
  const mixedPlan = { monthly: false, yesterday: '2026-12-30', mode: 'mixed-daily', today: '2026-12-31' };
  assert.deepEqual(query.buildPreviousSeries(mixedPlan, { rows, missing: [] }), [
    { bucket: '2026-12-20', pageViews: 3, visitorDays: 3, complete: false },
  ]);
});

test('previousSeries uses month buckets for monthly ranges', () => {
  const plan = { monthly: true, yesterday: '2026-01-30', mode: 'rollup', today: '2026-01-31' };
  const series = query.buildPreviousSeries(plan, {
    rows: [
      { day: '2025-11-02', pageViews: 2, visitorDays: 2, source: 'rollup' },
      { day: '2025-11-30', pageViews: 3, visitorDays: 3, source: 'rollup' },
      { day: '2025-12-31', pageViews: 4, visitorDays: 4, source: 'rollup' },
      { day: '2026-01-05', pageViews: 1, visitorDays: 1, source: 'rollup' },
    ],
    missing: [],
  });
  assert.deepEqual(series, [
    { bucket: '2025-11', pageViews: 5, visitorDays: 5, complete: true },
    { bucket: '2025-12', pageViews: 4, visitorDays: 4, complete: true },
    // 当月尚未结束：即使有日结行也不能标记为完整月（complete 必须按覆盖真实）。
    { bucket: '2026-01', pageViews: 1, visitorDays: 1, complete: false },
  ]);
});

// ---------------------------------------------------------------- 2026-11-27 数据完整性修复
// 最终审查发现的三个数据问题：
//   1) 历史 /posts/<slug> 行缺 post_id（本文件的纯函数层不涉及，真实 PB 夹具覆盖）；
//   2) raw 请求里「过去的完整日」被错误标成 complete=false，前端无法渲染环比日；
//   3) 首次部署（source_min_day 缺失）时用 previousStart 零填上周期，伪造环比；
//      且只有两侧完整日数量一致、都没有缺日才允许 available。
// 另外锁定：reader 也限流、admin 豁免（429 行为由真实 PB 夹具验证）。

test('raw series marks past covered days complete and today incomplete', () => {
  const plan = query.planQuery(base({ filters: { postId: 'p1' } }), 'overview', MATURE);
  assert.equal(plan.mode, 'raw');
  const rows = [
    { day: '2026-11-24', pageViews: 4, visitorDays: 4, source: 'raw' },
    { day: '2026-11-25', pageViews: 0, visitorDays: 0, source: 'raw' },
    { day: TODAY, pageViews: 5, visitorDays: 5, source: 'raw' },
  ];
  const series = query.buildSeries(plan, { rows, missing: [] });
  assert.equal(series[0].complete, true, 'a past raw day inside coverage is final');
  assert.equal(series[1].complete, true, 'a past raw zero-view day is final too');
  assert.equal(series[2].complete, false, 'today is never a complete day');
});

test('raw series never labels days before the collected source as complete', () => {
  // 站点 2026-11-20 才开始有可核验数据：更早的日期不是「完整 0 浏览」。
  const young = { today: TODAY, sourceMinDay: '2026-11-20', lastFinalizedDay: '2026-11-25' };
  const plan = query.planQuery(base({ filters: { postId: 'p1' } }), 'overview', young);
  assert.equal(plan.mode, 'raw');
  const rows = [
    { day: '2026-11-19', pageViews: 0, visitorDays: 0, source: 'raw' },
    { day: '2026-11-20', pageViews: 2, visitorDays: 2, source: 'raw' },
    { day: TODAY, pageViews: 1, visitorDays: 1, source: 'raw' },
  ];
  const series = query.buildSeries(plan, { rows, missing: [] });
  assert.equal(series[0].complete, false, 'pre-source days are not covered by raw data');
  assert.equal(series[1].complete, true);
  assert.equal(series[2].complete, false);
});

test('raw series without any source evidence is never complete', () => {
  const fresh = { today: TODAY, sourceMinDay: '', lastFinalizedDay: '' };
  const plan = query.planQuery(base({ filters: { postId: 'p1' } }), 'overview', fresh);
  const rows = [
    { day: '2026-11-25', pageViews: 0, visitorDays: 0, source: 'raw' },
    { day: TODAY, pageViews: 1, visitorDays: 1, source: 'raw' },
  ];
  const series = query.buildSeries(plan, { rows, missing: [] });
  assert.equal(series[0].complete, false);
  assert.equal(series[1].complete, false);
});

test('previousSeries reuses the same complete-day rule as the current series', () => {
  const plan = query.planQuery(
    base({ compare: true, filters: { postId: 'p1' } }),
    'overview',
    MATURE,
  );
  assert.equal(plan.mode, 'raw');
  const rows = [
    { day: '2026-09-29', pageViews: 3, visitorDays: 3, source: 'raw' },
    { day: '2026-09-30', pageViews: 0, visitorDays: 0, source: 'raw' },
  ];
  const current = query.buildSeries(plan, { rows, missing: [] });
  const previous = query.buildPreviousSeries(plan, { rows, missing: [] });
  assert.deepEqual(previous, current);
  assert.equal(current[0].complete, true);
  assert.equal(current[1].complete, true);
});

test('fresh deployment without source evidence is never comparable', () => {
  const fresh = { today: TODAY, sourceMinDay: '', lastFinalizedDay: '' };
  const plan = query.planQuery(base({ compare: true }), 'overview', fresh);
  assert.equal(plan.compareEligible, false, 'a fresh deploy must not zero-fill the previous window');
  const compare = query.compareOf(
    plan,
    { completeDays: 29, missingDays: [], completeAverage: 5 },
    null,
  );
  assert.equal(compare.available, false);
  assert.equal(compare.baseline, null);
  assert.equal(compare.delta, null);
  assert.equal(compare.reason, 'PREVIOUS_WINDOW_NOT_COVERED');
});

test('compare requires the previous window inside verifiable coverage', () => {
  // source_min_day 晚于 30d 上周期起点 → 上周期没有可核验证据，不可比。
  const late = { today: TODAY, sourceMinDay: '2026-10-15', lastFinalizedDay: '2026-11-25' };
  assert.equal(query.planQuery(base({ compare: true }), 'overview', late).compareEligible, false);
  // 数据起点足够早、raw 保留边界也覆盖上周期 → 可比。
  assert.equal(query.planQuery(base({ compare: true }), 'overview', MATURE).compareEligible, true);
});

test('compare is available only when both windows have the same complete-day count', () => {
  const plan = query.planQuery(base({ compare: true }), 'overview', MATURE);
  const previous = { days: 29, pageViews: 145, series: [] };
  const healthy = { completeDays: 29, missingDays: [], completeAverage: 5 };
  const ok = query.compareOf(plan, healthy, previous);
  assert.equal(ok.available, true);
  assert.equal(ok.baseline, 5);
  assert.equal(ok.delta, 0);

  const shorter = query.compareOf(
    plan,
    { completeDays: 28, missingDays: [], completeAverage: 5 },
    previous,
  );
  assert.equal(shorter.available, false);
  assert.equal(shorter.baseline, null);
  assert.equal(shorter.delta, null);
  assert.equal(shorter.reason, 'CURRENT_WINDOW_NOT_COVERED');

  const gap = query.compareOf(
    plan,
    { completeDays: 29, missingDays: ['2026-11-20'], completeAverage: 5 },
    previous,
  );
  assert.equal(gap.available, false);
  assert.equal(gap.reason, 'CURRENT_WINDOW_NOT_COVERED');

  const noPrevious = query.compareOf(plan, healthy, null);
  assert.equal(noPrevious.available, false);
  assert.equal(noPrevious.baseline, null);
  assert.equal(noPrevious.reason, 'PREVIOUS_WINDOW_NOT_COVERED');
});

test('overview rate plan keeps readers at 30/min and exempts admins', () => {
  const anonymous = query.overviewRatePlan('');
  assert.equal(anonymous.exempt, false);
  assert.equal(anonymous.limit, 30);
  const reader = query.overviewRatePlan('reader');
  assert.equal(reader.exempt, false);
  assert.equal(reader.limit, 30);
  assert.equal(reader.scope, 'reader');
  const author = query.overviewRatePlan('author');
  assert.equal(author.exempt, false);
  assert.ok(author.limit > 30, 'authors keep a higher threshold than readers');
  assert.equal(query.overviewRatePlan('admin').exempt, true);
  assert.equal(query.overviewRatePlan('super_admin').exempt, true);
});
