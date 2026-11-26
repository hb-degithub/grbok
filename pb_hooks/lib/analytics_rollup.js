'use strict';

// Task 3：匿名访问统计的日结（analytics_daily / analytics_daily_dimensions）、
// 连续水位（analytics_meta）与受保护的 90 天原始事件清理。
//
// 设计不变量（docs/superpowers/specs/2026-11-26-analytics-redesign-design.md §5）：
//   * 只把 pageview 事件写入 rollup；link_click 不参与浏览口径；
//   * 日界固定为 Asia/Shanghai（+08:00，无夏令时），与进程 TZ 无关。所有窗口
//     都换算成 UTC 的 [from, toExclusive) 字符串范围，绝不使用
//     DATE(created,'localtime')；
//   * 每个已日结日写一行 analytics_daily，零浏览日写 0，用来区分「确认零浏览」
//     和「尚未日结」；
//   * 同一天重复日结是「删除本日派生行 + 重新写入」，绝不累加；
//   * 水位只在不跳日的情况下推进（上一天已日结才允许 +1），失败日不前进；
//   * path / referrer 维度都只收集当天的 top 100，其余并成一个 other 桶；
//     other 的 visitor_days 必须对被截断的那批键重新 DISTINCT，绝不把各键
//     的 visitor_days 相加；path 只收集无法归属到文章的页面，文章页只进 post，
//     无法关联现有文章的 /posts/<slug> 一律进 post/unavailable；
//   * 各维度都写明确的 unknown 桶（空 referrer / 空地理 / 空 UA），
//     post + path 恒等于 page_views，其余维度各自的合计也恒等于 page_views；
//   * region 键统一为 country|规范化 region（复用 stats_geo 的规范化函数），
//     历史行的大小写/空白/中文写法变体必须合并到同一个键；
//   * 历史空地理只按「显式证据」分类：只有 geo_status='unavailable' 才算
//     未配置，country 非空算 resolved，其余（包括整天 geo_status 为空、
//     地理解析整天异常）一律 unresolved。没有证据绝不推定 unavailable；
//   * 已日结且原始行已被 retention 清理的历史日拒绝重建（REBUILD_SOURCE_MISSING），
//     不删不写、不动水位；已确认的零浏览日（daily=0 且无维度行）仍可幂等重跑；
//     早于 source_min_day、毫无数据覆盖的「伪零日」同样拒绝；
//   * 原始事件清理只删除同时满足 created < today-89 的 UTC 起点 且
//     本地日 <= last_finalized_day 的行，并且清理前必须验证水位不小于
//     source_min_day、且 last_finalized_day 真的有汇总行；汇总失败日
//     （水位未覆盖）永远保留。
//
// 失败诊断只写固定 stage / day / 安全 code：绝不拼接原始 error.message
// （可能带 SQL 片段、约束名或行内容），也绝不写 visitor_hash、IP、referrer。
//
// PB JSVM 兼容：CommonJS 导出；不使用原生数组方法，循环一律用 for。
// 汇总表绝不能保存 visitor_hash、IP、完整 referrer、UA、秒级时间或城市：
// 这里唯一输出的 visitor 指标是 COUNT(DISTINCT visitor_hash) 的聚合数字。

var time = require('./analytics_time.js');
var schema = require('./analytics_schema.js');
var statsGeo = require('./stats_geo.js');

var UNKNOWN_KEY = 'unknown';
var TOP_PATH_LIMIT = 100;
var OTHER_KEY = schema.OTHER_PATH_KEY;
var UNAVAILABLE_POST_KEY = schema.UNAVAILABLE_POST_KEY;
var META_SINGLETON_KEY = schema.META_SINGLETON_KEY;
var TIMEZONE = schema.TIMEZONE;

// 汇总集合与 page_views 都是仓库内固定命名（迁移建立）；用常量避免字面量漂移。
var DAILY_TABLE = schema.COLLECTIONS.daily;
var DIMENSIONS_TABLE = schema.COLLECTIONS.dimensions;
var META_TABLE = schema.COLLECTIONS.meta;

// ---------------------------------------------------------------- errors / logs

// 对外只暴露固定的安全错误码。测试与 cron 只依赖 code，不依赖任何内部文案。
var SAFE_CODES = {
  INVALID_DAY: true,
  UNFINISHED_DAY: true,
  SOURCE_BEFORE_MIN_DAY: true,
  REBUILD_SOURCE_MISSING: true,
  RETENTION_SOURCE_MISSING: true,
  RETENTION_WATERMARK_BEFORE_SOURCE: true,
  RETENTION_DAILY_MISSING: true,
};

function rollupFailure(code, day) {
  var error = new Error(
    'analytics rollup ' + String(code).toLowerCase() + (day ? ' (day=' + String(day) + ')' : ''),
  );
  error.code = code;
  if (day) error.day = String(day);
  return error;
}

// 未知错误（SQLite 约束、事务回滚等）统一折成 ROLLUP_TX_FAILED：内部 error 可能
// 带 SQL 片段或约束名，不能进入日志、也不能进入对外抛错的 message。
function safeCodeOf(error) {
  var code = error && error.code ? String(error.code) : '';
  return SAFE_CODES[code] === true ? code : 'ROLLUP_TX_FAILED';
}

// 只用于诊断：绝不要在这里拼接原始行、visitor_hash、IP、referrer 或 error.message。
function logFailure(stage, day, code) {
  console.error(
    '[analytics-rollup][' + stage + ']'
    + (day ? ' day=' + String(day) : '')
    + ' code=' + String(code),
  );
}

// ---------------------------------------------------------------- geo keys

// stats_geo 是写入侧的地理会话规范化来源。它当前只导出 _normalizeCountry，
// 没有 _normalizeRegion：这里优先复用任何已导出的规范化函数，否则用一份
// 与其非中文分支一致的兜底实现（小写 + 空白转下划线 + 32 字符上限），
// 保证「历史行大小写/空白/中文写法」在汇总键上合并。
var geoNormalizeCountry = typeof statsGeo._normalizeCountry === 'function' ? statsGeo._normalizeCountry : null;
var geoNormalizeRegion = typeof statsGeo._normalizeRegion === 'function' ? statsGeo._normalizeRegion : null;

function normalizeCountryCode(value) {
  var text = String(value === null || value === undefined ? '' : value).trim();
  if (!text) return '';
  if (geoNormalizeCountry) return String(geoNormalizeCountry(text) || '');
  return /^[A-Za-z]{2}$/.test(text) ? text.toUpperCase() : '';
}

function normalizeRegionCode(value, country) {
  var text = String(value === null || value === undefined ? '' : value).trim();
  if (!text) return '';
  if (geoNormalizeRegion) return String(geoNormalizeRegion(text, country) || '');
  // 中文省份没有大小写：去空白后原样保留（stats_geo 写入的就是中文名）。
  if (country === 'CN' && /[\u4e00-\u9fa5]/.test(text)) return text.slice(0, 32);
  return text.toLowerCase().replace(/\s+/g, '_').replace(/-/g, '_').slice(0, 32);
}

// region 汇总键：'CN|beijing' / 'CN|北京' / 'CN|unknown'；没有国家只能是 'unknown'。
function normalizeRegionKey(country, regionCode) {
  var code = normalizeCountryCode(country);
  if (!code) return UNKNOWN_KEY;
  var region = normalizeRegionCode(regionCode, code);
  return code + '|' + (region || UNKNOWN_KEY);
}

function sqlLiteral(value) {
  return "'" + String(value === null || value === undefined ? '' : value).replace(/'/g, "''") + "'";
}

// ---------------------------------------------------------------- query helpers

function queryRows(dao, sql, params, model) {
  var rows = arrayOf(new DynamicModel(model));
  dao.db().newQuery(sql).bind(params).all(rows);
  return rows;
}

function queryRowsNoBind(dao, sql, model) {
  var rows = arrayOf(new DynamicModel(model));
  dao.db().newQuery(sql).all(rows);
  return rows;
}

// PocketBase 的 created 形如 '2026-11-26 12:00:00.000Z'；统一按 UTC 解析。
// 极少数老数据没有时区后缀时显式补 Z，避免依赖进程时区。
function parseCreatedMs(value) {
  var text = String(value === null || value === undefined ? '' : value).trim();
  if (!text) return NaN;
  text = text.replace(' ', 'T');
  if (!/[zZ]$/.test(text) && !/[+-][0-9]{2}:?[0-9]{2}$/.test(text)) text += 'Z';
  return new Date(text).getTime();
}

function computeSourceMinDay(dao) {
  var rows = queryRowsNoBind(
    dao,
    "SELECT MIN(created) AS min_created FROM page_views WHERE event = 'pageview'",
    { min_created: '' },
  );
  if (!rows.length) return '';
  var ms = parseCreatedMs(rows[0].min_created);
  if (!isFinite(ms)) return '';
  return time.localDay(new Date(ms));
}

// ---------------------------------------------------------------- meta

function findMetaRecord(dao) {
  try {
    return dao.findFirstRecordByFilter(META_TABLE, 'key = {:key}', { key: META_SINGLETON_KEY });
  } catch (_) {
    return null;
  }
}

function readMetaWithDao(dao) {
  var record = findMetaRecord(dao);
  if (!record) {
    return {
      key: META_SINGLETON_KEY,
      timezone: TIMEZONE,
      source_min_day: '',
      last_finalized_day: '',
      updated_at: '',
    };
  }
  return {
    key: String(record.get('key') || META_SINGLETON_KEY),
    timezone: String(record.get('timezone') || TIMEZONE),
    source_min_day: String(record.get('source_min_day') || ''),
    last_finalized_day: String(record.get('last_finalized_day') || ''),
    updated_at: String(record.get('updated_at') || ''),
  };
}

// 公共接口：任何请求/夹具都能安全读取，不存在时返回空水位而不是抛错。
function readMeta() {
  return readMetaWithDao($app.dao());
}

function newNodeMetaRecord(dao) {
  var record = new Record(dao.findCollectionByNameOrId(META_TABLE));
  record.set('key', META_SINGLETON_KEY);
  record.set('timezone', TIMEZONE);
  record.set('source_min_day', '');
  record.set('last_finalized_day', '');
  return record;
}

// 有效数据源起点：优先用已持久化的 source_min_day（原始行被 retention 清掉后
// MIN(created) 会前移，重算会得到错误的水位判断）。
function effectiveSourceMin(dao, meta) {
  if (time.isValidDay(meta.source_min_day)) return meta.source_min_day;
  return computeSourceMinDay(dao);
}

// 日结事务内推进水位：只有「上一天 == 已日结的最后一天」才允许 +1；
// 已日结的同一天重复执行不改水位；跨过缺口绝不推进。
function applyWatermark(dao, day) {
  var record = findMetaRecord(dao);
  var existingSource = record ? String(record.get('source_min_day') || '') : '';
  var sourceMin = time.isValidDay(existingSource) ? existingSource : computeSourceMinDay(dao);
  var existingLast = record ? String(record.get('last_finalized_day') || '') : '';
  var last = time.isValidDay(existingLast) ? existingLast : '';

  var next = last;
  if (!last) {
    // 首次日结只允许从「可核验的最早原始日」开始；没有源起点就不猜测水位。
    if (sourceMin && day === sourceMin) next = day;
  } else if (day === time.shiftDay(last, 1)) {
    next = day;
  }

  var timezone = record ? String(record.get('timezone') || '') : '';
  var changed = !record
    ? (next !== '' || sourceMin !== '')
    : (next !== existingLast || sourceMin !== existingSource || timezone !== TIMEZONE);

  if (!changed) return { source_min_day: sourceMin, last_finalized_day: next };

  if (!record) record = newNodeMetaRecord(dao);
  record.set('timezone', TIMEZONE);
  record.set('source_min_day', sourceMin);
  record.set('last_finalized_day', next);
  record.set('updated_at', new Date().toISOString());
  dao.saveRecord(record);
  return { source_min_day: sourceMin, last_finalized_day: next };
}

function persistSourceMin(dao, sourceMin) {
  var record = findMetaRecord(dao);
  if (record && String(record.get('source_min_day') || '') === sourceMin) return;
  if (!record) record = newNodeMetaRecord(dao);
  record.set('timezone', TIMEZONE);
  record.set('source_min_day', sourceMin);
  record.set('updated_at', new Date().toISOString());
  dao.saveRecord(record);
}

// ---------------------------------------------------------------- day state / guards

function dayWindow(day) {
  return {
    from: time.utcBoundary(day),
    to: time.utcBoundary(time.shiftDay(day, 1)),
  };
}

function countDayRawPageViews(dao, day) {
  var window = dayWindow(day);
  var rows = queryRows(
    dao,
    "SELECT COUNT(*) AS total FROM page_views"
    + " WHERE event = 'pageview' AND created >= {:from} AND created < {:to}",
    { from: window.from, to: window.to },
    { total: 0 },
  );
  return rows.length ? Number(rows[0].total) : 0;
}

function readDayState(dao, day) {
  var dailyRows = queryRows(
    dao,
    'SELECT page_views FROM ' + DAILY_TABLE + ' WHERE day = {:day}',
    { day: day },
    { page_views: 0 },
  );
  var dimensionRows = queryRows(
    dao,
    'SELECT COUNT(*) AS total FROM ' + DIMENSIONS_TABLE + ' WHERE day = {:day}',
    { day: day },
    { total: 0 },
  );
  return {
    hasDaily: dailyRows.length > 0,
    pageViews: dailyRows.length ? Number(dailyRows[0].page_views) : 0,
    dimensions: dimensionRows.length ? Number(dimensionRows[0].total) : 0,
  };
}

function hasDailyRow(dao, day) {
  var rows = queryRows(
    dao,
    'SELECT day FROM ' + DAILY_TABLE + ' WHERE day = {:day}',
    { day: day },
    { day: '' },
  );
  return rows.length > 0;
}

// 日结前置守卫。两条不变量：
//   1) 早于 source_min_day 的日子没有任何原始数据覆盖，「写 0」会把「无数据」
//      伪装成「确认零浏览」，一律拒绝（SOURCE_BEFORE_MIN_DAY）；
//   2) 已日结日（水位覆盖）的原始行可能已被 retention 清理。此时重建只会把真实
//      浏览改写成 0：只要该日已有 daily 行（浏览数 > 0）或已有维度行就拒绝
//      （REBUILD_SOURCE_MISSING）。已确认的零浏览日（daily=0 且无维度行）是唯一
//      允许的空源重跑，因为重算结果仍然是 0。
// 守卫只读，不删不写，抛错在事务内发生 -> daily/dimensions/水位全部保持原样。
function guardFinalizeSource(dao, day, sourceMin, last) {
  if (sourceMin && day < sourceMin) throw rollupFailure('SOURCE_BEFORE_MIN_DAY', day);

  if (countDayRawPageViews(dao, day) > 0) return;

  var state = readDayState(dao, day);
  if (state.hasDaily && state.pageViews === 0 && state.dimensions === 0) return;
  if (state.hasDaily || (last && day <= last)) throw rollupFailure('REBUILD_SOURCE_MISSING', day);
}

// ---------------------------------------------------------------- aggregation

function aggregateDaily(dao, from, to) {
  var rows = queryRows(
    dao,
    'SELECT COUNT(*) AS page_views,'
    + ' COUNT(DISTINCT pv.visitor_hash) AS visitor_days,'
    // 只有显式 geo_status='unavailable' 才是「未部署 GeoIP」。
    + ' COALESCE(SUM(CASE WHEN COALESCE(pv.geo_status, \'\') = \'unavailable\' THEN 1 ELSE 0 END), 0) AS geo_unavailable,'
    // country 存在（或显式 resolved）就是 resolved：可以确定访客归属。
    + ' COALESCE(SUM(CASE WHEN COALESCE(pv.geo_status, \'\') <> \'unavailable\''
    + '          AND (COALESCE(pv.geo_status, \'\') = \'resolved\' OR COALESCE(pv.country, \'\') <> \'\')'
    + '          THEN 1 ELSE 0 END), 0) AS geo_resolved,'
    // 其余一律 unresolved：包括没有任何证据的历史行、整天 geo_status 为空的
    // 解析异常日。绝不把「没有证据」推定成「未配置」。
    + ' COALESCE(SUM(CASE WHEN COALESCE(pv.geo_status, \'\') <> \'unavailable\''
    + '          AND COALESCE(pv.geo_status, \'\') <> \'resolved\''
    + '          AND COALESCE(pv.country, \'\') = \'\''
    + '          THEN 1 ELSE 0 END), 0) AS geo_unresolved'
    + ' FROM page_views pv'
    + " WHERE pv.event = 'pageview' AND pv.created >= {:from} AND pv.created < {:to}",
    { from: from, to: to },
    {
      page_views: 0,
      visitor_days: 0,
      geo_resolved: 0,
      geo_unavailable: 0,
      geo_unresolved: 0,
    },
  );

  var row = rows.length ? rows[0] : null;
  return {
    pageViews: row ? Number(row.page_views) : 0,
    visitorDays: row ? Number(row.visitor_days) : 0,
    geoResolved: row ? Number(row.geo_resolved) : 0,
    geoUnavailable: row ? Number(row.geo_unavailable) : 0,
    geoUnresolved: row ? Number(row.geo_unresolved) : 0,
  };
}

function collectBucketRows(dao, keyExpression, from, to) {
  return queryRows(
    dao,
    'SELECT ' + keyExpression + ' AS value_key,'
    + ' COUNT(*) AS page_views, COUNT(DISTINCT pv.visitor_hash) AS visitor_days'
    + ' FROM page_views pv'
    + " WHERE pv.event = 'pageview' AND pv.created >= {:from} AND pv.created < {:to}"
    + ' GROUP BY value_key'
    + ' ORDER BY COUNT(*) DESC, value_key ASC',
    { from: from, to: to },
    { value_key: '', page_views: 0, visitor_days: 0 },
  );
}

function collectBucketDimension(dao, dimension, keyExpression, from, to) {
  var rows = collectBucketRows(dao, keyExpression, from, to);
  var buckets = [];
  for (var i = 0; i < rows.length; i++) {
    buckets.push({
      dimension: dimension,
      key: String(rows[i].value_key),
      pageViews: Number(rows[i].page_views),
      visitorDays: Number(rows[i].visitor_days),
    });
  }
  return buckets;
}

// 每天只保留 top 100，其余并成 other。other 必须对被截断的那批键重新做一次
// DISTINCT：把各键的 visitor_days 相加会跨 path/referrer 重复计同一个人。
function collectCappedBuckets(dao, dimension, keyExpressionOf, filterOf, from, to) {
  var rows = queryRows(
    dao,
    'SELECT ' + keyExpressionOf('pv') + ' AS value_key,'
    + ' COUNT(*) AS page_views, COUNT(DISTINCT pv.visitor_hash) AS visitor_days'
    + ' FROM page_views pv WHERE ' + filterOf('pv')
    + ' GROUP BY value_key'
    + ' ORDER BY COUNT(*) DESC, value_key ASC',
    { from: from, to: to },
    { value_key: '', page_views: 0, visitor_days: 0 },
  );

  var buckets = [];
  var limit = rows.length < TOP_PATH_LIMIT ? rows.length : TOP_PATH_LIMIT;
  for (var i = 0; i < limit; i++) {
    buckets.push({
      dimension: dimension,
      key: String(rows[i].value_key),
      pageViews: Number(rows[i].page_views),
      visitorDays: Number(rows[i].visitor_days),
    });
  }
  if (rows.length <= TOP_PATH_LIMIT) return buckets;

  var otherRows = queryRows(
    dao,
    'SELECT COUNT(*) AS page_views, COUNT(DISTINCT pv.visitor_hash) AS visitor_days'
    + ' FROM page_views pv WHERE ' + filterOf('pv')
    + ' AND (' + keyExpressionOf('pv') + ') NOT IN ('
    + 'SELECT (' + keyExpressionOf('other_rows') + ') FROM page_views other_rows WHERE ' + filterOf('other_rows')
    + ' GROUP BY (' + keyExpressionOf('other_rows') + ')'
    + ' ORDER BY COUNT(*) DESC, (' + keyExpressionOf('other_rows') + ') ASC LIMIT ' + TOP_PATH_LIMIT
    + ')',
    { from: from, to: to },
    { page_views: 0, visitor_days: 0 },
  );

  if (otherRows.length && Number(otherRows[0].page_views) > 0) {
    buckets.push({
      dimension: dimension,
      key: OTHER_KEY,
      pageViews: Number(otherRows[0].page_views),
      visitorDays: Number(otherRows[0].visitor_days),
    });
  }
  return buckets;
}

function pageviewWindow(alias) {
  return alias + ".event = 'pageview'"
    + ' AND ' + alias + '.created >= {:from} AND ' + alias + '.created < {:to}';
}

function pathFilter(alias) {
  return pageviewWindow(alias)
    + " AND COALESCE(" + alias + ".post_id, '') = ''"
    + " AND substr(" + alias + '.path, 1, 7) <> \'/posts/\'';
}

function pathKey(alias) {
  return alias + '.path';
}

function referrerFilter(alias) {
  return pageviewWindow(alias);
}

function referrerKey(alias) {
  return 'CASE WHEN COALESCE(' + alias + ".referrer, '') = '' THEN " + sqlLiteral(UNKNOWN_KEY)
    + ' ELSE ' + alias + '.referrer END';
}

function collectPostBuckets(dao, from, to) {
  var rows = queryRows(
    dao,
    'SELECT CASE'
    + " WHEN COALESCE(pv.post_id, '') <> '' AND p.status = 'published' THEN pv.post_id"
    + " ELSE '" + UNAVAILABLE_POST_KEY + "' END AS value_key,"
    + ' COUNT(*) AS page_views,'
    + ' COUNT(DISTINCT pv.visitor_hash) AS visitor_days'
    + ' FROM page_views pv'
    + ' LEFT JOIN posts p ON p.id = pv.post_id'
    + " WHERE pv.event = 'pageview' AND pv.created >= {:from} AND pv.created < {:to}"
    + " AND (COALESCE(pv.post_id, '') <> '' OR substr(pv.path, 1, 7) = '/posts/')"
    + ' GROUP BY value_key'
    + ' ORDER BY COUNT(*) DESC, value_key ASC',
    { from: from, to: to },
    { value_key: '', page_views: 0, visitor_days: 0 },
  );
  return rows;
}

function regionFallbackExpression(alias) {
  return 'CASE WHEN COALESCE(TRIM(' + alias + ".country), '') = '' THEN " + sqlLiteral(UNKNOWN_KEY)
    + ' ELSE UPPER(TRIM(' + alias + '.country)) || ' + sqlLiteral('|')
    + ' || CASE WHEN COALESCE(TRIM(' + alias + ".region_code), '') = '' THEN " + sqlLiteral(UNKNOWN_KEY)
    + ' ELSE REPLACE(LOWER(TRIM(' + alias + ".region_code)), ' ', '_') END END";
}

// region 维度：先取当天出现过的 (country, region_code) 原始组合，用 JS 侧的
// normalizeRegionKey 算出规范键（复用 stats_geo 的规范化），再把「原始组合 ->
// 规范键」映射下推成 CASE 表达式聚合。这样既能合并大小写/空白/中文变体，
// visitor_days 仍然是按规范键 DISTINCT 的精确值（不是把各变体的值相加）。
function collectRegionBuckets(dao, from, to) {
  var pairs = queryRows(
    dao,
    "SELECT COALESCE(pv.country, '') AS country, COALESCE(pv.region_code, '') AS region_code"
    + ' FROM page_views pv WHERE ' + pageviewWindow('pv')
    + ' GROUP BY country, region_code ORDER BY country ASC, region_code ASC',
    { from: from, to: to },
    { country: '', region_code: '' },
  );
  if (!pairs.length) return [];

  var whens = '';
  for (var i = 0; i < pairs.length; i++) {
    var rawCountry = String(pairs[i].country);
    var rawRegion = String(pairs[i].region_code);
    whens += ' WHEN COALESCE(pv.country, ' + sqlLiteral('') + ') = ' + sqlLiteral(rawCountry)
      + ' AND COALESCE(pv.region_code, ' + sqlLiteral('') + ') = ' + sqlLiteral(rawRegion)
      + ' THEN ' + sqlLiteral(normalizeRegionKey(rawCountry, rawRegion));
  }
  var expression = 'CASE' + whens + ' ELSE ' + regionFallbackExpression('pv') + ' END';
  return collectBucketDimension(dao, 'region', expression, from, to);
}

function collectDimensions(dao, from, to) {
  var buckets = [];

  var postRows = collectPostBuckets(dao, from, to);
  for (var p = 0; p < postRows.length; p++) {
    buckets.push({
      dimension: 'post',
      key: String(postRows[p].value_key),
      pageViews: Number(postRows[p].page_views),
      visitorDays: Number(postRows[p].visitor_days),
    });
  }

  var pathBuckets = collectCappedBuckets(dao, 'path', pathKey, pathFilter, from, to);
  for (var pa = 0; pa < pathBuckets.length; pa++) buckets.push(pathBuckets[pa]);

  // 空 referrer 是明确的「直接访问/无来源」桶，不能丢；referrer 每天同样封顶
  // top 100 + other（other 的 visitor_days 对整批被截断的键重新 DISTINCT）。
  var referrerBuckets = collectCappedBuckets(dao, 'referrer', referrerKey, referrerFilter, from, to);
  for (var r = 0; r < referrerBuckets.length; r++) buckets.push(referrerBuckets[r]);

  var countryBuckets = collectBucketDimension(
    dao,
    'country',
    'CASE WHEN COALESCE(TRIM(pv.country), ' + sqlLiteral('') + ') = ' + sqlLiteral('')
      + ' THEN ' + sqlLiteral(UNKNOWN_KEY) + ' ELSE UPPER(TRIM(pv.country)) END',
    from,
    to,
  );
  for (var c = 0; c < countryBuckets.length; c++) buckets.push(countryBuckets[c]);

  var regionBuckets = collectRegionBuckets(dao, from, to);
  for (var g = 0; g < regionBuckets.length; g++) buckets.push(regionBuckets[g]);

  var deviceBuckets = collectBucketDimension(
    dao,
    'device',
    'CASE WHEN COALESCE(pv.ua_category, ' + sqlLiteral('') + ') = ' + sqlLiteral('')
      + ' THEN ' + sqlLiteral(UNKNOWN_KEY) + ' ELSE pv.ua_category END',
    from,
    to,
  );
  for (var d = 0; d < deviceBuckets.length; d++) buckets.push(deviceBuckets[d]);

  return buckets;
}

// ---------------------------------------------------------------- writes

function deleteDayRows(dao, day) {
  dao.db().newQuery('DELETE FROM ' + DAILY_TABLE + ' WHERE day = {:day}')
    .bind({ day: day }).execute();
  dao.db().newQuery('DELETE FROM ' + DIMENSIONS_TABLE + ' WHERE day = {:day}')
    .bind({ day: day }).execute();
}

function writeDailyRow(dao, day, totals, finalizedAt) {
  var collection = dao.findCollectionByNameOrId(DAILY_TABLE);
  var record = new Record(collection);
  record.set('day', day);
  record.set('page_views', totals.pageViews);
  record.set('visitor_days', totals.visitorDays);
  record.set('geo_resolved_views', totals.geoResolved);
  record.set('geo_unavailable_views', totals.geoUnavailable);
  record.set('geo_unresolved_views', totals.geoUnresolved);
  record.set('finalized_at', finalizedAt);
  dao.saveRecord(record);
}

function writeDimensionRows(dao, day, buckets, finalizedAt) {
  if (!buckets.length) return;
  var collection = dao.findCollectionByNameOrId(DIMENSIONS_TABLE);
  for (var i = 0; i < buckets.length; i++) {
    var bucket = buckets[i];
    var record = new Record(collection);
    record.set('day', day);
    record.set('dimension', bucket.dimension);
    record.set('value_key', bucket.key);
    record.set('page_views', bucket.pageViews);
    record.set('visitor_days', bucket.visitorDays);
    record.set('finalized_at', finalizedAt);
    dao.saveRecord(record);
  }
}

// ---------------------------------------------------------------- public API

function finalizeDayTx(dao, day) {
  var meta = readMetaWithDao(dao);
  var sourceMin = effectiveSourceMin(dao, meta);
  var last = time.isValidDay(meta.last_finalized_day) ? meta.last_finalized_day : '';

  // 守卫必须在水位与派生行写入之前：抛错即整事务回滚，历史日保持原样。
  guardFinalizeSource(dao, day, sourceMin, last);

  var window = dayWindow(day);
  var totals = aggregateDaily(dao, window.from, window.to);
  var buckets = collectDimensions(dao, window.from, window.to);
  var finalizedAt = new Date().toISOString();

  // 单日事务内「先删本日派生行、再写入」：重复执行是覆盖而不是累加。
  deleteDayRows(dao, day);
  writeDailyRow(dao, day, totals, finalizedAt);
  writeDimensionRows(dao, day, buckets, finalizedAt);
  var after = applyWatermark(dao, day);

  return {
    day: day,
    page_views: totals.pageViews,
    visitor_days: totals.visitorDays,
    geo_resolved_views: totals.geoResolved,
    geo_unavailable_views: totals.geoUnavailable,
    geo_unresolved_views: totals.geoUnresolved,
    dimension_rows: buckets.length,
    source_min_day: after.source_min_day,
    last_finalized_day: after.last_finalized_day,
  };
}

function finalizeDayAt(day, nowMs) {
  if (!time.isValidDay(day)) throw rollupFailure('INVALID_DAY', '');
  var now = typeof nowMs === 'number' && isFinite(nowMs) ? nowMs : Date.now();
  var today = time.localDay(new Date(now));
  if (day >= today) throw rollupFailure('UNFINISHED_DAY', day);

  var result = null;
  $app.dao().runInTransaction(function (txDao) {
    result = finalizeDayTx(txDao, day);
  });
  return result;
}

// 日结某一天。今天的自然日尚未结束，一律拒绝；零浏览日也会写入 0 行。
function finalizeDay(day) {
  try {
    return finalizeDayAt(day, Date.now());
  } catch (error) {
    var code = safeCodeOf(error);
    logFailure('FINALIZE_FAILED', time.isValidDay(day) ? day : '', code);
    if (error && error.code === code) throw error;
    throw rollupFailure(code, time.isValidDay(day) ? day : '');
  }
}

// 从实际最早原始事件（source_min_day）按日连续回填到昨天。任何一天失败就立刻
// 停止并保留水位：绝不跳过失败日继续前进，也绝不把失败日当 0 写入。
// 对外抛错只带固定 stage/day 安全 code，绝不外带内部 error.message。
function backfill(nowMs) {
  var now = typeof nowMs === 'number' && isFinite(nowMs) ? nowMs : Date.now();
  var today = time.localDay(new Date(now));
  var yesterday = time.shiftDay(today, -1);
  var dao = $app.dao();

  var meta = readMetaWithDao(dao);
  var sourceMin = time.isValidDay(meta.source_min_day)
    ? meta.source_min_day
    : computeSourceMinDay(dao);

  if (!sourceMin) {
    return {
      from: '',
      to: yesterday,
      days: [],
      finalized: 0,
      source_min_day: '',
      last_finalized_day: meta.last_finalized_day,
    };
  }

  if (meta.source_min_day !== sourceMin) {
    try {
      $app.dao().runInTransaction(function (txDao) {
        persistSourceMin(txDao, sourceMin);
      });
    } catch (error) {
      var metaCode = safeCodeOf(error);
      logFailure('BACKFILL_META_FAILED', '', metaCode);
      throw rollupFailure(metaCode, '');
    }
  }

  var last = time.isValidDay(meta.last_finalized_day) ? meta.last_finalized_day : '';
  var start = sourceMin;
  if (last && last >= sourceMin) start = time.shiftDay(last, 1);
  if (start < sourceMin) start = sourceMin;

  var days = [];
  if (start <= yesterday) {
    var cursor = start;
    while (cursor <= yesterday) {
      try {
        finalizeDayAt(cursor, now);
      } catch (error) {
        var code = safeCodeOf(error);
        logFailure('BACKFILL_FAILED', cursor, code);
        throw rollupFailure(code, cursor);
      }
      days.push(cursor);
      cursor = time.shiftDay(cursor, 1);
    }
  }

  var after = readMetaWithDao($app.dao());
  return {
    from: start <= yesterday ? start : '',
    to: yesterday,
    days: days,
    finalized: days.length,
    source_min_day: after.source_min_day,
    last_finalized_day: after.last_finalized_day,
  };
}

// 只删除同时满足以下条件的原始事件：
//   1) created < 今天上海日界 - 89 个自然日的 UTC 起点；
//   2) 该行的上海自然日 <= last_finalized_day。
// 条件 2 用「last_finalized_day 次日的 UTC 起点」表示，和条件 1 取更早者。
// 删除前必须证明水位是可信的：last_finalized_day 必须覆盖 source_min_day，
// 且 analytics_daily 里真的有这一天的汇总行。任一条件不成立就一行都不删，
// 并抛固定安全 code，交给 cron/告警处理（绝不静默删数据）。
function retentionCleanup(nowMs) {
  var now = typeof nowMs === 'number' && isFinite(nowMs) ? nowMs : Date.now();
  var today = time.localDay(new Date(now));
  var rawFromDay = time.shiftDay(today, -89);
  var rawBoundary = time.utcBoundary(rawFromDay);

  var dao = $app.dao();
  var meta = readMetaWithDao(dao);
  var last = time.isValidDay(meta.last_finalized_day) ? meta.last_finalized_day : '';
  if (!last) {
    return {
      deleted: 0,
      cutoff: rawBoundary,
      raw_from_day: rawFromDay,
      last_finalized_day: '',
      skipped: 'NO_WATERMARK',
    };
  }

  function retentionFailure(code) {
    logFailure('RETENTION_BLOCKED', '', code);
    return rollupFailure(code, '');
  }

  var sourceMin = effectiveSourceMin(dao, meta);
  if (!sourceMin) throw retentionFailure('RETENTION_SOURCE_MISSING');
  if (last < sourceMin) throw retentionFailure('RETENTION_WATERMARK_BEFORE_SOURCE');
  if (!hasDailyRow(dao, last)) throw retentionFailure('RETENTION_DAILY_MISSING');

  var watermarkBoundary = time.utcBoundary(time.shiftDay(last, 1));
  var cutoff = rawBoundary < watermarkBoundary ? rawBoundary : watermarkBoundary;

  var result = null;
  try {
    $app.dao().runInTransaction(function (txDao) {
      var countRows = queryRows(
        txDao,
        'SELECT COUNT(*) AS total FROM page_views WHERE created < {:cutoff}',
        { cutoff: cutoff },
        { total: 0 },
      );
      var total = countRows.length ? Number(countRows[0].total) : 0;
      if (total > 0) {
        txDao.db().newQuery('DELETE FROM page_views WHERE created < {:cutoff}')
          .bind({ cutoff: cutoff }).execute();
      }
      result = {
        deleted: total,
        cutoff: cutoff,
        raw_from_day: rawFromDay,
        last_finalized_day: last,
      };
    });
  } catch (error) {
    var code = safeCodeOf(error);
    logFailure('RETENTION_FAILED', '', code);
    throw rollupFailure(code, '');
  }
  return result;
}

module.exports = {
  UNKNOWN_KEY: UNKNOWN_KEY,
  TOP_PATH_LIMIT: TOP_PATH_LIMIT,
  finalizeDay: finalizeDay,
  backfill: backfill,
  retentionCleanup: retentionCleanup,
  readMeta: readMeta,
  // 供夹具/未来写入侧复用的 region 汇总键规范化（country|规范region）。
  normalizeRegionKey: normalizeRegionKey,
};
