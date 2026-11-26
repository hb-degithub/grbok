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
//   * path 维度只收集无法归属到文章的页面；文章页只进 post，不双计；
//     无法关联现有文章的 /posts/<slug> 一律进 post/unavailable；非文章 path
//     每天保留 top 100，其余进 other；
//   * 各维度都写明确的 unknown 桶（空 referrer / 空地理 / 空 UA），
//     post + path 恒等于 page_views，其余维度各自的合计也恒等于 page_views；
//   * 历史空地理按「当天是否有地理证据」判定：整天没有任何证据才视为
//     proven unconfigured（unavailable），否则按 unresolved 处理；
//   * 原始事件清理只删除同时满足 created < today-89 的 UTC 起点 且
//     本地日 <= last_finalized_day 的行；汇总失败日（水位未覆盖）永远保留。
//
// PB JSVM 兼容：CommonJS 导出；不使用原生数组方法，循环一律用 for。
// 汇总表绝不能保存 visitor_hash、IP、完整 referrer、UA、秒级时间或城市：
// 这里唯一输出的 visitor 指标是 COUNT(DISTINCT visitor_hash) 的聚合数字。

var time = require('./analytics_time.js');
var schema = require('./analytics_schema.js');

var UNKNOWN_KEY = 'unknown';
var TOP_PATH_LIMIT = 100;
var OTHER_PATH_KEY = schema.OTHER_PATH_KEY;
var UNAVAILABLE_POST_KEY = schema.UNAVAILABLE_POST_KEY;
var META_SINGLETON_KEY = schema.META_SINGLETON_KEY;
var TIMEZONE = schema.TIMEZONE;

// 汇总集合与 page_views 都是仓库内固定命名（迁移建立）；用常量避免字面量漂移。
var DAILY_TABLE = schema.COLLECTIONS.daily;
var DIMENSIONS_TABLE = schema.COLLECTIONS.dimensions;
var META_TABLE = schema.COLLECTIONS.meta;

function safeError(error) {
  var message = error && error.message ? error.message : error;
  return String(message === null || message === undefined ? 'unknown error' : message);
}

// 只用于诊断：绝不要在这里拼接原始行、visitor_hash、IP 或 referrer。
function logFailure(stage, day, error) {
  console.error(
    '[analytics-rollup][' + stage + ']'
    + (day ? ' day=' + String(day) : '')
    + ' error=' + safeError(error),
  );
}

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

// ---------------------------------------------------------------- aggregation

function aggregateDaily(dao, from, to) {
  var rows = queryRows(
    dao,
    'SELECT COUNT(*) AS page_views,'
    + ' COUNT(DISTINCT pv.visitor_hash) AS visitor_days,'
    + ' COALESCE(SUM(CASE WHEN COALESCE(pv.geo_status, \'\') NOT IN (\'unavailable\', \'unresolved\')'
    + '          AND (COALESCE(pv.geo_status, \'\') = \'resolved\' OR COALESCE(pv.country, \'\') <> \'\')'
    + '          THEN 1 ELSE 0 END), 0) AS geo_resolved,'
    + ' COALESCE(SUM(CASE WHEN COALESCE(pv.geo_status, \'\') = \'unavailable\' THEN 1 ELSE 0 END), 0) AS geo_unavailable_explicit,'
    + ' COALESCE(SUM(CASE WHEN COALESCE(pv.geo_status, \'\') = \'unresolved\' THEN 1 ELSE 0 END), 0) AS geo_unresolved_explicit,'
    + ' COALESCE(SUM(CASE WHEN COALESCE(pv.geo_status, \'\') NOT IN (\'resolved\', \'unavailable\', \'unresolved\')'
    + '          AND COALESCE(pv.country, \'\') = \'\' THEN 1 ELSE 0 END), 0) AS geo_unknown'
    + ' FROM page_views pv'
    + " WHERE pv.event = 'pageview' AND pv.created >= {:from} AND pv.created < {:to}",
    { from: from, to: to },
    {
      page_views: 0,
      visitor_days: 0,
      geo_resolved: 0,
      geo_unavailable_explicit: 0,
      geo_unresolved_explicit: 0,
      geo_unknown: 0,
    },
  );

  var row = rows.length ? rows[0] : null;
  var pageViews = row ? Number(row.page_views) : 0;
  var visitorDays = row ? Number(row.visitor_days) : 0;
  var resolved = row ? Number(row.geo_resolved) : 0;
  var unavailableExplicit = row ? Number(row.geo_unavailable_explicit) : 0;
  var unresolvedExplicit = row ? Number(row.geo_unresolved_explicit) : 0;
  var unknown = row ? Number(row.geo_unknown) : 0;

  // 当天没有任何「已配置地理」的证据（既没 resolved，也没 unresolved）时，
  // 历史空地理才可判定为 unavailable；否则只能是 unresolved。绝不把无证据
  // 当成「解析失败」，也不把失败说成「未部署」。
  var provenUnconfigured = resolved === 0 && unresolvedExplicit === 0;
  var unavailable = unavailableExplicit + (provenUnconfigured ? unknown : 0);
  var unresolved = unresolvedExplicit + (provenUnconfigured ? 0 : unknown);

  return {
    pageViews: pageViews,
    visitorDays: visitorDays,
    geoResolved: resolved,
    geoUnavailable: unavailable,
    geoUnresolved: unresolved,
  };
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

var PATH_FILTER = "pv.event = 'pageview' AND pv.created >= {:from} AND pv.created < {:to}"
  + " AND COALESCE(pv.post_id, '') = ''"
  + " AND substr(pv.path, 1, 7) <> '/posts/'";

function collectPathBuckets(dao, from, to) {
  var rows = queryRows(
    dao,
    'SELECT pv.path AS value_key, COUNT(*) AS page_views,'
    + ' COUNT(DISTINCT pv.visitor_hash) AS visitor_days'
    + ' FROM page_views pv WHERE ' + PATH_FILTER
    + ' GROUP BY pv.path ORDER BY COUNT(*) DESC, pv.path ASC',
    { from: from, to: to },
    { value_key: '', page_views: 0, visitor_days: 0 },
  );

  var buckets = [];
  var limit = rows.length < TOP_PATH_LIMIT ? rows.length : TOP_PATH_LIMIT;
  for (var i = 0; i < limit; i++) {
    buckets.push({
      dimension: 'path',
      key: String(rows[i].value_key),
      pageViews: Number(rows[i].page_views),
      visitorDays: Number(rows[i].visitor_days),
    });
  }

  if (rows.length > TOP_PATH_LIMIT) {
    // other 桶必须按「被排除掉的那批 path」重新做 DISTINCT visitor 统计；
    // 把各 path 的 visitor_days 相加会跨 path 重复计人。
    var otherRows = queryRows(
      dao,
      'SELECT COUNT(*) AS page_views, COUNT(DISTINCT pv.visitor_hash) AS visitor_days'
      + ' FROM page_views pv WHERE ' + PATH_FILTER
      + ' AND pv.path NOT IN ('
      + 'SELECT path FROM page_views WHERE event = \'pageview\''
      + ' AND created >= {:from} AND created < {:to}'
      + " AND COALESCE(post_id, '') = '' AND substr(path, 1, 7) <> '/posts/'"
      + ' GROUP BY path ORDER BY COUNT(*) DESC, path ASC LIMIT ' + TOP_PATH_LIMIT
      + ')',
      { from: from, to: to },
      { page_views: 0, visitor_days: 0 },
    );
    if (otherRows.length && Number(otherRows[0].page_views) > 0) {
      buckets.push({
        dimension: 'path',
        key: OTHER_PATH_KEY,
        pageViews: Number(otherRows[0].page_views),
        visitorDays: Number(otherRows[0].visitor_days),
      });
    }
  }
  return buckets;
}

function collectBucketDimension(dao, dimension, keyExpression, from, to) {
  var rows = queryRows(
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

  var pathBuckets = collectPathBuckets(dao, from, to);
  for (var pa = 0; pa < pathBuckets.length; pa++) buckets.push(pathBuckets[pa]);

  // 空 referrer 是明确的「直接访问/无来源」桶，不能丢。
  var referrerBuckets = collectBucketDimension(
    dao,
    'referrer',
    "CASE WHEN COALESCE(pv.referrer, '') = '' THEN '" + UNKNOWN_KEY + "' ELSE pv.referrer END",
    from,
    to,
  );
  for (var r = 0; r < referrerBuckets.length; r++) buckets.push(referrerBuckets[r]);

  var countryBuckets = collectBucketDimension(
    dao,
    'country',
    "CASE WHEN COALESCE(pv.country, '') = '' THEN '" + UNKNOWN_KEY + "' ELSE UPPER(pv.country) END",
    from,
    to,
  );
  for (var c = 0; c < countryBuckets.length; c++) buckets.push(countryBuckets[c]);

  // region 键统一为 country|region_code；国家已知但省为空时是 country|unknown。
  var regionBuckets = collectBucketDimension(
    dao,
    'region',
    "CASE WHEN COALESCE(pv.country, '') = '' THEN '" + UNKNOWN_KEY + "'"
      + " ELSE UPPER(pv.country) || '|' || CASE WHEN COALESCE(pv.region_code, '') = ''"
      + " THEN '" + UNKNOWN_KEY + "' ELSE pv.region_code END END",
    from,
    to,
  );
  for (var g = 0; g < regionBuckets.length; g++) buckets.push(regionBuckets[g]);

  var deviceBuckets = collectBucketDimension(
    dao,
    'device',
    "CASE WHEN COALESCE(pv.ua_category, '') = '' THEN '" + UNKNOWN_KEY + "' ELSE pv.ua_category END",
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
  var from = time.utcBoundary(day);
  var to = time.utcBoundary(time.shiftDay(day, 1));

  var totals = aggregateDaily(dao, from, to);
  var buckets = collectDimensions(dao, from, to);
  var finalizedAt = new Date().toISOString();

  // 单日事务内「先删本日派生行、再写入」：重复执行是覆盖而不是累加。
  // 任何一步失败（包括夹具注入的 trigger）都会连同水位一起回滚。
  deleteDayRows(dao, day);
  writeDailyRow(dao, day, totals, finalizedAt);
  writeDimensionRows(dao, day, buckets, finalizedAt);
  var meta = applyWatermark(dao, day);

  return {
    day: day,
    page_views: totals.pageViews,
    visitor_days: totals.visitorDays,
    geo_resolved_views: totals.geoResolved,
    geo_unavailable_views: totals.geoUnavailable,
    geo_unresolved_views: totals.geoUnresolved,
    dimension_rows: buckets.length,
    source_min_day: meta.source_min_day,
    last_finalized_day: meta.last_finalized_day,
  };
}

function finalizeDayAt(day, nowMs) {
  if (!time.isValidDay(day)) throw new TypeError('Invalid analytics day: ' + String(day));
  var now = typeof nowMs === 'number' && isFinite(nowMs) ? nowMs : Date.now();
  var today = time.localDay(new Date(now));
  if (day >= today) {
    throw new Error('analytics rollup cannot finalize the unfinished day ' + day);
  }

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
    logFailure('FINALIZE_FAILED', day, error);
    throw error;
  }
}

// 从实际最早原始事件（source_min_day）按日连续回填到昨天。任何一天失败就立刻
// 停止并保留水位：绝不跳过失败日继续前进，也绝不把失败日当 0 写入。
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
      logFailure('BACKFILL_META_FAILED', '', error);
      throw error;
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
        logFailure('BACKFILL_FAILED', cursor, error);
        throw new Error('analytics rollup backfill failed at day ' + cursor + ': ' + safeError(error));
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
// 水位为空（或汇总失败）时一行都不删，保证还没安全汇总的原始数据可重算。
function retentionCleanup(nowMs) {
  var now = typeof nowMs === 'number' && isFinite(nowMs) ? nowMs : Date.now();
  var today = time.localDay(new Date(now));
  var rawFromDay = time.shiftDay(today, -89);
  var rawBoundary = time.utcBoundary(rawFromDay);

  var meta = readMetaWithDao($app.dao());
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
    logFailure('RETENTION_FAILED', '', error);
    throw error;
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
};
