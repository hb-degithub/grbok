(function () {
'use strict';

// Task 2 真实 PocketBase 夹具：analytics schema、文章归属、可信地理采集与公开脱敏。
//
// 只在隔离运行根里使用（scripts/test-analytics-local.mjs 复制整个 pb_hooks/ 与
// pb_migrations/ 后放入本文件）。生产不会加载它：它通过 /api/test/* 路由种入
// 测试数据，并直接在 JSVM 内调用 stats_lib / stats_geo，避免用源码字符串冒充
// 真实行为。
//
// 三个端点：
//   POST /api/test/analytics-schema/setup    建 schema 断言 + 种子数据
//   GET  /api/test/analytics-schema/lookup   读回单条 page_view / posts.views
//   GET  /api/test/analytics-schema/inspect  运行全部契约断言，返回观察值
//
// 失败一律 400 + {code:'FIXTURE_SETUP_FAILED'|'FIXTURE_INSPECT_FAILED', stage, detail}，
// 让 Node 驱动能报出具体失败阶段而不是笼统 500。

routerAdd('POST', '/api/test/analytics-schema/setup', function (e) {
  var stage = 'bootstrap';
    function createPost(dao, posts, slug, status, title) {
      var record = new Record(posts);
      record.set('title', title || ('Analytics fixture ' + slug));
      record.set('slug', slug);
      record.set('content', '<p>analytics fixture</p>');
      record.set('excerpt', 'analytics fixture');
      record.set('status', status);
      record.set('views', 0);
      dao.saveRecord(record);
      return record;
    }

    function createView(dao, views, options) {
      var postIdField = null;
      var statusField = null;
      try { postIdField = views.schema.getFieldByName('post_id'); } catch (_) {}
      try { statusField = views.schema.getFieldByName('geo_status'); } catch (_) {}

      var record = new Record(views);
      record.set('path', options.path);
      record.set('referrer', options.referrer || '');
      record.set('ua_category', options.uaCategory || 'desktop');
      record.set('visitor_hash', options.visitorHash || 'a'.repeat(64));
      record.set('event', options.event || 'pageview');
      record.set('country', options.country || '');
      record.set('region_code', options.regionCode || '');
      record.set('city', options.city || '');
      if (options.postId && postIdField) record.set('post_id', options.postId);
      if (options.geoStatus && statusField) record.set('geo_status', options.geoStatus);
      dao.saveRecord(record);
      return record;
    }

  try {
    var schema = require(__hooks + '/lib/analytics_schema.js');
    var time = require(__hooks + '/lib/analytics_time.js');
    var dao = $app.dao();

    stage = 'schema';
    schema.expectSchema(dao);

    var views = dao.findCollectionByNameOrId('page_views');
    var posts = dao.findCollectionByNameOrId('posts');
    var daily = dao.findCollectionByNameOrId(schema.COLLECTIONS.daily);
    var dimensions = dao.findCollectionByNameOrId(schema.COLLECTIONS.dimensions);
    var meta = dao.findCollectionByNameOrId(schema.COLLECTIONS.meta);

    // 2026-11-26 复审：schema guard 必须区分 SQL NULL 与空字符串。PocketBase 里
    // createRule = '' 表示「公开可创建」，旧 guard 却把它当成已关闭（fail-open）。
    // 这里把 meta.createRule 临时设为 ''，guard 必须拒绝；随即恢复 NULL 并再次通过。
    //
    // 只接受「这条公开规则被 guard 拒绝」的具体错误：任意异常（SQL 查询失败、
    // 集合/字段缺失）都不能让负向断言假通过。同时直接查 _collections，证明确实
    // 落库成非 NULL 的公开规则，排除「根本没写进去」造成的假阳性。
    stage = 'schema-empty-rule-rejected';
    var emptyRuleRejected = false;
    var emptyRuleDetail = '';
    try {
      meta.createRule = '';
      dao.saveCollection(meta);
      var ruleRows = arrayOf(new DynamicModel({ createRuleNull: 0 }));
      dao.db().newQuery("SELECT (createRule IS NULL) AS createRuleNull FROM _collections WHERE name = 'analytics_meta'")
        .all(ruleRows);
      if (!ruleRows.length || Number(ruleRows[0].createRuleNull) !== 0) {
        throw new Error('empty-rule fixture could not persist a public createRule (expected SQL non-NULL)');
      }
      try {
        schema.expectSchema(dao);
        emptyRuleDetail = 'GUARD_ACCEPTED_PUBLIC_RULE';
      } catch (guardError) {
        emptyRuleDetail = String(guardError && guardError.message ? guardError.message : guardError);
        emptyRuleRejected = emptyRuleDetail.indexOf('analytics_meta') !== -1
          && emptyRuleDetail.indexOf('createRule') !== -1
          && emptyRuleDetail.indexOf('exposes') !== -1;
      }
    } finally {
      meta.createRule = null;
      dao.saveCollection(meta);
    }
    if (!emptyRuleRejected) {
      throw new Error('schema guard must reject a public createRule with the specific rule error, got: ' + emptyRuleDetail);
    }
    // 恢复后 guard 必须重新通过（证明负向测试没有污染运行根）。
    schema.expectSchema(dao);
    // 说明：PB 0.22 的 DAO 会从 _collections 重新读取规则，"内存 NULL / DB ''" 的
    // 半同步状态无法构造，因此 SQL NULL 检查只能以「真实公开规则失败」的方式覆盖：
    // 上面已证明落库是 SQL 非 NULL 且 guard 以具体错误拒绝；正常路径下
    // requireSqlNullRules 也在每次 expectSchema 中被执行（DB NULL 时必须通过）。
    // 不为此放宽 schema，也不导出内部函数。

    stage = 'clear';
    dao.db().newQuery('DELETE FROM page_views').execute();
    dao.db().newQuery('DELETE FROM ' + schema.COLLECTIONS.daily).execute();
    dao.db().newQuery('DELETE FROM ' + schema.COLLECTIONS.dimensions).execute();
    dao.db().newQuery('DELETE FROM ' + schema.COLLECTIONS.meta).execute();
    var existing = dao.findRecordsByFilter('posts', 'slug ~ "analytics-schema-"', '', 100, 0);
    for (var i = 0; i < existing.length; i++) dao.deleteRecord(existing[i]);

    stage = 'posts';
    var published = createPost(dao, posts, 'analytics-schema-published', 'published');
    var archived = createPost(dao, posts, 'analytics-schema-archived', 'archived');
    var draft = createPost(dao, posts, 'analytics-schema-draft', 'draft');
    var deleted = createPost(dao, posts, 'analytics-schema-deleted', 'published');
    var publishedId = String(published.id);
    var archivedId = String(archived.id);
    var draftId = String(draft.id);
    var deletedId = String(deleted.id);

    stage = 'views';
    // 旧行：没有 post_id / geo_status 的历史事件（回填前形态）。
    createView(dao, views, {
      path: '/posts/analytics-schema-published',
      country: 'CN',
      regionCode: 'beijing',
      visitorHash: 'd'.repeat(64),
    });
    // 新行：已解析文章归属 + 地理状态。
    createView(dao, views, {
      path: '/posts/analytics-schema-published-2',
      country: 'CN',
      regionCode: 'beijing',
      postId: publishedId,
      geoStatus: 'resolved',
      visitorHash: 'e'.repeat(64),
    });
    createView(dao, views, {
      path: '/posts/analytics-schema-archived',
      country: 'CN',
      regionCode: 'beijing',
      postId: archivedId,
      geoStatus: 'resolved',
      visitorHash: 'f'.repeat(64),
    });
    // 上一条是「历史 raw 行」：文章下线前已存在、带归属的既有事件，只能用 DAO
    // 直接种子（Task 3 从这类行回填/汇总到 post:unavailable）。新采集绝不产生
    // 这类行 —— draft/archived/unknown slug 的匿名事件一律不写 page_views。
    // 中国队列：同一访客 5 次浏览 → views 5、uniqueVisitors 1，
    // max(views, uniqueVisitors) = 5，公开接口必须披露该国。
    for (var cnIndex = 1; cnIndex <= 5; cnIndex++) {
      createView(dao, views, {
        path: '/seed/cn-' + cnIndex,
        country: 'CN',
        regionCode: 'beijing',
        visitorHash: 'c'.repeat(64),
      });
    }
    // 小样本队列：2 次浏览 → max = 2 < 5，公开接口不得披露任何数字。
    createView(dao, views, {
      path: '/seed/jp-1',
      country: 'JP',
      regionCode: 'tokyo',
      visitorHash: '1'.repeat(64),
    });
    createView(dao, views, {
      path: '/seed/jp-2',
      country: 'JP',
      regionCode: 'tokyo',
      visitorHash: '2'.repeat(64),
    });
    // 同档对照队列（设计 §8：公开列表顺序只由固定 country code 决定）：
    // US 精确浏览 40 次 > CN 的精确浏览数，但两者都 < 50，同属 low 档。
    // 若实现退化为 COUNT DESC，公开顺序会变成 US,CN；夹具断言 CN,US 即可捕获。
    for (var usIndex = 1; usIndex <= 40; usIndex++) {
      createView(dao, views, {
        path: '/seed/us-' + usIndex,
        country: 'US',
        regionCode: 'california',
        visitorHash: ('0'.repeat(64) + usIndex).slice(-64),
      });
    }

    stage = 'relation-delete';
    var doomed = createView(dao, views, {
      path: '/posts/analytics-schema-deleted',
      country: 'CN',
      regionCode: 'beijing',
      postId: deletedId,
      geoStatus: 'resolved',
      visitorHash: '9'.repeat(64),
    });
    var doomedId = String(doomed.id);
    dao.deleteRecord(dao.findRecordById('posts', deletedId));
    var preserved = null;
    try { preserved = dao.findRecordById('page_views', doomedId); } catch (_) { preserved = null; }
    var deletedPostGone = false;
    try {
      dao.findRecordById('posts', deletedId);
      deletedPostGone = false;
    } catch (_) {
      deletedPostGone = true;
    }
    // PB 0.22 的行为：cascadeDelete=false 时删除 relation 目标不会级联删除本行，
    // 但会把关系值清空（不是保留悬挂 id）。两种实现都满足「原始统计行必须保留」，
    // 因此这里只记录观察值，不把 post_id 是否残留写死。
    var preservedPostId = preserved ? String(preserved.get('post_id') || '') : '';
    // 逐字节读回，用于区分「PB 删除文章时清空了关系值」与「JSVM get() 包装差异」。
    var rawPostId = '';
    try {
      var rawRows = arrayOf(new DynamicModel({ post_id: '' }));
      dao.db().newQuery('SELECT post_id FROM page_views WHERE id = {:id}')
        .bind({ id: doomedId })
        .all(rawRows);
      rawPostId = rawRows.length ? String(rawRows[0].post_id || '') : '';
    } catch (_) {
      rawPostId = 'SQL_ERROR';
    }

    stage = 'zero-day';
    var today = time.localDay(new Date());
    var yesterday = time.shiftDay(today, -1);
    var zeroDay = new Record(daily);
    zeroDay.set('day', yesterday);
    zeroDay.set('page_views', 0);
    zeroDay.set('visitor_days', 0);
    zeroDay.set('geo_resolved_views', 0);
    zeroDay.set('geo_unavailable_views', 0);
    zeroDay.set('geo_unresolved_views', 0);
    zeroDay.set('finalized_at', new Date().toISOString());
    dao.saveRecord(zeroDay);
    var zeroDimension = new Record(dimensions);
    zeroDimension.set('day', yesterday);
    zeroDimension.set('dimension', 'post');
    zeroDimension.set('value_key', schema.UNAVAILABLE_POST_KEY);
    zeroDimension.set('page_views', 0);
    zeroDimension.set('visitor_days', 0);
    zeroDimension.set('finalized_at', new Date().toISOString());
    dao.saveRecord(zeroDimension);
    var metaRow = new Record(meta);
    metaRow.set('key', schema.META_SINGLETON_KEY);
    metaRow.set('timezone', schema.TIMEZONE);
    metaRow.set('source_min_day', time.shiftDay(today, -7));
    metaRow.set('last_finalized_day', yesterday);
    metaRow.set('updated_at', new Date().toISOString());
    dao.saveRecord(metaRow);

    stage = 'unique-day';
    var duplicateDay = false;
    try {
      var dup = new Record(daily);
      dup.set('day', yesterday);
      dup.set('page_views', 1);
      dao.saveRecord(dup);
    } catch (_) {
      duplicateDay = true;
    }
    stage = 'unique-dimension';
    var duplicateDimension = false;
    try {
      var dupDim = new Record(dimensions);
      dupDim.set('day', yesterday);
      dupDim.set('dimension', 'post');
      dupDim.set('value_key', schema.UNAVAILABLE_POST_KEY);
      dupDim.set('page_views', 1);
      dao.saveRecord(dupDim);
    } catch (_) {
      duplicateDimension = true;
    }
    stage = 'unique-meta';
    var duplicateMeta = false;
    try {
      var dupMeta = new Record(meta);
      dupMeta.set('key', schema.META_SINGLETON_KEY);
      dupMeta.set('timezone', 'UTC');
      dao.saveRecord(dupMeta);
    } catch (_) {
      duplicateMeta = true;
    }

    return e.json(200, {
      ok: true,
      today: today,
      yesterday: yesterday,
      publishedId: publishedId,
      archivedId: archivedId,
      draftId: draftId,
      deletedId: deletedId,
      publishedSlug: 'analytics-schema-published',
      archivedSlug: 'analytics-schema-archived',
      draftSlug: 'analytics-schema-draft',
      deletedSlug: 'analytics-schema-deleted',
      deletedViewId: doomedId,
      relationPreserved: !!preserved,
      relationPreservedPostId: preservedPostId,
      relationRawPostId: rawPostId,
      deletedPostGone: deletedPostGone,
      duplicateDayRejected: duplicateDay,
      duplicateDimensionRejected: duplicateDimension,
      duplicateMetaRejected: duplicateMeta,
      emptyRuleRejected: emptyRuleRejected,
    });
  } catch (error) {
    return e.json(400, {
      code: 'FIXTURE_SETUP_FAILED',
      stage: stage,
      detail: String(error),
    });
  }
});

routerAdd('GET', '/api/test/analytics-schema/lookup', function (e) {
  try {
    var dao = $app.dao();
    var path = String(e.queryParam('path') || '');
    var postId = String(e.queryParam('post') || '');
    function countRows(dao, value) {
      if (!value) return 0;
      var total = 0;
      try {
        var counted = arrayOf(new DynamicModel({ total: 0 }));
        dao.db().newQuery('SELECT COUNT(*) AS total FROM page_views WHERE path = {:path} AND event = "pageview"')
          .bind({ path: value })
          .all(counted);
        total = counted.length ? Number(counted[0].total) : 0;
      } catch (_) {
        total = -1;
      }
      return total;
    }
    // 取最新一条：同一路径可能同时存在历史种子行与本次上报行，
    // 断言必须看「最近写入的事件」而不是最早的行。
    var row = null;
    try {
      var rows = dao.findRecordsByFilter(
        'page_views',
        'path = {:path} && event = "pageview"',
        '-created',
        1,
        0,
        { path: path },
      );
      row = rows.length ? rows[0] : null;
    } catch (_) {
      row = null;
    }
    var postViews = null;
    var postStatus = null;
    if (postId) {
      try {
        var post = dao.findRecordById('posts', postId);
        postViews = Number(post.get('views') || 0);
        postStatus = String(post.get('status') || '');
      } catch (_) {
        postViews = null;
      }
    }
    return e.json(200, {
      ok: true,
      found: !!row,
      // rowCount 让驱动能区分「有历史种子行」与「本次匿名事件又写了一条」：
      // 采集安全契约要求 draft/archived/unknown 的 POST 之后行数完全不增加。
      rowCount: countRows(dao, path),
      row: row ? {
        path: String(row.get('path') || ''),
        event: String(row.get('event') || ''),
        country: String(row.get('country') || ''),
        regionCode: String(row.get('region_code') || ''),
        city: String(row.get('city') || ''),
        geoStatus: String(row.get('geo_status') || ''),
        postId: String(row.get('post_id') || ''),
        visitorHashLength: String(row.get('visitor_hash') || '').length,
      } : null,
      postViews: postViews,
      postStatus: postStatus,
    });
  } catch (error) {
    return e.json(400, { code: 'FIXTURE_LOOKUP_FAILED', detail: String(error) });
  }
});

routerAdd('GET', '/api/test/analytics-schema/inspect', function (e) {
  var stage = 'bootstrap';
    function fail(stage, message) {
      throw new Error('analytics_schema_fixture[' + stage + ']: ' + message);
    }

    function expectEqual(actual, expected, label) {
      if (actual !== expected) {
        fail('assert', label + ' expected=' + JSON.stringify(expected) + ' actual=' + JSON.stringify(actual));
      }
    }

    function expectTrue(value, label) {
      if (!value) fail('assert', label);
    }

    function fakeEvent(options) {
      var o = options || {};
      var headers = o.headers || {};
      var query = o.query || {};
      return {
        request: function () {
          return {
            remoteAddr: o.peer === undefined ? '203.0.113.9:52000' : o.peer,
            header: {
              get: function (name) {
                var value = headers[name];
                if (value === undefined) value = headers[String(name).toLowerCase()];
                return value === undefined ? '' : value;
              },
            },
            body: null,
          };
        },
        queryParam: function (name) {
          var value = query[name];
          return value === undefined ? '' : value;
        },
        json: function (status, payload) {
          return { status: status, payload: payload };
        },
      };
    }

  try {
    var schema = require(__hooks + '/lib/analytics_schema.js');
    var time = require(__hooks + '/lib/analytics_time.js');
    var stats = require(__hooks + '/lib/stats_lib.js');
    var statsGeo = require(__hooks + '/lib/stats_geo.js');
    var dao = $app.dao();

    stage = 'schema';
    schema.expectSchema(dao);

    stage = 'sqlite-indexes';
    var expectedIndexes = [];
    for (var pv = 0; pv < schema.INDEX_NAMES.pageViews.length; pv++) {
      expectedIndexes.push(schema.INDEX_NAMES.pageViews[pv]);
    }
    expectedIndexes.push(schema.INDEX_NAMES.daily[0]);
    expectedIndexes.push(schema.INDEX_NAMES.dimensions[0]);
    expectedIndexes.push(schema.INDEX_NAMES.meta[0]);
    var indexRows = arrayOf(new DynamicModel({ name: '', sql: '' }));
    // 自动索引（sqlite_autoindex_*）的 sql 列为 NULL：DynamicModel 不能扫 NULL，
    // 这里只要显式创建的索引，故排除 sql IS NULL。
    dao.db().newQuery("SELECT name, sql FROM sqlite_master WHERE type = 'index' AND sql IS NOT NULL").all(indexRows);
    var foundIndexes = {};
    var uniqueIndexes = {};
    for (var ir = 0; ir < indexRows.length; ir++) {
      foundIndexes[String(indexRows[ir].name)] = true;
      if (/CREATE\s+UNIQUE\s+INDEX/i.test(String(indexRows[ir].sql || ''))) {
        uniqueIndexes[String(indexRows[ir].name)] = true;
      }
    }
    for (var ex = 0; ex < expectedIndexes.length; ex++) {
      expectEqual(!!foundIndexes[expectedIndexes[ex]], true, 'missing sqlite index ' + expectedIndexes[ex]);
    }
    expectEqual(!!uniqueIndexes[schema.INDEX_NAMES.daily[0]], true, 'analytics_daily day index is not unique');
    expectEqual(!!uniqueIndexes[schema.INDEX_NAMES.dimensions[0]], true, 'dimensions key index is not unique');
    expectEqual(!!uniqueIndexes[schema.INDEX_NAMES.meta[0]], true, 'meta key index is not unique');

    stage = 'zero-day';
    var dailyRows = arrayOf(new DynamicModel({ day: '', page_views: 0 }));
    dao.db().newQuery('SELECT day, page_views FROM ' + schema.COLLECTIONS.daily)
      .all(dailyRows);
    expectEqual(dailyRows.length, 1, 'analytics_daily seeded row count');
    expectEqual(String(dailyRows[0].day), time.shiftDay(time.localDay(new Date()), -1), 'zero-day row day');
    expectEqual(Number(dailyRows[0].page_views), 0, 'zero-day row page_views');

    stage = 'relation-delete';
    var views = dao.findCollectionByNameOrId('page_views');
    var postIdField = views.schema.getFieldByName('post_id');
    var relationPreserved = false;
    var relationPostId = '';
    try {
      // 已删除文章路径上仍应有 page_views 行（夹具 setup 已删除文章）。
      var preserved = dao.findFirstRecordByFilter(
        'page_views',
        'path = {:path}',
        { path: '/posts/analytics-schema-deleted' },
      );
      relationPreserved = true;
      relationPostId = String(preserved.get('post_id') || '');
    } catch (_) {
      relationPreserved = false;
    }
    expectEqual(relationPreserved, true, 'deleting a post must not cascade delete page_views');
    expectTrue(postIdField && postIdField.options && postIdField.options.cascadeDelete === false,
      'page_views.post_id cascadeDelete must be false');
    // 不把 post_id 是否残留写死（PB 0.22 会清空 cascadeDelete=false 的关系值），
    // 但必须证明「保留的行没有指向任何现存文章」：否则下游汇总会把已删除文章的
    // 访问算到别的文章头上。恒真表达式不能替代这条断言。
    var rawPostId = '';
    try {
      var rawRows = arrayOf(new DynamicModel({ post_id: '' }));
      dao.db().newQuery('SELECT post_id FROM page_views WHERE path = {:path}')
        .bind({ path: '/posts/analytics-schema-deleted' })
        .all(rawRows);
      rawPostId = rawRows.length ? String(rawRows[0].post_id || '') : '';
    } catch (_) {
      rawPostId = 'SQL_ERROR';
    }
    expectTrue(rawPostId !== 'SQL_ERROR', 'preserved page view must be readable via raw SQL');
    expectEqual(rawPostId, relationPostId, 'raw SQL and DAO must report the same preserved post_id');
    var preservedTargetExists = false;
    if (relationPostId !== '') {
      try {
        dao.findRecordById('posts', relationPostId);
        preservedTargetExists = true;
      } catch (_) {
        preservedTargetExists = false;
      }
    }
    expectEqual(preservedTargetExists, false,
      'preserved page view post_id must be cleared or point at the deleted post, never an existing post');

    stage = 'path-normalization';
    expectEqual(stats.normalizePath('/posts/x?utm=1#frag'), '/posts/x', 'strip query/fragment');
    expectEqual(stats.normalizePath('/a?b#c'), '/a', 'strip earliest delimiter');
    expectEqual(stats.normalizePath('/'), '/', 'root path stays');
    expectEqual(stats.normalizePath('//x'), '', 'protocol-relative path stays rejected');
    expectEqual(stats.normalizePath('/a b'), '', 'space stays rejected');
    expectEqual(stats.normalizePath('/a%zz'), '', 'bad percent escape stays rejected');
    expectEqual(stats.normalizePath(''), '', 'empty path rejected');

    stage = 'geo-status-matrix';
    expectEqual(statsGeo._statusFor(true, 'US', true, '', false), 'resolved', 'trusted header resolves');
    expectEqual(statsGeo._statusFor(false, 'US', false, '', false), 'unavailable', 'untrusted header + unconfigured lookup');
    expectEqual(statsGeo._statusFor(false, 'US', true, '', false), 'unresolved', 'untrusted header + failed lookup');
    expectEqual(statsGeo._statusFor(false, '', true, 'CN', false), 'resolved', 'geolite2 resolves');
    expectEqual(statsGeo._statusFor(true, '', false, '', false), 'unavailable', 'no header + unconfigured lookup');
    // 2026-11-26 复审：admin-auth 报告 degraded（MMDB 缺失/不可读）是「未部署」，
    // 必须映射 unavailable，不能冒充「已配置但解析失败」的 unresolved。
    expectEqual(statsGeo._statusFor(false, '', true, '', true), 'unavailable', 'degraded MMDB is unavailable');
    expectEqual(statsGeo._statusFor(true, 'US', true, '', true), 'resolved', 'trusted header still resolves while degraded');
    expectEqual(statsGeo._historicalStatus(true), 'unavailable', 'historical row proven unconfigured');
    expectEqual(statsGeo._historicalStatus(false), 'unresolved', 'historical row without unconfigured proof');

    stage = 'geo-trusted-peer';
    var spoofHeaders = {
      'ali-ip-country': 'US',
      'ali-geo-country': 'US',
      'ali-geo-region': 'california',
      'ali-geo-city': 'Los Angeles',
    };
    statsGeo._clearGeoCache();
    var callsBeforeUntrusted = statsGeo._lookupCalls();
    var untrusted = statsGeo.resolve(fakeEvent({
      peer: '203.0.113.9:52000',
      headers: spoofHeaders,
    }), '127.0.0.1');
    expectEqual(untrusted.country, 'CN', 'untrusted peer forged country must be ignored (GeoLite2 CN)');
    expectEqual(untrusted.status, 'resolved', 'untrusted peer geo status comes from GeoLite2');
    expectEqual(untrusted.source, 'geolite2', 'untrusted peer geo source');
    expectEqual(statsGeo._lookupCalls(), callsBeforeUntrusted + 1,
      'untrusted peer must query GeoLite2 exactly once');

    // 2026-11-26 复审：可信 peer 的头部已经带 country+region+city 时，resolve 必须
    // 直接短路，不再发起内网 GeoLite2 查询（原实现无条件查询）。
    stage = 'geo-complete-header-no-lookup';
    var callsBeforeTrusted = statsGeo._lookupCalls();
    var trusted = statsGeo.resolve(fakeEvent({
      peer: '10.255.2.9:443',
      headers: spoofHeaders,
    }), '127.0.0.1');
    expectEqual(trusted.country, 'US', 'trusted peer (inside PB_TRUSTED_PROXY_IPS) may send ESA geo headers');
    expectEqual(trusted.region_code, 'california', 'trusted peer region header');
    expectEqual(trusted.city, 'Los Angeles', 'trusted peer city header');
    expectEqual(trusted.source, 'esa_header', 'trusted peer geo source');
    expectEqual(trusted.status, 'resolved', 'trusted peer geo status');
    expectEqual(statsGeo._lookupCalls(), callsBeforeTrusted,
      'complete trusted header must not call the GeoLite2 lookup');

    // 不完整头部（只有国家）才回退查询，且查询结果按国家一致性补全。
    stage = 'geo-incomplete-header-lookup';
    var callsBeforeIncomplete = statsGeo._lookupCalls();
    var incomplete = statsGeo.resolve(fakeEvent({
      peer: '10.255.2.9:443',
      headers: { 'ali-ip-country': 'US' },
    }), '203.0.113.7');
    expectEqual(statsGeo._lookupCalls(), callsBeforeIncomplete + 1,
      'incomplete trusted header must query the GeoLite2 lookup');
    expectEqual(incomplete.country, 'US', 'incomplete header keeps the header country');
    expectEqual(incomplete.source, 'esa_header', 'mismatched lookup country must not be merged');

    // 进程内缓存：同一当日 visitor hash 只查询一次，且不缓存原始 IP。
    stage = 'geo-lookup-cache';
    statsGeo._clearGeoCache();
    var cacheFixtureKey = 'analytics-fixture-visitor-' + String(Date.now());
    var callsBeforeCache = statsGeo._lookupCalls();
    var cachedFirst = statsGeo.resolve(fakeEvent({ peer: '203.0.113.9:52000' }), '198.51.100.7', cacheFixtureKey);
    expectEqual(statsGeo._lookupCalls(), callsBeforeCache + 1, 'first cached resolve must query once');
    expectEqual(cachedFirst.cached, false, 'first resolve is a cache miss');
    var cachedSecond = statsGeo.resolve(fakeEvent({ peer: '203.0.113.9:52000' }), '198.51.100.7', cacheFixtureKey);
    expectEqual(statsGeo._lookupCalls(), callsBeforeCache + 1, 'second resolve must hit the in-process cache');
    expectEqual(cachedSecond.cached, true, 'second resolve is a cache hit');
    expectEqual(cachedSecond.country, cachedFirst.country, 'cached country matches the live lookup');
    expectEqual(statsGeo._lookupGeo('198.51.100.7').geo.country, 'CN', 'cache value must be derived, never raw IP');
    // 缓存值里绝不出现原始 IP（只允许派生国家/地区/城市与状态）。
    var cacheBlob = JSON.stringify(globalThis.statsGeoCache || {});
    expectEqual(cacheBlob.indexOf('198.51.100.7') === -1, true, 'geo cache must not contain raw IPs');
    // 旧 2 参调用不读写缓存：仍会真实查询。
    var callsBeforeTwoArg = statsGeo._lookupCalls();
    statsGeo.resolve(fakeEvent({ peer: '203.0.113.9:52000' }), '198.51.100.7');
    expectEqual(statsGeo._lookupCalls(), callsBeforeTwoArg + 1, 'two-arg resolve must not use the cache');

    // 缓存计数必须是「存活条目」：过期条目被读取后要扣减，否则计数只增不减，
    // 会提前触发整体清空。手动放一个已过期条目，resolve 覆盖它之后计数必须
    // 仍是 1（读过期 -1、写新 +1）；旧实现不扣减会得到 2。
    globalThis.statsGeoCache['stats-geo:' + cacheFixtureKey] = {
      configured: true,
      degraded: false,
      geo: null,
      expiry: Date.now() - 1,
    };
    var cachedAfterExpiry = statsGeo.resolve(fakeEvent({ peer: '203.0.113.9:52000' }), '198.51.100.7', cacheFixtureKey);
    expectEqual(Number(globalThis.statsGeoCacheSize), 1, 'expired cache read must decrement the live-entry count');
    expectEqual(cachedAfterExpiry.cached, false, 'expired cache entry must not be reused');

    stage = 'geo-unresolved';
    var noHeader = statsGeo.resolve(fakeEvent({ peer: '203.0.113.9:52000' }), 'not-an-ip');
    expectEqual(noHeader.status, 'unresolved', 'configured channel with invalid ip is unresolved');
    expectEqual(noHeader.country, '', 'unresolved geo has no country');

    stage = 'public-geo';
    globalThis.statsQueryResultCache = {};
    var statsResult = stats.blogStats(fakeEvent({ query: { geo: '1' } }));
    expectEqual(statsResult.status, 200, 'blog-stats status');
    var payload = statsResult.payload;
    expectTrue(payload.geo && payload.geo.countries, 'blog-stats geo.countries missing');
    expectEqual(payload.geo.regions, undefined, 'public geo.regions must be removed entirely');
    expectEqual(JSON.stringify(payload).indexOf('"city"') === -1, true, 'public payload must not expose city');
    expectEqual(JSON.stringify(payload).indexOf('region_code') === -1, true, 'public payload must not expose region codes');

    // 2026-11-26 复审（设计 §8）：公开国家只有离散等级，没有国家级精确计数。
    // 断言 DTO 结构恰好是 { country, level }，且整个 geo.countries 序列化里不含任何数字
    // —— 防止通过「总量 - 其它国家」差分反推小样本精确值。
    var disclosed = {};
    for (var ci = 0; ci < payload.geo.countries.length; ci++) {
      var country = payload.geo.countries[ci];
      expectEqual(typeof country.views, 'undefined', 'public country must not expose views');
      expectEqual(typeof country.uniqueVisitors, 'undefined', 'public country must not expose uniqueVisitors');
      var keys = [];
      for (var key in country) keys.push(key);
      expectEqual(keys.length, 2, 'public country DTO must have exactly country + level');
      expectTrue(
        country.level === 'low' || country.level === 'medium' || country.level === 'high',
        'public country level must be low/medium/high, got ' + JSON.stringify(country.level),
      );
      disclosed[String(country.country)] = country;
    }
    var countryBlob = JSON.stringify(payload.geo.countries);
    expectEqual(/[0-9]/.test(countryBlob), false, 'public geo.countries must not contain any numeric value');
    expectTrue(!!disclosed.CN, 'public geo must disclose the seeded CN cohort');
    expectEqual(disclosed.JP, undefined, 'public geo must suppress the small JP cohort');
    // 夹具 + HTTP 流程后的 CN 队列远低于 50 次浏览：等级必须是固定阈值下的 low。
    expectEqual(disclosed.CN.level, 'low', 'CN cohort below 50 must be level low');
    // 排序隐私（设计 §8）：公开列表必须按固定 country code 升序，不能沿用
    // 精确 COUNT 顺序。夹具里 US 的精确浏览数（40）严格大于 CN，但两者同属
    // low 档；如果实现按数量排序会得到 US,CN，这里断言 CN,US 即可捕获回归。
    expectEqual(payload.geo.countries.length, 2, 'public geo must disclose exactly the CN and US cohorts');
    expectEqual(payload.geo.countries[0].country, 'CN', 'public geo must sort by country code ascending, not by exact count');
    expectEqual(payload.geo.countries[1].country, 'US', 'public geo must sort by country code ascending, not by exact count');
    expectEqual(disclosed.US.level, 'low', 'US cohort below 50 must be level low');
    var exactUs = arrayOf(new DynamicModel({ c: 0 }));
    dao.db().newQuery("SELECT COUNT(*) AS c FROM page_views WHERE country = 'US'").all(exactUs);
    var exactCn = arrayOf(new DynamicModel({ c: 0 }));
    dao.db().newQuery("SELECT COUNT(*) AS c FROM page_views WHERE country = 'CN'").all(exactCn);
    expectTrue(exactUs.length > 0 && exactCn.length > 0, 'geo cohort counts must be readable');
    expectTrue(Number(exactUs[0].c) > Number(exactCn[0].c),
      'fixture must keep US exact rows > CN so count-ordering would visibly differ');

    // 等级边界是固定阈值，不随当前最大值动态计算；逐档断言。
    expectEqual(stats.publicCountryLevel(4, 1), '', 'below the 5-sample floor has no level');
    expectEqual(stats.publicCountryLevel(5, 1), 'low', '5 views is low');
    expectEqual(stats.publicCountryLevel(49, 1), 'low', '49 views is low');
    expectEqual(stats.publicCountryLevel(50, 1), 'medium', '50 views is medium');
    expectEqual(stats.publicCountryLevel(499, 1), 'medium', '499 views is medium');
    expectEqual(stats.publicCountryLevel(500, 1), 'high', '500 views is high');
    expectEqual(stats.publicCountryLevel(3, 50), 'medium', 'level follows the larger of views and visitor days');

    // 清掉 60s 聚合缓存：随后的 HTTP /api/blog-stats 断言必须基于它自己的
    // 种子数据计算，而不是本夹具刚写入缓存的结果。
    globalThis.statsQueryResultCache = {};

    return e.json(200, {
      code: 'PASS',
      observed: {
        schemaOk: true,
        sqliteIndexes: expectedIndexes,
        zeroDay: { day: String(dailyRows[0].day), pageViews: Number(dailyRows[0].page_views) },
        relationPreserved: relationPreserved,
        relationPostId: relationPostId,
        normalized: {
          postWithQuery: stats.normalizePath('/posts/x?utm=1#frag'),
          pathWithQuery: stats.normalizePath('/a?b#c'),
          protocolRelative: stats.normalizePath('//x'),
        },
        geo: {
          untrustedCountry: untrusted.country,
          untrustedStatus: untrusted.status,
          untrustedSource: untrusted.source,
          trustedCountry: trusted.country,
          trustedStatus: trusted.status,
          trustedSource: trusted.source,
          noHeaderStatus: noHeader.status,
        },
        publicGeo: {
          hasRegions: payload.geo.regions !== undefined,
          countries: payload.geo.countries,
          containsCity: JSON.stringify(payload).indexOf('"city"') !== -1,
        },
      },
    });
  } catch (error) {
    return e.json(400, {
      code: 'FIXTURE_INSPECT_FAILED',
      stage: stage,
      detail: String(error),
    });
  }
});
})();
