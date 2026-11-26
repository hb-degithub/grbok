'use strict';

// Task 1 纯函数契约测试：不加载 PocketBase 全局，只依赖 Node 内置模块。
// 运行：node --test tests/frontend-backend/analytics_contract_test.cjs
//
// 下面四个用例来自计划中的固定测试代码，是必须满足的接口契约；
// 其后的用例补充锁定时区边界、白名单与失败关闭行为。

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { execFileSync } = require('node:child_process');

const time = require('../../pb_hooks/lib/analytics_time.js');
const contract = require('../../pb_hooks/lib/analytics_contract.js');

test('7d contains seven Asia/Shanghai dates and a UTC exclusive boundary', () => {
  const result = time.windowForRange('7d', new Date('2026-11-26T03:00:00Z'));
  assert.equal(result.from, '2026-11-19 16:00:00');
  assert.equal(result.toExclusive, '2026-11-26 16:00:00');
  assert.equal(result.days.length, 7);
  assert.equal(result.days[0], '2026-11-20');
  assert.equal(result.days[6], '2026-11-26');
});

test('average denominator includes zero-view days and previous period is complete', () => {
  assert.equal(contract.averageDaily(14, ['2026-11-20', '2026-11-21']), 7);
  assert.equal(contract.averageDaily(0, ['2026-11-20', '2026-11-21']), 0);
  const query = contract.normalizeQuery({ range: '90d', postId: 'p1', country: 'CN', compare: '1' });
  assert.equal(query.compare, true);
  assert.equal(contract.canCompareRaw(query, '2026-11-26', '2026-08-29'), false);
});

test('invalid ranges, incompatible post/path and dangerous dimensions fail closed', () => {
  assert.equal(contract.normalizeQuery({range:'90d'}).range, '90d');
  assert.equal(contract.normalizeQuery({range:'999d'}).error, 'INVALID_RANGE');
  assert.equal(contract.normalizeQuery({postId:'p1',path:'/about'}).error, 'INVALID_FILTER');
  assert.equal(contract.normalizeQuery({dimension:'visitor_hash'}).error, 'INVALID_FILTER');
});

test('small public country has no numeric DTO or heat value', () => {
  assert.deepEqual(contract.publicCountry({key:'CN',views:4,visitorDays:4}), null);
  assert.deepEqual(contract.publicCountry({key:'CN',views:5,visitorDays:1}),
    {key:'CN',views:5,visitorDays:1});
});

// ---------------------------------------------------------------------------
// 补充锁定：固定 +08:00、无宿主时区依赖。
// ---------------------------------------------------------------------------

test('30d window rolls over at Asia/Shanghai midnight, not UTC midnight', () => {
  // 2026-11-26T16:00:00Z 正是上海 2026-11-27 00:00。
  const result = time.windowForRange('30d', new Date('2026-11-26T16:00:00Z'));
  assert.equal(result.today, '2026-11-27');
  assert.equal(result.from, '2026-10-28 16:00:00');
  assert.equal(result.toExclusive, '2026-11-27 16:00:00');
  assert.equal(result.days.length, 30);
  assert.equal(result.days[0], '2026-10-29');
  assert.equal(result.days[29], '2026-11-27');
});

test('90d and 1y windows contain one entry per natural day', () => {
  const now = new Date('2026-11-26T03:00:00Z');
  assert.equal(time.windowForRange('90d', now).days.length, 90);
  assert.equal(time.windowForRange('90d', now).days[0], time.shiftDay('2026-11-26', -89));
  assert.equal(time.windowForRange('1y', now).days.length, 365);
});

test('all-history has no fixed window and refuses to degrade to one day', () => {
  // Task 4 的 all 必须从 analytics_meta.source_min_day 展开；静默返回 1 天会让
  // 「全部时间」看起来像「今天」，比直接失败更危险。
  assert.equal(time.rangeDayCount('7d'), 7);
  assert.equal(time.rangeDayCount('all'), null);
  const now = new Date('2026-11-26T03:00:00Z');
  assert.throws(() => time.windowForRange('all', now), /ALL_REQUIRES_SOURCE_MIN_DAY/);
  assert.throws(() => time.windowForRange('all', now), Error);
  // 固定窗口不受 all 哨兵影响，仍是整段天数。
  assert.equal(time.windowForRange('30d', now).days.length, 30);
});

test('calendar helpers ignore the host timezone', () => {
  const modulePath = require.resolve('../../pb_hooks/lib/analytics_time.js');
  const script = "const t = require(process.argv[1]);"
    + "const w = t.windowForRange('7d', new Date('2026-11-26T03:00:00Z'));"
    + 'process.stdout.write([w.from, w.toExclusive, w.days[0], w.days[6]].join("|"));';
  const expected = '2026-11-19 16:00:00|2026-11-26 16:00:00|2026-11-20|2026-11-26';
  for (const zone of ['America/New_York', 'Pacific/Kiritimati', 'Asia/Shanghai']) {
    const output = execFileSync(process.execPath, ['-e', script, modulePath], {
      env: Object.assign({}, process.env, { TZ: zone }),
      encoding: 'utf8',
    });
    assert.equal(output, expected, 'window must not depend on TZ=' + zone);
  }
});

test('day helpers reject malformed days instead of normalizing them', () => {
  assert.throws(() => time.shiftDay('2026-13-01', 1), /Invalid day/);
  assert.throws(() => time.shiftDay('2026-02-31', 1), /Invalid day/);
  assert.throws(() => time.utcBoundary('not-a-day'), /Invalid day/);
});

// ---------------------------------------------------------------------------
// 补充锁定：查询白名单与规范化。
// ---------------------------------------------------------------------------

test('exact whitelists are exported and unchanged', () => {
  assert.deepEqual(contract.RANGES, ['7d', '30d', '90d', '1y', 'all']);
  assert.deepEqual(contract.DIMENSIONS, ['post', 'path', 'referrer', 'country', 'region', 'device']);
  assert.deepEqual(contract.DEVICES, ['desktop', 'mobile', 'tablet', 'bot']);
});

test('normalizeQuery applies defaults and normalizes whitelisted filters', () => {
  const query = contract.normalizeQuery({
    range: '7d',
    postId: 'p1',
    referrerOrigin: 'https://Example.COM/',
    country: 'cn',
    device: 'MOBILE',
    dimension: 'country',
    page: '2',
    limit: '500',
  });
  assert.equal(query.range, '7d');
  assert.equal(query.compare, false);
  assert.equal(query.dimension, 'country');
  assert.equal(query.page, 2);
  assert.equal(query.limit, 100, 'limit must be capped at 100');
  assert.deepEqual(query.filters, {
    postId: 'p1',
    referrerOrigin: 'https://Example.COM',
    country: 'CN',
    device: 'mobile',
  });

  const defaults = contract.normalizeQuery({});
  assert.equal(defaults.range, '30d');
  assert.equal(defaults.page, 1);
  assert.equal(defaults.limit, 20);
  assert.deepEqual(defaults.filters, {});
});

test('normalizeQuery accepts nested filters and rejects unknown keys', () => {
  const nested = contract.normalizeQuery({ range: '30d', filters: { path: '/about' } });
  assert.deepEqual(nested.filters, { path: '/about' });
  assert.equal(contract.normalizeQuery({ filters: 'p1' }).error, 'INVALID_FILTER');
  assert.equal(contract.normalizeQuery({ filters: { visitorHash: 'x' } }).error, 'INVALID_FILTER');
  assert.equal(contract.normalizeQuery({ visitor_hash: 'x' }).error, 'INVALID_FILTER');
  assert.equal(contract.normalizeQuery({ ip: '203.0.113.1' }).error, 'INVALID_FILTER');
});

test('normalizeQuery fails closed on unsafe filter values', () => {
  assert.equal(contract.normalizeQuery({ path: '/a/../b' }).error, 'INVALID_FILTER');
  assert.equal(contract.normalizeQuery({ path: 'javascript:alert(1)' }).error, 'INVALID_FILTER');
  assert.equal(contract.normalizeQuery({ path: '/a<script>' }).error, 'INVALID_FILTER');
  assert.equal(contract.normalizeQuery({ postId: '' }).filters.postId, undefined);
  assert.equal(contract.normalizeQuery({ device: 'unknown' }).error, 'INVALID_FILTER');
  assert.equal(contract.normalizeQuery({ country: 'CHN' }).error, 'INVALID_FILTER');
  assert.equal(contract.normalizeQuery({ page: '0' }).error, 'INVALID_FILTER');
  assert.equal(contract.normalizeQuery({ page: '10001' }).error, 'INVALID_FILTER');
  assert.equal(contract.normalizeQuery({ limit: '0' }).error, 'INVALID_FILTER');
  assert.equal(contract.normalizeQuery({ compare: 'previous' }).compare, true);
});

test('path filter reuses the stats_lib whitelist and percent-encoding rules', () => {
  // 与 pb_hooks/lib/stats_lib.js 的 PATH_ALLOWED_PATTERN / PATH_BAD_ESCAPE_PATTERN
  // 对齐：放行 RFC 3986 可打印子集、CJK 原字符与合法 %XX；拒绝空白/控制字符/HTML 元字符。
  assert.equal(contract.normalizeQuery({ path: '/tags/中文' }).filters.path, '/tags/中文');
  assert.equal(contract.normalizeQuery({ path: '/posts/a-b_c.d~e' }).filters.path, '/posts/a-b_c.d~e');
  assert.equal(
    contract.normalizeQuery({ path: '/search?q=1&x=%E4%B8%AD' }).filters.path,
    '/search?q=1&x=%E4%B8%AD',
  );
  assert.equal(contract.normalizeQuery({ path: '/a#b' }).filters.path, '/a#b');
  assert.equal(contract.normalizeQuery({ path: '/a%2' }).error, 'INVALID_FILTER');
  assert.equal(contract.normalizeQuery({ path: '/a%zz' }).error, 'INVALID_FILTER');
  assert.equal(contract.normalizeQuery({ path: '/a b' }).error, 'INVALID_FILTER');
  assert.equal(contract.normalizeQuery({ path: '/a\u3000b' }).error, 'INVALID_FILTER');
  assert.equal(contract.normalizeQuery({ path: '/a\nb' }).error, 'INVALID_FILTER');
  assert.equal(contract.normalizeQuery({ path: '/a\\b' }).error, 'INVALID_FILTER');
  assert.equal(contract.normalizeQuery({ path: '//evil.example' }).error, 'INVALID_FILTER');
});

test('postId stays inside the stats_lib post id bound', () => {
  const max = 'a'.repeat(64);
  assert.equal(contract.normalizeQuery({ postId: max }).filters.postId, max);
  assert.equal(contract.normalizeQuery({ postId: 'a'.repeat(65) }).error, 'INVALID_FILTER');
});

test('region filter requires the stored country|region form', () => {
  // 汇总键是 country|region_code；裸 region 无法唯一定位，必须失败关闭。
  assert.deepEqual(contract.normalizeQuery({ region: 'CN|beijing' }).filters, { region: 'CN|beijing' });
  assert.deepEqual(contract.normalizeQuery({ region: 'cn|beijing' }).filters, { region: 'CN|beijing' });
  assert.equal(
    contract.normalizeQuery({ region: 'CN|' + 'x'.repeat(32) }).filters.region,
    'CN|' + 'x'.repeat(32),
  );
  assert.equal(contract.normalizeQuery({ region: 'CN|' + 'x'.repeat(33) }).error, 'INVALID_FILTER');
  assert.equal(contract.normalizeQuery({ region: 'beijing' }).error, 'INVALID_FILTER');
  assert.equal(contract.normalizeQuery({ region: '|beijing' }).error, 'INVALID_FILTER');
  assert.equal(contract.normalizeQuery({ region: 'CHN|beijing' }).error, 'INVALID_FILTER');
  assert.equal(contract.normalizeQuery({ region: 'CN|bei|jing' }).error, 'INVALID_FILTER');
});

test('referrerOrigin mirrors stats_lib safeReferrerOrigin storage semantics', () => {
  // 入库只保留 scheme://host，仅 scheme 转小写，host 大小写原样保留。
  assert.deepEqual(
    contract.normalizeQuery({ referrerOrigin: 'https://Example.COM/' }).filters,
    { referrerOrigin: 'https://Example.COM' },
  );
  assert.deepEqual(
    contract.normalizeQuery({ referrerOrigin: 'HTTPS://Example.COM/a?b=1#c' }).filters,
    { referrerOrigin: 'https://Example.COM' },
  );
  assert.deepEqual(
    contract.normalizeQuery({ referrerOrigin: 'http://Example.COM:8080' }).filters,
    { referrerOrigin: 'http://Example.COM:8080' },
  );
  const unsafe = [
    'https://a.example\\evil',
    'https://user:pass@a.example',
    'ftp://a.example',
    'https://',
    'https://a b.example',
    'a.example',
  ];
  for (const bad of unsafe) {
    assert.equal(contract.normalizeQuery({ referrerOrigin: bad }).error, 'INVALID_FILTER', bad);
  }
});

test('empty-string filters are ignored as not provided', () => {
  const query = contract.normalizeQuery({
    range: '7d',
    postId: '',
    path: '',
    referrerOrigin: '',
    country: '',
    region: '',
    device: '',
  });
  assert.deepEqual(query.filters, {});
  assert.equal(contract.normalizeQuery({ filters: { path: '   ', region: '' } }).filters.path, undefined);
  // 顶层空串 = 未提供，应继续读 filters 里的值，而不是把嵌套值一起丢掉。
  assert.equal(
    contract.normalizeQuery({ path: '', filters: { path: '/about' } }).filters.path,
    '/about',
  );
  assert.equal(contract.activeFilterCount({ path: '', region: '' }), 0);
});

test('activeFilterCount counts only populated filter keys', () => {
  assert.equal(contract.activeFilterCount({}), 0);
  assert.equal(contract.activeFilterCount({ postId: 'p1', country: 'CN' }), 2);
  assert.equal(contract.activeFilterCount({ postId: '', path: undefined, device: 'bot' }), 1);
  assert.equal(contract.activeFilterCount(null), 0);
});

// ---------------------------------------------------------------------------
// 补充锁定：环比原始覆盖判定。
// ---------------------------------------------------------------------------

test('canCompareRaw compares the previous complete day, never today', () => {
  const q7 = contract.normalizeQuery({ range: '7d', compare: '1' });
  // 当前窗口 11-20..11-26（含今天的残日）；上周期必须排除今天，只剩 6 个完整
  // 自然日 11-14..11-19，紧邻当前窗口起点 11-20。
  assert.equal(contract.canCompareRaw(q7, '2026-11-26', '2026-11-14'), true);
  assert.equal(contract.canCompareRaw(q7, '2026-11-26', '2026-11-01'), true);
  assert.equal(contract.canCompareRaw(q7, '2026-11-26', '2026-11-13'), true);
  assert.equal(contract.canCompareRaw(q7, '2026-11-26', '2026-11-15'), false);
  assert.equal(contract.canCompareRaw(q7, '2026-11-26', '2026-11-19'), false);
  assert.equal(contract.canCompareRaw(q7, '2026-11-26', ''), false);
});

test('canCompareRaw fails closed on malformed days without throwing', () => {
  const q7 = contract.normalizeQuery({ range: '7d', compare: '1' });
  const badDays = ['bad-day', '2026-13-01', '2026-02-31', '', ' 2026-11-26', 20261126, null, undefined, {}];
  for (const bad of badDays) {
    assert.equal(contract.canCompareRaw(q7, bad, '2026-11-01'), false, 'today=' + String(bad));
    assert.equal(contract.canCompareRaw(q7, '2026-11-26', bad), false, 'rawFromDay=' + String(bad));
  }
  assert.equal(contract.canCompareRaw(null, '2026-11-26', '2026-11-01'), false);
});

test('canCompareRaw always refuses 90d and all raw comparisons', () => {
  const q90 = contract.normalizeQuery({ range: '90d', compare: '1' });
  const qAll = contract.normalizeQuery({ range: 'all', compare: '1' });
  assert.equal(contract.canCompareRaw(q90, '2026-11-26', '2026-01-01'), false);
  assert.equal(contract.canCompareRaw(qAll, '2026-11-26', '2026-01-01'), false);
});

// ---------------------------------------------------------------------------
// 补充锁定：公开小样本抑制（max(views, visitorDays) < 5）。
// ---------------------------------------------------------------------------

test('publicCountry suppresses on the larger of views and visitorDays', () => {
  // max(views, visitorDays) >= 5 就要披露：单一指标大也不能被另一个小指标掩盖。
  assert.deepEqual(
    contract.publicCountry({ key: 'CN', views: 100, visitorDays: 3 }),
    { key: 'CN', views: 100, visitorDays: 3 },
  );
  assert.deepEqual(
    contract.publicCountry({ key: 'CN', views: 2, visitorDays: 5 }),
    { key: 'CN', views: 2, visitorDays: 5 },
  );
  assert.equal(contract.publicCountry({ key: 'CN', views: 4, visitorDays: 4 }), null);
  assert.equal(contract.publicCountry({ key: '', views: 50, visitorDays: 50 }), null);
  assert.equal(contract.publicCountry({ key: 'CN', views: 'x', visitorDays: 5 }), null);
  assert.equal(contract.publicCountry(null), null);
  assert.equal(contract.publicCountry({ key: 'CN', views: 5, visitorDays: 5, city: 'X' }).city, undefined);
});

test('publicCountry refuses coerced counts instead of inventing zeros', () => {
  // null / '' / true / 字符串 / 负数 / NaN / Infinity 都不能被 Number(...) 强转后通过。
  const badCounts = [null, '', true, false, '5', -1, NaN, Infinity, undefined];
  for (const bad of badCounts) {
    assert.equal(
      contract.publicCountry({ key: 'CN', views: bad, visitorDays: 5 }),
      null,
      'views=' + String(bad),
    );
    assert.equal(
      contract.publicCountry({ key: 'CN', views: 5, visitorDays: bad }),
      null,
      'visitorDays=' + String(bad),
    );
  }
  // 真实 number 仍按整数截断后披露。
  assert.deepEqual(
    contract.publicCountry({ key: 'CN', views: 5.9, visitorDays: 5.9 }),
    { key: 'CN', views: 5, visitorDays: 5 },
  );
});

test('averageDaily divides by the requested window size, including zero days', () => {
  assert.equal(contract.averageDaily(100, 30), 100 / 30);
  assert.equal(contract.averageDaily(0, 30), 0);
  assert.equal(contract.averageDaily(10, 0), 0);
  assert.equal(contract.averageDaily(10, []), 0);
  assert.equal(contract.averageDaily('bad', ['a', 'b']), 0);
});

// ---------------------------------------------------------------------------
// 纯度：模块必须能在只有 module/exports/require 的裸 VM 中加载，
// 不能依赖 $app/$security/$http 等 PocketBase 全局。
// ---------------------------------------------------------------------------

function loadPureModule(filePath, cache) {
  if (cache[filePath]) return cache[filePath].exports;
  const module_ = { exports: {} };
  cache[filePath] = module_;
  const dir = path.dirname(filePath);
  const source = fs.readFileSync(filePath, 'utf8');
  const sandbox = {
    module: module_,
    exports: module_.exports,
    console,
    require(id) {
      if (id.charAt(0) === '.') return loadPureModule(path.resolve(dir, id), cache);
      throw new Error('pure module must not require non-relative dependency: ' + id);
    },
  };
  vm.runInNewContext(source, sandbox, { filename: filePath });
  return module_.exports;
}

test('pure modules load in a bare VM with no PocketBase globals', () => {
  const root = path.resolve(__dirname, '../..');
  const sandboxTime = loadPureModule(path.join(root, 'pb_hooks/lib/analytics_time.js'), {});
  const sandboxContract = loadPureModule(path.join(root, 'pb_hooks/lib/analytics_contract.js'), {});
  assert.equal(
    sandboxTime.windowForRange('7d', new Date('2026-11-26T03:00:00Z')).days.length,
    7,
  );
  // VM 里创建的对象原型来自另一个 realm，不能直接 deepStrictEqual，用 JSON 比较值。
  assert.equal(
    JSON.stringify(sandboxContract.publicCountry({ key: 'CN', views: 5, visitorDays: 1 })),
    JSON.stringify({ key: 'CN', views: 5, visitorDays: 1 }),
  );
  assert.equal(sandboxContract.normalizeQuery({ range: '999d' }).error, 'INVALID_RANGE');
});
