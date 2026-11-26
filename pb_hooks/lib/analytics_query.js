'use strict';

// Task 4：统一分析接口的查询层（overview / drilldown / export）。
//
// 三层职责严格分开：
//   1) 纯决策层（planQuery / classifyDays / countryLevel / csvCell / paginate /
//      mergeRankings）：只做日历与来源选择，不访问数据库，Node 测试与 PB JSVM
//      共用同一实现（tests/frontend-backend/analytics_query_test.cjs）；
//   2) 数据访问层：所有 SQL 片段来自固定白名单映射，值一律绑定参数；不拼接
//      任何客户端字符串。唯一例外是模块内常量（'unknown'/'unavailable'），
//      通过 sqlLiteral 转义后写入 CASE 表达式，与 analytics_rollup.js 一致。
//   3) 路由层：参数白名单、鉴权（overview 匿名安全；drilldown/export 必须
//      requireAdminStepUp + admin/super_admin）、短 TTL 缓存、CSV 响应。
//
// 数据来源矩阵（设计 §5.3.6 / §6 / §7）：
//   * 无筛选的 overview（7/30/90d） → mixed-daily：已日结日走 rollup，
//     last_finalized_day 之后的日期走 raw，按「日」选择来源，绝不在同一聚合项里
//     把两套计数相加；
//   * 任何带筛选的 overview、全部 drilldown/export（7/30/90d） → raw：overview
//     的 DTO 同时包含 post / referrer / country 排行，一旦带筛选就是跨维度请求，
//     rollup 的「单维度、每日一行」无法回答，必须整请求 raw；
//   * 1y/all 的 overview → rollup（月度桶）；1y/all 的 drilldown/export →
//     POLICY_LIMITED（不做对象下钻）；1y/all 带筛选 → CROSS_FILTER_REQUIRES_RAW
//     （窗口起点早于 raw 覆盖，不能伪造 0）；
//   * 90d 及更长区间永不提供环比（上周期必然越过 raw 保留边界）；
//   * 缺失日（水位内没有 daily 行）进入 coverage.missingDays，series 不补 0。
//
// PB JSVM 兼容：CommonJS 导出；不使用原生数组方法，循环统一用 for。

var time = require('./analytics_time.js');
var contract = require('./analytics_contract.js');

var TIMEZONE = 'Asia/Shanghai';
// raw 保留边界：D-89..D-0 共 90 个自然日（与 analytics_rollup.retentionCleanup 一致）。
var RAW_RETENTION_DAYS = 90;
// CSV 单次导出上限（聚合行）。
var MAX_EXPORT_ROWS = 10000;
// 概览排行固定 top N（drilldown 走分页，不受此限）。
var TOP_RANKING_LIMIT = 10;
var RANKING_FETCH_CAP = 500;
var CACHE_TTL_MS = 30 * 1000;
var CACHE_MAX_ENTRIES = 64;

var CODES = {
  INVALID_RANGE: 'INVALID_RANGE',
  INVALID_FILTER: 'INVALID_FILTER',
  UNAUTHORIZED: 'UNAUTHORIZED',
  ADMIN_STEP_UP_REQUIRED: 'ADMIN_STEP_UP_REQUIRED',
  POLICY_LIMITED: 'POLICY_LIMITED',
  CROSS_FILTER_REQUIRES_RAW: 'CROSS_FILTER_REQUIRES_RAW',
  QUERY_FAILED: 'QUERY_FAILED',
};

// 公开 overview 允许的筛选：只有针对「对象」（文章/站内路径/来源）的筛选，
// 它们不会把国家级精确聚合暴露给匿名用户。country/region/device 必须在
// step-up 的 drilldown 里使用（设计 §8：公开页无国家级精确数、设备分布 author+）。
var PUBLIC_OVERVIEW_FILTERS = ['postId', 'path', 'referrerOrigin'];
var FILTER_PARAM_NAMES = ['postId', 'path', 'referrerOrigin', 'country', 'region', 'device'];

var COUNTRY_LEVEL_LOW_MIN = 5;
var COUNTRY_LEVEL_MEDIUM_MIN = 50;
var COUNTRY_LEVEL_HIGH_MIN = 500;

var SMALL_COHORT_MIN = contract.SMALL_COHORT_MIN;
var UNKNOWN_KEY = 'unknown';
var UNAVAILABLE_POST_KEY = 'unavailable';
var UNAVAILABLE_POST_LABEL = '已下架文章';

// ---------------------------------------------------------------- 纯决策层

function has(list, value) {
  for (var i = 0; i < list.length; i++) {
    if (list[i] === value) return true;
  }
  return false;
}

function pad2(value) {
  return (value < 10 ? '0' : '') + value;
}

function isUsableCount(value) {
  return typeof value === 'number' && isFinite(value) && value >= 0;
}

function rawFromDay(today) {
  return time.shiftDay(today, -(RAW_RETENTION_DAYS - 1));
}

function monthOf(day) {
  return String(day).slice(0, 7);
}

function lastDayOfMonth(monthKey) {
  var parts = String(monthKey).split('-');
  var year = Number(parts[0]);
  var month = Number(parts[1]);
  if (!isFinite(year) || !isFinite(month)) return '';
  var days = new Date(Date.UTC(year, month, 0)).getUTCDate();
  return monthKey + '-' + pad2(days);
}

function daysBetween(startDay, endDay) {
  var days = [];
  if (!time.isValidDay(startDay) || !time.isValidDay(endDay)) return days;
  var cursor = startDay;
  var guard = 0;
  while (cursor <= endDay) {
    days.push(cursor);
    cursor = time.shiftDay(cursor, 1);
    guard++;
    if (guard > 5000) break; // 防御：绝不让日历循环无界
  }
  return days;
}

function maxDay(left, right) {
  if (!time.isValidDay(left)) return time.isValidDay(right) ? right : '';
  if (!time.isValidDay(right)) return left;
  return left > right ? left : right;
}

// 固定阈值、不随当前最大值动态计算（与 stats_lib.publicCountryLevel 同口径）。
function countryLevel(views, visitorDays) {
  var v = isUsableCount(views) ? Math.floor(views) : 0;
  var u = isUsableCount(visitorDays) ? Math.floor(visitorDays) : 0;
  var largest = v > u ? v : u;
  if (largest >= COUNTRY_LEVEL_HIGH_MIN) return 'high';
  if (largest >= COUNTRY_LEVEL_MEDIUM_MIN) return 'medium';
  if (largest >= COUNTRY_LEVEL_LOW_MIN) return 'low';
  return '';
}

// 公开国家 DTO：过滤小样本（max(views,visitorDays) < 5）、丢弃 unknown/空键、
// 只输出 {key,level}、按国家代码升序，并单独返回被抑制的国家数量。
// 绝不返回任何国家级精确计数，也不产生可差分的「其他国家」数值桶。
function publicCountryLevels(rows) {
  var entries = [];
  var small = 0;
  if (!rows) return { countries: [], smallCountryCount: 0 };
  for (var i = 0; i < rows.length; i++) {
    var row = rows[i];
    if (!row) continue;
    var rawKey = String(row.key === null || row.key === undefined ? '' : row.key).trim();
    if (!rawKey) continue;
    // 'unknown' 是「未识别地理」的汇总桶（小写），既不是国家也不能计入
    // smallCountryCount：先按原始值排除，再只认 ISO 3166-1 alpha-2 两字母代码。
    if (rawKey.toLowerCase() === UNKNOWN_KEY) continue;
    var key = rawKey.toUpperCase();
    if (!/^[A-Z]{2}$/.test(key)) continue;
    var views = isUsableCount(row.views) ? Math.floor(row.views) : 0;
    var visitorDays = isUsableCount(row.visitorDays) ? Math.floor(row.visitorDays) : 0;
    var level = countryLevel(views, visitorDays);
    if (!level) { small++; continue; }
    var insertAt = entries.length;
    for (var j = 0; j < entries.length; j++) {
      if (key < entries[j].key) { insertAt = j; break; }
    }
    entries.splice(insertAt, 0, { key: key, level: level });
  }
  return { countries: entries, smallCountryCount: small };
}

// 分析查询规划。context: { today, sourceMinDay, lastFinalizedDay }。
// 只回答「用哪个来源、窗口到哪天、能不能环比、返回哪种能力代码」，
// 不读数据库，因此可以在 Node 里逐条锁定矩阵。
function planQuery(query, kind, context) {
  var today = context && time.isValidDay(context.today) ? context.today : '';
  var sourceMinDay = context && time.isValidDay(context.sourceMinDay) ? context.sourceMinDay : '';
  var lastFinalizedDay = context && time.isValidDay(context.lastFinalizedDay)
    ? context.lastFinalizedDay
    : '';
  if (!today) throw new TypeError('planQuery requires a valid today');

  var range = query.range;
  var monthly = range === '1y' || range === 'all';
  var yesterday = time.shiftDay(today, -1);
  var rawFrom = rawFromDay(today);
  var rawStart = maxDay(rawFrom, sourceMinDay);
  if (!rawStart) rawStart = rawFrom;

  var windowStart;
  if (range === 'all') {
    // 'all' 必须由 source_min_day 展开：绝不允许退化成 1 天窗口。
    windowStart = sourceMinDay || today;
  } else if (range === '1y') {
    windowStart = time.shiftDay(today, -364);
  } else {
    windowStart = time.shiftDay(today, 1 - time.rangeDayCount(range));
  }

  var coveredStart = maxDay(windowStart, sourceMinDay);
  if (!coveredStart) coveredStart = windowStart;

  var rawDemand = kind !== 'overview' || contract.activeFilterCount(query.filters) > 0;

  var mode;
  var detail = 'available';
  if (monthly) {
    mode = 'rollup';
    if (kind === 'drilldown' || kind === 'export') {
      // 1y/all 只提供汇总趋势与单维度排行，不提供对象下钻。
      detail = 'POLICY_LIMITED';
    } else if (rawDemand) {
      // 带筛选的 overview 需要 raw，但窗口起点早于 raw 覆盖边界。
      detail = 'CROSS_FILTER_REQUIRES_RAW';
    }
  } else if (rawDemand) {
    mode = 'raw';
    if (windowStart < rawStart) detail = 'CROSS_FILTER_REQUIRES_RAW';
  } else {
    mode = 'mixed-daily';
  }

  // 已日结水位（rollup 的权威终点）：不能超过昨天。
  var effectiveEnd = lastFinalizedDay && lastFinalizedDay <= yesterday ? lastFinalizedDay : '';
  var metricEnd;
  if (mode === 'rollup') metricEnd = effectiveEnd;
  else metricEnd = today;

  var count = monthly ? 0 : time.rangeDayCount(range);
  var previousStart = '';
  var previousEnd = '';
  var compareEligible = false;
  if (query.compare && !monthly && range !== '90d' && count >= 2) {
    // 上周期 = 紧邻当前起点的等长「完整自然日」区间，长度 count-1（排除今天），
    // 且与当前窗口不重叠：起点 shiftDay(today, 2-2*count)、终点 shiftDay(today, -count)。
    previousStart = time.shiftDay(today, 2 - 2 * count);
    previousEnd = time.shiftDay(today, -count);
    if (time.isValidDay(previousStart) && time.isValidDay(previousEnd)) {
      // 上周期起点必须落在可核验数据起点之后；raw 模式的整段上周期还必须落在
      // raw 保留边界内（否则只能拿被清理过的数据算基线，等于伪造环比）。
      var dataStart = sourceMinDay || previousStart;
      compareEligible = previousStart >= dataStart;
      if (compareEligible && mode === 'raw') compareEligible = previousStart >= rawFrom;
    }
  }

  return {
    kind: kind,
    range: range,
    mode: mode,
    detail: detail,
    monthly: monthly,
    today: today,
    yesterday: yesterday,
    rawFromDay: rawFrom,
    rawStartDay: rawStart,
    sourceMinDay: sourceMinDay,
    lastFinalizedDay: lastFinalizedDay,
    windowStartDay: windowStart,
    windowEndDay: today,
    coveredStartDay: coveredStart,
    effectiveEndDay: effectiveEnd,
    metricEndDay: metricEnd,
    previousStartDay: previousStart,
    previousEndDay: previousEnd,
    compareRequested: query.compare === true,
    compareEligible: compareEligible,
  };
}

// 把窗口内的自然日分成三类：已日结（有 daily 行）、缺口（水位内但没有 daily 行）、
// 未日结（水位之后，由 raw 负责）。缺口绝不按 0 补齐。
function classifyDays(options) {
  var days = (options && options.days) || [];
  var rollupDays = (options && options.rollupDays) || {};
  var lastFinalizedDay = options && time.isValidDay(options.lastFinalizedDay)
    ? options.lastFinalizedDay
    : '';
  var finalized = [];
  var missing = [];
  var unfinalized = [];
  for (var i = 0; i < days.length; i++) {
    var day = days[i];
    if (rollupDays[day]) { finalized.push(day); continue; }
    if (lastFinalizedDay && day <= lastFinalizedDay) { missing.push(day); continue; }
    unfinalized.push(day);
  }
  return {
    finalized: finalized,
    missing: missing,
    unfinalized: unfinalized,
    finalizedCount: finalized.length,
    missingCount: missing.length,
    unfinalizedCount: unfinalized.length,
  };
}

function paginate(total, page, limit) {
  var safeTotal = isUsableCount(total) ? Math.floor(total) : 0;
  var safePage = isUsableCount(page) && page >= 1 ? Math.floor(page) : 1;
  var safeLimit = isUsableCount(limit) && limit >= 1 ? Math.floor(limit) : 20;
  var totalPages = safeTotal === 0 ? 0 : Math.ceil(safeTotal / safeLimit);
  return { total: safeTotal, page: safePage, limit: safeLimit, totalPages: totalPages };
}

// mixed-daily 合并两套来源的排行：按 key 求和后统一用
// views DESC, key ASC 排序，绝不把「同一请求的两个来源」结果拼成两段。
function mergeRankings(lists, limit) {
  var index = {};
  var order = [];
  var listOfLists = lists || [];
  for (var l = 0; l < listOfLists.length; l++) {
    var rows = listOfLists[l] || [];
    for (var i = 0; i < rows.length; i++) {
      var row = rows[i];
      if (!row) continue;
      var key = String(row.key === null || row.key === undefined ? '' : row.key);
      if (!index[key]) {
        index[key] = { key: key, views: 0, visitorDays: 0 };
        order.push(key);
      }
      index[key].views += isUsableCount(row.views) ? row.views : 0;
      index[key].visitorDays += isUsableCount(row.visitorDays) ? row.visitorDays : 0;
    }
  }
  var merged = [];
  for (var o = 0; o < order.length; o++) {
    var entry = index[order[o]];
    var insertAt = merged.length;
    for (var m = 0; m < merged.length; m++) {
      if (entry.views > merged[m].views) { insertAt = m; break; }
      if (entry.views === merged[m].views && entry.key < merged[m].key) { insertAt = m; break; }
    }
    merged.splice(insertAt, 0, entry);
  }
  var cap = isUsableCount(limit) && limit > 0 ? Math.floor(limit) : merged.length;
  if (merged.length > cap) merged.length = cap;
  return merged;
}

// CSV 单元格转义（RFC 4180 + 表格公式注入防护）：
//   * 字符串以 = + - @ TAB CR 开头时前缀单引号，避免被 Excel/Sheets 当公式执行；
//     数字（含负数）不加前缀，否则会破坏数值列；
//   * 含逗号/引号/换行时整体加引号，内部引号翻倍。
function csvCell(value) {
  if (value === null || value === undefined) return '';
  var text = typeof value === 'number' ? String(value) : String(value);
  if (typeof value !== 'number' && /^[=+\-@\t\r]/.test(text)) text = "'" + text;
  if (/[",\r\n]/.test(text)) text = '"' + text.replace(/"/g, '""') + '"';
  return text;
}

function csvLine(cells) {
  var out = [];
  var list = cells || [];
  for (var i = 0; i < list.length; i++) out.push(csvCell(list[i]));
  return out.join(',');
}

function buildCsv(lines) {
  var out = '';
  var list = lines || [];
  for (var i = 0; i < list.length; i++) out += list[i] + '\r\n';
  return out;
}

// ---------------------------------------------------------------- SQL 白名单

function sqlLiteral(value) {
  return "'" + String(value === null || value === undefined ? '' : value).replace(/'/g, "''") + "'";
}

function queryRows(dao, sql, params, model) {
  var rows = arrayOf(new DynamicModel(model));
  dao.db().newQuery(sql).bind(params || {}).all(rows);
  return rows;
}

function countRows(dao, sql, params, key) {
  var rows = queryRows(dao, sql, params, makeModel(key));
  return rows.length ? Number(rows[0][key] || 0) : 0;
}

function makeModel(key) {
  var model = {};
  model[key] = 0;
  return model;
}

// 与 analytics_rollup.aggregateDaily 完全一致的 geo 判定 CASE：显式 unavailable
// 才是「未配置」；有 country 或显式 resolved 才是 resolved；其余 unresolved。
var GEO_RESOLVED_CASE = "COALESCE(SUM(CASE WHEN COALESCE(pv.geo_status, '') <> 'unavailable'"
  + " AND (COALESCE(pv.geo_status, '') = 'resolved' OR COALESCE(pv.country, '') <> '')"
  + ' THEN 1 ELSE 0 END), 0)';
var GEO_UNAVAILABLE_CASE = "COALESCE(SUM(CASE WHEN COALESCE(pv.geo_status, '') = 'unavailable'"
  + ' THEN 1 ELSE 0 END), 0)';
var GEO_UNRESOLVED_CASE = "COALESCE(SUM(CASE WHEN COALESCE(pv.geo_status, '') <> 'unavailable'"
  + " AND COALESCE(pv.geo_status, '') <> 'resolved'"
  + " AND COALESCE(pv.country, '') = ''"
  + ' THEN 1 ELSE 0 END), 0)';

var DAY_EXPRESSION = "strftime('%Y-%m-%d', pv.created, '+8 hours')";

// region 维度/筛选的规范化依赖 stats_geo 的同一套函数；analytics_rollup 已导出
// normalizeRegionKey。这里延迟 require：Node 纯函数测试不加载 PB 依赖。
function normalizeRegionKey(country, regionCode) {
  return require('./analytics_rollup.js').normalizeRegionKey(country, regionCode);
}

// 客户端筛选 → 固定 WHERE 片段 + 绑定参数（region 单独处理，需要先规范化观测对）。
function buildFilterClause(filters, params) {
  var clauses = [];
  var source = filters || {};
  if (source.postId !== undefined) {
    clauses.push("COALESCE(pv.post_id, '') = {:postId}");
    params.postId = source.postId;
  }
  if (source.path !== undefined) {
    // path 维度只包含「无法归属到文章」的站内事件（与 rollup 的 path 口径一致），
    // 避免文章页被 path 筛选重复计入。
    clauses.push("COALESCE(pv.post_id, '') = ''");
    clauses.push("substr(pv.path, 1, 7) <> '/posts/'");
    clauses.push('pv.path = {:path}');
    params.path = source.path;
  }
  if (source.referrerOrigin !== undefined) {
    clauses.push('pv.referrer = {:referrerOrigin}');
    params.referrerOrigin = source.referrerOrigin;
  }
  if (source.country !== undefined) {
    clauses.push("UPPER(TRIM(COALESCE(pv.country, ''))) = {:country}");
    params.country = source.country;
  }
  if (source.device !== undefined) {
    clauses.push("COALESCE(pv.ua_category, '') = {:device}");
    params.device = source.device;
  }
  return clauses;
}

// region 筛选：先取窗口内出现过的原始 (country, region_code) 组合，用统一规范化
// 函数映射到汇总键，再把命中键的原始组合下推成 OR 条件。数量受观测组合数约束。
function buildRegionFilterClause(dao, filters, from, to, params) {
  var wanted = filters.region;
  var pairs = queryRows(
    dao,
    "SELECT COALESCE(pv.country, '') AS country, COALESCE(pv.region_code, '') AS region_code"
    + ' FROM page_views pv WHERE pv.event = \'pageview\''
    + ' AND pv.created >= {:from} AND pv.created < {:to}'
    + ' GROUP BY country, region_code ORDER BY country ASC, region_code ASC',
    { from: from, to: to },
    { country: '', region_code: '' },
  );
  var clauses = [];
  var index = 0;
  for (var i = 0; i < pairs.length; i++) {
    var country = String(pairs[i].country);
    var region = String(pairs[i].region_code);
    if (normalizeRegionKey(country, region) !== wanted) continue;
    var cKey = 'rc' + index;
    var rKey = 'rr' + index;
    clauses.push(
      '(COALESCE(pv.country, ' + sqlLiteral('') + ') = {:' + cKey + '}'
      + ' AND COALESCE(pv.region_code, ' + sqlLiteral('') + ') = {:' + rKey + '})',
    );
    params[cKey] = country;
    params[rKey] = region;
    index++;
  }
  if (!clauses.length) return '1 = 0';
  return '(' + clauses.join(' OR ') + ')';
}

// 窗口 + 固定筛选的 WHERE 片段（不含维度自身的分区条件）。
// 窗口边界一律是「上海自然日 → UTC 边界字符串」（'YYYY-MM-DD HH:MM:SS'），
// 与 page_views.created 的存储格式同构，绝不能把 'YYYY-MM-DD' 日标签直接绑定：
// 字符串比较下 created < 'YYYY-MM-DD' 会把当天整日排除掉。
function windowClause(dao, fromUtc, toUtc, filters, params) {
  var clauses = [
    "pv.event = 'pageview'",
    'pv.created >= {:from}',
    'pv.created < {:to}',
  ];
  params.from = fromUtc;
  params.to = toUtc;
  var filterClauses = buildFilterClause(filters, params);
  for (var i = 0; i < filterClauses.length; i++) clauses.push(filterClauses[i]);
  var source = filters || {};
  if (source.region !== undefined) clauses.push(buildRegionFilterClause(dao, source, fromUtc, toUtc, params));
  return clauses.join(' AND ');
}

// ---------------------------------------------------------------- 数据访问

function readMeta() {
  try {
    var meta = require('./analytics_rollup.js').readMeta();
    return {
      timezone: String(meta.timezone || TIMEZONE),
      source_min_day: String(meta.source_min_day || ''),
      last_finalized_day: String(meta.last_finalized_day || ''),
    };
  } catch (_) {
    return { timezone: TIMEZONE, source_min_day: '', last_finalized_day: '' };
  }
}

function dayBoundaries(fromDay, toDay) {
  return {
    from: time.utcBoundary(fromDay),
    to: time.utcBoundary(time.shiftDay(toDay, 1)),
  };
}

// 原始事件按「上海自然日」聚合：先把每个 (day) 的浏览数与当日 distinct visitor
// 算出来，再求和。visitor_days 因此恒等于「每日去重访客之和」，与 rollup 口径
// 一致；绝不会退化成「整窗口 distinct」这种另一个指标。
function rawDailyTotals(dao, fromDay, toDay, filters) {
  var params = {};
  var bounds = dayBoundaries(fromDay, toDay);
  var where = windowClause(dao, bounds.from, bounds.to, filters, params);
  var sql = 'SELECT d AS day, SUM(v) AS page_views, SUM(u) AS visitor_days,'
    + ' SUM(gr) AS geo_resolved, SUM(gu) AS geo_unavailable, SUM(gru) AS geo_unresolved'
    + ' FROM (SELECT ' + DAY_EXPRESSION + ' AS d, COUNT(*) AS v,'
    + ' COUNT(DISTINCT pv.visitor_hash) AS u,'
    + ' ' + GEO_RESOLVED_CASE + ' AS gr,'
    + ' ' + GEO_UNAVAILABLE_CASE + ' AS gu,'
    + ' ' + GEO_UNRESOLVED_CASE + ' AS gru'
    + ' FROM page_views pv WHERE ' + where + ' GROUP BY d)'
    + ' GROUP BY d ORDER BY d ASC';
  var rows = queryRows(dao, sql, params, {
    day: '',
    page_views: 0,
    visitor_days: 0,
    geo_resolved: 0,
    geo_unavailable: 0,
    geo_unresolved: 0,
  });
  var out = [];
  for (var i = 0; i < rows.length; i++) {
    out.push({
      day: String(rows[i].day),
      pageViews: Number(rows[i].page_views || 0),
      visitorDays: Number(rows[i].visitor_days || 0),
      geoResolved: Number(rows[i].geo_resolved || 0),
      geoUnavailable: Number(rows[i].geo_unavailable || 0),
      geoUnresolved: Number(rows[i].geo_unresolved || 0),
      source: 'raw',
    });
  }
  return out;
}

function rawDayMap(dao, fromDay, toDay, filters) {
  var rows = rawDailyTotals(dao, fromDay, toDay, filters);
  var map = {};
  for (var i = 0; i < rows.length; i++) map[rows[i].day] = rows[i];
  return map;
}

function rollupDailyTotals(dao, fromDay, toDay) {
  var rows = queryRows(
    dao,
    'SELECT day, page_views, visitor_days, geo_resolved_views, geo_unavailable_views,'
    + ' geo_unresolved_views FROM analytics_daily'
    + ' WHERE day >= {:fromDay} AND day <= {:toDay} ORDER BY day ASC',
    { fromDay: fromDay, toDay: toDay },
    {
      day: '',
      page_views: 0,
      visitor_days: 0,
      geo_resolved_views: 0,
      geo_unavailable_views: 0,
      geo_unresolved_views: 0,
    },
  );
  var out = [];
  for (var i = 0; i < rows.length; i++) {
    out.push({
      day: String(rows[i].day),
      pageViews: Number(rows[i].page_views || 0),
      visitorDays: Number(rows[i].visitor_days || 0),
      geoResolved: Number(rows[i].geo_resolved_views || 0),
      geoUnavailable: Number(rows[i].geo_unavailable_views || 0),
      geoUnresolved: Number(rows[i].geo_unresolved_views || 0),
      source: 'rollup',
    });
  }
  return out;
}

// 统一取「某个区间的每日数值」：按 sourceMode 选择权威来源。
//   raw    → 全部来自原始事件（区间必须落在 raw 覆盖内，0 浏览日是真实的 0）；
//   mixed  → 已日结日走 rollup，水位之后的日期走 raw（跨越 raw 边界的日期为缺口）；
//   rollup → 只读日汇总（1y/all）。
function collectDaily(plan, options) {
  var startDay = options.startDay;
  var endDay = options.endDay;
  var sourceMode = options.sourceMode;
  var filters = options.filters || {};
  var dao = $app.dao();
  var result = { days: [], missing: [], rows: [] };
  if (!time.isValidDay(startDay) || !time.isValidDay(endDay) || startDay > endDay) return result;
  result.days = daysBetween(startDay, endDay);

  if (sourceMode === 'raw') {
    var rawMap = rawDayMap(dao, startDay, endDay, filters);
    for (var r = 0; r < result.days.length; r++) {
      var rawDay = result.days[r];
      var rawRow = rawMap[rawDay] || {
        day: rawDay, pageViews: 0, visitorDays: 0,
        geoResolved: 0, geoUnavailable: 0, geoUnresolved: 0, source: 'raw',
      };
      result.rows.push(rawRow);
    }
    return result;
  }

  var yesterday = plan.yesterday;
  var rollupEnd = plan.effectiveEndDay && plan.effectiveEndDay <= endDay
    ? plan.effectiveEndDay
    : '';
  var rollupMap = {};
  if (rollupEnd && rollupEnd >= startDay) {
    var rollupRows = rollupDailyTotals(dao, startDay, rollupEnd);
    for (var rr = 0; rr < rollupRows.length; rr++) rollupMap[rollupRows[rr].day] = rollupRows[rr];
  }

  var rawTailStart = '';
  if (sourceMode === 'mixed') {
    rawTailStart = rollupEnd ? time.shiftDay(rollupEnd, 1) : startDay;
    // 水位停滞超过 raw 保留期的日期没法安全重建：既不读 rollup 也不假装是 0。
    if (rawTailStart < plan.rawFromDay) rawTailStart = plan.rawFromDay;
    if (rawTailStart < startDay) rawTailStart = startDay;
  }
  var rawTailMap = {};
  if (rawTailStart && rawTailStart <= endDay) {
    rawTailMap = rawDayMap(dao, rawTailStart, endDay, filters);
  }

  // 逐日判定权威来源。缺口 = 既没有 rollup 行、也不在 raw 覆盖内的日期：
  // 不进入 rows（绝不补 0），只在 coverage.missingDays 报告。
  for (var i = 0; i < result.days.length; i++) {
    var day = result.days[i];
    if (rollupMap[day]) { result.rows.push(rollupMap[day]); continue; }
    if (rawTailStart && day >= rawTailStart) {
      result.rows.push(rawTailMap[day] || {
        day: day, pageViews: 0, visitorDays: 0,
        geoResolved: 0, geoUnavailable: 0, geoUnresolved: 0, source: 'raw',
      });
      continue;
    }
    result.missing.push(day);
  }
  return result;
}

// 固定白名单：维度 → { keySql, filterSql, joinSql }。
// 与 analytics_rollup.collectDimensions 的口径逐条对齐（post/path 互斥分区、
// referrer/country 的 unknown 桶、device 的空值桶、region 的规范化键）。
function dimensionPlan(dao, dimension, fromDay, toDay) {
  if (dimension === 'post') {
    return {
      join: ' LEFT JOIN posts p ON p.id = pv.post_id ',
      key: 'CASE WHEN COALESCE(pv.post_id, \'\') <> \'\' AND p.status = \'published\''
        + ' THEN pv.post_id ELSE ' + sqlLiteral(UNAVAILABLE_POST_KEY) + ' END',
      partition: "(COALESCE(pv.post_id, '') <> '' OR substr(pv.path, 1, 7) = '/posts/')",
    };
  }
  if (dimension === 'path') {
    return {
      join: '',
      key: 'pv.path',
      partition: "COALESCE(pv.post_id, '') = '' AND substr(pv.path, 1, 7) <> '/posts/'",
    };
  }
  if (dimension === 'referrer') {
    return {
      join: '',
      key: 'CASE WHEN COALESCE(pv.referrer, \'\') = \'\' THEN ' + sqlLiteral(UNKNOWN_KEY) + ' ELSE pv.referrer END',
      partition: '',
    };
  }
  if (dimension === 'country') {
    return {
      join: '',
      key: 'CASE WHEN COALESCE(TRIM(pv.country), \'\') = \'\' THEN ' + sqlLiteral(UNKNOWN_KEY)
        + ' ELSE UPPER(TRIM(pv.country)) END',
      partition: '',
    };
  }
  if (dimension === 'device') {
    return {
      join: '',
      key: 'CASE WHEN COALESCE(pv.ua_category, \'\') = \'\' THEN ' + sqlLiteral(UNKNOWN_KEY)
        + ' ELSE pv.ua_category END',
      partition: '',
    };
  }
  if (dimension === 'region') {
    return {
      join: '',
      key: regionKeyExpression(dao, fromDay, toDay),
      partition: '',
    };
  }
  throw new TypeError('Unsupported analytics dimension: ' + String(dimension));
}

// region 规范化键下推：先取窗口内观测到的原始组合，用同一规范化函数映射成
// CASE 表达式；未命中的组合回退到「原始值规范化」的等价表达式。
function regionKeyExpression(dao, fromDay, toDay) {
  var bounds = dayBoundaries(fromDay, toDay);
  var pairs = queryRows(
    dao,
    "SELECT COALESCE(pv.country, '') AS country, COALESCE(pv.region_code, '') AS region_code"
    + " FROM page_views pv WHERE pv.event = 'pageview'"
    + ' AND pv.created >= {:from} AND pv.created < {:to}'
    + ' GROUP BY country, region_code ORDER BY country ASC, region_code ASC',
    bounds,
    { country: '', region_code: '' },
  );
  var whens = '';
  for (var i = 0; i < pairs.length; i++) {
    var rawCountry = String(pairs[i].country);
    var rawRegion = String(pairs[i].region_code);
    whens += ' WHEN COALESCE(pv.country, ' + sqlLiteral('') + ') = ' + sqlLiteral(rawCountry)
      + ' AND COALESCE(pv.region_code, ' + sqlLiteral('') + ') = ' + sqlLiteral(rawRegion)
      + ' THEN ' + sqlLiteral(normalizeRegionKey(rawCountry, rawRegion));
  }
  var fallback = 'CASE WHEN COALESCE(TRIM(pv.country), ' + sqlLiteral('') + ') = ' + sqlLiteral('')
    + ' THEN ' + sqlLiteral(UNKNOWN_KEY)
    + ' ELSE UPPER(TRIM(pv.country)) || ' + sqlLiteral('|')
    + ' || CASE WHEN COALESCE(TRIM(pv.region_code), ' + sqlLiteral('') + ') = ' + sqlLiteral('')
    + ' THEN ' + sqlLiteral(UNKNOWN_KEY)
    + " ELSE REPLACE(LOWER(TRIM(pv.region_code)), ' ', '_') END END";
  return 'CASE' + whens + ' ELSE ' + fallback + ' END';
}

function rawRanking(dao, dimension, fromDay, toDay, filters, limit, offset) {
  var plan = dimensionPlan(dao, dimension, fromDay, toDay);
  var params = {};
  var bounds = dayBoundaries(fromDay, toDay);
  var where = windowClause(dao, bounds.from, bounds.to, filters, params);
  if (plan.partition) where += ' AND ' + plan.partition;
  var subquery = 'SELECT ' + plan.key + ' AS k, ' + DAY_EXPRESSION + ' AS d,'
    + ' COUNT(*) AS v, COUNT(DISTINCT pv.visitor_hash) AS u'
    + ' FROM page_views pv' + plan.join + ' WHERE ' + where
    + ' GROUP BY d, k';
  var total = countRows(
    dao,
    // 子查询按 (day, key) 分组，分页总数必须是 distinct key 的数量，
    // 否则 total 会变成「日 × key」的组合数。
    'SELECT COUNT(*) AS total FROM (SELECT k FROM (' + subquery + ') GROUP BY k)',
    params,
    'total',
  );
  params.limit = limit;
  params.offset = offset;
  var rows = queryRows(
    dao,
    'SELECT k AS key, SUM(v) AS views, SUM(u) AS visitor_days FROM (' + subquery + ')'
    + ' GROUP BY k ORDER BY SUM(v) DESC, k ASC LIMIT {:limit} OFFSET {:offset}',
    params,
    { key: '', views: 0, visitor_days: 0 },
  );
  var items = [];
  for (var i = 0; i < rows.length; i++) {
    items.push({
      key: String(rows[i].key),
      views: Number(rows[i].views || 0),
      visitorDays: Number(rows[i].visitor_days || 0),
    });
  }
  return { total: total, items: items };
}

function rollupRanking(dao, dimension, fromDay, toDay, limit, offset) {
  var params = { dimension: dimension, fromDay: fromDay, toDay: toDay };
  var total = countRows(
    dao,
    'SELECT COUNT(*) AS total FROM (SELECT value_key FROM analytics_daily_dimensions'
    + ' WHERE dimension = {:dimension} AND day >= {:fromDay} AND day <= {:toDay}'
    + ' GROUP BY value_key)',
    params,
    'total',
  );
  params.limit = limit;
  params.offset = offset;
  var rows = queryRows(
    dao,
    'SELECT value_key AS key, SUM(page_views) AS views, SUM(visitor_days) AS visitor_days'
    + ' FROM analytics_daily_dimensions'
    + ' WHERE dimension = {:dimension} AND day >= {:fromDay} AND day <= {:toDay}'
    + ' GROUP BY value_key ORDER BY SUM(page_views) DESC, value_key ASC'
    + ' LIMIT {:limit} OFFSET {:offset}',
    params,
    { key: '', views: 0, visitor_days: 0 },
  );
  var items = [];
  for (var i = 0; i < rows.length; i++) {
    items.push({
      key: String(rows[i].key),
      views: Number(rows[i].views || 0),
      visitorDays: Number(rows[i].visitor_days || 0),
    });
  }
  return { total: total, items: items };
}

// 排行取数：按 plan.mode 选择来源（overview 的固定排行与 drilldown 的
// 分页排行共用这一入口）。mixed-daily 只用于无筛选 overview，两段来源按 key
// 求和后重新排序，不产生「先 rollup 段再 raw 段」的伪排行。
function collectRanking(dao, plan, filters, dimension, limit, offset) {
  var coveredStart = plan.coveredStartDay;
  var windowEnd = plan.metricEndDay;
  if (!time.isValidDay(coveredStart) || !time.isValidDay(windowEnd) || coveredStart > windowEnd) {
    return { total: 0, items: [] };
  }
  if (plan.mode === 'raw') {
    return rawRanking(dao, dimension, coveredStart, windowEnd, filters, limit, offset);
  }
  if (plan.mode === 'rollup') {
    return rollupRanking(dao, dimension, coveredStart, windowEnd, limit, offset);
  }
  // mixed-daily：overview 排行只用前 N，不需要精确 total。
  var rollupEnd = plan.effectiveEndDay && plan.effectiveEndDay <= windowEnd
    ? plan.effectiveEndDay
    : '';
  var lists = [];
  if (rollupEnd && rollupEnd >= coveredStart) {
    lists.push(rollupRanking(dao, dimension, coveredStart, rollupEnd, RANKING_FETCH_CAP, 0).items);
  }
  var rawStart = rollupEnd ? time.shiftDay(rollupEnd, 1) : coveredStart;
  if (rawStart < plan.rawFromDay) rawStart = plan.rawFromDay;
  if (rawStart <= windowEnd) {
    lists.push(rawRanking(dao, dimension, rawStart, windowEnd, filters, RANKING_FETCH_CAP, 0).items);
  }
  var merged = mergeRankings(lists, limit);
  return { total: merged.length, items: merged };
}

// 已发布文章标签：一次查询建成 map，绝不把已归档/已删除标题带进任何响应。
function publishedPostIndex(dao) {
  var map = {};
  try {
    var records = dao.findRecordsByFilter('posts', 'status = "published"', '', 5000, 0);
    for (var i = 0; i < records.length; i++) {
      map[String(records[i].id)] = {
        title: String(records[i].get('title') || ''),
        slug: String(records[i].get('slug') || ''),
      };
    }
  } catch (_) {
    // 读取失败时保持空 map：文章键一律落到 unavailable 标签，绝不泄漏标题。
  }
  return map;
}

function labelFor(dimension, key, postIndex) {
  if (dimension === 'post') {
    if (key === UNAVAILABLE_POST_KEY) return UNAVAILABLE_POST_LABEL;
    var published = postIndex[key];
    return published ? published.title : UNAVAILABLE_POST_LABEL;
  }
  return key;
}

function postDetailFor(key, postIndex) {
  if (key === UNAVAILABLE_POST_KEY) return { title: UNAVAILABLE_POST_LABEL, slug: '' };
  var published = postIndex[key];
  if (!published) return { title: UNAVAILABLE_POST_LABEL, slug: '' };
  return { title: published.title, slug: published.slug };
}

// 当前有效互动：窗口 created 内的 post 级 reactions + 审核通过且未删除评论。
// 评论自身的 reaction（comment_id）与累计内容互动分都不在这里（另属 post-engagement）。
function interactionsCount(dao, fromDay, toDay, filters) {
  var bounds = dayBoundaries(fromDay, toDay);
  var params = { from: bounds.from, to: bounds.to };
  var postFilter = '';
  var source = filters || {};
  if (source.postId !== undefined) {
    postFilter = ' AND post_id = {:postId}';
    params.postId = source.postId;
  }
  var reaction = countRows(
    dao,
    "SELECT COUNT(*) AS total FROM reactions WHERE COALESCE(post_id, '') <> ''"
    + ' AND created >= {:from} AND created < {:to}' + postFilter,
    params,
    'total',
  );
  var comments = countRows(
    dao,
    "SELECT COUNT(*) AS total FROM comments WHERE COALESCE(post_id, '') <> ''"
    + " AND status = 'approved' AND COALESCE(deleted, 0) = 0"
    + ' AND created >= {:from} AND created < {:to}' + postFilter,
    params,
    'total',
  );
  return { total: reaction + comments, reactions: reaction, comments: comments };
}

// ---------------------------------------------------------------- DTO 组装

function emptyMetrics() {
  return {
    pageViews: null,
    visitorDays: null,
    averageDaily: null,
    completeDayAverage: null,
    coveredDayAverage: null,
    todayPartial: null,
    interactions: null,
  };
}

function sumField(rows, field) {
  var total = 0;
  for (var i = 0; i < rows.length; i++) total += Number(rows[i][field] || 0);
  return total;
}

function geoStatusOf(rows) {
  var resolved = sumField(rows, 'geoResolved');
  var unavailable = sumField(rows, 'geoUnavailable');
  var unresolved = sumField(rows, 'geoUnresolved');
  if (resolved > 0) return 'ready';
  if (unavailable > 0 && unresolved === 0) return 'unavailable';
  return 'empty';
}

function coverageOf(plan, collected) {
  var known = collected.rows.length;
  var partial = false;
  if (plan.windowStartDay < plan.coveredStartDay) partial = true;
  if (collected.missing.length > 0) partial = true;
  if (plan.metricEndDay !== plan.windowEndDay) partial = true;
  if (!plan.metricEndDay) partial = true;
  return {
    mode: plan.mode,
    timezone: TIMEZONE,
    sourceMinDay: plan.sourceMinDay,
    rawFromDay: plan.rawFromDay,
    rawStartDay: plan.rawStartDay,
    lastFinalizedDay: plan.lastFinalizedDay,
    windowStartDay: plan.windowStartDay,
    windowEndDay: plan.windowEndDay,
    metricEndDay: plan.metricEndDay,
    coveredDays: known,
    missingDays: collected.missing,
    partial: partial,
    detail: plan.detail,
  };
}

// 指标口径（设计 §7）：
//   averageDaily        = 已取到数值的浏览 / 请求窗口自然日数（含今天残日）
//   completeDayAverage  = 完整日（排除今天）浏览 / 完整日数
//   coveredDayAverage   = 已取到数值的浏览 / 有记录日数（supplemental）
//   todayPartial        = 今天这一残日的浏览（只有真正查询了今天才有值）
function metricsOf(plan, collected) {
  var metrics = emptyMetrics();
  var rows = collected.rows;
  if (!plan.metricEndDay || !rows.length) return metrics;

  var knownPageViews = sumField(rows, 'pageViews');
  var knownVisitorDays = sumField(rows, 'visitorDays');
  var windowDays = daysBetween(plan.coveredStartDay, plan.metricEndDay).length;
  var completedSum = 0;
  var completedDays = 0;
  var todayRow = null;
  for (var i = 0; i < rows.length; i++) {
    var row = rows[i];
    if (row.day === plan.today) { todayRow = row; continue; }
    completedSum += row.pageViews;
    completedDays++;
  }

  metrics.pageViews = knownPageViews;
  metrics.visitorDays = knownVisitorDays;
  metrics.averageDaily = windowDays > 0 ? knownPageViews / windowDays : null;
  metrics.completeDayAverage = completedDays > 0 ? completedSum / completedDays : null;
  metrics.coveredDayAverage = rows.length > 0 ? knownPageViews / rows.length : null;
  metrics.todayPartial = todayRow && todayRow.source === 'raw' ? todayRow.pageViews : null;
  return metrics;
}

function previousWindowTotals(plan, filters) {
  if (!plan.compareEligible || !time.isValidDay(plan.previousStartDay)) return null;
  var sourceMode = plan.mode === 'raw' ? 'raw' : 'mixed';
  var collected = collectDaily(plan, {
    startDay: plan.previousStartDay,
    endDay: plan.previousEndDay,
    sourceMode: sourceMode,
    filters: filters,
  });
  if (!collected.rows.length) return null;
  if (collected.missing.length > 0) return null;
  return {
    pageViews: sumField(collected.rows, 'pageViews'),
    days: daysBetween(plan.previousStartDay, plan.previousEndDay).length,
  };
}

function compareOf(plan, currentCompleteAverage, filters) {
  var result = { available: false, baseline: null, delta: null, reason: null };
  if (!plan.compareRequested) return result;
  if (!plan.compareEligible) {
    if (plan.monthly) result.reason = 'RANGE_NOT_COMPARABLE';
    else if (plan.range === '90d') result.reason = 'RANGE_90D_NOT_COMPARABLE';
    else result.reason = 'PREVIOUS_WINDOW_OUTSIDE_RAW';
    return result;
  }
  var previous = previousWindowTotals(plan, filters);
  if (!previous || previous.days === 0) {
    result.reason = 'PREVIOUS_WINDOW_NOT_COVERED';
    return result;
  }
  if (typeof currentCompleteAverage !== 'number' || !isFinite(currentCompleteAverage)) {
    result.reason = 'CURRENT_WINDOW_INCOMPLETE';
    return result;
  }
  result.available = true;
  result.baseline = previous.pageViews / previous.days;
  result.delta = currentCompleteAverage - result.baseline;
  return result;
}

function buildSeries(plan, collected) {
  var rows = collected.rows;
  if (!rows.length) return [];
  var series = [];
  if (plan.monthly) {
    var index = {};
    var order = [];
    for (var i = 0; i < rows.length; i++) {
      var month = monthOf(rows[i].day);
      if (!index[month]) {
        index[month] = { bucket: month, pageViews: 0, visitorDays: 0, complete: true };
        order.push(month);
      }
      index[month].pageViews += rows[i].pageViews;
      index[month].visitorDays += rows[i].visitorDays;
    }
    var missingMonths = {};
    for (var m = 0; m < collected.missing.length; m++) {
      missingMonths[monthOf(collected.missing[m])] = true;
    }
    for (var o = 0; o < order.length; o++) {
      var bucket = index[order[o]];
      var monthEnd = lastDayOfMonth(bucket.bucket);
      bucket.complete = monthEnd <= plan.yesterday && !missingMonths[bucket.bucket];
      series.push(bucket);
    }
    return series;
  }
  for (var d = 0; d < rows.length; d++) {
    var row = rows[d];
    series.push({
      bucket: row.day,
      pageViews: row.pageViews,
      visitorDays: row.visitorDays,
      // 只有已日结的日期才是「终值」；今天与水位之后的日期来自 raw。
      complete: row.source === 'rollup',
    });
  }
  return series;
}

function buildPayload(query, plan, kind, scope) {
  var dao = $app.dao();
  var filters = query.filters || {};
  var payload = {
    meta: {
      range: query.range,
      fromDay: plan.windowStartDay,
      toDay: plan.windowEndDay,
      from: time.utcBoundary(plan.windowStartDay),
      toExclusive: time.utcBoundary(time.shiftDay(plan.windowEndDay, 1)),
      compare: query.compare === true,
      previous: plan.compareEligible && plan.previousStartDay
        ? { fromDay: plan.previousStartDay, toDay: plan.previousEndDay }
        : null,
      timezone: TIMEZONE,
      generatedAt: new Date().toISOString(),
      filters: filters,
      dimension: query.dimension || null,
      scope: scope,
    },
    coverage: {
      mode: plan.mode,
      timezone: TIMEZONE,
      sourceMinDay: plan.sourceMinDay,
      rawFromDay: plan.rawFromDay,
      rawStartDay: plan.rawStartDay,
      lastFinalizedDay: plan.lastFinalizedDay,
      windowStartDay: plan.windowStartDay,
      windowEndDay: plan.windowEndDay,
      metricEndDay: plan.metricEndDay,
      coveredDays: 0,
      missingDays: [],
      partial: true,
      detail: plan.detail,
    },
    metrics: emptyMetrics(),
    compare: { available: false, baseline: null, delta: null, reason: null },
    series: [],
    countries: [],
    smallCountryCount: 0,
    geo: { status: 'empty' },
    availability: { views: true, interactions: true, geo: false },
    topPosts: [],
    topReferrers: [],
    topDevices: scope === 'public' ? null : [],
  };
  if (kind !== 'overview') {
    payload.items = [];
    payload.pagination = paginate(0, query.page, query.limit);
  }

  // 能力限制：不执行任何取数，也不伪造 0。CROSS 是「窗口早于 raw 覆盖」，
  // POLICY_LIMITED 是「该区间不提供对象下钻」，两者都不算服务失败。
  if (plan.detail === 'CROSS_FILTER_REQUIRES_RAW') {
    payload.coverage.partial = true;
    return payload;
  }

  var collected = collectDaily(plan, {
    startDay: plan.coveredStartDay,
    endDay: plan.metricEndDay,
    sourceMode: plan.mode === 'raw' ? 'raw' : (plan.mode === 'rollup' ? 'rollup' : 'mixed'),
    filters: filters,
  });
  payload.coverage = coverageOf(plan, collected);
  payload.metrics = metricsOf(plan, collected);
  payload.series = buildSeries(plan, collected);
  payload.geo.status = geoStatusOf(collected.rows);
  payload.availability.geo = payload.geo.status === 'ready';

  // 互动：与浏览来源无关的实体统计（reactions / comments 当前有效记录）。
  // 窗口用「请求窗口」而不是 rollup 的终值日：互动不是日汇总派生数据，1y/all
  // 也不该漏掉今天仍在发生的互动（口径仍是 created 落在窗口内）。
  try {
    payload.metrics.interactions = interactionsCount(
      dao,
      plan.coveredStartDay,
      plan.windowEndDay,
      filters,
    ).total;
  } catch (_) {
    payload.metrics.interactions = null;
    payload.availability.interactions = false;
  }

  // 公开国家等级：永远只给 {key, level}，并按国家代码升序。
  try {
    var countryRanking = collectRanking(dao, plan, filters, 'country', RANKING_FETCH_CAP, 0);
    var countries = publicCountryLevels(countryRanking.items);
    payload.countries = countries.countries;
    payload.smallCountryCount = countries.smallCountryCount;
  } catch (_) {
    payload.countries = [];
    payload.smallCountryCount = 0;
  }

  var postIndex = publishedPostIndex(dao);

  // 对象下钻（drilldown / export）与 overview 排行使用同一来源矩阵。
  // POLICY_LIMITED（1y/all）不提供对象下钻：items 保持空数组，汇总与单维度排行
  // 仍然返回，让前端能解释能力边界而不是把空表当成「没有数据」。
  if (kind !== 'overview' && plan.detail === 'available') {
    try {
      var ranking = collectRanking(
        dao,
        plan,
        filters,
        query.dimension,
        kind === 'export' ? MAX_EXPORT_ROWS + 1 : query.limit,
        kind === 'export' ? 0 : (query.page - 1) * query.limit,
      );
      var items = [];
      for (var i = 0; i < ranking.items.length; i++) {
        var row = ranking.items[i];
        items.push({
          key: row.key,
          label: labelFor(query.dimension, row.key, postIndex),
          views: row.views,
          visitorDays: row.visitorDays,
        });
      }
      payload.items = items;
      payload.pagination = kind === 'export'
        ? {
          total: items.length,
          page: 1,
          limit: items.length,
          totalPages: items.length > 0 ? 1 : 0,
        }
        : paginate(ranking.total, query.page, query.limit);
    } catch (_) {
      payload.items = [];
      payload.pagination = paginate(0, query.page, query.limit);
      payload.availability.views = false;
    }
  }

  if (kind === 'overview' || plan.detail !== 'POLICY_LIMITED') {
    try {
      var postRanking = collectRanking(dao, plan, filters, 'post', TOP_RANKING_LIMIT, 0);
      var topPosts = [];
      for (var p = 0; p < postRanking.items.length; p++) {
        var postRow = postRanking.items[p];
        var detail = postDetailFor(postRow.key, postIndex);
        topPosts.push({
          key: postRow.key,
          title: detail.title,
          slug: detail.slug,
          views: postRow.views,
          visitorDays: postRow.visitorDays,
        });
      }
      payload.topPosts = topPosts;
      var referrerRanking = collectRanking(dao, plan, filters, 'referrer', TOP_RANKING_LIMIT, 0);
      var topReferrers = [];
      for (var r = 0; r < referrerRanking.items.length; r++) {
        topReferrers.push({
          key: referrerRanking.items[r].key,
          views: referrerRanking.items[r].views,
        });
      }
      payload.topReferrers = topReferrers;
    } catch (_) {
      payload.availability.views = false;
    }
  }

  // 设备分布：author 及以上可读；公开 DTO 里保持 null（不是 0，也不是空数组）。
  if (scope !== 'public') {
    try {
      var deviceRanking = collectRanking(dao, plan, filters, 'device', TOP_RANKING_LIMIT, 0);
      var topDevices = [];
      for (var dv = 0; dv < deviceRanking.items.length; dv++) {
        topDevices.push({
          key: deviceRanking.items[dv].key,
          views: deviceRanking.items[dv].views,
          visitorDays: deviceRanking.items[dv].visitorDays,
        });
      }
      payload.topDevices = topDevices;
    } catch (_) {
      payload.topDevices = [];
    }
  }

  payload.compare = compareOf(plan, payload.metrics.completeDayAverage, filters);
  return payload;
}

// ---------------------------------------------------------------- CSV

function filterSummary(filters) {
  var source = filters || {};
  var parts = [];
  for (var i = 0; i < FILTER_PARAM_NAMES.length; i++) {
    var name = FILTER_PARAM_NAMES[i];
    if (source[name] !== undefined) parts.push(name + '=' + String(source[name]).replace(/[;,\n\r]/g, ' '));
  }
  return parts.length ? parts.join(';') : 'none';
}

function buildCsvPayload(query, plan, payload, scope) {
  var fromDay = plan.coveredStartDay;
  var toDay = plan.metricEndDay || plan.windowEndDay;
  var info = [
    '# 胡巴的博客 - 匿名分析导出',
    '# range,' + query.range,
    '# timezone,' + TIMEZONE,
    '# filters,' + filterSummary(query.filters),
    '# dimension,' + query.dimension,
    '# day.fromDay,' + fromDay,
    '# day.toDay,' + toDay,
    '# from,' + time.utcBoundary(plan.windowStartDay),
    '# toExclusive,' + time.utcBoundary(time.shiftDay(plan.windowEndDay, 1)),
    '# coverage,mode=' + plan.mode + ';detail=' + plan.detail
      + ';partial=' + (payload.coverage.partial ? 'true' : 'false')
      + ';missingDays=' + payload.coverage.missingDays.length
      + ';coveredDays=' + payload.coverage.coveredDays,
    '# generatedAt,' + payload.meta.generatedAt,
    '# definition,pageview 事件聚合；views=浏览数；visitorDays=每日去重访客・日之和；'
      + '仅聚合行，不含城市/IP/访客标识/原始时间',
  ];

  var lines = [];
  for (var i = 0; i < info.length; i++) {
    // 信息行是 `#` 注释行（不是 CSV 数据行）：去掉换行避免拆行，
    // 数据表格里的每个值仍然逐单元格转义。
    lines.push(String(info[i]).replace(/[\r\n]+/g, ' '));
  }
  lines.push(csvLine(['dimension', 'key', 'label', 'views', 'visitorDays']));

  var items = payload.items || [];
  var truncated = items.length > MAX_EXPORT_ROWS;
  var rows = truncated ? items.slice(0, MAX_EXPORT_ROWS) : items;
  for (var r = 0; r < rows.length; r++) {
    lines.push(csvLine([
      query.dimension,
      rows[r].key,
      rows[r].label,
      rows[r].views,
      rows[r].visitorDays,
    ]));
  }
  return {
    csv: buildCsv(lines),
    rows: rows.length,
    truncated: truncated,
    filename: 'analytics-' + query.range + '-' + plan.today.replace(/-/g, '') + '.csv',
    scope: scope,
  };
}

// ---------------------------------------------------------------- 缓存

function cacheStore() {
  if (!globalThis.analyticsQueryCache) globalThis.analyticsQueryCache = {};
  return globalThis.analyticsQueryCache;
}

function cacheGet(key) {
  var store = cacheStore();
  var entry = store[key];
  if (!entry) return null;
  if (entry.expiry <= Date.now()) {
    try { delete store[key]; } catch (_) {}
    return null;
  }
  return entry.value;
}

function cacheSet(key, value) {
  var store = cacheStore();
  var keys = Object.keys(store);
  if (keys.length >= CACHE_MAX_ENTRIES) {
    for (var i = 0; i < keys.length; i++) {
      if (store[keys[i]] && store[keys[i]].expiry <= Date.now()) {
        try { delete store[keys[i]]; } catch (_) {}
      }
    }
    var remaining = Object.keys(store);
    if (remaining.length >= CACHE_MAX_ENTRIES) {
      try { delete store[remaining[0]]; } catch (_) {}
    }
  }
  store[key] = { expiry: Date.now() + CACHE_TTL_MS, value: value };
}

// 缓存键必须包含完整查询与权限上下文：公开 / author / admin 的结果不同
// （设备分布、国家级等级），绝不能串用同一个条目。
function cacheKeyFor(kind, query, scope, plan) {
  var filters = query.filters || {};
  var parts = [kind, scope, query.range, String(query.compare), query.dimension || '',
    String(query.page), String(query.limit)];
  for (var i = 0; i < FILTER_PARAM_NAMES.length; i++) {
    var name = FILTER_PARAM_NAMES[i];
    parts.push(name + '=' + (filters[name] === undefined ? '' : String(filters[name])));
  }
  parts.push('today=' + plan.today);
  parts.push('rawFrom=' + plan.rawFromDay);
  parts.push('sourceMin=' + plan.sourceMinDay);
  parts.push('lastFinalized=' + plan.lastFinalizedDay);
  parts.push('mode=' + plan.mode);
  parts.push('detail=' + plan.detail);
  return parts.join('|');
}

// 数据版本探针：缓存键必须随数据变化失效，否则「日结缺口被补上 / 原始事件新增」
// 会被旧条目掩盖（例如刚补账的缺失日仍在缓存里）。这里只做两个索引范围计数，
// 比重新跑完整聚合便宜得多。
function dataVersion(dao, plan) {
  var parts = ['v1'];
  var coveredStart = plan.coveredStartDay;
  var windowEnd = plan.windowEndDay;
  if (!time.isValidDay(coveredStart) || !time.isValidDay(windowEnd)) {
    parts.push('none');
    return parts.join('|');
  }
  try {
    var daily = queryRows(
      dao,
      'SELECT COUNT(*) AS c, COALESCE(SUM(page_views), 0) AS s FROM analytics_daily'
      + ' WHERE day >= {:fromDay} AND day <= {:toDay}',
      { fromDay: coveredStart, toDay: windowEnd },
      { c: 0, s: 0 },
    );
    parts.push('d' + (daily.length ? Number(daily[0].c) : 0) + ':' + (daily.length ? Number(daily[0].s) : 0));
  } catch (_) {
    parts.push('d?');
  }
  try {
    var raw = queryRows(
      dao,
      "SELECT COUNT(*) AS c FROM page_views WHERE event = 'pageview'"
      + ' AND created >= {:from} AND created < {:to}',
      dayBoundaries(coveredStart, windowEnd),
      { c: 0 },
    );
    parts.push('r' + (raw.length ? Number(raw[0].c) : 0));
  } catch (_) {
    parts.push('r?');
  }
  return parts.join('|');
}

// ---------------------------------------------------------------- 路由层

function paramOf(e, name) {
  try {
    var value = e.queryParam(name);
    return value === null || value === undefined ? '' : String(value);
  } catch (_) {
    return '';
  }
}

// 只读取白名单参数：未知键一律不进入 normalizeQuery，从而由契约层统一拒绝。
// filters[<name>] 形式（前端 URLSearchParams 的嵌套写法）同样支持。
// 传输层参数：不改变任何计算结果。前端 beforeSend 会给所有 GET 追加 `_ts`
// 防边缘缓存；旧页面遗留的 detail / geo 也不允许升级权限或改变口径。
var TRANSPORT_PARAMS = ['_ts', '_', 'cb', 'detail', 'geo'];
// 拿不到原始 query 时仍要显式拒绝的高危参数名（身份 / IP / 原始来源类）。
var SENSITIVE_PARAMS = [
  'visitor_hash', 'visitorhash', 'visitor', 'ip', 'city', 'hash', 'ua',
  'useragent', 'user_agent', 'admin', 'role', 'token', 'raw',
];
var QUERY_PARAM_NAMES = ['range', 'compare', 'dimension', 'page', 'limit'];

function allowedParamName(name) {
  if (has(TRANSPORT_PARAMS, name)) return true;
  if (has(QUERY_PARAM_NAMES, name)) return true;
  if (has(FILTER_PARAM_NAMES, name)) return true;
  for (var i = 0; i < FILTER_PARAM_NAMES.length; i++) {
    if (name === 'filters[' + FILTER_PARAM_NAMES[i] + ']') return true;
  }
  return false;
}

function rawQueryPart(e) {
  try {
    var request = e.request();
    if (!request) return '';
    var uri = '';
    try {
      if (request.requestURI !== undefined && request.requestURI !== null) uri = String(request.requestURI);
    } catch (_) {}
    if (!uri) {
      try {
        var url = request.url;
        if (url && typeof url.string === 'function') uri = String(url.string());
      } catch (_) {}
    }
    var index = uri.indexOf('?');
    return index === -1 ? '' : uri.slice(index + 1);
  } catch (_) {
    return '';
  }
}

// 未知参数一律失败关闭（400 INVALID_FILTER）：绝不能让 `visitor_hash=` /
// `dimension=visitor_hash` 这类尝试被静默忽略成「参数没生效」。
function unknownQueryParameter(e) {
  var text = rawQueryPart(e);
  if (!text) {
    for (var s = 0; s < SENSITIVE_PARAMS.length; s++) {
      if (paramOf(e, SENSITIVE_PARAMS[s]) !== '') return SENSITIVE_PARAMS[s];
    }
    return '';
  }
  var parts = text.split('&');
  for (var i = 0; i < parts.length; i++) {
    if (!parts[i]) continue;
    var separator = parts[i].indexOf('=');
    var rawName = separator === -1 ? parts[i] : parts[i].slice(0, separator);
    var name = rawName;
    try {
      name = decodeURIComponent(rawName.replace(/\+/g, ' '));
    } catch (_) {
      name = rawName;
    }
    name = String(name).trim();
    if (!name) continue;
    if (!allowedParamName(name)) return name;
  }
  return '';
}

function readRequestQuery(e) {
  var input = {};
  var names = ['range', 'compare', 'dimension', 'page', 'limit'];
  for (var i = 0; i < names.length; i++) {
    var value = paramOf(e, names[i]);
    if (value !== '') input[names[i]] = value;
  }
  var nested = {};
  var nestedCount = 0;
  for (var f = 0; f < FILTER_PARAM_NAMES.length; f++) {
    var name = FILTER_PARAM_NAMES[f];
    var flat = paramOf(e, name);
    if (flat !== '') input[name] = flat;
    var bracket = paramOf(e, 'filters[' + name + ']');
    if (bracket !== '') {
      nested[name] = bracket;
      nestedCount++;
    }
  }
  if (nestedCount > 0) input.filters = nested;
  return input;
}

function actorOf(e) {
  try {
    var info = $apis.requestInfo(e);
    if (info && info.authRecord) return info.authRecord;
    if (info && info.auth) return info.auth;
  } catch (_) {}
  try {
    if (e && e.auth) return e.auth;
  } catch (_) {}
  return null;
}

function roleOf(actor) {
  if (!actor) return '';
  try {
    return String(actor.get('role') || '').trim();
  } catch (_) {
    return '';
  }
}

function scopeOf(actor) {
  var role = roleOf(actor);
  if (role === 'admin' || role === 'super_admin') return 'admin';
  if (role === 'author') return 'author';
  return 'public';
}

function jsonFail(e, status, code, detail) {
  return e.json(status, { code: code, detail: detail || '' });
}

function overviewFilterError(query) {
  var filters = query.filters || {};
  for (var i = 0; i < FILTER_PARAM_NAMES.length; i++) {
    var name = FILTER_PARAM_NAMES[i];
    if (filters[name] === undefined) continue;
    if (!has(PUBLIC_OVERVIEW_FILTERS, name)) {
      return 'FILTER_REQUIRES_ADMIN_DRILLDOWN';
    }
  }
  return '';
}

function respond(e, kind, payload) {
  if (kind === 'export') {
    try {
      e.response().header().set('Content-Type', 'text/csv; charset=utf-8');
      e.response().header().set('Content-Disposition', 'attachment; filename="' + payload.filename + '"');
      e.response().header().set('X-Exported-Rows', String(payload.rows));
      e.response().header().set('X-Truncated', payload.truncated ? 'true' : 'false');
      e.response().header().set('Cache-Control', 'no-store');
      e.response().header().set('X-Content-Type-Options', 'nosniff');
    } catch (_) {}
    return e.string(200, payload.csv);
  }
  return e.json(200, payload);
}

function handle(e, kind) {
  // 未知参数先失败关闭：`visitor_hash=` / `ip=` 这类尝试不能被静默忽略成
  // 「参数没生效」，也不能被当成「public DTO 没变化」而通过。
  var unknownParameter = unknownQueryParameter(e);
  if (unknownParameter) {
    return jsonFail(e, 400, CODES.INVALID_FILTER, 'UNKNOWN_PARAMETER');
  }
  var query;
  try {
    query = contract.normalizeQuery(readRequestQuery(e));
  } catch (_) {
    return jsonFail(e, 400, CODES.INVALID_FILTER);
  }
  if (query.error) return jsonFail(e, 400, query.error);

  if (kind === 'overview') {
    // overview 不接受 dimension：排行由固定 DTO 决定，不传表名/列名。
    if (query.dimension) {
      return jsonFail(e, 400, CODES.INVALID_FILTER, 'DIMENSION_REQUIRES_DRILLDOWN');
    }
    var filterError = overviewFilterError(query);
    if (filterError) {
      return jsonFail(e, 400, CODES.INVALID_FILTER, filterError);
    }
  } else {
    if (!query.dimension) {
      return jsonFail(e, 400, CODES.INVALID_FILTER, 'DIMENSION_REQUIRED');
    }
    var actor = actorOf(e);
    if (!actor) return jsonFail(e, 401, CODES.UNAUTHORIZED);
    // 真实 step-up 校验：未验证邮箱 / 非 admin / 绑定不匹配一律 403。
    require('./admin_step_up.js').requireAdminStepUp(e, { requireVerifiedEmail: true });
    var role = roleOf(actor);
    if (role !== 'admin' && role !== 'super_admin') {
      return jsonFail(e, 403, CODES.ADMIN_STEP_UP_REQUIRED);
    }
  }

  var scope = scopeOf(actorOf(e));
  var meta = readMeta();
  var plan;
  try {
    plan = planQuery(query, kind, {
      today: time.localDay(new Date()),
      sourceMinDay: meta.source_min_day,
      lastFinalizedDay: meta.last_finalized_day,
    });
  } catch (_) {
    return jsonFail(e, 500, CODES.QUERY_FAILED);
  }

  // 缓存键 = 完整查询 + 权限范围 + 规划结果 + 数据版本。
  var version;
  try {
    version = dataVersion($app.dao(), plan);
  } catch (_) {
    version = 'unknown';
  }
  var cacheKey = cacheKeyFor(kind, query, scope, plan) + '|' + version;
  var cached = cacheGet(cacheKey);
  if (cached) return respond(e, kind, cached);

  var payload;
  try {
    payload = buildPayload(query, plan, kind, scope);
    if (kind === 'export') payload = buildCsvPayload(query, plan, payload, scope);
  } catch (_) {
    console.error('[analytics][ANALYTICS_QUERY_FAILED]');
    return jsonFail(e, 500, CODES.QUERY_FAILED);
  }
  cacheSet(cacheKey, payload);
  return respond(e, kind, payload);
}

function overview(e) {
  return handle(e, 'overview');
}

function drilldown(e) {
  return handle(e, 'drilldown');
}

function exportCsv(e) {
  return handle(e, 'export');
}

module.exports = {
  TIMEZONE: TIMEZONE,
  RAW_RETENTION_DAYS: RAW_RETENTION_DAYS,
  MAX_EXPORT_ROWS: MAX_EXPORT_ROWS,
  TOP_RANKING_LIMIT: TOP_RANKING_LIMIT,
  CACHE_TTL_MS: CACHE_TTL_MS,
  CODES: CODES,
  PUBLIC_OVERVIEW_FILTERS: PUBLIC_OVERVIEW_FILTERS,
  rawFromDay: rawFromDay,
  monthOf: monthOf,
  lastDayOfMonth: lastDayOfMonth,
  daysBetween: daysBetween,
  countryLevel: countryLevel,
  publicCountryLevels: publicCountryLevels,
  planQuery: planQuery,
  classifyDays: classifyDays,
  paginate: paginate,
  mergeRankings: mergeRankings,
  csvCell: csvCell,
  csvLine: csvLine,
  buildCsv: buildCsv,
  overview: overview,
  drilldown: drilldown,
  exportCsv: exportCsv,
};
