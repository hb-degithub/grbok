(function () {
'use strict';

// Task 3 真实 PocketBase 夹具：匿名日汇总（analytics_daily /
// analytics_daily_dimensions / analytics_meta）的日结、水位、回填与保留清理。
//
// 只在隔离运行根里使用（scripts/test-analytics-local.mjs 复制整个 pb_hooks/ 与
// pb_migrations/ 后放入本文件）。生产不会加载它：它通过 /api/test/* 路由操作
// 隔离实例的 DAO，并直接调用 pb_hooks/lib/analytics_rollup.js，避免用源码字符串
// 冒充真实行为。
//
// 端点（全部只用 query string，不解析 JSON body）：
//   POST /api/test/analytics-rollup/setup                     清库 + 种子 + 返回期望值
//   GET  /api/test/analytics-rollup/snapshot?day=YYYY-MM-DD   某日汇总 + 维度 + meta
//   GET  /api/test/analytics-rollup/daily                     全部日汇总（幂等对比）
//   GET  /api/test/analytics-rollup/raw?prefix=hd1            按 visitor_hash 前缀数原始行
//   POST /api/test/analytics-rollup/finalize?day=...          rollup.finalizeDay
//   POST /api/test/analytics-rollup/backfill                  rollup.backfill
//   POST /api/test/analytics-rollup/retention?nowMs=...       rollup.retentionCleanup
//   POST /api/test/analytics-rollup/meta?last=...&source=...  直接改水位（跨水位场景）
//   POST /api/test/analytics-rollup/delete-daily?day=...     删掉某日的每日/维度行（保护守卫场景）
//   POST /api/test/analytics-rollup/fail?day=...&enabled=1    临时触发器模拟日结失败
//   POST /api/test/analytics-rollup/cron?nowMs=&forceLocked=1 stats_lib.runAnalyticsDailyFinalize（生产 cron 同一导出）
//   POST /api/test/analytics-rollup/legacy-retention?nowMs=   旧 stats_lib.retentionCleanup 入口（委托守卫）
//   POST /api/test/analytics-rollup/reseed-oldest?day=YYYY-MM-DD 补两行「指定自然日」的原始事件
//       day 必须由驱动显式传 setup 返回的 seed.d91：绝不能在路由里用 Date.now()
//       重算 today-91，否则跨上海零点时锚点会漂到另一天，与 driver 的
//       seed.today / nowMs 固定锚点不一致（2026-11-27 修正）。
//
// 失败一律 400 + {code, stage, detail, rollupCode}，让 Node 驱动既能报出具体阶段，
// 又能只凭 rollup 模块自己抛出的安全错误码（rollupCode）做断言。
// PB JSVM 兼容：不使用原生数组方法，循环一律用 for。
//
// 2026-11-27 修正：routerAdd 回调会按源码字符串在请求级 runtime 重新 eval，
// 访问不到本 IIFE 的闭包变量（与 pb_hooks/stats_track.pb.js 注释里的陷阱一致）。
// 因此 TRIGGER_NAME / DAY_PATTERN / PREFIX_PATTERN 必须在使用它们的 handler
// 内部各定义一次；原实现放在 IIFE 顶部，真实 PB 上会报 ReferenceError。

function fail(stage, message) {
  throw new Error('analytics_rollup_fixture[' + stage + ']: ' + message);
}

routerAdd('POST', '/api/test/analytics-rollup/setup', function (e) {
  var stage = 'bootstrap';
  var TRIGGER_NAME = 'analytics_rollup_fail_daily';

  try {
    var rollup = require(__hooks + '/lib/analytics_rollup.js');
    var time = require(__hooks + '/lib/analytics_time.js');
    var dao = $app.dao();
    var views = dao.findCollectionByNameOrId('page_views');
    var posts = dao.findCollectionByNameOrId('posts');

    stage = 'clear';
    dao.db().newQuery('DELETE FROM page_views').execute();
    dao.db().newQuery('DELETE FROM analytics_daily').execute();
    dao.db().newQuery('DELETE FROM analytics_daily_dimensions').execute();
    dao.db().newQuery('DELETE FROM analytics_meta').execute();
    dao.db().newQuery('DROP TRIGGER IF EXISTS ' + TRIGGER_NAME).execute();
    var existingPosts = dao.findRecordsByFilter('posts', 'slug ~ "rollup-"', '', 100, 0);
    for (var i = 0; i < existingPosts.length; i++) dao.deleteRecord(existingPosts[i]);

    stage = 'days';
    var today = time.localDay(new Date(Date.now()));
    var yesterday = time.shiftDay(today, -1);
    var d2 = time.shiftDay(today, -2);
    var d3 = time.shiftDay(today, -3);
    var d4 = time.shiftDay(today, -4);
    var d90 = time.shiftDay(today, -90);
    var d91 = time.shiftDay(today, -91);
    var d92 = time.shiftDay(today, -92);

    // 夹具自己换算上海自然日的 UTC 起点（固定 +08:00，与进程时区无关）。
    function dayStartMs(day) {
      var parts = day.split('-');
      return Date.UTC(Number(parts[0]), Number(parts[1]) - 1, Number(parts[2])) - 8 * 3600000;
    }

    // PocketBase 的 created 形如 'YYYY-MM-DD HH:MM:SS.000Z'（UTC）。
    function stamp(ms) {
      return new Date(ms).toISOString().replace('T', ' ').slice(0, 19) + '.000Z';
    }

    stage = 'posts';
    function createPost(slug, status) {
      var record = new Record(posts);
      record.set('title', 'Rollup fixture ' + slug);
      record.set('slug', slug);
      record.set('content', '<p>rollup fixture</p>');
      record.set('excerpt', 'rollup fixture');
      record.set('status', status);
      record.set('views', 0);
      dao.saveRecord(record);
      return record;
    }

    var published = createPost('rollup-published', 'published');
    var archived = createPost('rollup-archived', 'archived');
    var deleted = createPost('rollup-deleted', 'published');
    var publishedId = String(published.id);
    var archivedId = String(archived.id);
    var deletedId = String(deleted.id);

    stage = 'seeds';
    function createView(options) {
      var record = new Record(views);
      record.set('path', options.path);
      record.set('referrer', options.referrer || '');
      record.set('ua_category', options.uaCategory || 'desktop');
      record.set('visitor_hash', options.visitorHash);
      record.set('event', 'pageview');
      record.set('country', options.country || '');
      record.set('region_code', options.regionCode || '');
      record.set('city', '');
      if (options.postId) record.set('post_id', options.postId);
      // 只在显式给出时写 geo_status：其余行保持「迁移前的历史行」形态（空串）。
      if (options.geoStatus) record.set('geo_status', options.geoStatus);
      dao.saveRecord(record);
      if (options.created) {
        dao.db().newQuery('UPDATE page_views SET created = {:created} WHERE id = {:id}')
          .bind({ created: options.created, id: record.id })
          .execute();
      }
      return record;
    }

    // D-91：2 次浏览、无任何地理证据（迁移前历史行）。整天既没有显式
    // geo_status=unavailable，也没有 country，因此只能是 unresolved：
    // 没有证据就绝不能把它推定成「GeoIP 未配置」。
    var d91Start = dayStartMs(d91);
    createView({
      path: '/posts/rollup-published',
      visitorHash: 'h91-post',
      uaCategory: 'desktop',
      created: stamp(d91Start + 3600000),
    });
    createView({
      path: '/legacy/bot',
      visitorHash: 'h91-bot',
      uaCategory: 'bot',
      created: stamp(d91Start + 7200000),
    });

    // D-3：模拟「地理解析整天异常」——解析器抛错被吞，所有行都没写 geo_status
    // 也没有 country。这类整天无证据的行仍然是 unresolved，绝不能被算成
    // unavailable（未配置）。另外补 1 行显式 geo_status=unavailable，证明只有
    // 显式标记才计入 unavailable。
    var d3Start = dayStartMs(d3);
    createView({
      path: '/probe/resolve-threw-1',
      visitorHash: 'h3-a',
      uaCategory: 'desktop',
      created: stamp(d3Start + 1000),
    });
    createView({
      path: '/probe/resolve-threw-2',
      visitorHash: 'h3-b',
      uaCategory: 'mobile',
      created: stamp(d3Start + 2000),
    });
    createView({
      path: '/probe/resolve-threw-3',
      visitorHash: 'h3-c',
      uaCategory: 'desktop',
      created: stamp(d3Start + 3000),
    });
    createView({
      path: '/probe/geo-unavailable',
      visitorHash: 'h3-d',
      uaCategory: 'desktop',
      geoStatus: 'unavailable',
      created: stamp(d3Start + 4000),
    });

    // D-4：region 汇总键必须统一为 country|规范 region。这里混入大小写/空白
    // 变体与中文写法，回填后同一个省只能落在一个键上。
    var d4Start = dayStartMs(d4);
    createView({
      path: '/probe/region-1', visitorHash: 'h4-a', country: 'CN', regionCode: 'Beijing ',
      geoStatus: 'resolved', uaCategory: 'desktop', created: stamp(d4Start + 1000),
    });
    createView({
      path: '/probe/region-2', visitorHash: 'h4-b', country: 'cn', regionCode: 'beijing',
      geoStatus: 'resolved', uaCategory: 'desktop', created: stamp(d4Start + 2000),
    });
    createView({
      path: '/probe/region-3', visitorHash: 'h4-c', country: 'CN', regionCode: 'BEIJING ',
      geoStatus: 'resolved', uaCategory: 'desktop', created: stamp(d4Start + 3000),
    });
    createView({
      path: '/probe/region-4', visitorHash: 'h4-d', country: 'CN', regionCode: '北京',
      uaCategory: 'desktop', created: stamp(d4Start + 4000),
    });
    createView({
      path: '/probe/region-5', visitorHash: 'h4-e', country: 'CN', regionCode: ' 北京 ',
      uaCategory: 'desktop', created: stamp(d4Start + 5000),
    });
    createView({
      path: '/probe/region-6', visitorHash: 'h4-f', country: 'CN', regionCode: '',
      geoStatus: 'resolved', uaCategory: 'desktop', created: stamp(d4Start + 6000),
    });
    // 没有国家只剩 region 的行：region 键只能是 unknown（不能拼出 |x）。
    createView({
      path: '/probe/region-7', visitorHash: 'h4-g', country: '', regionCode: 'x',
      uaCategory: 'desktop', created: stamp(d4Start + 7000),
    });

    // D-90：完全零浏览日（不种任何行），回填仍必须写 day=0 的汇总行。

    // D-2：上海日界之前的 1 行（本地 23:59:59）——最终应属于 D-2，而不是 D-1。
    // 运行该套件的 PocketBase 以 TZ=UTC 启动：若实现用 DATE(created,'localtime')，
    // UTC 16:00 之前/之后的归属会与固定 +08:00 不一致，这两行就是判据。
    var d1Start = dayStartMs(yesterday);
    createView({
      path: '/probe/boundary-before',
      visitorHash: 'hd2-before',
      country: 'CN',
      regionCode: 'beijing',
      geoStatus: 'resolved',
      created: stamp(d1Start - 1000),
    });

    // D-1（昨天）：主断言日。
    var base = d1Start;
    // a) published 文章、resolved 地理、mobile、referrer A。
    createView({
      path: '/posts/rollup-published',
      postId: publishedId,
      country: 'CN',
      regionCode: 'beijing',
      geoStatus: 'resolved',
      uaCategory: 'mobile',
      visitorHash: 'hd1-a',
      referrer: 'https://ref-a.example',
      created: stamp(base + 60000),
    });
    // b) 同一访客的另一条 path：visitor_days 必须按日去重（a+b 只算 1）。
    createView({
      path: '/about',
      country: 'CN',
      regionCode: 'beijing',
      geoStatus: 'resolved',
      uaCategory: 'desktop',
      visitorHash: 'hd1-a',
      created: stamp(base + 120000),
    });
    // c) 已归档文章的既有 raw 行（下线前已存在）：必须进 post/unavailable。
    createView({
      path: '/posts/rollup-archived',
      postId: archivedId,
      country: 'CN',
      regionCode: 'beijing',
      geoStatus: 'resolved',
      uaCategory: 'desktop',
      visitorHash: 'hd1-c',
      created: stamp(base + 180000),
    });
    // d) 被删除文章的 path（PB 会清空 cascadeDelete=false 的关系值）：同样 unavailable。
    createView({
      path: '/posts/rollup-deleted',
      postId: deletedId,
      country: 'CN',
      geoStatus: 'resolved',
      uaCategory: 'desktop',
      visitorHash: 'hd1-d',
      created: stamp(base + 240000),
    });
    // e) 历史行：无 geo_status、无 country——当天已有其它地理证据，因此记为 unresolved。
    createView({
      path: '/legacy/no-geo',
      uaCategory: 'desktop',
      visitorHash: 'hd1-e',
      created: stamp(base + 300000),
    });
    // f) bot：浏览量口径包含已识别 bot，设备维度必须能看到 bot。
    createView({
      path: '/bot',
      country: 'CN',
      regionCode: 'beijing',
      geoStatus: 'resolved',
      uaCategory: 'bot',
      visitorHash: 'hd1-f',
      created: stamp(base + 360000),
    });
    // g) 上海日界起点整点：created 正好等于 utcBoundary(D-1)。
    createView({
      path: '/probe/boundary-start',
      visitorHash: 'hd1-boundary',
      country: 'CN',
      regionCode: 'beijing',
      geoStatus: 'resolved',
      created: stamp(d1Start),
    });
    // h) 101 条不同非文章 path：path 维度必须只保留 top 100 + other（每天 <= 101 行）。
    //    每条 path 再各配一个唯一 referrer：referrer 维度同样必须封顶 top 100 + other。
    //    m099..m101 共用一个访客（同日同访客访问多个页面很常见）：被截断的那批键
    //    必须按整批重新 DISTINCT，而不是把各键的 visitor_days 相加。
    for (var m = 1; m <= 101; m++) {
      var suffix = m < 10 ? '00' + m : (m < 100 ? '0' + m : String(m));
      createView({
        path: '/many/p' + suffix,
        visitorHash: m >= 99 ? 'hd1-m099' : 'hd1-m' + suffix,
        referrer: 'https://ref-m' + suffix + '.example',
        country: 'CN',
        regionCode: 'beijing',
        geoStatus: 'resolved',
        uaCategory: 'desktop',
        created: stamp(base + 400000 + m * 1000),
      });
    }

    // 今天：尚未结束的残日，回填/日结都不得为它写汇总行。
    createView({
      path: '/today/partial',
      visitorHash: 'htoday-1',
      country: 'CN',
      regionCode: 'beijing',
      geoStatus: 'resolved',
    });

    stage = 'post-delete';
    var doomed = dao.findRecordById('posts', deletedId);
    dao.deleteRecord(doomed);
    var deletedRawPostId = '';
    try {
      var deletedRawRows = arrayOf(new DynamicModel({ post_id: '' }));
      dao.db().newQuery("SELECT post_id FROM page_views WHERE visitor_hash = 'hd1-d'").all(deletedRawRows);
      deletedRawPostId = deletedRawRows.length ? String(deletedRawRows[0].post_id || '') : '';
    } catch (_) {
      deletedRawPostId = 'SQL_ERROR';
    }
    var archivedRawPostId = '';
    try {
      var archivedRawRows = arrayOf(new DynamicModel({ post_id: '' }));
      dao.db().newQuery("SELECT post_id FROM page_views WHERE visitor_hash = 'hd1-c'").all(archivedRawRows);
      archivedRawPostId = archivedRawRows.length ? String(archivedRawRows[0].post_id || '') : '';
    } catch (_) {
      archivedRawPostId = 'SQL_ERROR';
    }

    // D-91..昨天 的完整回填天数（含零浏览日）。
    var backfillDays = 0;
    var cursor = d91;
    while (cursor <= yesterday) {
      backfillDays += 1;
      cursor = time.shiftDay(cursor, 1);
    }

    return e.json(200, {
      ok: true,
      today: today,
      yesterday: yesterday,
      d2: d2,
      d3: d3,
      d4: d4,
      d90: d90,
      d91: d91,
      d92: d92,
      publishedId: publishedId,
      archivedId: archivedId,
      deletedId: deletedId,
      backfillDays: backfillDays,
      deletedRawPostId: deletedRawPostId,
      archivedRawPostId: archivedRawPostId,
      unknownKey: rollup.UNKNOWN_KEY,
      topPathLimit: rollup.TOP_PATH_LIMIT,
      expected: {
        d91: {
          pageViews: 2,
          visitorDays: 2,
          // 历史空地理且无任何证据 = unresolved（不是 unavailable）。
          geoResolved: 0,
          geoUnavailable: 0,
          geoUnresolved: 2,
          postUnavailable: 1,
          pathViews: 1,
        },
        d90: { pageViews: 0, visitorDays: 0 },
        // D-3：解析整天异常（3 行空 geo_status）+ 1 行显式 unavailable。
        d3: {
          pageViews: 4,
          visitorDays: 4,
          geoResolved: 0,
          geoUnavailable: 1,
          geoUnresolved: 3,
        },
        // D-4：region 键规范化（大小写 / 空白 / 中文统一）。
        d4: {
          pageViews: 7,
          visitorDays: 7,
          geoResolved: 6,
          geoUnavailable: 0,
          geoUnresolved: 1,
          countryCn: 6,
          countryUnknown: 1,
          regionRows: 4,
          regionBeijing: 3,
          regionCnChinese: 2,
          regionCnUnknown: 1,
          regionUnknown: 1,
        },
        d2: { pageViews: 1, visitorDays: 1, geoResolved: 1 },
        d1: {
          pageViews: 108,
          // 108 行里 hd1-a 出现两次、hd1-m099 出现三次 => 105 个不同访客日。
          visitorDays: 105,
          geoResolved: 107,
          geoUnavailable: 0,
          geoUnresolved: 1,
          postPublished: 1,
          postUnavailable: 2,
          pathRows: 101,
          pathViews: 105,
          pathOther: 5,
          pathOtherVisitors: 3,
          // referrer 封顶：101 个唯一 origin + ref-a + 6 条空 referrer。
          // unknown 有 6 次浏览，排在 top 100 内；被截断的是 3 个 1 次的 origin
          // （ref-m099 / ref-m100 / ref-m101），它们共用一个访客，所以
          // other 必须是 3 次浏览 / 1 个 visitor_day（相加会得到 3）。
          referrerRows: 101,
          referrerOther: 3,
          referrerOtherVisitors: 1,
          referrerRefA: 1,
          countryUnknown: 1,
          countryCn: 107,
          regionUnknown: 1,
          regionCnUnknown: 1,
          regionCnBeijing: 106,
          deviceDesktop: 106,
          deviceMobile: 1,
          deviceBot: 1,
        },
      },
    });
  } catch (error) {
    return e.json(400, {
      code: 'FIXTURE_SETUP_FAILED',
      stage: stage,
      detail: String(error),
    });
  }
});

routerAdd('GET', '/api/test/analytics-rollup/snapshot', function (e) {
  try {
    var rollup = require(__hooks + '/lib/analytics_rollup.js');
    var dao = $app.dao();
    var DAY_PATTERN = /^[0-9]{4}-[0-9]{2}-[0-9]{2}$/;
    var day = String(e.queryParam('day') || '');
    if (!DAY_PATTERN.test(day)) throw new Error('snapshot requires a day=YYYY-MM-DD query parameter');

    var dailyRows = arrayOf(new DynamicModel({
      day: '',
      page_views: 0,
      visitor_days: 0,
      geo_resolved_views: 0,
      geo_unavailable_views: 0,
      geo_unresolved_views: 0,
    }));
    dao.db().newQuery(
      'SELECT day, page_views, visitor_days, geo_resolved_views, geo_unavailable_views, geo_unresolved_views'
      + ' FROM analytics_daily WHERE day = {:day}',
    ).bind({ day: day }).all(dailyRows);

    var dimensionRows = arrayOf(new DynamicModel({
      dimension: '',
      value_key: '',
      page_views: 0,
      visitor_days: 0,
    }));
    dao.db().newQuery(
      'SELECT dimension, value_key, page_views, visitor_days FROM analytics_daily_dimensions'
      + ' WHERE day = {:day} ORDER BY dimension ASC, page_views DESC, value_key ASC',
    ).bind({ day: day }).all(dimensionRows);

    var dimensions = [];
    for (var i = 0; i < dimensionRows.length; i++) {
      dimensions.push({
        dimension: String(dimensionRows[i].dimension),
        key: String(dimensionRows[i].value_key),
        pageViews: Number(dimensionRows[i].page_views),
        visitorDays: Number(dimensionRows[i].visitor_days),
      });
    }

    return e.json(200, {
      ok: true,
      day: day,
      daily: dailyRows.length
        ? {
          day: String(dailyRows[0].day),
          pageViews: Number(dailyRows[0].page_views),
          visitorDays: Number(dailyRows[0].visitor_days),
          geoResolved: Number(dailyRows[0].geo_resolved_views),
          geoUnavailable: Number(dailyRows[0].geo_unavailable_views),
          geoUnresolved: Number(dailyRows[0].geo_unresolved_views),
        }
        : null,
      dimensions: dimensions,
      meta: rollup.readMeta(),
    });
  } catch (error) {
    return e.json(400, { code: 'FIXTURE_SNAPSHOT_FAILED', detail: String(error) });
  }
});

routerAdd('GET', '/api/test/analytics-rollup/daily', function (e) {
  try {
    var dao = $app.dao();
    var rows = arrayOf(new DynamicModel({
      day: '',
      page_views: 0,
      visitor_days: 0,
      geo_resolved_views: 0,
      geo_unavailable_views: 0,
      geo_unresolved_views: 0,
    }));
    dao.db().newQuery(
      'SELECT day, page_views, visitor_days, geo_resolved_views, geo_unavailable_views, geo_unresolved_views'
      + ' FROM analytics_daily ORDER BY day ASC',
    ).all(rows);
    var out = [];
    for (var i = 0; i < rows.length; i++) {
      out.push({
        day: String(rows[i].day),
        pageViews: Number(rows[i].page_views),
        visitorDays: Number(rows[i].visitor_days),
        geoResolved: Number(rows[i].geo_resolved_views),
        geoUnavailable: Number(rows[i].geo_unavailable_views),
        geoUnresolved: Number(rows[i].geo_unresolved_views),
      });
    }
    return e.json(200, { ok: true, rows: out });
  } catch (error) {
    return e.json(400, { code: 'FIXTURE_DAILY_FAILED', detail: String(error) });
  }
});

routerAdd('GET', '/api/test/analytics-rollup/raw', function (e) {
  try {
    var PREFIX_PATTERN = /^[A-Za-z0-9_-]{1,32}$/;
    var prefix = String(e.queryParam('prefix') || '');
    if (!PREFIX_PATTERN.test(prefix)) throw new Error('raw requires a prefix=[A-Za-z0-9_-] query parameter');
    var dao = $app.dao();
    var rows = arrayOf(new DynamicModel({ total: 0 }));
    dao.db().newQuery('SELECT COUNT(*) AS total FROM page_views WHERE visitor_hash LIKE {:pattern}')
      .bind({ pattern: prefix + '%' })
      .all(rows);
    return e.json(200, { ok: true, prefix: prefix, total: rows.length ? Number(rows[0].total) : 0 });
  } catch (error) {
    return e.json(400, { code: 'FIXTURE_RAW_FAILED', detail: String(error) });
  }
});

routerAdd('POST', '/api/test/analytics-rollup/finalize', function (e) {
  var stage = 'finalize';
  try {
    var rollup = require(__hooks + '/lib/analytics_rollup.js');
    var day = String(e.queryParam('day') || '');
    var result = rollup.finalizeDay(day);
    return e.json(200, { ok: true, result: result });
  } catch (error) {
    return e.json(400, {
      ok: false,
      code: 'FIXTURE_FINALIZE_FAILED',
      rollupCode: error && error.code ? String(error.code) : '',
      stage: stage,
      detail: String(error),
    });
  }
});

routerAdd('POST', '/api/test/analytics-rollup/backfill', function (e) {
  try {
    var rollup = require(__hooks + '/lib/analytics_rollup.js');
    var nowParam = String(e.queryParam('nowMs') || '');
    var nowMs = nowParam ? Number(nowParam) : Date.now();
    if (!isFinite(nowMs)) throw new Error('backfill nowMs must be a finite timestamp');
    return e.json(200, { ok: true, result: rollup.backfill(nowMs) });
  } catch (error) {
    return e.json(400, {
      ok: false,
      code: 'FIXTURE_BACKFILL_FAILED',
      rollupCode: error && error.code ? String(error.code) : '',
      detail: String(error),
    });
  }
});

routerAdd('POST', '/api/test/analytics-rollup/retention', function (e) {
  try {
    var rollup = require(__hooks + '/lib/analytics_rollup.js');
    var nowParam = String(e.queryParam('nowMs') || '');
    var nowMs = nowParam ? Number(nowParam) : Date.now();
    if (!isFinite(nowMs)) throw new Error('retention nowMs must be a finite timestamp');
    return e.json(200, { ok: true, result: rollup.retentionCleanup(nowMs) });
  } catch (error) {
    return e.json(400, {
      ok: false,
      code: 'FIXTURE_RETENTION_FAILED',
      rollupCode: error && error.code ? String(error.code) : '',
      detail: String(error),
    });
  }
});

routerAdd('POST', '/api/test/analytics-rollup/meta', function (e) {
  var stage = 'meta';
  try {
    var schema = require(__hooks + '/lib/analytics_schema.js');
    var dao = $app.dao();
    var DAY_PATTERN = /^[0-9]{4}-[0-9]{2}-[0-9]{2}$/;
    var last = String(e.queryParam('last') || '');
    var source = String(e.queryParam('source') || '');
    if (last && !DAY_PATTERN.test(last)) throw new Error('meta last must be YYYY-MM-DD when provided');
    if (source && !DAY_PATTERN.test(source)) throw new Error('meta source must be YYYY-MM-DD when provided');

    stage = 'read';
    var record = null;
    try {
      record = dao.findFirstRecordByFilter(
        schema.COLLECTIONS.meta,
        'key = {:key}',
        { key: schema.META_SINGLETON_KEY },
      );
    } catch (_) {
      record = null;
    }
    if (!record) {
      record = new Record(dao.findCollectionByNameOrId(schema.COLLECTIONS.meta));
      record.set('key', schema.META_SINGLETON_KEY);
      record.set('timezone', schema.TIMEZONE);
      record.set('source_min_day', source || '');
      record.set('last_finalized_day', '');
    }
    if (source) record.set('source_min_day', source);
    record.set('last_finalized_day', last);
    record.set('timezone', schema.TIMEZONE);
    record.set('updated_at', new Date().toISOString());
    dao.saveRecord(record);

    var rollup = require(__hooks + '/lib/analytics_rollup.js');
    return e.json(200, { ok: true, meta: rollup.readMeta() });
  } catch (error) {
    return e.json(400, { ok: false, code: 'FIXTURE_META_FAILED', stage: stage, detail: String(error) });
  }
});

routerAdd('POST', '/api/test/analytics-rollup/delete-daily', function (e) {
  try {
    var DAY_PATTERN = /^[0-9]{4}-[0-9]{2}-[0-9]{2}$/;
    var day = String(e.queryParam('day') || '');
    if (!DAY_PATTERN.test(day)) throw new Error('delete-daily requires a day=YYYY-MM-DD query parameter');
    var dao = $app.dao();
    dao.db().newQuery('DELETE FROM analytics_daily WHERE day = {:day}').bind({ day: day }).execute();
    dao.db().newQuery('DELETE FROM analytics_daily_dimensions WHERE day = {:day}').bind({ day: day }).execute();
    return e.json(200, { ok: true, day: day });
  } catch (error) {
    return e.json(400, { code: 'FIXTURE_DELETE_DAILY_FAILED', detail: String(error) });
  }
});

routerAdd('POST', '/api/test/analytics-rollup/fail', function (e) {
  try {
    var TRIGGER_NAME = 'analytics_rollup_fail_daily';
    var DAY_PATTERN = /^[0-9]{4}-[0-9]{2}-[0-9]{2}$/;
    var day = String(e.queryParam('day') || '');
    var enabled = String(e.queryParam('enabled') || '0') === '1';
    if (!DAY_PATTERN.test(day)) throw new Error('fail requires a day=YYYY-MM-DD query parameter');
    var db = $app.dao().db();
    db.newQuery('DROP TRIGGER IF EXISTS ' + TRIGGER_NAME).execute();
    if (enabled) {
      // 只按 day 精准失败：模拟「某一天日结写入失败」，让事务回滚、水位不前进。
      db.newQuery(
        "CREATE TRIGGER " + TRIGGER_NAME + " BEFORE INSERT ON analytics_daily"
        + " WHEN NEW.day = '" + day + "'"
        + " BEGIN SELECT RAISE(ABORT, 'fixture-forced-rollup-failure'); END",
      ).execute();
    }
    return e.json(200, { ok: true, day: day, enabled: enabled });
  } catch (error) {
    return e.json(400, { code: 'FIXTURE_FAIL_TOGGLE_FAILED', detail: String(error) });
  }
});

// ---------------------------------------------------------------- Task 3 调度契约
//
// cron 回调本身在 stats_track.pb.js（PB 0.22 按源码字符串重新 eval，不能直接调用），
// 但它只有一行：require stats_lib 的 runAnalyticsDailyFinalize。下面这些端点调用
// 的正是同一个导出函数，因此这里断言的就是生产 cron 的真实行为：
//   POST /api/test/analytics-rollup/cron?nowMs=&forceLocked=1  pipeline（顺序/锁/失败安全）
//   POST /api/test/analytics-rollup/legacy-retention?nowMs=     旧 stats_lib 清理入口
//   POST /api/test/analytics-rollup/reseed-oldest               补两行 D-91 原始事件
routerAdd('POST', '/api/test/analytics-rollup/cron', function (e) {
  try {
    var lib = require(__hooks + '/lib/stats_lib.js');
    var nowParam = String(e.queryParam('nowMs') || '');
    var nowMs = nowParam ? Number(nowParam) : Date.now();
    if (!isFinite(nowMs)) throw new Error('cron nowMs must be a finite timestamp');
    // forceLocked 在同一请求 runtime 内预置锁，用来确定性地验证「重入直接 skip」，
    // 不依赖两次 HTTP 请求是否命中同一个 goja runtime。
    var forceLocked = String(e.queryParam('forceLocked') || '') === '1';
    if (forceLocked) globalThis.__analyticsDailyFinalizeRunning = true;
    var result = lib.runAnalyticsDailyFinalize(nowMs);
    var lockedAfter = globalThis.__analyticsDailyFinalizeRunning === true;
    if (forceLocked) globalThis.__analyticsDailyFinalizeRunning = false;
    return e.json(200, { ok: true, forced: forceLocked, result: result, lockedAfter: lockedAfter });
  } catch (error) {
    return e.json(400, { code: 'FIXTURE_CRON_FAILED', detail: String(error) });
  }
});

routerAdd('POST', '/api/test/analytics-rollup/legacy-retention', function (e) {
  try {
    var lib = require(__hooks + '/lib/stats_lib.js');
    var nowParam = String(e.queryParam('nowMs') || '');
    var nowMs = nowParam ? Number(nowParam) : Date.now();
    if (!isFinite(nowMs)) throw new Error('legacy-retention nowMs must be a finite timestamp');
    return e.json(200, { ok: true, result: lib.retentionCleanup(nowMs) });
  } catch (error) {
    return e.json(400, { code: 'FIXTURE_LEGACY_RETENTION_FAILED', detail: String(error) });
  }
});

routerAdd('POST', '/api/test/analytics-rollup/reseed-oldest', function (e) {
  try {
    var DAY_PATTERN = /^[0-9]{4}-[0-9]{2}-[0-9]{2}$/;
    // 锚点只能来自 setup 返回的 seed.d91：这里不接受「缺省就 Date.now() 推导」，
    // 否则跨上海零点时 today-91 会漂到另一天，与 driver 的固定 seed.today 不一致。
    var day = String(e.queryParam('day') || '');
    if (!DAY_PATTERN.test(day)) {
      throw new Error('reseed-oldest requires an explicit day=YYYY-MM-DD query parameter');
    }

    var parts = day.split('-');
    var year = Number(parts[0]);
    var month = Number(parts[1]);
    var date = Number(parts[2]);
    // 格式对但日期假（2026-02-31 / 2026-13-01）必须 400，不能静默滚到别的自然日。
    var utcMidnight = Date.UTC(year, month - 1, date);
    var check = new Date(utcMidnight);
    if (
      check.getUTCFullYear() !== year
      || check.getUTCMonth() !== month - 1
      || check.getUTCDate() !== date
    ) {
      throw new Error('reseed-oldest day is not a real calendar day: ' + day);
    }
    // 固定 +08:00 的上海自然日 UTC 起点（与 setup 同一算术，不读进程时区）。
    var startMs = utcMidnight - 8 * 3600000;

    var dao = $app.dao();
    var views = dao.findCollectionByNameOrId('page_views');
    dao.db().newQuery("DELETE FROM page_views WHERE visitor_hash LIKE 'h91%'").execute();
    for (var i = 0; i < 2; i++) {
      var record = new Record(views);
      record.set('path', '/probe/oldest-reseed-' + i);
      record.set('referrer', '');
      record.set('ua_category', 'desktop');
      record.set('visitor_hash', 'h91reseed' + i);
      record.set('event', 'pageview');
      record.set('country', 'CN');
      record.set('region_code', 'beijing');
      record.set('city', '');
      record.set('geo_status', 'resolved');
      dao.saveRecord(record);
      dao.db().newQuery('UPDATE page_views SET created = {:created} WHERE id = {:id}')
        .bind({
          created: new Date(startMs + i * 1000).toISOString().replace('T', ' ').slice(0, 19) + '.000Z',
          id: record.id,
        })
        .execute();
    }
    return e.json(200, { ok: true, day: day, inserted: 2 });
  } catch (error) {
    return e.json(400, { code: 'FIXTURE_RESEED_FAILED', detail: String(error) });
  }
});
})();
