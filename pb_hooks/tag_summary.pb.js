/// <reference path="../pb_data/types.d.ts" />

/**
 * 标签索引页只读汇总接口（2026-11-28 计划第 17 项）。
 *
 * 背景：`/tags` 旧实现把 `post_tags` 前 500 条关系当全站数据，在 JS 里按标签累加，
 * 关系超过 500 条后「总数」和「最近三篇」都会被静默截断，且同发布时间没有稳定
 * 次序。标签多（>200）时页面还会串行取两次数。
 *
 * 本接口让数据库按当前页标签分组，一次返回：
 *   - 每个标签下 `status = "published"` 的文章总数；
 *   - 按 `published_at DESC, id DESC` 排序的前三篇（稳定次序，分页边界不抖动）。
 *
 * 约定（只读）：
 * - `GET /api/public/tag-summary?tagIds=id1,id2,...`，匿名可读，与标签/文章公开读取
 *   语义一致；不返回草稿/归档，不返回任何作者或用户字段；
 * - 单次最多 48 个标签 id，id 走白名单校验 + SQL 参数绑定，不拼接用户字符串；
 * - 零篇标签不出现在 `groups` 里，由前端逐标签补 0（零篇标签必须保留）；
 * - 本文件不注册任何写操作，也不写数据库。
 */

routerAdd('GET', '/api/public/tag-summary', function (c) {
  // 常量必须写在 handler 内：PB 0.22 的 routerAdd 回调按源码在请求级 runtime 重新
  // eval，看不到 hooks 文件顶层的 var（实测顶层常量会让路由 500/400）。
  var MAX_TAG_IDS = 48;
  var TOP_POSTS = 3;
  var TAG_ID_PATTERN = /^[A-Za-z0-9_-]{1,32}$/;

  var raw = String(c.queryParam('tagIds') || '');
  var parts = raw.split(',');
  var ids = [];
  var seen = {};
  for (var i = 0; i < parts.length; i += 1) {
    var id = String(parts[i] || '').trim();
    if (!id || !TAG_ID_PATTERN.test(id) || seen[id]) continue;
    seen[id] = true;
    ids.push(id);
  }

  if (ids.length === 0) {
    return c.json(200, { tagIds: [], groups: [] });
  }
  if (ids.length > MAX_TAG_IDS) {
    return c.json(400, { code: 400, message: 'Too many tag ids.', data: {} });
  }

  // 参数绑定：只把白名单 id 作为绑定值，不拼进 SQL 文本。
  var params = {};
  var placeholders = [];
  for (var j = 0; j < ids.length; j += 1) {
    var key = 'tag' + j;
    params[key] = ids[j];
    placeholders.push('{:' + key + '}');
  }

  var sql =
    'SELECT tag_id, post_id, title, slug, published_at, total, rn FROM (' +
    '  SELECT pt.tag_id AS tag_id, p.id AS post_id, p.title AS title, p.slug AS slug, ' +
    '         p.published_at AS published_at, ' +
    '         COUNT(*) OVER (PARTITION BY pt.tag_id) AS total, ' +
    '         ROW_NUMBER() OVER (PARTITION BY pt.tag_id ORDER BY p.published_at DESC, p.id DESC) AS rn ' +
    '  FROM post_tags AS pt ' +
    '  INNER JOIN posts AS p ON p.id = pt.post_id ' +
    "  WHERE pt.tag_id IN (" + placeholders.join(', ') + ") AND p.status = 'published'" +
    ') WHERE rn <= ' + TOP_POSTS +
    ' ORDER BY tag_id ASC, rn ASC';

  var rows = arrayOf(
    new DynamicModel({
      tag_id: '',
      post_id: '',
      title: '',
      slug: '',
      published_at: '',
      total: 0,
      rn: 0,
    }),
  );

  try {
    $app.dao().db().newQuery(sql).bind(params).all(rows);
  } catch (err) {
    // 只记录错误类型/消息，不输出标签 id 或文章内容。
    console.error('[tag-summary] query_failed', String((err && err.message) || err || ''));
    return c.json(500, { code: 500, message: 'Tag summary failed.', data: {} });
  }

  var groups = {};
  var order = [];
  for (var k = 0; k < rows.length; k += 1) {
    var row = rows[k];
    var tagId = String(row.tag_id || '');
    if (!tagId) continue;
    if (!groups[tagId]) {
      groups[tagId] = { tagId: tagId, total: Number(row.total || 0), posts: [] };
      order.push(tagId);
    }
    groups[tagId].posts.push({
      id: String(row.post_id || ''),
      title: String(row.title || ''),
      slug: String(row.slug || ''),
      published_at: String(row.published_at || ''),
    });
  }

  var out = [];
  for (var m = 0; m < order.length; m += 1) out.push(groups[order[m]]);

  c.response().header().set('Cache-Control', 'public, max-age=60');
  return c.json(200, { tagIds: ids, groups: out });
});
