'use strict';

// Task 2：匿名日汇总 schema 的单一事实来源。
//
// 背景：数据库结构由 pb_migrations/20261126183000_create_analytics_rollups.pb.js
// 建立（迁移遵循仓库约定保持自包含 DDL），本模块不建表，只固化「读取方」依赖的
// 契约：集合名、字段名、维度枚举、地理状态、索引名与 page_views 的扩展字段，
// 并提供 expectSchema(dao) 让真实 PocketBase 夹具在没有迁移时立刻失败。
//
// 设计约束（见 docs/superpowers/specs/2026-11-26-analytics-redesign-design.md）：
//   * 三个汇总集合的 list/view/create/update/delete 规则全部为 null：只有服务端
//     DAO / cron / hook 可读写，公开 API 不能直接枚举匿名汇总或单条记录；
//   * 汇总表绝不保存 visitor_hash、IP、完整 referrer、UA、秒级访问时间或城市；
//   * page_views.post_id 的 cascadeDelete 必须为 false：文章删除不能级联删掉
//     原始访问统计，历史归属保留为「已下架/已删除」桶；
//   * analytics_daily 的 day 唯一、(day, dimension, value_key) 唯一、meta 的
//     singleton key 唯一，均由 SQLite unique index 强制，而不是只靠应用层自觉。
//
// PB JSVM 兼容：CommonJS 导出；不使用原生数组方法，循环一律用 for。

var ADMIN_RULE = '@request.auth.role = "admin" || @request.auth.role = "super_admin"';
var TIMEZONE = 'Asia/Shanghai';

var COLLECTIONS = {
  daily: 'analytics_daily',
  dimensions: 'analytics_daily_dimensions',
  meta: 'analytics_meta',
};

// 汇总维度白名单，与 analytics_contract.DIMENSIONS 保持一致。
var DIMENSION_VALUES = ['post', 'path', 'referrer', 'country', 'region', 'device'];

var GEO_STATUS = {
  RESOLVED: 'resolved',
  UNAVAILABLE: 'unavailable',
  UNRESOLVED: 'unresolved',
};

var GEO_STATUS_VALUES = [GEO_STATUS.RESOLVED, GEO_STATUS.UNAVAILABLE, GEO_STATUS.UNRESOLVED];

// 已下架/已删除文章在汇总里的固定桶；不能把它们的 slug 泄进 path 列表。
var UNAVAILABLE_POST_KEY = 'unavailable';
// 非文章 path 维度每天只保留 top 100，其余并入 other（Task 3 实现）。
var OTHER_PATH_KEY = 'other';

var META_SINGLETON_KEY = 'analytics';

var DAILY_FIELDS = [
  'day',
  'page_views',
  'visitor_days',
  'geo_resolved_views',
  'geo_unavailable_views',
  'geo_unresolved_views',
  'finalized_at',
];

var DIMENSION_FIELDS = ['day', 'dimension', 'value_key', 'page_views', 'visitor_days', 'finalized_at'];

var META_FIELDS = ['key', 'timezone', 'source_min_day', 'last_finalized_day', 'updated_at'];

// 迁移给 page_views 增加的字段（旧行允许为空：历史数据按 Task 3 回填）。
var PAGE_VIEW_ADDITIONS = ['post_id', 'geo_status'];

var INDEX_NAMES = {
  pageViews: [
    'idx_page_views_event_created',
    'idx_page_views_post_event_created',
    'idx_page_views_visitor_path_created',
  ],
  daily: ['idx_analytics_daily_day'],
  dimensions: ['idx_analytics_daily_dimensions_key'],
  meta: ['idx_analytics_meta_key'],
};

var RULES = ['listRule', 'viewRule', 'createRule', 'updateRule', 'deleteRule'];

function findCollection(dao, name) {
  try {
    return dao.findCollectionByNameOrId(name);
  } catch (_) {
    return null;
  }
}

function fieldNamesOf(collection) {
  var names = [];
  var fields = collection && collection.schema ? collection.schema.fields() : [];
  for (var i = 0; i < fields.length; i++) names.push(String(fields[i].name));
  return names;
}

function getField(collection, name) {
  try {
    return collection.schema.getFieldByName(name);
  } catch (_) {
    return null;
  }
}

function indexStatementsOf(collection) {
  var list = collection && collection.indexes ? collection.indexes : [];
  var out = [];
  for (var i = 0; i < list.length; i++) out.push(String(list[i]));
  return out;
}

// 收集集合里声明过的索引名（从 CREATE [UNIQUE] INDEX <name> ... 里取）。
function indexNamesOf(collection) {
  var statements = indexStatementsOf(collection);
  var names = [];
  for (var i = 0; i < statements.length; i++) {
    var match = /INDEX\s+(?:IF\s+NOT\s+EXISTS\s+)?[`"[]?([A-Za-z0-9_]+)/i.exec(statements[i]);
    if (match) names.push(match[1]);
  }
  return names;
}

function hasIndexName(collection, name) {
  var names = indexNamesOf(collection);
  for (var i = 0; i < names.length; i++) {
    if (names[i] === name) return true;
  }
  return false;
}

function indexStatement(collection, name) {
  var statements = indexStatementsOf(collection);
  for (var i = 0; i < statements.length; i++) {
    var match = /INDEX\s+(?:IF\s+NOT\s+EXISTS\s+)?[`"[]?([A-Za-z0-9_]+)/i.exec(statements[i]);
    if (match && match[1] === name) return statements[i];
  }
  return '';
}

function isUniqueIndex(collection, name) {
  var sql = indexStatement(collection, name);
  return sql ? /CREATE\s+UNIQUE\s+INDEX/i.test(sql) : false;
}

function requireField(collection, name, label) {
  var field = getField(collection, name);
  if (!field) throw new Error('analytics schema missing field ' + label + '.' + name);
  return field;
}

function requireNames(collection, names, label) {
  var present = fieldNamesOf(collection);
  for (var i = 0; i < names.length; i++) {
    var found = false;
    for (var j = 0; j < present.length; j++) {
      if (present[j] === names[i]) { found = true; break; }
    }
    if (!found) throw new Error('analytics schema missing field ' + label + '.' + names[i]);
  }
}

// PB 0.22 JSVM 的 Collection 规则值不是普通原始字符串（goja 包装值），
// 直接 `===` 比较会误报；统一转成 JS 字符串/null 后再判定。
function ruleText(value) {
  if (value === null || value === undefined) return null;
  return String(value);
}

// 「关闭」只认 SQL NULL / Go nil。2026-11-26 复审：PocketBase 里空字符串表示
// 「公开可访问」，绝不能把 '' 当成关闭。旧实现把 '' 视为关闭会 fail-open：
// 任何把 createRule 误设为 '' 的回归都能通过 schema guard。
function isClosedRule(value) {
  return value === null || value === undefined;
}

// Go 层规则检查：只用于快速定位，不替代下面的 SQL NULL 检查。
function requireLockedRules(collection, label) {
  for (var i = 0; i < RULES.length; i++) {
    var rule = RULES[i];
    if (!isClosedRule(collection[rule])) {
      throw new Error('analytics collection ' + label + ' exposes ' + rule + ' to the API');
    }
  }
}

// 2026-11-26 复审：Go 包装值在 JSVM 里的 null 判定并不可靠（可能是 typed nil），
// 因此 expectSchema 还要直接查 SQLite 的 _collections，确认五个规则列真的是 SQL NULL，
// 而不是 ''（公开）或其它非空串。查询失败一律 fail-closed（抛错），不静默通过。
function requireSqlNullRules(dao, names) {
  var rows = arrayOf(new DynamicModel({
    name: '',
    listRuleNull: 0,
    viewRuleNull: 0,
    createRuleNull: 0,
    updateRuleNull: 0,
    deleteRuleNull: 0,
  }));
  try {
    dao.db().newQuery(
      'SELECT name,'
      + ' (listRule IS NULL) AS listRuleNull,'
      + ' (viewRule IS NULL) AS viewRuleNull,'
      + ' (createRule IS NULL) AS createRuleNull,'
      + ' (updateRule IS NULL) AS updateRuleNull,'
      + ' (deleteRule IS NULL) AS deleteRuleNull'
      + ' FROM _collections',
    ).all(rows);
  } catch (error) {
    throw new Error('analytics schema guard could not read _collections rules: ' + error);
  }
  var columns = ['listRuleNull', 'viewRuleNull', 'createRuleNull', 'updateRuleNull', 'deleteRuleNull'];
  for (var n = 0; n < names.length; n++) {
    var target = names[n];
    var found = null;
    for (var r = 0; r < rows.length; r++) {
      if (String(rows[r].name) === target) { found = rows[r]; break; }
    }
    if (!found) {
      throw new Error('analytics schema missing collection in _collections: ' + target);
    }
    for (var c = 0; c < columns.length; c++) {
      if (Number(found[columns[c]]) !== 1) {
        throw new Error(
          'analytics collection ' + target + ' rule ' + columns[c].replace(/Null$/, '')
          + ' is not SQL NULL (empty string means public)',
        );
      }
    }
  }
}

function requireUniqueIndex(collection, name) {
  if (!hasIndexName(collection, name)) {
    throw new Error('analytics schema missing index ' + name);
  }
  if (!isUniqueIndex(collection, name)) {
    throw new Error('analytics index ' + name + ' must be UNIQUE');
  }
}

function requirePageViewRelation(views) {
  var relation = requireField(views, 'post_id', 'page_views');
  var options = relation.options || {};
  if (options.cascadeDelete) {
    throw new Error('unsafe post relation: page_views.post_id must not cascade delete');
  }
  if (!options.collectionId) {
    throw new Error('analytics schema missing relation target for page_views.post_id');
  }
  if (Number(options.maxSelect) !== 1) {
    throw new Error('page_views.post_id must be a single relation');
  }
}

function requireGeoStatusField(views) {
  var field = requireField(views, 'geo_status', 'page_views');
  var values = (field.options && field.options.values) || [];
  for (var i = 0; i < GEO_STATUS_VALUES.length; i++) {
    var target = GEO_STATUS_VALUES[i];
    var found = false;
    for (var j = 0; j < values.length; j++) {
      if (String(values[j]) === target) { found = true; break; }
    }
    if (!found) throw new Error('page_views.geo_status must allow "' + target + '"');
  }
}

// 写入前的白名单判定：stats_lib 只允许落库 resolved / unavailable / unresolved。
// PB JSVM 里不依赖 Array.prototype 的方法（用显式循环），与项目已知陷阱一致。
function isGeoStatus(value) {
  var text = String(value === null || value === undefined ? '' : value);
  for (var i = 0; i < GEO_STATUS_VALUES.length; i++) {
    if (GEO_STATUS_VALUES[i] === text) return true;
  }
  return false;
}

// 真实 PocketBase 夹具入口：结构不符合 Task 2 约定时抛出带定位信息的错误，
// 绝不在缺失集合时返回成功。所有检查都读 DAO 元数据（schema/indexes/rules），
// 不依赖迁移文件名或源码字符串。
function expectSchema(dao) {
  var daily = findCollection(dao, COLLECTIONS.daily);
  var dimensions = findCollection(dao, COLLECTIONS.dimensions);
  var meta = findCollection(dao, COLLECTIONS.meta);
  if (!daily || !dimensions || !meta) {
    throw new Error('analytics schema missing: analytics collections were not created');
  }
  var views = findCollection(dao, 'page_views');
  if (!views) throw new Error('analytics schema missing: page_views collection');

  requireLockedRules(daily, COLLECTIONS.daily);
  requireLockedRules(dimensions, COLLECTIONS.dimensions);
  requireLockedRules(meta, COLLECTIONS.meta);
  // 2026-11-26 复审：Go 包装值的 null 判定不可靠，必须再查 SQLite 真实 NULL。
  // 空字符串在 PocketBase 里代表公开访问，不能当成"已关闭"。
  requireSqlNullRules(dao, [COLLECTIONS.daily, COLLECTIONS.dimensions, COLLECTIONS.meta]);

  requireNames(daily, DAILY_FIELDS, COLLECTIONS.daily);
  requireNames(dimensions, DIMENSION_FIELDS, COLLECTIONS.dimensions);
  requireNames(meta, META_FIELDS, COLLECTIONS.meta);

  requireUniqueIndex(daily, INDEX_NAMES.daily[0]);
  requireUniqueIndex(dimensions, INDEX_NAMES.dimensions[0]);
  requireUniqueIndex(meta, INDEX_NAMES.meta[0]);

  // 维度成员逐一验证：数量相等还不够，必须每个白名单维度都在且不允许额外值，
  // 防止「用 post 替换 device」这类同长度回归。
  var dimensionField = getField(dimensions, 'dimension');
  var dimensionValues = (dimensionField.options && dimensionField.options.values) || [];
  if (dimensionValues.length !== DIMENSION_VALUES.length) {
    throw new Error('analytics_daily_dimensions.dimension must allow exactly the six dimensions');
  }
  for (var d = 0; d < DIMENSION_VALUES.length; d++) {
    var wanted = DIMENSION_VALUES[d];
    var present = false;
    for (var dv = 0; dv < dimensionValues.length; dv++) {
      if (String(dimensionValues[dv]) === wanted) { present = true; break; }
    }
    if (!present) {
      throw new Error('analytics_daily_dimensions.dimension does not allow "' + wanted + '"');
    }
  }

  requirePageViewRelation(views);
  requireGeoStatusField(views);

  for (var i = 0; i < INDEX_NAMES.pageViews.length; i++) {
    var name = INDEX_NAMES.pageViews[i];
    if (!hasIndexName(views, name)) {
      throw new Error('analytics schema missing page_views index ' + name);
    }
    if (isUniqueIndex(views, name)) {
      throw new Error('page_views index ' + name + ' must not be unique');
    }
  }

  // PB 0.22 的 JSVM 把这些规则暴露为 Go 包装值：`===` 对字符串不可靠，
  // 统一先转成 JS 字符串再比较（null/undefined 单独判定）。
  if (ruleText(views.listRule) !== ADMIN_RULE || ruleText(views.viewRule) !== ADMIN_RULE) {
    throw new Error(
      'page_views public read rule changed: listRule=' + JSON.stringify(views.listRule)
      + ' viewRule=' + JSON.stringify(views.viewRule)
    );
  }
  if (!isClosedRule(views.createRule) || !isClosedRule(views.updateRule) || !isClosedRule(views.deleteRule)) {
    throw new Error('page_views write rules must stay closed');
  }

  return true;
}

module.exports = {
  ADMIN_RULE: ADMIN_RULE,
  TIMEZONE: TIMEZONE,
  COLLECTIONS: COLLECTIONS,
  DIMENSION_VALUES: DIMENSION_VALUES,
  GEO_STATUS: GEO_STATUS,
  GEO_STATUS_VALUES: GEO_STATUS_VALUES,
  UNAVAILABLE_POST_KEY: UNAVAILABLE_POST_KEY,
  OTHER_PATH_KEY: OTHER_PATH_KEY,
  META_SINGLETON_KEY: META_SINGLETON_KEY,
  DAILY_FIELDS: DAILY_FIELDS,
  DIMENSION_FIELDS: DIMENSION_FIELDS,
  META_FIELDS: META_FIELDS,
  PAGE_VIEW_ADDITIONS: PAGE_VIEW_ADDITIONS,
  INDEX_NAMES: INDEX_NAMES,
  expectSchema: expectSchema,
  isGeoStatus: isGeoStatus,
  // 供夹具/诊断读取 schema 元数据，避免重复实现解析。
  _findCollection: findCollection,
  _fieldNamesOf: fieldNamesOf,
  _getField: getField,
  _indexNamesOf: indexNamesOf,
  _hasIndexName: hasIndexName,
};
