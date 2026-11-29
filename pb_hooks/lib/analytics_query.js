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
// 排行取数（2026-11-29 Task 13）：先区分「只取榜单」与「需要分页总数」。
//   * 只取榜单（overview 的全部排行、CSV 导出）绝不额外执行聚合：分页总数无人
//     使用，导出用实际行数；
//   * 需要分页总数的下钻在最终 key 分组上挂 COUNT(*) OVER ()，一次聚合同时得到
//     行与总数；只有「越界空页」（0 行且 offset>0）才补一条 COUNT 聚合拿精确
//     total，因此总览/首页/末页都只有一次聚合；
//   * 文章标签只在真正需要标签的分支（post 维度排行、topPosts）按「入榜 ID」
//     分批批量读取，国家/设备等维度不加载文章表；按日去重累加的 visitor_days、
//     同分排序（views DESC, key ASC）与混合窗口规则保持不变。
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

// 匿名 overview 公开查询的防滥用限流（2026-11-27 独立审查修复）：按真实客户端 IP
// （client_ip.js 的可信 peer 判定，不可信 peer 自带的 ali-real-client-ip 一律忽略）
// 做 30 次/分钟的进程内滑动窗口。桶键是 mailCrypto.hashPrivate 的结果，原始 IP
// 既不落库也不进响应；与 stats_lib.blogStats 的 hash 桶同构，保持既有公开查询兼容。
var OVERVIEW_RATE_LIMIT_PER_MIN = 30;
var OVERVIEW_RATE_WINDOW_MS = 60 * 1000;
// 认证角色同样限流（2026-11-27 最终审查修复）：只约束匿名请求时，reader 用同一
// IP 可以无限放大查询成本（每个权限范围都是新的缓存键）。reader 与匿名同阈值、
// 按「用户身份」分桶（不和同 IP 的匿名请求互相挤占）；author 读设备分布，保留
// 更高阈值；admin / super_admin 豁免（后台工作台会并发多图查询）。
var OVERVIEW_RATE_LIMIT_AUTHOR_PER_MIN = 60;

// 文章标签（title/slug）的按需批量解析。只有真正需要文章标签的分支（post 维度
// 排行、topPosts）才读取，而且只读「入榜的 ID」：先收集 key，再按批
// SELECT id, title, slug WHERE status='published' AND id IN (...)。绝不扫描全站
// 文章；国家/设备等维度不加载文章表。
var POST_LABEL_TTL_MS = 60 * 1000;
// 单批 IN(...) 的 key 上限：大导出（≤10001 行）必须分批读取，避免 SQLite 的绑定
// 参数上限，也避免一条巨型查询。已撤稿/已删除的 key 不进缓存，下次仍会重新确认。
var POST_LABEL_BATCH_SIZE = 200;
var POST_LABEL_CACHE_MAX = 4096;

var CODES = {
  INVALID_RANGE: 'INVALID_RANGE',
  INVALID_FILTER: 'INVALID_FILTER',
  UNAUTHORIZED: 'UNAUTHORIZED',
  ADMIN_STEP_UP_REQUIRED: 'ADMIN_STEP_UP_REQUIRED',
  POLICY_LIMITED: 'POLICY_LIMITED',
  CROSS_FILTER_REQUIRES_RAW: 'CROSS_FILTER_REQUIRES_RAW',
  QUERY_FAILED: 'QUERY_FAILED',
  META_UNAVAILABLE: 'META_UNAVAILABLE',
  RATE_LIMITED: 'RATE_LIMITED',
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

// raw 数据真正覆盖的起点 = max(90 天保留边界, source_min_day)。
// source_min_day 是「最早一条可核验原始事件」的持久化证据：缺失（首次部署、
// meta 不可读）时不能把任意日期当成已采集，因此返回 ''。
function rawCoverageStart(plan) {
  if (!plan) return '';
  if (!time.isValidDay(plan.rawFromDay) || !time.isValidDay(plan.sourceMinDay)) return '';
  return plan.rawFromDay > plan.sourceMinDay ? plan.rawFromDay : plan.sourceMinDay;
}

// 某个「过去的日子」是否可以由 raw 数据给出终值：
//   * 只有本次请求的权威来源是 raw 时才成立（mixed-daily 的终值只来自 rollup，
//     水位之后的 raw 日绝不是终值）；
//   * 今天（残日）永远不是完整日；
//   * 该日必须落在 raw 覆盖起点之后：保留期之外、或早于首次采集的日期
//     都是「没有数据证据」，不能标成完整的 0 浏览。
function rawDayComplete(plan, day) {
  if (!plan || plan.mode !== 'raw') return false;
  if (!time.isValidDay(day) || !time.isValidDay(plan.today)) return false;
  if (day >= plan.today) return false;
  var coverStart = rawCoverageStart(plan);
  if (!coverStart) return false;
  return day >= coverStart;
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
  var filterCount = contract.activeFilterCount(query.filters);
  var hasFilters = filterCount > 0;
  var monthly = range === '1y' || range === 'all';
  var yesterday = time.shiftDay(today, -1);
  var rawFrom = rawFromDay(today);
  var rawStart = maxDay(rawFrom, sourceMinDay);
  if (!rawStart) rawStart = rawFrom;

  // 'all' 只能由 source_min_day 展开。元数据不可用时显式标记（plan.metaUnavailable），
  // 窗口保持空，绝不能退化成「today 一天」——否则「全部时间」会静默变成「今天」。
  var metaUnavailable = range === 'all' && !time.isValidDay(sourceMinDay);

  var windowStart;
  if (range === 'all') {
    windowStart = metaUnavailable ? '' : sourceMinDay;
  } else if (range === '1y') {
    windowStart = time.shiftDay(today, -364);
  } else {
    windowStart = time.shiftDay(today, 1 - time.rangeDayCount(range));
  }

  var coveredStart = '';
  if (!metaUnavailable) {
    coveredStart = maxDay(windowStart, sourceMinDay);
    if (!coveredStart) coveredStart = windowStart;
  }

  var rawDemand = kind !== 'overview' || hasFilters;

  var mode;
  var detail = 'available';
  if (monthly) {
    mode = 'rollup';
    if (hasFilters) {
      // 1y/all 带任何筛选都需要原始事件，而窗口起点必然早于 raw 覆盖边界：无论
      // overview / drilldown / export，都只能报告能力边界，metrics 必须为 null。
      // 绝不能用 rollup 的「未筛选总量」冒充筛选结果（那是最容易被误读的伪数据）。
      detail = 'CROSS_FILTER_REQUIRES_RAW';
    } else if (kind === 'drilldown' || kind === 'export') {
      // 1y/all 只提供汇总趋势与单维度排行，不提供对象下钻。
      detail = 'POLICY_LIMITED';
    }
  } else if (rawDemand) {
    mode = 'raw';
    if (windowStart && windowStart < rawStart) detail = 'CROSS_FILTER_REQUIRES_RAW';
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
      // 2026-11-27 最终审查修复：必须同时有「可核验的数据起点证据」（source_min_day）
      // 与「raw 保留边界覆盖」才允许环比。旧实现的 `sourceMinDay || previousStart`
      // 在没有 meta 的首次部署会把上周期起点当成数据起点 → 用不存在的 0 浏览
      // 伪造 baseline/delta。缺失证据时一律不可比。
      var coverStart = '';
      if (time.isValidDay(sourceMinDay)) {
        coverStart = sourceMinDay > rawFrom ? sourceMinDay : rawFrom;
      }
      compareEligible = !!coverStart && previousStart >= coverStart;
    }
  }

  return {
    kind: kind,
    range: range,
    mode: mode,
    detail: detail,
    monthly: monthly,
    filterCount: filterCount,
    hasFilters: hasFilters,
    metaUnavailable: metaUnavailable,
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
//
// options.rawStartDay（可选）是「raw 尾段第一个可核验日」：
//   * 有 rollup 行 → finalized；
//   * 否则 day >= rawStartDay → unfinalized（由 raw 回答，真实 0 浏览是 0）；
//   * 否则 day <= lastFinalizedDay → missing（水位内缺行）；
//   * 否则（水位之后、但早于 raw 尾段起点：水位停滞超过保留期）→ missing，
//     不可重建的日期宁可在 coverage 里报告，也绝不产生伪造的 0 行。
// collectDaily 的生产路径与本函数的 Node 纯测试共用同一段判定。
function classifyDays(options) {
  var days = (options && options.days) || [];
  var rollupDays = (options && options.rollupDays) || {};
  var lastFinalizedDay = options && time.isValidDay(options.lastFinalizedDay)
    ? options.lastFinalizedDay
    : '';
  var rawStartDay = options && time.isValidDay(options.rawStartDay)
    ? options.rawStartDay
    : '';
  var finalized = [];
  var missing = [];
  var unfinalized = [];
  for (var i = 0; i < days.length; i++) {
    var day = days[i];
    if (rollupDays[day]) { finalized.push(day); continue; }
    if (rawStartDay && day >= rawStartDay) { unfinalized.push(day); continue; }
    if (lastFinalizedDay && day <= lastFinalizedDay) { missing.push(day); continue; }
    if (rawStartDay) { missing.push(day); continue; }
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

// 分页总数是否真的被使用（「只取榜单」与「需要分页总数」的唯一判定点）：
//   * drilldown 的分页 DTO 需要精确 total；
//   * overview 的排行只取前 N（pagination.total 从未被读取）；
//   * CSV 导出用实际返回行数（X-Exported-Rows），同样不需要聚合总数。
// Node 纯测试直接锁定该决策，避免以后又有调用点顺手去查一次 COUNT。
function rankingNeedsTotal(kind) {
  return kind === 'drilldown';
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

// 维度与筛选的互斥关系：post 维度只统计「可归属到文章」的事件，path 维度只统计
// 「无法归属到文章」的站内事件（与 analytics_rollup.collectDimensions 的分区完全
// 一致）。这两个交叉组合永远查不到行，属于客户端参数错误：在查询规划阶段就返回
// 400 INVALID_FILTER，绝不静默返回 0 行让调用方误以为「这段时间没有数据」。
var DIMENSION_FILTER_CONFLICTS = [
  { dimension: 'path', filter: 'postId' },
  { dimension: 'post', filter: 'path' },
];

function dimensionFilterConflict(input) {
  var dimension = input && input.dimension ? String(input.dimension) : '';
  if (!dimension) return '';
  var filters = (input && input.filters) || {};
  for (var i = 0; i < DIMENSION_FILTER_CONFLICTS.length; i++) {
    var rule = DIMENSION_FILTER_CONFLICTS[i];
    if (dimension !== rule.dimension) continue;
    if (filters[rule.filter] !== undefined) return 'DIMENSION_FILTER_CONFLICT';
  }
  return '';
}

// interactions 只能按文章收敛：reactions 与 comments 都只有 post_id，没有 path /
// referrer / country / region / device 维度。没有 postId 却带这些筛选时，服务端
// 无法用同一条件过滤互动数，只能返回 null（availability.interactions=false），
// 绝不能给出「未筛选的全站互动数」冒充筛选结果。
var INTERACTION_UNSUPPORTED_FILTERS = ['path', 'referrerOrigin', 'country', 'region', 'device'];

function interactionsFilterable(filters) {
  var source = filters || {};
  if (source.postId !== undefined) return true;
  for (var i = 0; i < INTERACTION_UNSUPPORTED_FILTERS.length; i++) {
    if (source[INTERACTION_UNSUPPORTED_FILTERS[i]] !== undefined) return false;
  }
  return true;
}

// 匿名 overview 限流的纯决策层：固定桶 + 滑动窗口。桶里只存时间戳（毫秒），
// 由调用方用哈希后的 subject 作为 key（原始 IP 不进入任何持久化或响应）。
function rateLimitDecision(buckets, key, nowMs, limit, windowMs) {
  var store = buckets || {};
  var list = store[key];
  if (!list) list = store[key] = [];
  var cutoff = nowMs - windowMs;
  var first = 0;
  while (first < list.length && list[first] <= cutoff) first++;
  if (first > 0) {
    var trimmed = [];
    for (var i = first; i < list.length; i++) trimmed.push(list[i]);
    list = store[key] = trimmed;
  }
  if (list.length >= limit) {
    return {
      allowed: false,
      retryAfterSeconds: Math.max(1, Math.ceil((list[0] + windowMs - nowMs) / 1000)),
      count: list.length,
    };
  }
  list.push(nowMs);
  return { allowed: true, retryAfterSeconds: 0, count: list.length };
}

// 已发布文章索引之外、需要按 key 补查的文章：去重、丢弃 unavailable/空键。
function missingPostKeys(index, keys) {
  var out = [];
  var seen = {};
  var list = keys || [];
  for (var i = 0; i < list.length; i++) {
    var key = String(list[i] === null || list[i] === undefined ? '' : list[i]);
    if (!key || key === UNAVAILABLE_POST_KEY) continue;
    if (index && index[key]) continue;
    if (seen[key]) continue;
    seen[key] = true;
    out.push(key);
  }
  return out;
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

// 诊断计数（只累加整数，不做 I/O）。本地驱动用它断言「总览不查 total」「下钻只
// 聚合一次」「标签只按入榜 ID 读取」；生产路由从不读取这些计数。
function queryCountersStore() {
  if (!globalThis.analyticsQueryCounters) {
    globalThis.analyticsQueryCounters = {
      sqlQueries: 0,
      rankingCalls: 0,
      rankingPages: 0,
      rankingTotals: 0,
    };
  }
  return globalThis.analyticsQueryCounters;
}

function queryStats() {
  var counters = queryCountersStore();
  var labelStats = postLabelStatsStore();
  var labelStore = postLabelStore();
  return {
    sqlQueries: Number(counters.sqlQueries || 0),
    rankingCalls: Number(counters.rankingCalls || 0),
    rankingPages: Number(counters.rankingPages || 0),
    rankingTotals: Number(counters.rankingTotals || 0),
    postLabelQueries: Number(labelStats.queries || 0),
    postLabelRows: Number(labelStats.rows || 0),
    postLabelEntries: Object.keys(labelStore.map || {}).length,
  };
}

function resetQueryStats() {
  globalThis.analyticsQueryCounters = {
    sqlQueries: 0,
    rankingCalls: 0,
    rankingPages: 0,
    rankingTotals: 0,
  };
  globalThis.analyticsPostLabelStats = { queries: 0, rows: 0 };
}

function sqlLiteral(value) {
  return "'" + String(value === null || value === undefined ? '' : value).replace(/'/g, "''") + "'";
}

function queryRows(dao, sql, params, model) {
  queryCountersStore().sqlQueries++;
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

// 分页聚合（唯一形状）：子查询先按 (day, key) 去重累加，外层再按 key 汇总，
// 因此 visitor_days 恒等于「每日去重访客之和」，与 rollup 口径一致。
//   * withTotal=false：只有一次分组聚合（只取榜单）；
//   * withTotal=true ：同一次聚合上挂 COUNT(*) OVER ()，行与总数一起返回；
//     窗口函数在 GROUP BY 之后求值，total 就是 distinct key 的数量。
function rankingPageSql(subquery, withTotal) {
  return 'SELECT k AS key, SUM(v) AS views, SUM(u) AS visitor_days'
    + (withTotal ? ', COUNT(*) OVER () AS total' : '')
    + ' FROM (' + subquery + ')'
    + ' GROUP BY k ORDER BY SUM(v) DESC, k ASC LIMIT {:limit} OFFSET {:offset}';
}

// 越界空页的兜底：LIMIT/OFFSET 返回 0 行时 COUNT(*) OVER () 没有行可挂，
// 才执行这一条 COUNT 聚合拿精确 total（只用于 offset>0 的空页）。
function rankingTotalSql(subquery) {
  return 'SELECT COUNT(*) AS total FROM (SELECT k FROM (' + subquery + ') GROUP BY k)';
}

// 行 → 排行结果：total 只在请求时返回；正常页从 COUNT(*) OVER () 读取，
// 只有「0 行且 offset>0」的越界空页才补一次 COUNT（绝不把空页当成 0）。
function rankingResult(dao, rows, subquery, params, wantsTotal, offset) {
  var total = null;
  if (wantsTotal) {
    if (rows.length) {
      total = Number(rows[0].total || 0);
    } else if (offset > 0) {
      var countParams = {};
      for (var name in params) {
        if (name === 'limit' || name === 'offset') continue;
        countParams[name] = params[name];
      }
      queryCountersStore().rankingTotals++;
      total = countRows(dao, rankingTotalSql(subquery), countParams, 'total');
    } else {
      total = 0;
    }
  }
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

// analytics_meta 读取结果显式区分「成功」与「不可读」：range=all 必须由
// source_min_day 展开，元数据不可读时路由层返回 503 META_UNAVAILABLE，绝不能把
// 「全部时间」静默降级成「今天一天」。
function readMeta() {
  var result = { ok: true, timezone: TIMEZONE, source_min_day: '', last_finalized_day: '' };
  try {
    var meta = require('./analytics_rollup.js').readMeta();
    result.timezone = String(meta.timezone || TIMEZONE);
    result.source_min_day = String(meta.source_min_day || '');
    result.last_finalized_day = String(meta.last_finalized_day || '');
  } catch (_) {
    result.ok = false;
  }
  return result;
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

  // 读 rollup 的上界 = min(水位, 本次窗口终点)：上一周期窗口整体早于水位时，
  // 水位比窗口终点更晚，不能因此把整段退回 raw 尾段（那会把已日结的 29 天误判
  // 成「未日结」）。当前窗口的 endDay 恒等于 metricEndDay，故此处不改变既有行为。
  var rollupEnd = '';
  if (plan.effectiveEndDay) {
    rollupEnd = plan.effectiveEndDay <= endDay ? plan.effectiveEndDay : endDay;
  }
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

  // 单一分类实现：collectDaily 的生产路径直接复用 classifyDays（Node 纯测试锁定
  // 的同一段判定），不再在数据访问层重写一遍「缺口 / 未日结」规则。
  //   * mixed：水位之后由 raw 尾段负责，缺口 = 水位内缺 daily 行；
  //   * rollup：没有任何 raw 尾段，窗口内缺失的 daily 行一律是缺口（绝不补 0）。
  var classification = classifyDays({
    days: result.days,
    rollupDays: rollupMap,
    lastFinalizedDay: sourceMode === 'rollup' ? endDay : rollupEnd,
    rawStartDay: rawTailStart,
  });

  for (var f = 0; f < classification.finalized.length; f++) {
    result.rows.push(rollupMap[classification.finalized[f]]);
  }
  for (var u = 0; u < classification.unfinalized.length; u++) {
    var unfinalizedDay = classification.unfinalized[u];
    result.rows.push(rawTailMap[unfinalizedDay] || {
      day: unfinalizedDay, pageViews: 0, visitorDays: 0,
      geoResolved: 0, geoUnavailable: 0, geoUnresolved: 0, source: 'raw',
    });
  }
  result.missing = classification.missing;
  // series 依赖行的自然日顺序：分组后必须按 day 重新排序（插入排序，JSVM 兼容）。
  sortRowsByDay(result.rows);
  return result;
}

function sortRowsByDay(rows) {
  for (var i = 1; i < rows.length; i++) {
    var current = rows[i];
    var j = i - 1;
    while (j >= 0 && String(rows[j].day) > String(current.day)) {
      rows[j + 1] = rows[j];
      j--;
    }
    rows[j + 1] = current;
  }
  return rows;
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

function rawRanking(dao, dimension, fromDay, toDay, filters, limit, offset, needsTotal) {
  var wantsTotal = needsTotal === true;
  var plan = dimensionPlan(dao, dimension, fromDay, toDay);
  var params = {};
  var bounds = dayBoundaries(fromDay, toDay);
  var where = windowClause(dao, bounds.from, bounds.to, filters, params);
  if (plan.partition) where += ' AND ' + plan.partition;
  var subquery = 'SELECT ' + plan.key + ' AS k, ' + DAY_EXPRESSION + ' AS d,'
    + ' COUNT(*) AS v, COUNT(DISTINCT pv.visitor_hash) AS u'
    + ' FROM page_views pv' + plan.join + ' WHERE ' + where
    + ' GROUP BY d, k';
  params.limit = limit;
  params.offset = offset;
  var model = { key: '', views: 0, visitor_days: 0 };
  if (wantsTotal) model.total = 0;
  queryCountersStore().rankingPages++;
  var rows = queryRows(dao, rankingPageSql(subquery, wantsTotal), params, model);
  // 子查询按 (day, key) 分组，分页总数必须是 distinct key 的数量，
  // 否则 total 会变成「日 × key」的组合数（COUNT(*) OVER () 在 k 分组上求值）。
  return rankingResult(dao, rows, subquery, params, wantsTotal, offset);
}

function rollupRanking(dao, dimension, fromDay, toDay, limit, offset, needsTotal) {
  var wantsTotal = needsTotal === true;
  var params = { dimension: dimension, fromDay: fromDay, toDay: toDay };
  params.limit = limit;
  params.offset = offset;
  var model = { key: '', views: 0, visitor_days: 0 };
  if (wantsTotal) model.total = 0;
  var subquery = 'SELECT value_key AS k, SUM(page_views) AS v, SUM(visitor_days) AS u'
    + ' FROM analytics_daily_dimensions'
    + ' WHERE dimension = {:dimension} AND day >= {:fromDay} AND day <= {:toDay}'
    + ' GROUP BY value_key';
  queryCountersStore().rankingPages++;
  var rows = queryRows(
    dao,
    'SELECT k AS key, SUM(v) AS views, SUM(u) AS visitor_days'
    + (wantsTotal ? ', COUNT(*) OVER () AS total' : '')
    + ' FROM (' + subquery + ') GROUP BY k ORDER BY SUM(v) DESC, k ASC'
    + ' LIMIT {:limit} OFFSET {:offset}',
    params,
    model,
  );
  return rankingResult(dao, rows, subquery, params, wantsTotal, offset);
}

// 排行取数：按 plan.mode 选择来源（overview 的固定排行与 drilldown 的
// 分页排行共用这一入口）。mixed-daily 只用于无筛选 overview，两段来源按 key
// 求和后重新排序，不产生「先 rollup 段再 raw 段」的伪排行。
// options.needsTotal：只有下钻需要精确分页总数（见 rankingNeedsTotal）；
// 两段来源各自取 RANKING_FETCH_CAP 时同样不查 total。
function collectRanking(dao, plan, filters, dimension, limit, offset, options) {
  var wantsTotal = !!(options && options.needsTotal);
  queryCountersStore().rankingCalls++;
  var coveredStart = plan.coveredStartDay;
  var windowEnd = plan.metricEndDay;
  if (!time.isValidDay(coveredStart) || !time.isValidDay(windowEnd) || coveredStart > windowEnd) {
    // 窗口为空 = 真实的 0 行，total 是精确的 0（不是未知）。
    return { total: 0, items: [] };
  }
  if (plan.mode === 'raw') {
    return rawRanking(dao, dimension, coveredStart, windowEnd, filters, limit, offset, wantsTotal);
  }
  if (plan.mode === 'rollup') {
    return rollupRanking(dao, dimension, coveredStart, windowEnd, limit, offset, wantsTotal);
  }
  // mixed-daily：overview 排行只用前 N，没有精确的分页总数（合并结果被 limit
  // 截断）；needsTotal 只可能来自下钻，而下钻永不进入 mixed-daily（plan.mode
  // 为 raw / rollup）。
  var rollupEnd = plan.effectiveEndDay && plan.effectiveEndDay <= windowEnd
    ? plan.effectiveEndDay
    : '';
  var lists = [];
  if (rollupEnd && rollupEnd >= coveredStart) {
    lists.push(rollupRanking(dao, dimension, coveredStart, rollupEnd, RANKING_FETCH_CAP, 0, false).items);
  }
  var rawStart = rollupEnd ? time.shiftDay(rollupEnd, 1) : coveredStart;
  if (rawStart < plan.rawFromDay) rawStart = plan.rawFromDay;
  if (rawStart <= windowEnd) {
    lists.push(rawRanking(dao, dimension, rawStart, windowEnd, filters, RANKING_FETCH_CAP, 0, false).items);
  }
  var merged = mergeRankings(lists, limit);
  return { total: wantsTotal ? merged.length : null, items: merged };
}

// ---------------------------------------------------------------- 文章标签（按需）

function postLabelStore() {
  if (!globalThis.analyticsPostLabelCache) {
    globalThis.analyticsPostLabelCache = { expiry: 0, map: {} };
  }
  return globalThis.analyticsPostLabelCache;
}

function postLabelStatsStore() {
  if (!globalThis.analyticsPostLabelStats) {
    globalThis.analyticsPostLabelStats = { queries: 0, rows: 0 };
  }
  return globalThis.analyticsPostLabelStats;
}

// 只解析「入榜」的文章 key（title/slug），绝不扫描全站文章：
//   * 缓存整表 60s 失效：只改标题时最多滞后一个 TTL，不影响「是否已下架」的
//     可见性判定（可见性只由排行的 status 规则与这里是否命中 published 决定）；
//   * 未命中的 key 按 ≤ POST_LABEL_BATCH_SIZE 一批读取，大导出（≤10001 行）因此
//     是有限批次而不是一条巨型 IN，也不会触发 SQLite 的绑定参数上限；
//   * 只缓存确实 published 的结果：已撤稿/已删除的 key 每次都会重新确认，绝不
//     把下架文章永久标成在线（labelFor 会把缺失 key 显示为 unavailable）；
//   * 空入榜（没有排行行）不执行任何查询。
function publishedPostLabels(dao, keys, nowMs) {
  var now = typeof nowMs === 'number' && isFinite(nowMs) ? nowMs : Date.now();
  var store = postLabelStore();
  if (store.expiry <= now) {
    store.map = {};
    store.expiry = now + POST_LABEL_TTL_MS;
  }
  var index = store.map;
  var wanted = missingPostKeys(index, keys);
  if (!wanted.length) return store.map;
  var stats = postLabelStatsStore();
  var resolved = {};
  for (var start = 0; start < wanted.length; start += POST_LABEL_BATCH_SIZE) {
    var stop = start + POST_LABEL_BATCH_SIZE;
    if (stop > wanted.length) stop = wanted.length;
    var params = {};
    var placeholders = [];
    for (var i = start; i < stop; i++) {
      var name = 'p' + (i - start);
      params[name] = wanted[i];
      placeholders.push('{:' + name + '}');
    }
    try {
      var rows = queryRows(
        dao,
        'SELECT id, title, slug FROM posts WHERE status = ' + sqlLiteral('published')
        + ' AND id IN (' + placeholders.join(',') + ')',
        params,
        { id: '', title: '', slug: '' },
      );
      stats.queries++;
      stats.rows += rows.length;
      for (var r = 0; r < rows.length; r++) {
        var label = {
          title: String(rows[r].title || ''),
          slug: String(rows[r].slug || ''),
        };
        store.map[String(rows[r].id)] = label;
        resolved[String(rows[r].id)] = label;
      }
    } catch (_) {
      // 读取失败保持现状：缺失 key 显示 unavailable，不猜测、不泄漏标题。
    }
  }
  // 缓存上限（防御长期运行的无界增长）：超限时只保留本次真正解析出的结果，
  // 且最多 POST_LABEL_CACHE_MAX 条；被丢掉的 key 下一次按需重读，不会错标下架。
  if (Object.keys(store.map).length > POST_LABEL_CACHE_MAX) {
    var trimmed = {};
    var kept = 0;
    for (var id in resolved) {
      if (kept >= POST_LABEL_CACHE_MAX) break;
      trimmed[id] = resolved[id];
      kept++;
    }
    store.map = trimmed;
  }
  return store.map;
}

function keysOfItems(items) {
  var keys = [];
  for (var i = 0; i < (items || []).length; i++) keys.push(items[i].key);
  return keys;
}

// 标签查表只认「按入榜 ID 批量解析出的 published 文章」：缺失 key 一律显示
// unavailable（已撤稿/已删除），绝不猜测标题。
function labelFor(dimension, key, postLabels) {
  if (dimension === 'post') {
    if (key === UNAVAILABLE_POST_KEY) return UNAVAILABLE_POST_LABEL;
    var published = postLabels && postLabels[key];
    return published ? published.title : UNAVAILABLE_POST_LABEL;
  }
  return key;
}

function postDetailFor(key, postLabels) {
  if (key === UNAVAILABLE_POST_KEY) return { title: UNAVAILABLE_POST_LABEL, slug: '' };
  var published = postLabels && postLabels[key];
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

// 上一周期取数（唯一入口）：previousSeries 与 compare.baseline/delta 必须来自
// 同一份 collected，保证「边界 / 天数 / 计数」三者永远一致。
//
// 返回 { days, pageViews, series } 或 null。null 表示上一周期没有
// 等长的「完整日终值」覆盖：
//   * 水位内缺 daily 行（缺口）→ 绝不用 0 补齐，也不做「能拿几天算几天」的裁剪；
//   * mixed 模式下水位之后的 raw 尾段（未日结）→ 不当终值参与等长比对；
//   * 行数与自然日数不一致（防御）。
// 调用方据此同时把 previousSeries 置空并把 compare.available 置 false，绝不出现
// 「有序列没有基线」或「有基线没有序列」的半可用状态。
function previousWindowOf(plan, filters) {
  if (!plan.compareEligible) return null;
  // 1y/all 的环比本就不提供（plan.compareEligible=false）；显式拒绝，避免月桶
  // 被当成「等长日序列」返回。
  if (plan.monthly) return null;
  if (!time.isValidDay(plan.previousStartDay) || !time.isValidDay(plan.previousEndDay)) return null;
  var sourceMode = plan.mode === 'raw' ? 'raw' : 'mixed';
  var collected = collectDaily(plan, {
    startDay: plan.previousStartDay,
    endDay: plan.previousEndDay,
    sourceMode: sourceMode,
    filters: filters,
  });
  var days = daysBetween(plan.previousStartDay, plan.previousEndDay).length;
  if (days === 0) return null;
  if (collected.missing.length > 0) return null;
  if (collected.rows.length !== days) return null;
  var series = buildPreviousSeries(plan, collected);
  if (series.length !== days) return null;
  for (var i = 0; i < series.length; i++) {
    if (series[i].complete !== true) return null;
  }
  return {
    days: days,
    pageViews: sumField(collected.rows, 'pageViews'),
    series: series,
  };
}

// 环比可用性（唯一判定点）。显式接收两侧覆盖信息：
//   current  = { completeDays, missingDays: [], completeAverage }
//   previous = previousWindowOf() 的结果（null 表示上周期没有等长完整覆盖）
//
// 2026-11-27 最终审查修复：只有「当前完整日数 === 上周期桶数」且两侧都没有缺日
// 时才 available。旧实现只检查 currentCompleteAverage 是否存在：当前窗口缺一天
// （completeDays=28、previous.days=29）时仍然算出 delta，等于用不同分母伪造环比。
// 不可用时 baseline/delta 恒为 null，reason 明确区分是哪一侧缺覆盖。
function compareOf(plan, current, previous) {
  var result = { available: false, baseline: null, delta: null, reason: null };
  if (!plan.compareRequested) return result;
  if (!plan.compareEligible) {
    if (plan.monthly) result.reason = 'RANGE_NOT_COMPARABLE';
    else if (plan.range === '90d') result.reason = 'RANGE_90D_NOT_COMPARABLE';
    else result.reason = 'PREVIOUS_WINDOW_NOT_COVERED';
    return result;
  }
  if (!previous || previous.days === 0) {
    result.reason = 'PREVIOUS_WINDOW_NOT_COVERED';
    return result;
  }
  var currentInfo = current || {};
  if (currentInfo.missingDays && currentInfo.missingDays.length > 0) {
    result.reason = 'CURRENT_WINDOW_NOT_COVERED';
    return result;
  }
  var completeDays = Number(currentInfo.completeDays);
  if (!isFinite(completeDays) || completeDays <= 0 || completeDays !== previous.days) {
    result.reason = 'CURRENT_WINDOW_NOT_COVERED';
    return result;
  }
  var currentAverage = currentInfo.completeAverage;
  if (typeof currentAverage !== 'number' || !isFinite(currentAverage)) {
    result.reason = 'CURRENT_WINDOW_NOT_COVERED';
    return result;
  }
  result.available = true;
  result.baseline = previous.pageViews / previous.days;
  result.delta = currentAverage - result.baseline;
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
      // 终值判定（2026-11-27 最终审查修复）：已日结（rollup）日恒为终值；
      // raw 模式下「保留期内且有采集证据」的过去日同样是终值 —— 前端才能
      // 渲染完整的过去日与环比。今天与水位之后的 raw 日永远不是终值。
      complete: row.source === 'rollup' ? true : rawDayComplete(plan, row.day),
    });
  }
  return series;
}

// 上一周期序列（previousSeries）：与 series 完全同形
// {bucket, pageViews, visitorDays, complete}，窗口为
// plan.previousStartDay..plan.previousEndDay —— 紧邻当前窗口的等长「完整自然日」
// 区间，绝不包含今天（30d 含今天 → 当前完整日 29 天，上一周期也是 29 天，
// T-58..T-30，末位紧邻当前完整段首日 T-29）。
//
// 口径与来源矩阵和 series 共用同一段 buildSeries 实现（不另写一套聚合）：
//   * daily：零浏览日保留为显式 0 且 complete=true；缺口日不会出现在 collected.rows，
//     因此绝不补 0；bucket 与当前序列同为 Asia/Shanghai 自然日 'YYYY-MM-DD'；
//   * monthly（1y/all）：同样按 'YYYY-MM' 月桶聚合，只有月已结束且无缺月才 complete
//     （1y/all 目前不提供环比，该分支由纯函数测试锁定桶规则）；
//   * complete 的口径按来源真实标记：
//       - mixed-daily：只有已日结（rollup）的日才是终值，水位之后的 raw 日一律 false
//         （previousWindowOf 会因此判整段不可用，绝不把「未日结」冒充等长终值）；
//       - raw：这一请求的筛选本来就没有 rollup 版本，且上一周期每一天都早于今天
//         （previousEndDay <= today-2）并落在 raw 保留期内，原始记录即该日终值 → true。
function buildPreviousSeries(plan, collected) {
  var rows = collected && collected.rows ? collected.rows : [];
  if (!rows.length) return [];
  // 与当前 series 共用同一段 buildSeries 实现（含 rawDayComplete 的覆盖判定），
  // 绝不为上一周期另写一套 complete 规则：否则会出现「当前序列说某日完整、
  // 上一周期序列对同一天说未完整」的自相矛盾。
  return buildSeries(plan, collected);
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
      // meta.previous 在取到「等长完整日」上一周期后回填（见函数末尾）：
      // 只有真的产生 baseline 时才给边界，绝不描述一个没有数据的窗口。
      previous: null,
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
    // 上一周期逐日序列：与 series 同形、等长、同源；不可用时恒为 []（绝不伪造 0）。
    previousSeries: [],
    countries: [],
    // 2026-11-29 #51 修复：公开匿名响应禁止携带可跨窗口差分的小样本国家精确计数；
    // 公开视角仅返回布尔 hasSmallCountries，精确 smallCountryCount 仅限非公开（admin/author）视角。
    hasSmallCountries: false,
    geo: { status: 'empty' },
    availability: { views: true, interactions: true, geo: false },
    topPosts: [],
    topReferrers: [],
    topDevices: scope === 'public' ? null : [],
  };
  if (scope !== 'public') {
    payload.smallCountryCount = 0;
  }
  if (kind !== 'overview') {
    payload.items = [];
    payload.pagination = paginate(0, query.page, query.limit);
  }

  // 能力限制：不执行任何取数，也不伪造 0。CROSS 是「窗口早于 raw 覆盖」，
  // POLICY_LIMITED 是「该区间不提供对象下钻」，两者都不算服务失败。
  if (plan.detail === 'CROSS_FILTER_REQUIRES_RAW') {
    payload.coverage.partial = true;
    // interactions 与视图一样是「没有数据」，不是「取数失败」；但非 postId 的筛选
    // 本来就不可能收敛互动数，这里必须显式标为不可用。
    payload.availability.interactions = interactionsFilterable(filters);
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
  //
  // 2026-11-27 独立审查修复：reactions/comments 只带 post_id，没有 path/referrer/
  // country/region/device 维度。没有 postId 却带这些筛选时，绝不能返回「未筛选的
  // 全站互动数」冒充筛选结果 → interactions=null + availability.interactions=false。
  if (!interactionsFilterable(filters)) {
    payload.metrics.interactions = null;
    payload.availability.interactions = false;
  } else {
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
  }

  // 公开国家等级：永远只给 {key, level}，并按国家代码升序。只取榜单，不查 total。
  try {
    var countryRanking = collectRanking(dao, plan, filters, 'country', RANKING_FETCH_CAP, 0, {
      needsTotal: false,
    });
    var countries = publicCountryLevels(countryRanking.items);
    payload.countries = countries.countries;
    payload.hasSmallCountries = countries.smallCountryCount > 0;
    if (scope !== 'public') {
      payload.smallCountryCount = countries.smallCountryCount;
    }
  } catch (_) {
    payload.countries = [];
    payload.hasSmallCountries = false;
    if (scope !== 'public') {
      payload.smallCountryCount = 0;
    }
  }

  // 对象下钻（drilldown / export）与 overview 排行使用同一来源矩阵。
  // POLICY_LIMITED（1y/all）不提供对象下钻：items 保持空数组，汇总与单维度排行
  // 仍然返回，让前端能解释能力边界而不是把空表当成「没有数据」。
  // 分页总数只有下钻真的会读（见 rankingNeedsTotal）：overview 跳过、导出用行数。
  if (kind !== 'overview' && plan.detail === 'available') {
    try {
      var ranking = collectRanking(
        dao,
        plan,
        filters,
        query.dimension,
        kind === 'export' ? MAX_EXPORT_ROWS + 1 : query.limit,
        kind === 'export' ? 0 : (query.page - 1) * query.limit,
        { needsTotal: rankingNeedsTotal(kind) },
      );
      // 文章标签只在 post 维度、且只针对入榜的 ID 批量读取（国家/设备维度不读）。
      var labels = query.dimension === 'post'
        ? publishedPostLabels(dao, keysOfItems(ranking.items))
        : null;
      var items = [];
      for (var i = 0; i < ranking.items.length; i++) {
        var row = ranking.items[i];
        items.push({
          key: row.key,
          label: labelFor(query.dimension, row.key, labels),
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
    } catch (error) {
      // 导出排行失败必须是 500 QUERY_FAILED：绝不能返回「只有表头的 CSV」让调用方
      // 以为这段时间真的没有数据（那是伪装成 0 行的静默数据丢失）。
      if (kind === 'export') throw error;
      payload.items = [];
      payload.pagination = paginate(0, query.page, query.limit);
      payload.availability.views = false;
    }
  }

  if (kind === 'overview' || plan.detail !== 'POLICY_LIMITED') {
    try {
      var postRanking = collectRanking(dao, plan, filters, 'post', TOP_RANKING_LIMIT, 0, {
        needsTotal: false,
      });
      // topPosts 是真的需要文章标签的分支：只解析入榜的 ≤ TOP_RANKING_LIMIT 个 ID。
      var topLabels = publishedPostLabels(dao, keysOfItems(postRanking.items));
      var topPosts = [];
      for (var p = 0; p < postRanking.items.length; p++) {
        var postRow = postRanking.items[p];
        var detail = postDetailFor(postRow.key, topLabels);
        topPosts.push({
          key: postRow.key,
          title: detail.title,
          slug: detail.slug,
          views: postRow.views,
          visitorDays: postRow.visitorDays,
        });
      }
      payload.topPosts = topPosts;
      var referrerRanking = collectRanking(dao, plan, filters, 'referrer', TOP_RANKING_LIMIT, 0, {
        needsTotal: false,
      });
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
      var deviceRanking = collectRanking(dao, plan, filters, 'device', TOP_RANKING_LIMIT, 0, {
        needsTotal: false,
      });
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

  // 上一周期只取一次数，previousSeries / compare.baseline+delta / meta.previous
  // 三者共用同一份 collected：只要有一段不可用，三个字段一起变成「没有」，
  // 绝不出现「有基线没序列」或「序列短一截」的半可用状态。
  // 当前窗口的完整日数量：直接数 series 上 complete=true 的桶（已经排除今天，
  // mixed-daily 水位之后的 raw 日也不是 complete）。只有它与上周期桶数一致、
  // 且两侧都没有缺日时，环比才 available —— 否则 baseline/delta 一律 null。
  var completeDays = 0;
  for (var c = 0; c < payload.series.length; c++) {
    if (payload.series[c].complete === true) completeDays++;
  }
  var previousWindow = plan.compareEligible ? previousWindowOf(plan, filters) : null;
  payload.compare = compareOf(
    plan,
    {
      completeDays: completeDays,
      missingDays: collected.missing,
      completeAverage: payload.metrics.completeDayAverage,
    },
    previousWindow,
  );
  payload.meta.previous = payload.compare.available
    ? { fromDay: plan.previousStartDay, toDay: plan.previousEndDay }
    : null;
  payload.previousSeries = payload.compare.available && previousWindow
    ? previousWindow.series
    : [];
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

// ---------------------------------------------------------------- 匿名限流

function overviewRateStore() {
  if (!globalThis.analyticsOverviewRateBuckets) globalThis.analyticsOverviewRateBuckets = {};
  return globalThis.analyticsOverviewRateBuckets;
}

function overviewRateCleanupRef() {
  if (!globalThis.analyticsOverviewRateCleanup) globalThis.analyticsOverviewRateCleanup = { at: 0 };
  return globalThis.analyticsOverviewRateCleanup;
}

// 每 60s 清一次过期桶（只保留窗口内还有事件的 subject），防止内存无界增长。
function maybeCleanupOverviewRateBuckets(nowMs) {
  var ref = overviewRateCleanupRef();
  if (nowMs - ref.at < OVERVIEW_RATE_WINDOW_MS) return;
  ref.at = nowMs;
  var store = overviewRateStore();
  var keys = Object.keys(store);
  for (var i = 0; i < keys.length; i++) {
    var list = store[keys[i]];
    if (!list || !list.length) { delete store[keys[i]]; continue; }
    if (list[list.length - 1] <= nowMs - OVERVIEW_RATE_WINDOW_MS) delete store[keys[i]];
  }
}

// 限流计划（纯函数，Node 测试直接锁定）：admin / super_admin 豁免；author 保留
// 更高阈值；reader 与匿名同阈值（30/min）；其余一律按匿名桶处理。
// 每个角色一个 scope 前缀，桶键 = scope + 身份哈希，绝不跨 scope 共享。
function overviewRatePlan(role) {
  var normalized = String(role === null || role === undefined ? '' : role).trim();
  if (normalized === 'admin' || normalized === 'super_admin') {
    return { exempt: true, limit: 0, scope: 'admin' };
  }
  if (normalized === 'author') {
    return { exempt: false, limit: OVERVIEW_RATE_LIMIT_AUTHOR_PER_MIN, scope: 'author' };
  }
  if (normalized === 'reader') {
    return { exempt: false, limit: OVERVIEW_RATE_LIMIT_PER_MIN, scope: 'reader' };
  }
  return { exempt: false, limit: OVERVIEW_RATE_LIMIT_PER_MIN, scope: 'anonymous' };
}

// 认证主体的桶键：用用户 id（不可伪造、且同一 IP 的多个读者互不挤占）。
// 哈希后只存在于进程内存；原始 id / IP 不落库、不进响应、不进日志。
function authenticatedRateSubject(actor) {
  var id = '';
  try { id = String(actor && actor.id ? actor.id : ''); } catch (_) { id = ''; }
  if (!id) return '';
  try {
    return require('./mail_crypto.js').hashPrivate('analytics-overview-user', id);
  } catch (_) {
    return 'raw:user:' + id;
  }
}

// 限流主体的真实来源：client_ip.clientIp 只在 TCP peer 命中 PB_TRUSTED_PROXY_IPS
// 时才采信 ali-real-client-ip，否则使用不可伪造的 socket 对端地址。哈希后只存在于
// 进程内存，原始 IP 不落库、不进响应、不进日志。
function overviewRateSubject(e) {
  var ip = '';
  try { ip = String(require('./client_ip.js').clientIp(e) || ''); } catch (_) { ip = ''; }
  // 取不到地址时归入同一个共享桶（fail closed）：宁可让无地址客户端互相挤占，
  // 也不允许「无法识别」成为绕过限流的免费通行证。
  if (!ip) ip = 'unknown';
  try {
    return require('./mail_crypto.js').hashPrivate('analytics-overview-ip', ip);
  } catch (_) {
    // MAIL_HASH_SECRET 未配置时降级为进程内明文字符串键（不落库），
    // 与 stats_lib.blogStats 的降级口径一致；绝不因此跳过限流。
    return 'raw:' + ip;
  }
}

// 统一的 overview 限流入口：匿名按 client IP，认证按用户身份；admin 豁免。
// 2026-11-27 最终审查修复：旧实现只对 `!actor` 限流，reader 可以无限放大查询成本。
function consumeOverviewRate(e, actor, nowMs) {
  var now = typeof nowMs === 'number' && isFinite(nowMs) ? nowMs : Date.now();
  var role = '';
  if (actor) {
    try { role = String(actor.get('role') || '').trim(); } catch (_) { role = ''; }
  }
  var plan = overviewRatePlan(actor ? role : '');
  if (plan.exempt) return { allowed: true, retryAfterSeconds: 0, count: 0, exempt: true };
  maybeCleanupOverviewRateBuckets(now);
  var subject = actor ? authenticatedRateSubject(actor) : '';
  if (!subject) subject = overviewRateSubject(e);
  return rateLimitDecision(
    overviewRateStore(),
    plan.scope + ':' + subject,
    now,
    plan.limit,
    OVERVIEW_RATE_WINDOW_MS,
  );
}

// 测试/诊断用：清空全部进程内状态（查询缓存、文章标签缓存、限流桶、计数）。
// 生产代码从不调用；fixture 用它让「标签只构建一次」「第 31 次 429」可确定断言。
function resetAnalyticsCaches() {
  globalThis.analyticsQueryCache = {};
  globalThis.analyticsPostLabelCache = { expiry: 0, map: {} };
  globalThis.analyticsPostLabelStats = { queries: 0, rows: 0 };
  globalThis.analyticsQueryCounters = {
    sqlQueries: 0,
    rankingCalls: 0,
    rankingPages: 0,
    rankingTotals: 0,
  };
  globalThis.analyticsOverviewRateBuckets = {};
  globalThis.analyticsOverviewRateCleanup = { at: 0 };
}

function cacheStats() {
  var labelStore = postLabelStore();
  var stats = queryStats();
  return {
    postLabelQueries: stats.postLabelQueries,
    postLabelRows: stats.postLabelRows,
    postLabelEntries: Object.keys(labelStore.map || {}).length,
    postLabelExpiry: Number(labelStore.expiry || 0),
    sqlQueries: stats.sqlQueries,
    rankingCalls: stats.rankingCalls,
    rankingPages: stats.rankingPages,
    rankingTotals: stats.rankingTotals,
    queryCacheEntries: Object.keys(cacheStore()).length,
    rateBucketCount: Object.keys(overviewRateStore()).length,
  };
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
  // 上一周期（compare）的数据同样必须纳入版本：补账 / 回填 / 重算只会改上一周期时，
  // 旧条目会把错误的 baseline 与 previousSeries 继续发给调用方。只在真的要算环比
  // 时多两次索引范围计数，未请求 compare 的请求完全不受影响。
  if (plan.compareEligible
    && time.isValidDay(plan.previousStartDay)
    && time.isValidDay(plan.previousEndDay)) {
    try {
      var prevDaily = queryRows(
        dao,
        'SELECT COUNT(*) AS c, COALESCE(SUM(page_views), 0) AS s FROM analytics_daily'
        + ' WHERE day >= {:fromDay} AND day <= {:toDay}',
        { fromDay: plan.previousStartDay, toDay: plan.previousEndDay },
        { c: 0, s: 0 },
      );
      parts.push('pd' + (prevDaily.length ? Number(prevDaily[0].c) : 0) + ':' + (prevDaily.length ? Number(prevDaily[0].s) : 0));
    } catch (_) {
      parts.push('pd?');
    }
    try {
      var prevRaw = queryRows(
        dao,
        "SELECT COUNT(*) AS c FROM page_views WHERE event = 'pageview'"
        + ' AND created >= {:from} AND created < {:to}',
        dayBoundaries(plan.previousStartDay, plan.previousEndDay),
        { c: 0 },
      );
      parts.push('pr' + (prevRaw.length ? Number(prevRaw[0].c) : 0));
    } catch (_) {
      parts.push('pr?');
    }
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

// 分析接口统一响应头（2026-11-27 独立审查修复）：结果既含权限分级（匿名/reader/
// author/admin）又含聚合数据，一律 private + no-store，且 Vary 覆盖鉴权与 step-up
// 头，避免任何中间缓存把 admin 视角（设备分布/精确国家）回给匿名用户。
function setApiHeaders(e) {
  try {
    var header = e.response().header();
    header.set('Cache-Control', 'private, no-store');
    header.set('Vary', 'Authorization, X-Admin-Step-Up');
    header.set('X-Content-Type-Options', 'nosniff');
  } catch (_) {}
}

function jsonFail(e, status, code, detail) {
  setApiHeaders(e);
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
  setApiHeaders(e);
  if (kind === 'export') {
    try {
      var header = e.response().header();
      header.set('Content-Type', 'text/csv; charset=utf-8');
      header.set('Content-Disposition', 'attachment; filename="' + payload.filename + '"');
      header.set('X-Exported-Rows', String(payload.rows));
      header.set('X-Truncated', payload.truncated ? 'true' : 'false');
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

  var actor = actorOf(e);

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
  }

  // 维度 / 筛选互斥组合（post 与 path 是两个互斥分区）：规划层 400，不做「0 行」伪装。
  var conflict = dimensionFilterConflict(query);
  if (conflict) {
    return jsonFail(e, 400, CODES.INVALID_FILTER, conflict);
  }

  if (kind !== 'overview') {
    if (!actor) return jsonFail(e, 401, CODES.UNAUTHORIZED);
    // 真实 step-up 校验：未验证邮箱 / 非 admin / 绑定不匹配一律 403。
    require('./admin_step_up.js').requireAdminStepUp(e, { requireVerifiedEmail: true });
    var role = roleOf(actor);
    if (role !== 'admin' && role !== 'super_admin') {
      return jsonFail(e, 403, CODES.ADMIN_STEP_UP_REQUIRED);
    }
  }

  // overview 的防滥用限流：匿名 30 次/分钟/IP；reader 30 次/分钟/用户；
  // author 60 次/分钟/用户；admin / super_admin 豁免（详见 overviewRatePlan）。
  // 限流在缓存读取之前，命中缓存也计数，避免缓存把限流放大面绕开。
  if (kind === 'overview') {
    var rateDecision = consumeOverviewRate(e, actor);
    if (!rateDecision.allowed) {
      try {
        e.response().header().set('Retry-After', String(rateDecision.retryAfterSeconds));
      } catch (_) {}
      return jsonFail(e, 429, CODES.RATE_LIMITED, 'OVERVIEW_RATE_LIMITED');
    }
  }

  var scope = scopeOf(actor);
  var meta = readMeta();
  // range=all 必须由 analytics_meta.source_min_day 展开：元数据不可读时明确
  // 503 META_UNAVAILABLE，绝不静默退化成「今天 1 天」。
  if (query.range === 'all' && (!meta.ok || !time.isValidDay(meta.source_min_day))) {
    return jsonFail(e, 503, CODES.META_UNAVAILABLE, 'RANGE_ALL_REQUIRES_SOURCE_MIN_DAY');
  }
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
  OVERVIEW_RATE_LIMIT_PER_MIN: OVERVIEW_RATE_LIMIT_PER_MIN,
  OVERVIEW_RATE_WINDOW_MS: OVERVIEW_RATE_WINDOW_MS,
  POST_LABEL_TTL_MS: POST_LABEL_TTL_MS,
  POST_LABEL_BATCH_SIZE: POST_LABEL_BATCH_SIZE,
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
  rawCoverageStart: rawCoverageStart,
  rawDayComplete: rawDayComplete,
  overviewRatePlan: overviewRatePlan,
  compareOf: compareOf,
  buildSeries: buildSeries,
  dimensionFilterConflict: dimensionFilterConflict,
  interactionsFilterable: interactionsFilterable,
  rateLimitDecision: rateLimitDecision,
  missingPostKeys: missingPostKeys,
  paginate: paginate,
  rankingNeedsTotal: rankingNeedsTotal,
  rankingPageSql: rankingPageSql,
  rankingTotalSql: rankingTotalSql,
  mergeRankings: mergeRankings,
  csvCell: csvCell,
  csvLine: csvLine,
  buildCsv: buildCsv,
  publishedPostLabels: publishedPostLabels,
  // series / previousSeries 的桶规则（日 / 月、complete 口径）与环比判定都是
  // 纯函数，Node 测试直接用合成 collected 锁定；生产路径只经由 buildPayload 调用。
  buildPreviousSeries: buildPreviousSeries,
  // 测试/诊断入口（生产路由只通过 overview/drilldown/exportCsv 访问）。
  _cacheStats: cacheStats,
  _queryStats: queryStats,
  _resetQueryStats: resetQueryStats,
  _resetAnalyticsCaches: resetAnalyticsCaches,
  // 排行分页的直接入口：只给本地驱动做「原始/汇总 首页・末页・越界页」与独立
  // SQL 的逐行比对（真实 PB DAO），生产路由只经由 collectRanking 调用。
  _rawRanking: rawRanking,
  _rollupRanking: rollupRanking,
  overview: overview,
  drilldown: drilldown,
  exportCsv: exportCsv,
};
