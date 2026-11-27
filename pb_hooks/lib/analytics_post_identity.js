'use strict';

// 历史 page_views 的 post_id 回填（设计 §5.1）。
//
// 背景：post_id 是 2026-11-26 Task 2 新增的可空 relation。早于该迁移写入的
// `/posts/<slug>` 行没有 post_id，如果不回填，这些历史浏览会永久停留在
// post/unavailable 桶里，文章排行永远拿不回自己的历史。
//
// 回填规则（逐条对应设计原文）：
//   * 只处理「规范化 path + 当前 posts 的 slug 唯一解析」得到的文章：path 必须
//     以 `/posts/` 开头且 slug 是单个路径段；容忍查询参数/片段/尾部斜杠；
//     先按原样 slug、再按 decodeURIComponent 后的 slug 查 posts
//     （浏览器 location.pathname 会把非 ASCII 编码）。
//   * 当前 posts 的任意状态都算（published / draft / archived）：迁移只管
//     历史归属，不在这里重新判定可见性；可见性/排行仍由查询层的 status 规则决定。
//   * 已删除、不存在、或同一 slug 同时匹配多篇文章（歧义）→ 保持空值，
//     绝不猜测、绝不伪造。空 post_id + `/posts/` 前缀仍会进 post/unavailable。
//   * 已存在 post_id 的行一律不动（cascadeDelete=false 的语义：历史归属保留）。
//
// 幂等与执行时机：
//   * 只 SELECT/UPDATE `post_id` 为空的行；第二次执行 scannedPaths=0，
//     updatedRows=0，绝不累加、不改写已归属的行。
//   * 生产部署路径是新增迁移
//     pb_migrations/20261127120000_backfill_page_views_post_id.pb.js（迁移在
//     post_id relation 建立之后执行；PB 0.22 的 migration 上下文没有 `__hooks`，
//     迁移内自带一份同规则实现，修改本文件时必须同步那份）。本模块是可复用的
//     同规则实现：真实 PB 夹具通过显式调用锁定行为，运维也可以显式重跑。
//     绝不在请求路径里隐式回填。
//   * 单次处理是按 path 游标分批 + 每批 LIMIT 500 行更新，内存占用有界。
//
// PB JSVM 兼容：CommonJS 导出；不使用原生数组方法（map/filter/forEach 等），
// 循环一律用 for。诊断只输出计数，绝不输出 slug / path / post id。

var POSTS_COLLECTION = 'posts';
var VIEWS_COLLECTION = 'page_views';
var PATH_PREFIX = '/posts/';
var PATH_BATCH_SIZE = 200;
var ROW_BATCH_SIZE = 500;

function collectOne(dao, sql, params, model) {
  var rows = arrayOf(new DynamicModel(model));
  dao.db().newQuery(sql).bind(params).all(rows);
  return rows;
}

// 与 pb_hooks/lib/stats_lib.js 的 normalizePath + extractPostSlug 同一口径：
// 先剥离 query/fragment，再去尾部斜杠，只接受单个路径段的 slug。
// stats_lib 依赖 PocketBase 全局，本模块不能 require 它，因此按常量同步实现；
// 两份实现的差异由回填夹具（真实 PB）与查询层 path 分区共同约束。
function slugFromPath(path) {
  var text = String(path === null || path === undefined ? '' : path);
  var cut = text.length;
  var query = text.indexOf('?');
  if (query !== -1 && query < cut) cut = query;
  var fragment = text.indexOf('#');
  if (fragment !== -1 && fragment < cut) cut = fragment;
  text = text.slice(0, cut);
  while (text.length > 1 && text.charAt(text.length - 1) === '/') text = text.slice(0, -1);
  if (text.indexOf(PATH_PREFIX) !== 0) return '';
  var slug = text.slice(PATH_PREFIX.length);
  if (!slug || slug.indexOf('/') !== -1) return '';
  return slug;
}

function slugCandidates(slug) {
  var candidates = [slug];
  var decoded = '';
  try {
    decoded = decodeURIComponent(slug);
  } catch (_) {
    decoded = '';
  }
  if (decoded && decoded !== slug) candidates.push(decoded);
  return candidates;
}

// 唯一解析：同一 slug 只允许命中一篇文章。命中 0 篇 → missing；
// 命中多篇、或编码/解码两个候选指向不同文章 → ambiguous。
// 返回 { status: 'resolved'|'missing'|'ambiguous', postId: '' }
function resolveUniquePost(dao, slug) {
  var candidates = slugCandidates(slug);
  var resolvedId = '';
  for (var i = 0; i < candidates.length; i++) {
    var records = null;
    try {
      records = dao.findRecordsByFilter(
        POSTS_COLLECTION,
        'slug = {:slug}',
        'id',
        2,
        0,
        { slug: candidates[i] },
      );
    } catch (_) {
      // 读取失败按「无法解析」处理：宁可不回填，也绝不写入猜测的归属。
      return { status: 'missing', postId: '' };
    }
    if (!records || records.length === 0) continue;
    if (records.length > 1) return { status: 'ambiguous', postId: '' };
    var id = String(records[0].id || '');
    if (!id) continue;
    if (resolvedId && resolvedId !== id) return { status: 'ambiguous', postId: '' };
    resolvedId = id;
  }
  if (!resolvedId) return { status: 'missing', postId: '' };
  return { status: 'resolved', postId: resolvedId };
}

function addDay(days, seen, day) {
  if (!day || seen[day]) return;
  seen[day] = true;
  days.push(day);
}

function isUsableDay(day) {
  return typeof day === 'string' && /^[0-9]{4}-[0-9]{2}-[0-9]{2}$/.test(day);
}

// created 统一按 UTC 解析（PB 形如 '2026-11-26 12:00:00.000Z'），再按固定 +08:00
// 偏移取 Asia/Shanghai 自然日：绝不依赖进程时区。
function localDayOf(created) {
  var text = String(created === null || created === undefined ? '' : created).trim();
  if (!text) return '';
  text = text.replace(' ', 'T');
  if (!/[zZ]$/.test(text) && !/[+-][0-9]{2}:?[0-9]{2}$/.test(text)) text += 'Z';
  var ms = new Date(text).getTime();
  if (!isFinite(ms)) return '';
  var shifted = new Date(ms + 8 * 3600000);
  var iso = shifted.toISOString();
  return iso.slice(0, 10);
}

// 回填一个 path 下的历史行。返回受影响行数与日期集合；绝不抛错中断其它 path。
function backfillPath(dao, path, postId, result, days, seenDays) {
  for (var batch = 0; batch < 10000; batch++) {
    var rows = collectOne(
      dao,
      'SELECT id, created FROM ' + VIEWS_COLLECTION
      + " WHERE path = {:path} AND event = 'pageview'"
      + " AND (post_id IS NULL OR post_id = '')"
      + ' LIMIT ' + ROW_BATCH_SIZE,
      { path: path },
      { id: '', created: '' },
    );
    if (!rows.length) return;

    var params = { postId: postId };
    var placeholders = [];
    for (var i = 0; i < rows.length; i++) {
      var name = 'id' + i;
      params[name] = String(rows[i].id);
      placeholders.push('{:' + name + '}');
      addDay(days, seenDays, localDayOf(rows[i].created));
    }
    dao.db().newQuery(
      'UPDATE ' + VIEWS_COLLECTION + ' SET post_id = {:postId}'
      + " WHERE (post_id IS NULL OR post_id = '') AND id IN ("
      + placeholders.join(',') + ')',
    ).bind(params).execute();
    result.updatedRows += rows.length;
  }
}

// 部署期一次性回填入口（幂等）。返回的 days 只包含「真正被更新过」的日期，
// 真实 PB 夹具据此对受影响日调用 rollup.finalizeDay 重算日结；生产迁移
// 20261127120000_backfill_page_views_post_id.pb.js 内自带同规则实现，并在
// 迁移内直接重算受影响日的 post 维度（迁移无法 require 本模块）。
function backfillPostIds(dao) {
  var result = {
    ok: true,
    skipped: '',
    scannedPaths: 0,
    resolvedPaths: 0,
    missingPaths: 0,
    ambiguousPaths: 0,
    updatedRows: 0,
    days: [],
  };

  var collection = null;
  try {
    collection = dao.findCollectionByNameOrId(VIEWS_COLLECTION);
  } catch (_) {
    collection = null;
  }
  if (!collection) {
    result.skipped = 'NO_PAGE_VIEWS';
    return result;
  }
  var hasPostId = false;
  try {
    hasPostId = !!collection.schema.getFieldByName('post_id');
  } catch (_) {
    hasPostId = false;
  }
  if (!hasPostId) {
    // 关系字段由 20261126183000_create_analytics_rollups 建立；本 hook 只在其之后
    // 执行。精简夹具环境可能没有该字段，此时安全跳过而不是报错阻塞启动。
    result.skipped = 'NO_POST_ID_FIELD';
    return result;
  }

  var seenDays = {};
  var cursor = '';
  for (var page = 0; page < 100000; page++) {
    var paths = collectOne(
      dao,
      'SELECT DISTINCT path FROM ' + VIEWS_COLLECTION
      + " WHERE event = 'pageview' AND (post_id IS NULL OR post_id = '')"
      + ' AND substr(path, 1, 7) = ' + sqlLiteral(PATH_PREFIX)
      + ' AND path > {:cursor} ORDER BY path ASC LIMIT ' + PATH_BATCH_SIZE,
      { cursor: cursor },
      { path: '' },
    );
    if (!paths.length) break;
    cursor = String(paths[paths.length - 1].path);
    for (var i = 0; i < paths.length; i++) {
      var path = String(paths[i].path === null || paths[i].path === undefined ? '' : paths[i].path);
      if (!path) continue;
      result.scannedPaths++;
      var slug = slugFromPath(path);
      if (!slug) {
        result.missingPaths++;
        continue;
      }
      var resolved = resolveUniquePost(dao, slug);
      if (resolved.status === 'ambiguous') {
        result.ambiguousPaths++;
        continue;
      }
      if (resolved.status !== 'resolved' || !resolved.postId) {
        result.missingPaths++;
        continue;
      }
      result.resolvedPaths++;
      backfillPath(dao, path, resolved.postId, result, result.days, seenDays);
    }
  }
  return result;
}

function sqlLiteral(value) {
  return "'" + String(value === null || value === undefined ? '' : value).replace(/'/g, "''") + "'";
}

module.exports = {
  slugFromPath: slugFromPath,
  slugCandidates: slugCandidates,
  localDayOf: localDayOf,
  isUsableDay: isUsableDay,
  backfillPostIds: backfillPostIds,
  PATH_PREFIX: PATH_PREFIX,
};
