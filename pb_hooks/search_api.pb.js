/// <reference path="../pb_local/pb/pb_data/types.d.ts" />

/**
 * 全文搜索 API
 * 使用 PocketBase 的 filter 语法实现标题和内容搜索
 *
 * 2026-11-16 渗透测试 #29 修复：搜索词里的 `%`、`_`、`\` 此前被 fexpr 的 `~`
 * 当作 SQL LIKE 通配符/转义符（`q=%%` 返回全量、`q=%搜索%` 可跨记录命中）。
 *
 * PB 0.22.48 实测结论（真实隔离实例 + tools/search/filter.go）：
 *   - `~` 生成 `LIKE <pattern> ESCAPE '\'`，模式里的 `\%` / `\_` / `\\` 才表示字面量。
 *   - `{:param}` 绑定值在 BuildExpr 里被 Go `strconv.Quote` 重新转义后**内联**进
 *     filter 字符串：传入 `a\%b` 会变成 filter 文本 `"a\\%b"`，fexpr 只还原
 *     `\"` 不还原 `\\`，PB 的 wrapLikeParams 因此把 `%` 判为未转义通配符
 *     （实测命中 0 条或退化为 LIKE 模式），**无法在参数层面可靠转义**。
 *   - 直接把带引号的 LIKE 模式写进 filter（两端自带 `%`）时，wrapLikeParams
 *     发现未转义 `%` 就原样使用该模式，不再二次包裹；此时 `\%`/`\_`/`\\`
 *     由 SQLite 的 ESCAPE 子句按字面量处理（实测 `a%b`/`a_b`/`%`/`%%` 全部正确）。
 *
 * 因此这里不再用 `{:term}`，而是构造 `"%" + escape(term) + "%"` 的引号字面量：
 * 对 `\ % _ "` 逐字符前置反斜杠，既阻止 LIKE 通配，也阻止提前闭合 filter 字符串。
 * 模式尾部恒为 `%`，fexpr 的引号扫描不会把结尾引号误判为已转义。
 * 中文/英文正常搜索语义不变（`搜索` 仍按子串命中）。
 *
 * 2026-11-28 R3 修复：相关性分级必须在 limit 截取**之前**完成。
 * 旧实现先按 `-published_at` 取 limit 条候选再在候选内打分，导致：
 *   - 标题精确命中的旧文章根本进不了候选集（12 篇更新的正文命中就能占满 limit=10）；
 *   - 标题精确与标题包含同分，排序只剩发布时间，精确反而排在包含之后；
 *   - 同发布时间同分时顺序随 DAO 返回顺序漂移；
 *   - `total` 统计的是被截断的候选数（limit=10 时 11，真实命中 15）。
 *
 * R3 契约（响应字段与 URL 不变：`{ query, results, total }`）：
 *   1. 分级（先分级、后截取）：
 *        标题精确命中 > 标题包含 > 摘要包含 > 正文包含
 *      同级稳定排序：`published_at DESC, id DESC`。
 *      实现为按级分批查询（DAO `findRecordsByFilter`，排序 `-published_at,-id`），
 *      按 id 去重后逐级拼接，最后才按 limit 截取；每一级最多取 limit 条即可保证
 *      前 limit 条正确（更高一级的条数已达到/超过 limit 时直接停止更低级查询）。
 *      选择分批查而不是全表 `CASE` 排序，是为了避免在无索引的 content LIKE 上
 *      叠加全表排序；若后续实测确有需要再评估 FTS5（不在本次范围）。
 *   2. 草稿过滤：所有文章查询固定 `status = "published"`，draft/archived 永不出现。
 *   3. 标签槽位（可测规则）：标签排在**全部匹配文章之后**，按 `-created,-id` 稳定排序，
 *      最多 5 条，并且只占用剩余 limit 名额（文章已占满 limit 时结果中没有标签）。
 *   4. `total` = 完整匹配数（匹配的发布态文章 + 匹配标签），不是截断后的候选数；
 *      limit 只影响 `results`，不影响 `total`。计数走 `$app.dao().db()` 参数化查询
 *      （`LIKE {:pattern} ESCAPE '\'`），模式同样来自 `escapeLikeLiteral`。
 *   5. 摘要分级只看 `excerpt` 字段；excerpt 为空时不会因“正文前 200 字”被算作摘要命中，
 *      命中正文就按正文分级（与查询过滤口径一致）。
 *   6. 标题精确 = 去首尾空白后大小写不敏感相等；DB 层用 `title = {:exactTitle}` 精确匹配，
 *      标题包含批次里若出现大小写不同的等值标题，会在 JS 层提升为精确级。
 *
 * 失败语义（2026-11-28 R3 审查修正）：DAO/计数异常一律由外层 catch 转成
 * 500 `{ error: 'SEARCH_FAILED' }`，**不允许**局部 catch 后继续返回 200：
 *   - 任一级文章查询或标签查询失败 -> 500（不返回空/半截 200 伪装成“无结果”）；
 *   - total 计数 SQL 失败 -> 500（不把 total 降级为 results.length 伪装成完整匹配）。
 *   前端据此显示“搜索服务暂时不可用”，而不是“没有找到”。
 */

routerAdd('GET', '/api/search', (c) => {
  try {
    // JSVM 的 routerAdd 回调按源码在请求级 runtime 重新 eval，文件作用域的
    // 常量/函数对回调不可见（项目已知陷阱），因此全部定义在回调内部。
    const MAX_QUERY_LENGTH = 100;
    const MIN_QUERY_LENGTH = 2;
    const MAX_TAG_RESULTS = 5;
    const query = c.queryParam('q') || '';
    const parsedLimit = parseInt(c.queryParam('limit') || '10', 10);
    const limit = Number.isFinite(parsedLimit) ? Math.max(1, Math.min(parsedLimit, 50)) : 10;

    const trimmedQuery = query.trim();
    if (!trimmedQuery || trimmedQuery.length < MIN_QUERY_LENGTH) {
      // 短查询（空 / 1 字符）直接空结果；仍返回 query 字段，与正常响应结构一致。
      return c.json(200, {
        results: [],
        total: 0,
        query: trimmedQuery.slice(0, MAX_QUERY_LENGTH),
      });
    }

    const searchTerm = trimmedQuery.slice(0, MAX_QUERY_LENGTH);
    const normalizedTerm = searchTerm.toLowerCase();

    function escapeLikeLiteral(value) {
      let out = '';
      for (let i = 0; i < value.length; i++) {
        const ch = value.charAt(i);
        if (ch === '\\' || ch === '%' || ch === '_' || ch === '"') out += '\\';
        out += ch;
      }
      return out;
    }
    // 两端自带 %：fexpr 视为完整 LIKE 模式，不再自动包裹/转义。
    const termLiteral = '"%' + escapeLikeLiteral(searchTerm) + '%"';
    // 原始计数 SQL 的参数化模式：与 termLiteral 同一转义函数，仅去掉外层引号。
    const likePattern = '%' + escapeLikeLiteral(searchTerm) + '%';

    const dao = $app.dao();
    const POST_SORT = '-published_at,-id';
    const TIER_SCORE = { exact: 20, title: 10, excerpt: 5, content: 1 };

    const tiers = { exact: [], title: [], excerpt: [], content: [] };
    // null 原型：普通 {} 会继承 Object.prototype，id 若为 `constructor`/`__proto__`
    // 等原型键会被 `seen[id]` 误判为“已收录”而静默丢记录。PB 正常 id 不会长这样，
    // 但去重逻辑本身不应依赖 id 的取值域。
    const seen = Object.create(null);
    let collected = 0;

    function makePostItem(post, tierKey) {
      const title = post.getString('title');
      const content = post.getString('content');
      const rawExcerpt = post.getString('excerpt') || content.slice(0, 200);
      return {
        type: 'post',
        id: post.getString('id'),
        title: title,
        url: '/posts/' + post.getString('slug'),
        excerpt: rawExcerpt.slice(0, 150) + (rawExcerpt.length > 150 ? '...' : ''),
        score: TIER_SCORE[tierKey],
        published_at: post.getString('published_at'),
      };
    }

    // 按级分批取候选：每级最多取 limit 条；已凑满 limit 条时停止更低级查询。
    // promoteExact 用于把标题包含批次里“去空白后大小写不敏感等值”的标题提升为精确级。
    function takeTier(filter, params, tierKey, promoteExact) {
      if (collected >= limit) return;
      const posts = dao.findRecordsByFilter('posts', filter, POST_SORT, limit, 0, params);
      for (let i = 0; i < posts.length; i++) {
        const post = posts[i];
        const id = post.getString('id');
        if (seen[id]) continue;
        seen[id] = true;
        let key = tierKey;
        if (promoteExact && post.getString('title').trim().toLowerCase() === normalizedTerm) {
          key = 'exact';
        }
        tiers[key].push(makePostItem(post, key));
        collected += 1;
      }
    }

    // 1) 标题精确（DB 层精确匹配，不受标题包含候选上限影响）。
    //    但 PB 0.22.48 把 `{:param}` 用 Go strconv.Quote 内联进 filter：查询词含字面
    //    反斜杠时（实测纯反斜杠 / 以反斜杠结尾）会生成 fexpr 无法解析的表达式并抛
    //    "invalid or empty filter expression"。旧实现靠吞错掩盖了这一点，导致 q=a\b
    //    的精确级从未真正执行。这里只在参数化安全的输入上走精确级；含反斜杠的
    //    词由第 2 步标题包含批次的 promoteExact 在 JS 层提升为精确级（结果一致，
    //    且不吞真实 DAO 故障）。
    const canBindExactTitle = searchTerm.indexOf('\\') === -1;
    if (canBindExactTitle) {
      takeTier('status="published" && title = {:exactTitle}', { exactTitle: searchTerm }, 'exact', false);
    }
    // 2) 标题包含
    takeTier('status="published" && title~' + termLiteral, {}, 'title', true);
    // 3) 摘要包含（只认 excerpt 字段）
    takeTier('status="published" && excerpt~' + termLiteral, {}, 'excerpt', false);
    // 4) 正文包含
    // 注意：不在此处 catch。任一级 DAO 失败都必须冒泡到外层返回 500，
    // 否则会退化成“空/半截 200”，前端把后端故障显示成“没有找到”。
    takeTier('status="published" && content~' + termLiteral, {}, 'content', false);

    // 同一级内再按 published_at DESC, id DESC 兜底排序（JSVM 字符串比较，不依赖 locale）。
    function compareItems(a, b) {
      const pa = a.published_at || '';
      const pb = b.published_at || '';
      if (pa !== pb) return pa < pb ? 1 : -1;
      if (a.id === b.id) return 0;
      return a.id < b.id ? 1 : -1;
    }
    tiers.exact.sort(compareItems);
    tiers.title.sort(compareItems);
    tiers.excerpt.sort(compareItems);
    tiers.content.sort(compareItems);

    const results = [];
    const tierOrder = ['exact', 'title', 'excerpt', 'content'];
    for (let t = 0; t < tierOrder.length; t++) {
      const list = tiers[tierOrder[t]];
      for (let i = 0; i < list.length; i++) {
        if (results.length >= limit) break;
        results.push(list[i]);
      }
    }

    // 标签槽位：排在全部匹配文章之后，最多 5 条，只占剩余 limit 名额。
    const remaining = limit - results.length;
    if (remaining > 0) {
      // 标签查询失败同样不得静默跳过：否则 200 会缺标签但 total 仍含标签数，
      // 前端无法区分“真的没有标签”和“标签查询坏了”。让外层返回 500。
      const tagsFilter = 'name~' + termLiteral + ' || description~' + termLiteral;
      const tags = dao.findRecordsByFilter(
        'tags',
        tagsFilter,
        '-created,-id',
        Math.min(MAX_TAG_RESULTS, remaining),
        0,
        {}
      );

      for (let i = 0; i < tags.length; i++) {
        const tag = tags[i];
        results.push({
          type: 'tag',
          id: tag.getString('id'),
          title: '标签: ' + tag.getString('name'),
          url: '/tags/' + tag.getString('slug'),
          excerpt: tag.getString('description') || '查看相关文章',
          score: 3,
        });
      }
    }

    // total 必须是完整匹配数，不能用被 limit 截断的候选数。
    // 参数化 LIKE + ESCAPE：模式来自同一 escapeLikeLiteral，不做任何 SQL 拼接。
    // 计数失败必须 500：`total` 是“完整匹配数”契约，降级为 results.length 等于
    // 把被 limit 截断的展示条数伪装成完整匹配数，前端会显示一个看似正常的错误计数。
    const countRows = arrayOf(new DynamicModel({ posts: 0, tags: 0 }));
    dao.db().newQuery(
      'SELECT'
      + " (SELECT COUNT(*) FROM posts p WHERE p.status = 'published'"
      + "   AND (p.title LIKE {:pattern} ESCAPE '\\'"
      + "     OR p.excerpt LIKE {:pattern} ESCAPE '\\'"
      + "     OR p.content LIKE {:pattern} ESCAPE '\\')) AS posts,"
      + " (SELECT COUNT(*) FROM tags t WHERE t.name LIKE {:pattern} ESCAPE '\\'"
      + "   OR t.description LIKE {:pattern} ESCAPE '\\') AS tags"
    ).bind({ pattern: likePattern }).all(countRows);
    const total = Number(countRows[0].posts || 0) + Number(countRows[0].tags || 0);

    return c.json(200, {
      results: results,
      total: total,
      query: searchTerm,
    });
  } catch (error) {
    console.error('搜索 API 错误:', error);
    return c.json(500, { error: 'SEARCH_FAILED' });
  }
});

/**
 * 搜索建议 API（自动补全）
 */
routerAdd('GET', '/api/search/suggest', (c) => {
  try {
    const MAX_QUERY_LENGTH = 100;
    const query = c.queryParam('q') || '';
    const parsedLimit = parseInt(c.queryParam('limit') || '5', 10);
    const limit = Number.isFinite(parsedLimit) ? Math.max(1, Math.min(parsedLimit, 10)) : 5;

    if (!query || query.trim().length < 1) {
      return c.json(200, { suggestions: [] });
    }

    const searchTerm = query.trim().slice(0, MAX_QUERY_LENGTH);

    function escapeLikeLiteral(value) {
      let out = '';
      for (let i = 0; i < value.length; i++) {
        const ch = value.charAt(i);
        if (ch === '\\' || ch === '%' || ch === '_' || ch === '"') out += '\\';
        out += ch;
      }
      return out;
    }
    const termLiteral = '"%' + escapeLikeLiteral(searchTerm) + '%"';

    const suggestions = [];

    // 从文章标题获取建议
    try {
      const postsFilter = 'status="published" && title~' + termLiteral;
      const posts = $app.dao().findRecordsByFilter(
        'posts',
        postsFilter,
        '-published_at',
        limit,
        0,
        {}
      );

      posts.forEach((post) => {
        suggestions.push({
          text: post.getString('title'),
          type: 'post',
          url: `/posts/${post.getString('slug')}`,
        });
      });
    } catch (e) {
      console.error('获取文章建议失败:', e);
    }

    // 从标签名称获取建议
    try {
      const tagsFilter = 'name~' + termLiteral;
      const tags = $app.dao().findRecordsByFilter(
        'tags',
        tagsFilter,
        '-created',
        3,
        0,
        {}
      );

      tags.forEach((tag) => {
        suggestions.push({
          text: tag.getString('name'),
          type: 'tag',
          url: `/tags/${tag.getString('slug')}`,
        });
      });
    } catch (e) {
      console.error('获取标签建议失败:', e);
    }

    return c.json(200, { suggestions: suggestions.slice(0, limit) });
  } catch (error) {
    console.error('搜索建议 API 错误:', error);
    return c.json(500, { error: 'SEARCH_SUGGESTION_FAILED' });
  }
});
