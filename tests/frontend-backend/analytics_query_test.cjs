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
