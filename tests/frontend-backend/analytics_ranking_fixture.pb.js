(function () {
/// <reference path="../pb_local/pb/pb_data/types.d.ts" />

// Task 13 真实 PocketBase 夹具：排行「只取榜单 vs 需要分页总数」与「按需文章
// 标签」的对照数据 + 独立 SQL 预言机 + 规模/时序探针。
//
// 边界：只服务 scripts/test-analytics-ranking-local.mjs（隔离测试库）。所有路由
// 都是测试专用；生产部署不会挂载 tests/ 下的任何文件。
//
// 为什么需要独立 SQL 预言机：驱动要断言「首页 / 末页 / 越界页」的 key、views、
// visitorDays 与精确 total，不能反向调用被测模块来推算期望值。因此这里用同一份
// 口径写第二遍 SQL（按 (day,key) 去重后再按 key 汇总），逐行比对模块输出。
//
// PB JSVM 陷阱（与 pb_hooks/stats_track.pb.js 顶部注释一致）：routerAdd 回调按
// 源码字符串在请求级 runtime 重新 eval，访问不到本 IIFE 闭包变量，因此每个
// handler 里都重新定义自己需要的常量与辅助函数；不使用原生数组方法，循环用 for。

// ---------------------------------------------------------------- 诊断计数

// 读取/重置 analytics_query 的诊断计数：驱动用它断言
//   * 总览排行 rankingTotals === 0（不查分页总数）；
//   * 下钻首页/末页 rankingTotals === 0（COUNT(*) OVER () 一次聚合）；
//   * 越界空页 rankingTotals === 1（唯一补 COUNT 的路径）；
//   * postLabelQueries / postLabelRows 只覆盖入榜的 ID。
routerAdd('GET', '/api/test/analytics-ranking/stats', function (e) {
  var analyticsQuery = require(__hooks + '/lib/analytics_query.js');
  return e.json(200, analyticsQuery._queryStats());
});

routerAdd('POST', '/api/test/analytics-ranking/reset-stats', function (e) {
  var analyticsQuery = require(__hooks + '/lib/analytics_query.js');
  analyticsQuery._resetQueryStats();
  return e.json(200, { ok: true, stats: analyticsQuery._queryStats() });
});

routerAdd('POST', '/api/test/analytics-ranking/reset-caches', function (e) {
  var analyticsQuery = require(__hooks + '/lib/analytics_query.js');
  analyticsQuery._resetAnalyticsCaches();
  return e.json(200, { ok: true, stats: analyticsQuery._queryStats() });
});

// ---------------------------------------------------------------- 同分种子

// 在同一自然日种入 count 条「每个 key 恰好 1 次浏览」的非文章路径：
//   /tie-0 .. /tie-{count-1}（各行 distinct visitor_hash → visitorDays 都是 1）。
// 用于锁定同分排序（views DESC, key ASC）、跨页不重不漏与越界页 total。
routerAdd('POST', '/api/test/analytics-ranking/seed-ties', function (e) {
  var time = require(__hooks + '/lib/analytics_time.js');
  var dao = $app.dao();
  var day = String(e.queryParam('day') || '');
  var count = Number(e.queryParam('count') || 5);
  var prefix = String(e.queryParam('prefix') || '/tie-');
  if (!time.isValidDay(day)) return e.json(400, { ok: false, code: 'INVALID_DAY' });
  if (!isFinite(count) || count < 1 || count > 500) return e.json(400, { ok: false, code: 'INVALID_COUNT' });
  if (prefix.charAt(0) !== '/') return e.json(400, { ok: false, code: 'INVALID_PREFIX' });

  var parts = String(day).split('-');
  var startMs = Date.UTC(Number(parts[0]), Number(parts[1]) - 1, Number(parts[2]))
    - 8 * 3600000 + 9 * 3600000;
  var created = new Date(startMs).toISOString().replace('T', ' ').slice(0, 19) + '.500Z';

  dao.db().newQuery('DELETE FROM page_views WHERE path LIKE {:prefix}').bind({
    prefix: prefix + '%',
  }).execute();
  dao.db().newQuery(
    'INSERT INTO page_views (id, created, updated, path, referrer, ua_category,'
    + ' visitor_hash, event, country, region_code, city, post_id, geo_status)'
    + ' WITH RECURSIVE seq(x) AS (SELECT 0 UNION ALL SELECT x + 1 FROM seq WHERE x < {:count} - 1)'
    + ' SELECT printf(\'%015d\', 610000000000000 + x), {:created}, {:created},'
    + ' {:prefix} || x, \'\', \'desktop\', \'tie-\' || x, \'pageview\', \'CN\','
    + ' \'beijing\', \'\', \'\', \'resolved\' FROM seq',
  ).bind({ count: count, created: created, prefix: prefix }).execute();

  var rows = arrayOf(new DynamicModel({ total: 0 }));
  dao.db().newQuery('SELECT COUNT(*) AS total FROM page_views WHERE path LIKE {:prefix}').bind({
    prefix: prefix + '%',
  }).all(rows);
  var keys = [];
  for (var i = 0; i < count; i++) keys.push(prefix + i);
  return e.json(200, {
    ok: true,
    day: day,
    count: count,
    inserted: rows.length ? Number(rows[0].total) : -1,
    keys: keys,
  });
});

// ---------------------------------------------------------------- 规模种子

// 生成 count 篇已发布文章（slug=scale-post-<n>，title=Scale Post <n>）。用于证明
// 「国家/设备维度不加载全站文章」：文章总数远大于 topPosts 需要的标签数。
routerAdd('POST', '/api/test/analytics-ranking/seed-posts', function (e) {
  var dao = $app.dao();
  var count = Number(e.queryParam('count') || 250);
  if (!isFinite(count) || count < 1 || count > 2000) return e.json(400, { ok: false, code: 'INVALID_COUNT' });
  var existing = dao.findRecordsByFilter('posts', 'slug ~ "scale-post-"', '', 2000, 0);
  for (var d = 0; d < existing.length; d++) dao.deleteRecord(existing[d]);
  var collection = dao.findCollectionByNameOrId('posts');
  var created = 0;
  for (var i = 0; i < count; i++) {
    var record = new Record(collection);
    record.set('title', 'Scale Post ' + i);
    record.set('slug', 'scale-post-' + i);
    record.set('content', '<p>ranking scale fixture</p>');
    record.set('excerpt', 'ranking scale fixture');
    record.set('status', 'published');
    record.set('views', 0);
    dao.saveRecord(record);
    created++;
  }
  var totals = arrayOf(new DynamicModel({ total: 0, published: 0 }));
  dao.db().newQuery(
    "SELECT COUNT(*) AS total, SUM(CASE WHEN status = 'published' THEN 1 ELSE 0 END) AS published FROM posts",
  ).all(totals);
  return e.json(200, {
    ok: true,
    created: created,
    posted: 'Scale Post ' + (count - 1),
    totalPosts: totals.length ? Number(totals[0].total) : -1,
    publishedPosts: totals.length ? Number(totals[0].published) : -1,
  });
});

// 给每篇 scale-post 种入 perPost 条浏览（post 维度排行 → 需要文章标签）。用于
// 验证大导出时标签按批读取（POST_LABEL_BATCH_SIZE）而不是一条巨型 IN (...)。
routerAdd('POST', '/api/test/analytics-ranking/seed-post-views', function (e) {
  var time = require(__hooks + '/lib/analytics_time.js');
  var dao = $app.dao();
  var posts = Number(e.queryParam('posts') || 250);
  var perPost = Number(e.queryParam('perPost') || 4);
  var days = Number(e.queryParam('days') || 7);
  var day = String(e.queryParam('day') || '');
  if (!time.isValidDay(day)) return e.json(400, { ok: false, code: 'INVALID_DAY' });
  if (!isFinite(posts) || posts < 1 || posts > 2000) return e.json(400, { ok: false, code: 'INVALID_POSTS' });
  if (!isFinite(perPost) || perPost < 1 || perPost > 100) return e.json(400, { ok: false, code: 'INVALID_PER_POST' });
  if (!isFinite(days) || days < 1 || days > 28) return e.json(400, { ok: false, code: 'INVALID_DAYS' });
  var total = posts * perPost;

  dao.db().newQuery("DELETE FROM page_views WHERE visitor_hash LIKE 'scale-post-%'").execute();
  var parts = String(day).split('-');
  // 起点 = day - days 的上海 00:00（UTC 表示）；偏移 0..days-1 天 + <1 小时，
  // 因此行只落在 day-days..day-1，绝不越过 day 的白昼边界混进「今天」残日。
  var baseMs = Date.UTC(Number(parts[0]), Number(parts[1]) - 1, Number(parts[2]))
    - 8 * 3600000 - days * 86400000;
  var base = new Date(baseMs).toISOString().replace('T', ' ').slice(0, 19);

  dao.db().newQuery(
    'INSERT INTO page_views (id, created, updated, path, referrer, ua_category,'
    + ' visitor_hash, event, country, region_code, city, post_id, geo_status)'
    + ' WITH RECURSIVE seq(x) AS (SELECT 0 UNION ALL SELECT x + 1 FROM seq WHERE x < {:total} - 1),'
    + ' postnums AS (SELECT id, (ROW_NUMBER() OVER (ORDER BY slug)) - 1 AS n'
    + " FROM posts WHERE slug LIKE 'scale-post-%')"
    + ' SELECT printf(\'%015d\', 620000000000000 + x),'
    + ' strftime(\'%Y-%m-%d %H:%M:%f\', {:base}, \'+\' || ((x % {:days}) * 86400 + (x % 3600)) || \' seconds\') || \'Z\','
    + ' strftime(\'%Y-%m-%d %H:%M:%f\', {:base}, \'+\' || ((x % {:days}) * 86400 + (x % 3600)) || \' seconds\') || \'Z\','
    + ' \'/scale-post/\' || (x % {:posts}), \'\','
    + " CASE WHEN x % 2 = 0 THEN 'mobile' ELSE 'desktop' END,"
    + " 'scale-post-' || x, 'pageview', 'CN', 'beijing', '', pn.id, 'resolved'"
    + ' FROM seq JOIN postnums pn ON pn.n = (x % {:posts})',
  ).bind({
    total: total,
    base: base,
    days: days,
    posts: posts,
  }).execute();

  var rows = arrayOf(new DynamicModel({ total: 0, keys: 0 }));
  dao.db().newQuery(
    "SELECT COUNT(*) AS total, COUNT(DISTINCT post_id) AS keys FROM page_views"
    + ' WHERE visitor_hash LIKE \'scale-post-%\'',
  ).all(rows);
  return e.json(200, {
    ok: true,
    inserted: rows.length ? Number(rows[0].total) : -1,
    postKeys: rows.length ? Number(rows[0].keys) : -1,
    perPost: perPost,
  });
});

// 用一条递归 CTE 快速种入 count 条合成访问（默认 10 万），分布在最近 days 个
// 自然日、paths 个非文章路径上；供下钻 P95 与双聚合/单聚合对照。
routerAdd('POST', '/api/test/analytics-ranking/seed-views', function (e) {
  var time = require(__hooks + '/lib/analytics_time.js');
  var dao = $app.dao();
  var count = Number(e.queryParam('count') || 100000);
  var days = Number(e.queryParam('days') || 28);
  var paths = Number(e.queryParam('paths') || 200);
  var prefix = String(e.queryParam('prefix') || '/scale/');
  var today = time.localDay(new Date());
  if (!isFinite(count) || count < 1 || count > 200000) return e.json(400, { ok: false, code: 'INVALID_COUNT' });
  if (!isFinite(days) || days < 1 || days > 28) return e.json(400, { ok: false, code: 'INVALID_DAYS' });
  if (!isFinite(paths) || paths < 1 || paths > 5000) return e.json(400, { ok: false, code: 'INVALID_PATHS' });
  if (prefix.charAt(0) !== '/') return e.json(400, { ok: false, code: 'INVALID_PREFIX' });

  dao.db().newQuery("DELETE FROM page_views WHERE visitor_hash LIKE 'scale-view-%'").execute();
  var base = time.utcBoundary(time.shiftDay(today, -days));
  dao.db().newQuery(
    'INSERT INTO page_views (id, created, updated, path, referrer, ua_category,'
    + ' visitor_hash, event, country, region_code, city, post_id, geo_status)'
    + ' WITH RECURSIVE seq(x) AS (SELECT 0 UNION ALL SELECT x + 1 FROM seq WHERE x < {:count} - 1)'
    + ' SELECT printf(\'%015d\', 630000000000000 + x),'
    + ' strftime(\'%Y-%m-%d %H:%M:%f\', {:base}, \'+\' || ((x % {:days}) * 86400 + (x % 3600)) || \' seconds\') || \'Z\','
    + ' strftime(\'%Y-%m-%d %H:%M:%f\', {:base}, \'+\' || ((x % {:days}) * 86400 + (x % 3600)) || \' seconds\') || \'Z\','
    + ' {:prefix} || (x % {:paths}),'
    + " CASE WHEN x % 3 = 0 THEN 'https://scale-ref.example' ELSE '' END,"
    + " CASE WHEN x % 2 = 0 THEN 'mobile' ELSE 'desktop' END,"
    + " 'scale-view-' || x, 'pageview',"
    + " CASE WHEN x % 10 = 0 THEN '' ELSE 'CN' END,"
    + " 'beijing', '', '', 'resolved' FROM seq",
  ).bind({
    count: count,
    base: base,
    days: days,
    paths: paths,
    prefix: prefix,
  }).execute();

  var rows = arrayOf(new DynamicModel({ total: 0, keys: 0 }));
  dao.db().newQuery(
    "SELECT COUNT(*) AS total, COUNT(DISTINCT path) AS keys FROM page_views"
    + " WHERE visitor_hash LIKE 'scale-view-%'",
  ).all(rows);
  return e.json(200, {
    ok: true,
    inserted: rows.length ? Number(rows[0].total) : -1,
    pathKeys: rows.length ? Number(rows[0].keys) : -1,
    fromDay: time.shiftDay(today, -days),
    toDay: today,
  });
});

routerAdd('POST', '/api/test/analytics-ranking/clear-scale', function (e) {
  var dao = $app.dao();
  dao.db().newQuery("DELETE FROM page_views WHERE visitor_hash LIKE 'scale-%'").execute();
  dao.db().newQuery("DELETE FROM page_views WHERE path LIKE '/tie-%'").execute();
  var rows = arrayOf(new DynamicModel({ total: 0 }));
  dao.db().newQuery('SELECT COUNT(*) AS total FROM page_views').all(rows);
  return e.json(200, { ok: true, remaining: rows.length ? Number(rows[0].total) : -1 });
});

// ---------------------------------------------------------------- 排行预言机

// 直接调用模块的 raw/rollup 排行（needsTotal=true），并用夹具自己的独立 SQL
// 复算同一页与总数，返回 { module, oracle, match } 供驱动逐行比对。
// 独立 SQL 与模块同口径但不同实现：先按 (day, key) 去重，再按 key 汇总。
routerAdd('GET', '/api/test/analytics-ranking/ranking', function (e) {
  var analyticsQuery = require(__hooks + '/lib/analytics_query.js');
  var time = require(__hooks + '/lib/analytics_time.js');
  var dao = $app.dao();
  var source = String(e.queryParam('source') || 'raw');
  var dimension = String(e.queryParam('dimension') || 'path');
  var fromDay = String(e.queryParam('fromDay') || '');
  var toDay = String(e.queryParam('toDay') || '');
  var limit = Number(e.queryParam('limit') || 2);
  var offset = Number(e.queryParam('offset') || 0);
  if (!time.isValidDay(fromDay) || !time.isValidDay(toDay)) {
    return e.json(400, { ok: false, code: 'INVALID_DAY' });
  }
  if (!isFinite(limit) || limit < 1 || limit > analyticsQuery.MAX_EXPORT_ROWS) {
    return e.json(400, { ok: false, code: 'INVALID_LIMIT' });
  }
  if (!isFinite(offset) || offset < 0) return e.json(400, { ok: false, code: 'INVALID_OFFSET' });

  var moduleResult = source === 'rollup'
    ? analyticsQuery._rollupRanking(dao, dimension, fromDay, toDay, limit, offset, true)
    : analyticsQuery._rawRanking(dao, dimension, fromDay, toDay, {}, limit, offset, true);

  // 原始事件维度需要复刻维度映射；rollup 的 key 就是 value_key，任何维度都可比对。
  var keySql = '';
  var partitionSql = '';
  if (source === 'raw') {
    if (dimension === 'path') {
      keySql = 'pv.path';
      partitionSql = " AND COALESCE(pv.post_id, '') = '' AND substr(pv.path, 1, 7) <> '/posts/'";
    } else if (dimension === 'country') {
      keySql = "CASE WHEN COALESCE(TRIM(pv.country), '') = '' THEN 'unknown'"
        + ' ELSE UPPER(TRIM(pv.country)) END';
    } else if (dimension === 'device') {
      keySql = "CASE WHEN COALESCE(pv.ua_category, '') = '' THEN 'unknown' ELSE pv.ua_category END";
    } else {
      return e.json(400, { ok: false, code: 'UNSUPPORTED_DIMENSION', dimension: dimension });
    }
  }

  var bounds = {
    from: time.utcBoundary(fromDay),
    to: time.utcBoundary(time.shiftDay(toDay, 1)),
  };
  var oraclePage;
  var oracleTotal;
  if (source === 'rollup') {
    var rollupWhere = ' FROM analytics_daily_dimensions WHERE dimension = {:dimension}'
      + ' AND day >= {:fromDay} AND day <= {:toDay}';
    var rollupTotalParams = { dimension: dimension, fromDay: fromDay, toDay: toDay };
    var rollupPageParams = { dimension: dimension, fromDay: fromDay, toDay: toDay, limit: limit, offset: offset };
    oracleTotal = arrayOf(new DynamicModel({ total: 0 }));
    dao.db().newQuery('SELECT COUNT(*) AS total FROM (SELECT value_key' + rollupWhere + ' GROUP BY value_key)')
      .bind(rollupTotalParams).all(oracleTotal);
    oraclePage = arrayOf(new DynamicModel({ key: '', views: 0, visitor_days: 0 }));
    dao.db().newQuery(
      'SELECT value_key AS key, SUM(page_views) AS views, SUM(visitor_days) AS visitor_days'
      + rollupWhere + ' GROUP BY value_key ORDER BY SUM(page_views) DESC, value_key ASC'
      + ' LIMIT {:limit} OFFSET {:offset}',
    ).bind(rollupPageParams).all(oraclePage);
  } else {
    var rawWindowParams = { from: bounds.from, to: bounds.to };
    var rawParams = { from: bounds.from, to: bounds.to, limit: limit, offset: offset };
    var daily = 'SELECT ' + keySql + ' AS k,'
      + " strftime('%Y-%m-%d', pv.created, '+8 hours') AS d,"
      + ' COUNT(*) AS v, COUNT(DISTINCT pv.visitor_hash) AS u'
      + " FROM page_views pv WHERE pv.event = 'pageview'"
      + ' AND pv.created >= {:from} AND pv.created < {:to}' + partitionSql
      + ' GROUP BY d, k';
    oracleTotal = arrayOf(new DynamicModel({ total: 0 }));
    dao.db().newQuery('SELECT COUNT(*) AS total FROM (SELECT k FROM (' + daily + ') GROUP BY k)')
      .bind(rawWindowParams).all(oracleTotal);
    oraclePage = arrayOf(new DynamicModel({ key: '', views: 0, visitor_days: 0 }));
    dao.db().newQuery(
      'SELECT k AS key, SUM(v) AS views, SUM(u) AS visitor_days FROM (' + daily + ')'
      + ' GROUP BY k ORDER BY SUM(v) DESC, k ASC LIMIT {:limit} OFFSET {:offset}',
    ).bind(rawParams).all(oraclePage);
  }

  var oracleItems = [];
  for (var i = 0; i < oraclePage.length; i++) {
    oracleItems.push({
      key: String(oraclePage[i].key),
      views: Number(oraclePage[i].views || 0),
      visitorDays: Number(oraclePage[i].visitor_days || 0),
    });
  }
  var oracle = {
    total: oracleTotal.length ? Number(oracleTotal[0].total || 0) : -1,
    items: oracleItems,
  };
  var moduleItems = moduleResult.items || [];
  var itemsMatch = moduleItems.length === oracleItems.length;
  if (itemsMatch) {
    for (var m = 0; m < moduleItems.length; m++) {
      if (String(moduleItems[m].key) !== oracleItems[m].key
        || Number(moduleItems[m].views) !== oracleItems[m].views
        || Number(moduleItems[m].visitorDays) !== oracleItems[m].visitorDays) {
        itemsMatch = false;
        break;
      }
    }
  }
  return e.json(200, {
    ok: true,
    source: source,
    dimension: dimension,
    fromDay: fromDay,
    toDay: toDay,
    limit: limit,
    offset: offset,
    module: { total: moduleResult.total, items: moduleItems },
    oracle: oracle,
    match: {
      total: Number(moduleResult.total) === Number(oracle.total),
      items: itemsMatch,
      equal: Number(moduleResult.total) === Number(oracle.total) && itemsMatch,
    },
  });
});

// ---------------------------------------------------------------- 时序探针

// 在真实 10 万行上分别计时：
//   double = 旧形状（独立 COUNT 聚合 + 分页聚合，两次全量聚合）
//   single = 新形状（一次最终分组 + COUNT(*) OVER ()）
// 两者都在夹具里用同一份 SQL 口径实现，不调用被测模块，避免自证。
routerAdd('GET', '/api/test/analytics-ranking/bench', function (e) {
  var time = require(__hooks + '/lib/analytics_time.js');
  var maxRows = require(__hooks + '/lib/analytics_query.js').MAX_EXPORT_ROWS;
  var dao = $app.dao();
  var dimension = String(e.queryParam('dimension') || 'path');
  var fromDay = String(e.queryParam('fromDay') || '');
  var toDay = String(e.queryParam('toDay') || '');
  var limit = Number(e.queryParam('limit') || 100);
  var runs = Number(e.queryParam('runs') || 15);
  if (!time.isValidDay(fromDay) || !time.isValidDay(toDay)) {
    return e.json(400, { ok: false, code: 'INVALID_DAY' });
  }
  if (!isFinite(limit) || limit < 1 || limit > maxRows) {
    return e.json(400, { ok: false, code: 'INVALID_LIMIT' });
  }
  if (!isFinite(runs) || runs < 1 || runs > 60) return e.json(400, { ok: false, code: 'INVALID_RUNS' });

  var keySql;
  var partitionSql = '';
  if (dimension === 'path') {
    keySql = 'pv.path';
    partitionSql = " AND COALESCE(pv.post_id, '') = '' AND substr(pv.path, 1, 7) <> '/posts/'";
  } else if (dimension === 'country') {
    keySql = "CASE WHEN COALESCE(TRIM(pv.country), '') = '' THEN 'unknown'"
      + ' ELSE UPPER(TRIM(pv.country)) END';
  } else {
    return e.json(400, { ok: false, code: 'UNSUPPORTED_DIMENSION', dimension: dimension });
  }

  var windowParams = {
    from: time.utcBoundary(fromDay),
    to: time.utcBoundary(time.shiftDay(toDay, 1)),
  };
  var params = { from: windowParams.from, to: windowParams.to, limit: limit, offset: 0 };
  var subquery = 'SELECT ' + keySql + ' AS k,'
    + " strftime('%Y-%m-%d', pv.created, '+8 hours') AS d,"
    + ' COUNT(*) AS v, COUNT(DISTINCT pv.visitor_hash) AS u'
    + " FROM page_views pv WHERE pv.event = 'pageview'"
    + ' AND pv.created >= {:from} AND pv.created < {:to}' + partitionSql
    + ' GROUP BY d, k';
  var totalSql = 'SELECT COUNT(*) AS total FROM (SELECT k FROM (' + subquery + ') GROUP BY k)';
  var doubleSql = 'SELECT k AS key, SUM(v) AS views, SUM(u) AS visitor_days FROM (' + subquery + ')'
    + ' GROUP BY k ORDER BY SUM(v) DESC, k ASC LIMIT {:limit} OFFSET {:offset}';
  var singleSql = 'SELECT k AS key, SUM(v) AS views, SUM(u) AS visitor_days,'
    + ' COUNT(*) OVER () AS total FROM (' + subquery + ')'
    + ' GROUP BY k ORDER BY SUM(v) DESC, k ASC LIMIT {:limit} OFFSET {:offset}';

  function runOnce(sql, model) {
    var started = Date.now();
    var rows = arrayOf(new DynamicModel(model));
    dao.db().newQuery(sql).bind(params).all(rows);
    return { ms: Date.now() - started, rows: rows };
  }

  // 预热（页面缓存/自动索引）：不计入样本，避免第一轮冷启动污染 P95。
  // 总数 SQL 不引用 {:limit}/{:offset}，因此只绑定窗口参数（不与分页参数混用）。
  var warmTotalRows = arrayOf(new DynamicModel({ total: 0 }));
  dao.db().newQuery(totalSql).bind(windowParams).all(warmTotalRows);
  runOnce(doubleSql, { key: '', views: 0, visitor_days: 0 });
  runOnce(singleSql, { key: '', views: 0, visitor_days: 0, total: 0 });

  var doubleMs = [];
  var singleMs = [];
  var rowCount = 0;
  for (var i = 0; i < runs; i++) {
    var totalStart = Date.now();
    var totalRows = arrayOf(new DynamicModel({ total: 0 }));
    dao.db().newQuery(totalSql).bind(windowParams).all(totalRows);
    var pageStart = Date.now();
    var pageRows = arrayOf(new DynamicModel({ key: '', views: 0, visitor_days: 0 }));
    dao.db().newQuery(doubleSql).bind(params).all(pageRows);
    doubleMs.push((Date.now() - pageStart) + (pageStart - totalStart));

    var singleRows = arrayOf(new DynamicModel({ key: '', views: 0, visitor_days: 0, total: 0 }));
    var singleStart = Date.now();
    dao.db().newQuery(singleSql).bind(params).all(singleRows);
    singleMs.push(Date.now() - singleStart);
    rowCount = singleRows.length;
  }
  return e.json(200, {
    ok: true,
    dimension: dimension,
    fromDay: fromDay,
    toDay: toDay,
    limit: limit,
    runs: runs,
    rows: rowCount,
    double: doubleMs,
    single: singleMs,
  });
});
})();
