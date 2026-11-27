/// <reference path="../pb_data/types.d.ts" />

// 2026-11-27 最终审查修复：历史 page_views 的 post_id 回填（设计 §5.1）。
//
// 背景：post_id 是 20261126183000_create_analytics_rollups 新增的可空 relation。
// 该迁移之前写入的 `/posts/<slug>` 行没有 post_id，如果不回填，这些历史浏览会
// 永久停留在 post/unavailable，文章排行永远拿不回自己的历史。
//
// 为什么用「新增迁移」而不是 hook：PB 0.22 实测
//   * migration 上下文里 `__hooks` 未定义（无法 require pb_hooks/lib 的实现），
//     所以本文件自带一份与 pb_hooks/lib/analytics_post_identity.js 相同的规则
//     （两份实现必须同步修改：slug 解析、唯一解析、只更新空 post_id）；
//   * JS 全局只有 onAfterBootstrap / onBeforeBootstrap（没有 onBeforeServe），
//     而 onAfterBootstrap 在迁移执行**之前**触发（空库首启实测记录
//     `skipped=NO_PAGE_VIEWS`）。只有迁移能保证「post_id relation 已存在」之后
//     再执行回填，因此部署路径确定为新增迁移。
//
// 回填规则（逐条对应设计原文）：
//   * 只处理规范化 path 后形如 `/posts/<slug>` 的单段 slug 行：剥离 query/#、
//     去尾部斜杠；先按原样 slug、再按 decodeURIComponent 后的 slug 查 posts
//     （浏览器 location.pathname 对非 ASCII 会编码）。
//   * 当前 posts 的任意状态都算（published / draft / archived）：迁移只负责历史
//     归属，不重新判定可见性；排行可见性仍由查询层的 post 维度 status 规则决定。
//   * 已删除、不存在、或同一 slug 同时匹配多篇文章（歧义）→ 保持空值，绝不猜测；
//     它们仍会进入 post/unavailable。
//   * 已存在 post_id 的行一律不动（cascadeDelete=false 的语义：保留历史归属）。
//   * 幂等：只 SELECT/UPDATE post_id 为空的行；重复执行（例如回滚后重放）不会
//     累加，也不会改写已归属的行。
//
// 回填后对「受影响且已日结」的日期重算 post 维度：只重写该日的 dimension=post
// 行（page_views/visitor_days 按相同的 CASE/join 口径从原始事件重算），日汇总
// analytics_daily 的浏览/访客数不受 post_id 影响，因此不需要（也不应该）改动。
// 原始事件已被 retention 清理的日期无法重算，保持原样（不伪造）。
//
// 失败语义（2026-11-27 最终审查修复）：重算某日 post 维度是「先 DELETE 本日
// post 行、再逐条 INSERT」。任何失败都必须让迁移整体失败，绝不能吞错后提交 ——
// 否则该日 post 维度会在删除后缺失，而迁移却被记为已应用。PB 的迁移执行器把整批
// pending 迁移放在同一个事务里（tools/migrate/runner.go 的 Runner.Up 使用
// db.Transactional；0.22.21 与 0.22.48 一致），因此这里让错误向上抛即可回滚整条
// 迁移（含前面的 post_id 回填）。真实 PB 0.22.48 实测：迁移内 INSERT 后抛错 →
// 行回滚且 _migrations 不写入；重跑时迁移尚未记录，会从头幂等重做。
//
// 回滚（down）：数据迁移，down 明确为 no-op —— 不反向写回 post_id、不删除或重建
// 任何 dimension 行。把已归属的历史重新清空既无法恢复“当时未知”的原始语义，
// 也可能覆盖后续产生的正确归属。需要撤销时按 AGENTS.md 恢复 pb_data 备份。
//
// PB JSVM 兼容：不使用原生数组方法（map/filter/forEach 等），循环一律用 for。

migrate((db) => {
  const dao = new Dao(db);

  const POSTS_TABLE = 'posts';
  const VIEWS_TABLE = 'page_views';
  const DAILY_TABLE = 'analytics_daily';
  const DIMENSIONS_TABLE = 'analytics_daily_dimensions';
  const PATH_PREFIX = '/posts/';
  const UNAVAILABLE_POST_KEY = 'unavailable';
  const PATH_BATCH_SIZE = 200;
  const ROW_BATCH_SIZE = 500;
  const ALPHABET = 'abcdefghijklmnopqrstuvwxyz0123456789';

  function find(name) {
    try { return dao.findCollectionByNameOrId(name); } catch (_) { return null; }
  }

  function query(sql, params, model) {
    const rows = arrayOf(new DynamicModel(model));
    dao.db().newQuery(sql).bind(params).all(rows);
    return rows;
  }

  function sqlLiteral(value) {
    return "'" + String(value === null || value === undefined ? '' : value).replace(/'/g, "''") + "'";
  }

  function randomId() {
    let id = '';
    for (let i = 0; i < 15; i++) id += ALPHABET.charAt(Math.floor(Math.random() * ALPHABET.length));
    return id;
  }

  function stamp(ms) {
    return new Date(ms).toISOString().replace('T', ' ').slice(0, 19) + '.000Z';
  }

  // 与 pb_hooks/lib/stats_lib.js 的 normalizePath + extractPostSlug 同一口径。
  function slugFromPath(path) {
    let text = String(path === null || path === undefined ? '' : path);
    let cut = text.length;
    const queryAt = text.indexOf('?');
    if (queryAt !== -1 && queryAt < cut) cut = queryAt;
    const fragmentAt = text.indexOf('#');
    if (fragmentAt !== -1 && fragmentAt < cut) cut = fragmentAt;
    text = text.slice(0, cut);
    while (text.length > 1 && text.charAt(text.length - 1) === '/') text = text.slice(0, -1);
    if (text.indexOf(PATH_PREFIX) !== 0) return '';
    const slug = text.slice(PATH_PREFIX.length);
    if (!slug || slug.indexOf('/') !== -1) return '';
    return slug;
  }

  function slugCandidates(slug) {
    const candidates = [slug];
    let decoded = '';
    try {
      decoded = decodeURIComponent(slug);
    } catch (_) {
      decoded = '';
    }
    if (decoded && decoded !== slug) candidates.push(decoded);
    return candidates;
  }

  // 唯一解析：同一 slug 只能命中一篇文章；命中多篇或编码/解码候选指向不同文章
  // 一律视为歧义（保持空值），绝不猜测。
  function resolveUniquePost(slug) {
    const candidates = slugCandidates(slug);
    let resolvedId = '';
    for (let i = 0; i < candidates.length; i++) {
      let rows = [];
      try {
        rows = query(
          'SELECT id FROM ' + POSTS_TABLE + ' WHERE slug = {:slug} LIMIT 2',
          { slug: candidates[i] },
          { id: '' },
        );
      } catch (_) {
        return '';
      }
      if (!rows.length) continue;
      if (rows.length > 1) return '';
      const id = String(rows[0].id || '');
      if (!id) continue;
      if (resolvedId && resolvedId !== id) return '';
      resolvedId = id;
    }
    return resolvedId;
  }

  // created 统一按 UTC 解析（PB 形如 '2026-11-26 12:00:00.000Z'），再按固定
  // +08:00 偏移取 Asia/Shanghai 自然日：不依赖进程时区。
  function localDayOf(created) {
    let text = String(created === null || created === undefined ? '' : created).trim();
    if (!text) return '';
    text = text.replace(' ', 'T');
    if (!/[zZ]$/.test(text) && !/[+-][0-9]{2}:?[0-9]{2}$/.test(text)) text += 'Z';
    const ms = new Date(text).getTime();
    if (!isFinite(ms)) return '';
    const iso = new Date(ms + 8 * 3600000).toISOString();
    return iso.slice(0, 10);
  }

  function isValidDay(day) {
    return typeof day === 'string' && /^[0-9]{4}-[0-9]{2}-[0-9]{2}$/.test(day);
  }

  function addDay(days, seen, day) {
    if (!isValidDay(day) || seen[day]) return;
    seen[day] = true;
    days.push(day);
  }

  // 回填一个 path 下的历史行；按 id 批量 UPDATE，行级只碰 post_id。
  function backfillPath(path, postId, days, seen) {
    for (let batch = 0; batch < 10000; batch++) {
      const rows = query(
        'SELECT id, created FROM ' + VIEWS_TABLE
        + " WHERE path = {:path} AND event = 'pageview'"
        + " AND (post_id IS NULL OR post_id = '')"
        + ' LIMIT ' + ROW_BATCH_SIZE,
        { path: path },
        { id: '', created: '' },
      );
      if (!rows.length) return;

      const params = { postId: postId };
      const placeholders = [];
      for (let i = 0; i < rows.length; i++) {
        const name = 'id' + i;
        params[name] = String(rows[i].id);
        placeholders.push('{:' + name + '}');
        addDay(days, seen, localDayOf(rows[i].created));
      }
      dao.db().newQuery(
        'UPDATE ' + VIEWS_TABLE + ' SET post_id = {:postId}'
        + " WHERE (post_id IS NULL OR post_id = '') AND id IN (" + placeholders.join(',') + ')',
      ).bind(params).execute();
    }
  }

  // 重算某日的 post 维度（仅当该日已日结且原始事件仍在）。返回写入行数。
  function refinalizePostDimension(day) {
    const dailyRows = query(
      'SELECT finalized_at FROM ' + DAILY_TABLE + ' WHERE day = {:day}',
      { day: day },
      { finalized_at: '' },
    );
    if (!dailyRows.length) return 0;

    const parts = String(day).split('-');
    const startMs = Date.UTC(Number(parts[0]), Number(parts[1]) - 1, Number(parts[2])) - 8 * 3600000;
    const bounds = { from: stamp(startMs), to: stamp(startMs + 86400000) };

    const rawRows = query(
      "SELECT COUNT(*) AS total FROM " + VIEWS_TABLE
      + " WHERE event = 'pageview' AND created >= {:from} AND created < {:to}",
      bounds,
      { total: 0 },
    );
    if (!rawRows.length || Number(rawRows[0].total) === 0) return 0;

    // 与 analytics_rollup.collectPostBuckets 完全一致的 CASE/join 口径。
    const buckets = query(
      'SELECT CASE WHEN COALESCE(pv.post_id, ' + sqlLiteral('') + ') <> ' + sqlLiteral('')
      + ' AND p.status = ' + sqlLiteral('published') + ' THEN pv.post_id ELSE '
      + sqlLiteral(UNAVAILABLE_POST_KEY) + ' END AS value_key,'
      + ' COUNT(*) AS page_views, COUNT(DISTINCT pv.visitor_hash) AS visitor_days'
      + ' FROM ' + VIEWS_TABLE + ' pv LEFT JOIN ' + POSTS_TABLE + ' p ON p.id = pv.post_id'
      + " WHERE pv.event = 'pageview' AND pv.created >= {:from} AND pv.created < {:to}"
      + " AND (COALESCE(pv.post_id, '') <> '' OR substr(pv.path, 1, 7) = '/posts/')"
      + ' GROUP BY value_key ORDER BY COUNT(*) DESC, value_key ASC',
      bounds,
      { value_key: '', page_views: 0, visitor_days: 0 },
    );

    // DELETE 与 INSERT 必须同属迁移事务：任何 INSERT 失败都要抛给 PB 整体回滚
    // （见文件头「失败语义」），不能在这里吞错留下「已删除」的中间状态。
    dao.db().newQuery(
      'DELETE FROM ' + DIMENSIONS_TABLE + " WHERE day = {:day} AND dimension = 'post'",
    ).bind({ day: day }).execute();

    const finalizedAt = String(dailyRows[0].finalized_at || '') || new Date().toISOString();
    for (let i = 0; i < buckets.length; i++) {
      dao.db().newQuery(
        'INSERT INTO ' + DIMENSIONS_TABLE
        + ' (id, created, updated, day, dimension, value_key, page_views, visitor_days, finalized_at)'
        + " VALUES ({:id}, {:now}, {:now}, {:day}, 'post', {:key}, {:pv}, {:vd}, {:fin})",
      ).bind({
        id: randomId(),
        now: finalizedAt,
        day: day,
        key: String(buckets[i].value_key),
        pv: Number(buckets[i].page_views),
        vd: Number(buckets[i].visitor_days),
        fin: finalizedAt,
      }).execute();
    }
    return buckets.length;
  }

  const views = find(VIEWS_TABLE);
  const posts = find(POSTS_TABLE);

  // 旧迁移未执行（例如精简夹具）时安全跳过：本迁移只做数据回填，不建 schema。
  if (!views || !posts) return;
  let hasPostId = false;
  try {
    hasPostId = !!views.schema.getFieldByName('post_id');
  } catch (_) {
    hasPostId = false;
  }
  if (!hasPostId) return;

  const days = [];
  const seenDays = {};
  let cursor = '';

  for (let page = 0; page < 100000; page++) {
    const paths = query(
      'SELECT DISTINCT path FROM ' + VIEWS_TABLE
      + " WHERE event = 'pageview' AND (post_id IS NULL OR post_id = '')"
      + ' AND substr(path, 1, 7) = ' + sqlLiteral(PATH_PREFIX)
      + ' AND path > {:cursor} ORDER BY path ASC LIMIT ' + PATH_BATCH_SIZE,
      { cursor: cursor },
      { path: '' },
    );
    if (!paths.length) break;
    cursor = String(paths[paths.length - 1].path);

    for (let i = 0; i < paths.length; i++) {
      const path = String(paths[i].path === null || paths[i].path === undefined ? '' : paths[i].path);
      if (!path) continue;
      const slug = slugFromPath(path);
      if (!slug) continue;
      const postId = resolveUniquePost(slug);
      if (!postId) continue;
      backfillPath(path, postId, days, seenDays);
    }
  }

  // 受影响日期重算 post 维度：让历史排行立刻拿回归属，而不是等下一次日结
  // （日结只向前推进，不会重算历史日）。
  //
  // 失败必须向上抛出，由 PB 的迁移事务整体回滚（含前面的 post_id 回填）：
  // 吞掉错误会让迁移在 DELETE 之后缺失 post 维度却仍被记为已应用；抛出错则
  // 重跑时迁移尚未记录，会从头幂等重做。错误信息只带日期与数据库错误，
  // 不含 slug / post id 等业务数据。
  for (let d = 0; d < days.length; d++) {
    const day = days[d];
    try {
      refinalizePostDimension(day);
    } catch (error) {
      throw new Error(
        '[analytics-post-id-backfill] refinalize failed day=' + String(day)
        + ': ' + String((error && error.message) || error),
      );
    }
  }
}, (db) => {
  // 数据迁移，down 明确为 no-op（见文件头「回滚（down）」）：不反向写回 post_id，
  // 也不删除/重建 dimension 行。需要撤销时按 AGENTS.md 恢复 pb_data 备份。
});
