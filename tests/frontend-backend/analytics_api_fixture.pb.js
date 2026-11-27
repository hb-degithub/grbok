(function () {
/// <reference path="../pb_local/pb/pb_data/types.d.ts" />

// Task 4 真实 PocketBase 夹具：统一分析接口（/api/analytics/overview,
// /drilldown, /export）的确定性数据集与认证上下文。
//
// 为什么需要它：Task 4 的验收矩阵要求「已知种子 → 精确数字」，而不是只看
// 响应字段是否存在。本夹具因此自己构造一套完全可手算的日模式，并把期望值
// 以常量返回给 Node 驱动；驱动绝不调用被测接口来推算期望值（否则测试自证）。
//
// 数据形态（today = T，Asia/Shanghai 自然日）：
//   * 原始事件 raw：i = 0..89（T-89..T-0，正好是 90 天 dash 窗口），每天固定 5 行；
//       a/b/c = 已发布文章 P1 × CN × mobile × referrer ref-a
//       d     = 已发布文章 P1 × US × desktop × referrer ref-b
//       e     = 非文章 /about × CN × desktop × 空 referrer
//     i=15 为「已确认零浏览日」（不种任何原始行，日结仍写 0 行）；
//     i=1  的 e 行复用 a 行的 visitor_hash（同日晚间去重 → visitor_days 少 1）；
//     i=3  的 5 行显式 country='' + geo_status='unavailable'（GeoIP 整天未配置）。
//     额外种子（全部落在最近 30 天内）：
//       i=5  +1 P1/DE/desktop/ref-c（小样本国家，必须被公开 DTO 抑制）
//       i=7  +1 P2（标题是表格公式注入载荷）、+1 P3（标题含换行）
//       i=8  +1 P4（已归档文章 → post/unavailable，标题不得外泄）
//       i=10 +7 P1/CN/desktop/ref-a（缺失日测试的主角：该日 12 次浏览）
//       i=20 +2 非文章 /x /y（path 排行）
//   * 真实日结：用 analytics_rollup.backfill 计算 T-89..T-1（覆盖零浏览日）。
//   * 历史汇总：T-150..T-90 直接写 rollup 行（模拟「原始事件已被 90 天保留期清理、
//     只剩日汇总」的成熟站点），随后把 meta.source_min_day 前移到 T-150。
//     → 1y/all 只能走 rollup，且窗口起点早于 raw 边界 → 交叉筛选必须
//       CROSS_FILTER_REQUIRES_RAW。
//   * 互动：post 级 reactions + 审核通过未删除 comments，跨 30d/90d/1y 三档。
//   * 认证：admin / super_admin / author / reader / 未验证 admin 的 token，
//     以及绑定到固定 client-session/fingerprint/UA/IP 的 step-up 凭证。
//
// PB JSVM 陷阱（见 pb_hooks/stats_track.pb.js 顶部注释）：routerAdd 回调按源码
// 字符串在请求级 runtime 重新 eval，访问不到本 IIFE 闭包变量，所以每个 handler
// 里都重新定义自己需要的常量与辅助函数；不使用数组原生方法，循环一律用 for。

routerAdd('POST', '/api/test/analytics-api/setup', function (e) {
  var stage = 'bootstrap';
  var ALPHABET = 'abcdefghijklmnopqrstuvwxyz0123456789';
  var TRUSTED_CLIENT_SESSION = 'analytics-fixture-client-session-000000000000';
  var TRUSTED_FINGERPRINT = 'analytics-fixture-fingerprint';
  var TRUSTED_UA = 'AnalyticsApiUA/1.0';

  try {
    var rollup = require(__hooks + '/lib/analytics_rollup.js');
    var time = require(__hooks + '/lib/analytics_time.js');
    var dao = $app.dao();
    var viewsCollection = dao.findCollectionByNameOrId('page_views');

    // ------------------------------------------------------------ helpers
    function shiftDay(day, amount) {
      return time.shiftDay(day, amount);
    }

    function dayStartMs(day) {
      var parts = String(day).split('-');
      return Date.UTC(Number(parts[0]), Number(parts[1]) - 1, Number(parts[2])) - 8 * 3600000;
    }

    function localNoonMs(day) {
      return dayStartMs(day) + 12 * 3600000;
    }

    function stamp(ms) {
      return new Date(ms).toISOString().replace('T', ' ').slice(0, 19) + '.000Z';
    }

    function newId() {
      return $security.randomStringWithAlphabet(15, ALPHABET);
    }

    // 直接 SQL 写入 page_views：需要精确控制 created（saveRecord 后再 UPDATE
    // 会让最近的 track_hook 校验/索引重复；这里只构造历史行，等价于 Task 3 夹具）。
    function insertView(options) {
      var at = options.created;
      dao.db().newQuery(
        'INSERT INTO page_views'
        + ' (id, created, updated, path, referrer, ua_category, visitor_hash, event,'
        + ' country, region_code, city, post_id, geo_status)'
        + ' VALUES ({:id}, {:created}, {:updated}, {:path}, {:referrer}, {:ua}, {:vh},'
        + ' {:event}, {:country}, {:region}, {:city}, {:postId}, {:geo})',
      ).bind({
        id: newId(),
        created: at,
        updated: at,
        path: options.path,
        referrer: options.referrer || '',
        ua: options.uaCategory || 'desktop',
        vh: options.visitorHash,
        event: 'pageview',
        country: options.country || '',
        region: options.regionCode || '',
        city: '',
        postId: options.postId || '',
        geo: options.geoStatus || '',
      }).execute();
    }

    function insertDailyRow(day, pageViews, visitorDays, geoResolved, geoUnavailable, geoUnresolved, finalizedAt) {
      dao.db().newQuery(
        'INSERT INTO analytics_daily'
        + ' (id, created, updated, day, page_views, visitor_days, geo_resolved_views,'
        + ' geo_unavailable_views, geo_unresolved_views, finalized_at)'
        + ' VALUES ({:id}, {:created}, {:updated}, {:day}, {:pv}, {:vd}, {:gr}, {:gu}, {:gru}, {:fin})',
      ).bind({
        id: newId(),
        created: finalizedAt,
        updated: finalizedAt,
        day: day,
        pv: pageViews,
        vd: visitorDays,
        gr: geoResolved,
        gu: geoUnavailable,
        gru: geoUnresolved,
        fin: finalizedAt,
      }).execute();
    }

    function insertDimensionRow(day, dimension, key, pageViews, visitorDays, finalizedAt) {
      dao.db().newQuery(
        'INSERT INTO analytics_daily_dimensions'
        + ' (id, created, updated, day, dimension, value_key, page_views, visitor_days, finalized_at)'
        + ' VALUES ({:id}, {:created}, {:updated}, {:day}, {:dimension}, {:key}, {:pv}, {:vd}, {:fin})',
      ).bind({
        id: newId(),
        created: finalizedAt,
        updated: finalizedAt,
        day: day,
        dimension: dimension,
        key: key,
        pv: pageViews,
        vd: visitorDays,
        fin: finalizedAt,
      }).execute();
    }

    function hash(secret, namespace, value) {
      return $security.hs256(namespace + ':' + value, secret);
    }

    // 与 pb_hooks/lib/admin_step_up.js 的 ipBindKey 同口径（IPv4 绑 /24）。
    function ipBindKey(ip) {
      var parts = String(ip || '').split('.');
      if (parts.length !== 4) return '';
      return 'v4:' + parts[0] + '.' + parts[1] + '.' + parts[2] + '.0/24';
    }

    function createUser(label, role, verified) {
      var collection = dao.findCollectionByNameOrId('users');
      var record = new Record(collection);
      record.set('email', 'analytics_' + label + '@example.local');
      record.set('username', 'analytics_' + label);
      record.set('password', 'Test12345!');
      record.set('passwordConfirm', 'Test12345!');
      record.set('name', label);
      record.set('role', role);
      record.set('verified', verified);
      record.refreshTokenKey();
      dao.saveRecord(record);
      return record;
    }

    function createStepUp(userId, hashSecret) {
      var selector = $security.randomStringWithAlphabet(24, ALPHABET);
      var secret = $security.randomStringWithAlphabet(43, ALPHABET);
      var collection = dao.findCollectionByNameOrId('admin_step_up_sessions');
      var record = new Record(collection);
      record.set('user', userId);
      record.set('selector', selector);
      record.set('secret_hmac', hash(hashSecret, 'step-up-secret', secret));
      record.set('client_session_hmac', hash(hashSecret, 'step-up-client-session', TRUSTED_CLIENT_SESSION));
      record.set('fingerprint_hash', hash(hashSecret, 'step-up-fingerprint', TRUSTED_FINGERPRINT));
      record.set('ip_hash', hash(hashSecret, 'step-up-ip', ipBindKey('127.0.0.1')));
      record.set('user_agent_hash', hash(hashSecret, 'step-up-ua', TRUSTED_UA));
      record.set('verified_at', new Date().toISOString());
      record.set('expires_at', new Date(Date.now() + 15 * 60 * 1000).toISOString());
      record.set('revoked_at', '');
      dao.saveRecord(record);
      return { record: record, credential: 'v1.' + selector + '.' + secret };
    }

    function createPost(slug, title, status) {
      var collection = dao.findCollectionByNameOrId('posts');
      var record = new Record(collection);
      record.set('title', title);
      record.set('slug', slug);
      record.set('content', '<p>analytics api fixture</p>');
      record.set('excerpt', 'analytics api fixture');
      record.set('status', status);
      record.set('views', 0);
      dao.saveRecord(record);
      return record;
    }

    function backdateCreated(collectionName, id, ms) {
      dao.db().newQuery(
        'UPDATE ' + collectionName + ' SET created = {:created} WHERE id = {:id}',
      ).bind({ created: stamp(ms), id: id }).execute();
    }

    // ------------------------------------------------------------ clear
    stage = 'clear';
    dao.db().newQuery('DELETE FROM page_views').execute();
    dao.db().newQuery('DELETE FROM analytics_daily').execute();
    dao.db().newQuery('DELETE FROM analytics_daily_dimensions').execute();
    dao.db().newQuery('DELETE FROM analytics_meta').execute();
    var oldPosts = dao.findRecordsByFilter('posts', 'slug ~ "api-fixture-"', '', 100, 0);
    for (var p = 0; p < oldPosts.length; p++) dao.deleteRecord(oldPosts[p]);
    var oldComments = dao.findRecordsByFilter('comments', 'author_email ~ "analytics_fixture"', '', 200, 0);
    for (var oc = 0; oc < oldComments.length; oc++) dao.deleteRecord(oldComments[oc]);
    var oldReactions = dao.findRecordsByFilter('reactions', 'fingerprint ~ "analytics-api-fixture"', '', 200, 0);
    for (var orr = 0; orr < oldReactions.length; orr++) dao.deleteRecord(oldReactions[orr]);
    // 认证夹具用户同样可重复 setup（email/username 唯一约束）。
    var oldUsers = dao.findRecordsByFilter('users', 'email ~ "analytics_"', '', 200, 0);
    for (var ou = 0; ou < oldUsers.length; ou++) dao.deleteRecord(oldUsers[ou]);

    // ------------------------------------------------------------ days
    stage = 'days';
    var today = time.localDay(new Date(Date.now()));
    var yesterday = shiftDay(today, -1);
    var d10 = shiftDay(today, -10);
    var d89 = shiftDay(today, -89);
    var d90 = shiftDay(today, -90);
    var d150 = shiftDay(today, -150);

    // ------------------------------------------------------------ posts
    stage = 'posts';
    var p1 = createPost('api-fixture-one', 'Fixture One', 'published');
    var p2 = createPost('api-fixture-two', '=SUM(1,2) "quoted"', 'published');
    var p3 = createPost('api-fixture-three', 'line1\nline2', 'published');
    var p4 = createPost('api-fixture-archived', 'Fixture Archived', 'archived');
    // 历史 slug 回填必须覆盖「当前任意状态」的文章，不只是 published：
    // draft 文章的历史行也要恢复归属（可见性/排行仍由 post 维度的 status 规则决定）。
    var p5 = createPost('api-fixture-draft', 'Fixture Draft', 'draft');

    // ------------------------------------------------------------ raw seeds
    stage = 'raw-seeds';
    for (var i = 0; i <= 89; i++) {
      if (i === 15) continue; // 已确认零浏览日
      var day = shiftDay(today, -i);
      var baseMs = dayStartMs(day) + 10 * 3600000;
      var geoUnavailable = i === 3;
      var country = geoUnavailable ? '' : 'CN';
      var region = geoUnavailable ? '' : 'beijing';
      var geoStatus = geoUnavailable ? 'unavailable' : 'resolved';

      insertView({
        path: '/posts/api-fixture-one', postId: p1.id,
        country: country, regionCode: region, geoStatus: geoStatus,
        uaCategory: 'mobile', referrer: 'https://ref-a.example',
        visitorHash: 'h' + i + '-a', created: stamp(baseMs + 1000),
      });
      insertView({
        path: '/posts/api-fixture-one', postId: p1.id,
        country: country, regionCode: region, geoStatus: geoStatus,
        uaCategory: 'mobile', referrer: 'https://ref-a.example',
        visitorHash: 'h' + i + '-b', created: stamp(baseMs + 2000),
      });
      insertView({
        path: '/posts/api-fixture-one', postId: p1.id,
        country: country, regionCode: region, geoStatus: geoStatus,
        uaCategory: 'mobile', referrer: 'https://ref-a.example',
        visitorHash: 'h' + i + '-c', created: stamp(baseMs + 3000),
      });
      insertView({
        path: '/posts/api-fixture-one', postId: p1.id,
        country: geoUnavailable ? '' : 'US',
        regionCode: geoUnavailable ? '' : 'california',
        geoStatus: geoStatus,
        uaCategory: 'desktop', referrer: 'https://ref-b.example',
        visitorHash: 'h' + i + '-d', created: stamp(baseMs + 4000),
      });
      insertView({
        path: '/about',
        country: country, regionCode: region, geoStatus: geoStatus,
        uaCategory: 'desktop', referrer: '',
        // i=1：同一访客当天访问两个页面 → 当日 visitor_days 必须少 1。
        visitorHash: i === 1 ? 'h1-a' : 'h' + i + '-e',
        created: stamp(baseMs + 5000),
      });

      if (i === 5) {
        insertView({
          path: '/posts/api-fixture-one', postId: p1.id, country: 'DE',
          geoStatus: 'resolved', uaCategory: 'desktop',
          referrer: 'https://ref-c.example', visitorHash: 'h5-de',
          created: stamp(baseMs + 6000),
        });
      }
      if (i === 7) {
        insertView({
          path: '/posts/api-fixture-two', postId: p2.id, country: 'CN',
          regionCode: 'beijing', geoStatus: 'resolved', uaCategory: 'desktop',
          referrer: 'https://ref-a.example', visitorHash: 'h7-p2',
          created: stamp(baseMs + 6000),
        });
        insertView({
          path: '/posts/api-fixture-three', postId: p3.id, country: 'CN',
          regionCode: 'beijing', geoStatus: 'resolved', uaCategory: 'desktop',
          referrer: 'https://ref-a.example', visitorHash: 'h7-p3',
          created: stamp(baseMs + 7000),
        });
      }
      if (i === 8) {
        insertView({
          path: '/posts/api-fixture-archived', postId: p4.id, country: 'CN',
          regionCode: 'beijing', geoStatus: 'resolved', uaCategory: 'desktop',
          referrer: 'https://ref-a.example', visitorHash: 'h8-p4',
          created: stamp(baseMs + 6000),
        });
      }
      if (i === 10) {
        for (var x = 1; x <= 7; x++) {
          insertView({
            path: '/posts/api-fixture-one', postId: p1.id, country: 'CN',
            regionCode: 'beijing', geoStatus: 'resolved', uaCategory: 'desktop',
            referrer: 'https://ref-a.example', visitorHash: 'h10-x' + x,
            created: stamp(baseMs + 6000 + x * 10),
          });
        }
      }
      if (i === 20) {
        insertView({
          path: '/x', country: 'CN', regionCode: 'beijing', geoStatus: 'resolved',
          uaCategory: 'desktop', referrer: 'https://ref-a.example',
          visitorHash: 'h20-x1', created: stamp(baseMs + 6000),
        });
        insertView({
          path: '/y', country: 'CN', regionCode: 'beijing', geoStatus: 'resolved',
          uaCategory: 'desktop', referrer: 'https://ref-a.example',
          visitorHash: 'h20-x2', created: stamp(baseMs + 6100),
        });
      }
    }

    // ------------------------------------------------------------ finalize
    stage = 'backfill';
    var backfill = rollup.backfill(localNoonMs(today));
    if (backfill.last_finalized_day !== yesterday) {
      throw new Error('backfill watermark=' + backfill.last_finalized_day + ', expected ' + yesterday);
    }
    if (backfill.source_min_day !== d89) {
      throw new Error('backfill source_min_day=' + backfill.source_min_day + ', expected ' + d89);
    }

    // ------------------------------------------------------------ historical rollups
    // T-150..T-90：只有日汇总（原始事件已被保留期清理）。每天 3 次浏览 / 2 访客·日，
    // 全部归 P1 / CN / desktop / ref-a；post+path 仍然等于总量（path 无行）。
    stage = 'historical-rollups';
    var finalizedAt = new Date().toISOString();
    var historicalViews = 0;
    var historicalVisitorDays = 0;
    for (var h = 90; h <= 150; h++) {
      var historicalDay = shiftDay(today, -h);
      insertDailyRow(historicalDay, 3, 2, 3, 0, 0, finalizedAt);
      insertDimensionRow(historicalDay, 'post', String(p1.id), 3, 2, finalizedAt);
      insertDimensionRow(historicalDay, 'referrer', 'https://ref-a.example', 3, 2, finalizedAt);
      insertDimensionRow(historicalDay, 'country', 'CN', 3, 2, finalizedAt);
      insertDimensionRow(historicalDay, 'region', 'CN|beijing', 3, 2, finalizedAt);
      insertDimensionRow(historicalDay, 'device', 'desktop', 3, 2, finalizedAt);
      historicalViews += 3;
      historicalVisitorDays += 2;
    }
    if (historicalViews !== 183 || historicalVisitorDays !== 122) {
      throw new Error('historical rollup totals drifted: ' + historicalViews + '/' + historicalVisitorDays);
    }

    // 把可核验数据起点前移到 T-150：此后任何「早于 raw 覆盖」的交叉筛选都必须
    // 明确返回 CROSS_FILTER_REQUIRES_RAW，而不是伪造 0。
    var metaRecord = dao.findFirstRecordByFilter('analytics_meta', 'key = {:key}', { key: 'analytics' });
    metaRecord.set('source_min_day', d150);
    metaRecord.set('updated_at', new Date().toISOString());
    dao.saveRecord(metaRecord);
    var metaAfter = rollup.readMeta();
    if (metaAfter.source_min_day !== d150 || metaAfter.last_finalized_day !== yesterday) {
      throw new Error('meta after setup=' + JSON.stringify(metaAfter));
    }

    // ------------------------------------------------------------ interactions
    stage = 'interactions';
    var postsCollection = dao.findCollectionByNameOrId('posts');
    var commentsCollection = dao.findCollectionByNameOrId('comments');
    var reactionsCollection = dao.findCollectionByNameOrId('reactions');

    function createReaction(type, postId, commentId, createdMs) {
      var record = new Record(reactionsCollection);
      if (postId) record.set('post_id', postId);
      if (commentId) record.set('comment_id', commentId);
      record.set('type', type);
      record.set('fingerprint', 'analytics-api-fixture-' + type + '-' + createdMs);
      dao.saveRecord(record);
      backdateCreated('reactions', record.id, createdMs);
      return record;
    }

    function createComment(status, deleted, createdMs, content) {
      var record = new Record(commentsCollection);
      record.set('post_id', p1.id);
      record.set('author_name', 'fixture');
      record.set('author_email', 'analytics_fixture@example.local');
      record.set('content', content);
      record.set('status', status);
      record.set('deleted', deleted);
      dao.saveRecord(record);
      backdateCreated('comments', record.id, createdMs);
      return record;
    }

    var todayMs = dayStartMs(today) + 9 * 3600000;
    var commentLinkedReaction = null;
    var c1 = createComment('approved', false, dayStartMs(shiftDay(today, -3)) + 3600000, 'analytics fixture approved');
    var c2 = createComment('approved', true, dayStartMs(shiftDay(today, -2)) + 3600000, 'analytics fixture deleted');
    var c3 = createComment('pending', false, dayStartMs(shiftDay(today, -1)) + 3600000, 'analytics fixture pending');
    createComment('approved', false, dayStartMs(shiftDay(today, -60)) + 3600000, 'analytics fixture window 90d');
    createComment('approved', false, dayStartMs(shiftDay(today, -100)) + 3600000, 'analytics fixture window 1y');
    commentLinkedReaction = createReaction('like', '', c1.id, todayMs + 1000);
    createReaction('like', p1.id, '', todayMs + 2000);
    createReaction('useful', p1.id, '', dayStartMs(shiftDay(today, -5)) + 3600000);
    createReaction('inspired', p1.id, '', dayStartMs(shiftDay(today, -95)) + 3600000);

    // ------------------------------------------------------------ auth
    stage = 'auth';
    var hashSecret = String($os.getenv('ADMIN_AUTH_HASH_SECRET') || '');
    if (hashSecret.length < 32) throw new Error('ADMIN_AUTH_HASH_SECRET is missing from the test environment');

    var adminUser = createUser('admin', 'admin', true);
    var superAdminUser = createUser('super', 'super_admin', true);
    var authorUser = createUser('author', 'author', true);
    var readerUser = createUser('reader', 'reader', true);
    var unverifiedAdminUser = createUser('unverified', 'admin', false);

    var adminStepUp = createStepUp(adminUser.id, hashSecret);
    var superAdminStepUp = createStepUp(superAdminUser.id, hashSecret);
    var authorStepUp = createStepUp(authorUser.id, hashSecret);
    var unverifiedStepUp = createStepUp(unverifiedAdminUser.id, hashSecret);

    var response = {
      ok: true,
      today: today,
      yesterday: yesterday,
      d10: d10,
      d89: d89,
      d90: d90,
      d150: d150,
      posts: {
        p1: String(p1.id),
        p2: String(p2.id),
        p3: String(p3.id),
        p4: String(p4.id),
        p5: String(p5.id),
        p1Slug: 'api-fixture-one',
        deletedSlug: 'api-fixture-deleted',
        p2Title: '=SUM(1,2) "quoted"',
        p3Title: 'line1\nline2',
        unavailableLabel: '已下架文章',
      },
      binding: {
        clientSession: TRUSTED_CLIENT_SESSION,
        fingerprint: TRUSTED_FINGERPRINT,
        userAgent: TRUSTED_UA,
        ip: '127.0.0.1',
      },
      auth: {
        admin: $tokens.recordAuthToken($app, adminUser),
        superAdmin: $tokens.recordAuthToken($app, superAdminUser),
        author: $tokens.recordAuthToken($app, authorUser),
        reader: $tokens.recordAuthToken($app, readerUser),
        unverifiedAdmin: $tokens.recordAuthToken($app, unverifiedAdminUser),
        stepUp: {
          admin: adminStepUp.credential,
          superAdmin: superAdminStepUp.credential,
          author: authorStepUp.credential,
          unverifiedAdmin: unverifiedStepUp.credential,
        },
      },
      expected: {
        range30d: {
          pageViews: 158,
          visitorDays: 157,
          todayPartial: 5,
          coveredDays: 30,
          averageDaily: { numerator: 158, denominator: 30 },
          completeDayAverage: { numerator: 153, denominator: 29 },
          interactions: 3,
          countries: [
            { key: 'CN', level: 'medium' },
            { key: 'US', level: 'low' },
          ],
          smallCountryCount: 1,
          geoStatus: 'ready',
          topPostKey: String(p1.id),
          topPostViews: 124,
          postTotal: 127,
          pathTotal: 31,
          deviceMobile: 87,
          deviceDesktop: 71,
          referrerA: 99,
        },
        range90d: {
          pageViews: 458,
          visitorDays: 457,
          completeDayAverage: { numerator: 453, denominator: 89 },
          interactions: 4,
          crossPostCountryDevice: 264,
          countries: [
            { key: 'CN', level: 'medium' },
            { key: 'US', level: 'medium' },
          ],
          smallCountryCount: 1,
        },
        range1y: {
          pageViews: 636,
          visitorDays: 574,
          coveredDays: 150,
          averageDaily: { numerator: 636, denominator: 150 },
          completeDayAverage: { numerator: 636, denominator: 150 },
          // 互动按请求窗口 created 统计（含今天），与 rollup 终值日无关：
          // 3 条 post 级 reactions（T-0/T-5/T-95）+ 3 条审核通过评论（T-3/T-60/T-100）。
          interactions: 6,
          countries: [
            { key: 'CN', level: 'high' },
            { key: 'US', level: 'medium' },
          ],
          smallCountryCount: 1,
          topPostViews: 543,
          postTotal: 546,
          pathTotal: 90,
        },
        drilldown30d: {
          country: { keys: ['CN', 'US', 'unknown', 'DE'], CN: 124, US: 28, unknown: 5, DE: 1, total: 4 },
          path: { keys: ['/about', '/x', '/y'], about: 29, x: 1, y: 1, total: 3 },
          device: { keys: ['mobile', 'desktop'], mobile: 87, desktop: 71, total: 2 },
        },
        missingDay: {
          views: 12,
          pageViews: 146,
          visitorDays: 145,
          completeDayAverage: { numerator: 141, denominator: 28 },
        },
        compare30d: {
          baseline: { numerator: 145, denominator: 29 },
          delta: { numerator: 8, denominator: 29 },
        },
        export: { countryRows: 4, pathTotal: 3 },
      },
    };

    return e.json(200, response);
  } catch (error) {
    throw new Error('analytics_api_fixture[' + stage + ']: ' + error);
  }
});

// 模拟「某天日结失败/被回滚」：删掉该日的 daily 行与全部维度行，但水位不变。
// 接口必须把它列入 coverage.missingDays 且不按 0 补齐，也不得用当天 raw 顶替。
routerAdd('POST', '/api/test/analytics-api/drop-day', function (e) {
  var day = String(e.queryParam('day') || '');
  var dao = $app.dao();
  var dailyDeleted = 0;
  var dimensionDeleted = 0;
  dao.db().newQuery('DELETE FROM analytics_daily WHERE day = {:day}').bind({ day: day }).execute();
  dao.db().newQuery('DELETE FROM analytics_daily_dimensions WHERE day = {:day}').bind({ day: day }).execute();
  var remaining = arrayOf(new DynamicModel({ daily: 0, dimensions: 0 }));
  dao.db().newQuery(
    'SELECT (SELECT COUNT(*) FROM analytics_daily WHERE day = {:day}) AS daily,'
    + ' (SELECT COUNT(*) FROM analytics_daily_dimensions WHERE day = {:day}) AS dimensions',
  ).bind({ day: day }).all(remaining);
  dailyDeleted = remaining.length ? Number(remaining[0].daily) : -1;
  dimensionDeleted = remaining.length ? Number(remaining[0].dimensions) : -1;
  return e.json(200, { ok: true, day: day, daily: dailyDeleted, dimensions: dimensionDeleted });
});

// 恢复：用真实日结重算该日（raw 仍在 → 覆盖写，幂等）。
routerAdd('POST', '/api/test/analytics-api/restore-day', function (e) {
  var day = String(e.queryParam('day') || '');
  var rollup = require(__hooks + '/lib/analytics_rollup.js');
  var result = rollup.finalizeDay(day);
  return e.json(200, { ok: true, result: result });
});

// 把某个已日结的自然日变成「已确认的真实零浏览日」（上一周期 zero-view 断言用）：
// 该日全部 raw 行先备份到 page_views_zero_backup，再连同 daily/维度行一起删除，
// 最后写入一条 0 行的日结记录。raw 已删空 → 0 是真实值，不是伪造；
// restore-zero-day 会把备份写回并用真实日结重算该日。
routerAdd('POST', '/api/test/analytics-api/zero-day', function (e) {
  var day = String(e.queryParam('day') || '');
  var time = require(__hooks + '/lib/analytics_time.js');
  if (!time.isValidDay(day)) return e.json(400, { ok: false, code: 'INVALID_DAY' });
  var dao = $app.dao();
  var from = time.utcBoundary(day);
  var to = time.utcBoundary(time.shiftDay(day, 1));
  try { dao.db().newQuery('DROP TABLE IF EXISTS page_views_zero_backup').execute(); } catch (_) { /* 不存在 */ }
  dao.db().newQuery(
    'CREATE TABLE page_views_zero_backup AS SELECT * FROM page_views'
    + ' WHERE created >= {:from} AND created < {:to}',
  ).bind({ from: from, to: to }).execute();
  var count = arrayOf(new DynamicModel({ c: 0 }));
  dao.db().newQuery('SELECT COUNT(*) AS c FROM page_views_zero_backup').all(count);
  var backedUp = count.length ? Number(count[0].c) : -1;
  dao.db().newQuery('DELETE FROM page_views WHERE created >= {:from} AND created < {:to}')
    .bind({ from: from, to: to }).execute();
  dao.db().newQuery('DELETE FROM analytics_daily WHERE day = {:day}').bind({ day: day }).execute();
  dao.db().newQuery('DELETE FROM analytics_daily_dimensions WHERE day = {:day}').bind({ day: day }).execute();
  var now = new Date().toISOString();
  dao.db().newQuery(
    'INSERT INTO analytics_daily (id, created, updated, day, page_views, visitor_days,'
    + ' geo_resolved_views, geo_unavailable_views, geo_unresolved_views, finalized_at)'
    + ' VALUES ({:id}, {:now}, {:now}, {:day}, 0, 0, 0, 0, 0, {:now})',
  ).bind({
    id: $security.randomStringWithAlphabet(15, 'abcdefghijklmnopqrstuvwxyz0123456789'),
    now: now,
    day: day,
  }).execute();
  return e.json(200, { ok: true, day: day, backedUp: backedUp, daily: 0, dimensions: 0 });
});

routerAdd('POST', '/api/test/analytics-api/restore-zero-day', function (e) {
  var day = String(e.queryParam('day') || '');
  var time = require(__hooks + '/lib/analytics_time.js');
  var rollup = require(__hooks + '/lib/analytics_rollup.js');
  var dao = $app.dao();
  if (!time.isValidDay(day)) return e.json(400, { ok: false, code: 'INVALID_DAY' });
  var restoredRows = 0;
  try {
    var backup = arrayOf(new DynamicModel({ c: 0 }));
    dao.db().newQuery('SELECT COUNT(*) AS c FROM page_views_zero_backup').all(backup);
    restoredRows = backup.length ? Number(backup[0].c) : 0;
    if (restoredRows > 0) {
      dao.db().newQuery('INSERT INTO page_views SELECT * FROM page_views_zero_backup').execute();
    }
  } catch (_) {
    restoredRows = -1;
  }
  try { dao.db().newQuery('DROP TABLE IF EXISTS page_views_zero_backup').execute(); } catch (_) { /* 不存在 */ }
  // raw 已写回 → finalizeDay 的守卫允许重算，daily/维度行由它整体覆盖。
  var result = rollup.finalizeDay(day);
  return e.json(200, { ok: true, day: day, restoredRows: restoredRows, result: result });
});

// 2026-11-27 独立审查修复：清空分析查询的进程内缓存（查询结果 / 已发布文章索引 /
// 匿名限流桶 / 缓存统计），让「索引只构建一次」与「第 31 次 429」可确定断言。
// 只清进程内状态，不动任何数据库行。
routerAdd('POST', '/api/test/analytics-api/reset-caches', function (e) {
  var analyticsQuery = require(__hooks + '/lib/analytics_query.js');
  analyticsQuery._resetAnalyticsCaches();
  return e.json(200, { ok: true, stats: analyticsQuery._cacheStats() });
});

routerAdd('GET', '/api/test/analytics-api/cache-stats', function (e) {
  return e.json(200, require(__hooks + '/lib/analytics_query.js')._cacheStats());
});

// 模拟 analytics_meta 不可读：mode=missing 删掉单例行；mode=table 把表改名，
// 让 analytics_rollup.readMeta 真实抛错。range=all 必须 503 META_UNAVAILABLE，
// 绝不能静默退化成「今天 1 天」。
routerAdd('POST', '/api/test/analytics-api/break-meta', function (e) {
  var mode = String(e.queryParam('mode') || 'missing');
  var dao = $app.dao();
  if (mode === 'table') {
    var renamed = false;
    try {
      dao.db().newQuery('ALTER TABLE analytics_meta RENAME TO analytics_meta_broken').execute();
      renamed = true;
    } catch (_) {
      renamed = false;
    }
    return e.json(200, { ok: true, mode: mode, renamed: renamed });
  }
  dao.db().newQuery('DELETE FROM analytics_meta').execute();
  return e.json(200, { ok: true, mode: 'missing' });
});

routerAdd('POST', '/api/test/analytics-api/restore-meta', function (e) {
  var dao = $app.dao();
  var time = require(__hooks + '/lib/analytics_time.js');
  // 表被改名时先恢复（表不存在时 SQLite 会报错，忽略即可）。
  try {
    dao.db().newQuery('ALTER TABLE analytics_meta_broken RENAME TO analytics_meta').execute();
  } catch (_) { /* 未改名 */ }
  var today = time.localDay(new Date());
  var yesterday = time.shiftDay(today, -1);
  var sourceMinDay = time.shiftDay(today, -150);
  var now = new Date().toISOString();
  var count = arrayOf(new DynamicModel({ c: 0 }));
  dao.db().newQuery("SELECT COUNT(*) AS c FROM analytics_meta WHERE key = 'analytics'").all(count);
  if (!count.length || Number(count[0].c) === 0) {
    dao.db().newQuery(
      'INSERT INTO analytics_meta (id, created, updated, key, timezone, source_min_day,'
      + ' last_finalized_day, updated_at) VALUES ({:id}, {:now}, {:now}, {:key}, {:tz},'
      + ' {:src}, {:last}, {:now})',
    ).bind({
      id: $security.randomStringWithAlphabet(15, 'abcdefghijklmnopqrstuvwxyz0123456789'),
      now: now,
      key: 'analytics',
      tz: 'Asia/Shanghai',
      src: sourceMinDay,
      last: yesterday,
    }).execute();
  } else {
    dao.db().newQuery(
      "UPDATE analytics_meta SET source_min_day = {:src}, last_finalized_day = {:last},"
      + ' updated_at = {:now} WHERE key = {:key}',
    ).bind({ src: sourceMinDay, last: yesterday, now: now, key: 'analytics' }).execute();
  }
  return e.json(200, {
    ok: true,
    sourceMinDay: sourceMinDay,
    lastFinalizedDay: yesterday,
    meta: require(__hooks + '/lib/analytics_rollup.js').readMeta(),
  });
});

// ---------------------------------------------------------------- 历史 post_id 回填
// 模拟「post_id 迁移之前写入的历史 /posts/<slug> 行」：path 正常、post_id 为空。
// 生产部署路径是新增迁移 pb_migrations/20261127120000_backfill_page_views_post_id.pb.js
// （迁移内自带同规则实现）；这里显式调用 pb_hooks/lib/analytics_post_identity.js
// 的同一套规则并断言结果，绝不在请求路径里隐式改写历史行。
routerAdd('POST', '/api/test/analytics-api/history-post-ids', function (e) {
  var mode = String(e.queryParam('mode') || 'seed');
  var time = require(__hooks + '/lib/analytics_time.js');
  var dao = $app.dao();
  var today = time.localDay(new Date());
  var day = time.shiftDay(today, -4);

  function dayStartMs(d) {
    var parts = String(d).split('-');
    return Date.UTC(Number(parts[0]), Number(parts[1]) - 1, Number(parts[2])) - 8 * 3600000;
  }

  function stamp(ms) {
    return new Date(ms).toISOString().replace('T', ' ').slice(0, 19) + '.000Z';
  }

  function newId() {
    return $security.randomStringWithAlphabet(15, 'abcdefghijklmnopqrstuvwxyz0123456789');
  }

  function insertRow(visitorHash, path, postId, offsetMs) {
    var at = stamp(dayStartMs(day) + 9 * 3600000 + offsetMs);
    dao.db().newQuery(
      'INSERT INTO page_views (id, created, updated, path, referrer, ua_category,'
      + ' visitor_hash, event, country, region_code, city, post_id, geo_status)'
      + ' VALUES ({:id}, {:created}, {:updated}, {:path}, {:referrer}, {:ua},'
      + ' {:vh}, {:event}, {:country}, {:region}, {:city}, {:postId}, {:geo})',
    ).bind({
      id: newId(),
      created: at,
      updated: at,
      path: path,
      referrer: '',
      ua: 'desktop',
      vh: visitorHash,
      event: 'pageview',
      country: 'CN',
      region: 'beijing',
      city: '',
      postId: postId || '',
      geo: 'resolved',
    }).execute();
  }

  function reportRows() {
    var rows = arrayOf(new DynamicModel({ visitor_hash: '', post_id: '' }));
    dao.db().newQuery(
      "SELECT visitor_hash, post_id FROM page_views WHERE visitor_hash LIKE 'hist-postid-%'"
      + ' ORDER BY visitor_hash ASC',
    ).all(rows);
    var report = {};
    for (var i = 0; i < rows.length; i++) {
      report[String(rows[i].visitor_hash)] = String(rows[i].post_id || '');
    }
    return report;
  }

  function postIdBySlug(slug) {
    try {
      return String(dao.findFirstRecordByFilter('posts', 'slug = {:slug}', { slug: slug }).id);
    } catch (_) {
      return '';
    }
  }

  if (mode === 'seed') {
    dao.db().newQuery("DELETE FROM page_views WHERE visitor_hash LIKE 'hist-postid-%'").execute();
    insertRow('hist-postid-published', '/posts/api-fixture-one', '', 1000);
    insertRow('hist-postid-archived', '/posts/api-fixture-archived', '', 1100);
    insertRow('hist-postid-draft', '/posts/api-fixture-draft', '', 1200);
    insertRow('hist-postid-deleted', '/posts/api-fixture-deleted', '', 1300);
    // 已有 post_id 的行绝不被改写：即使 path 的 slug 指向另一篇文章。
    insertRow('hist-postid-existing', '/posts/api-fixture-one', postIdBySlug('api-fixture-two'), 1400);
    return e.json(200, {
      ok: true,
      mode: mode,
      day: day,
      inserted: 5,
      posts: {
        published: postIdBySlug('api-fixture-one'),
        archived: postIdBySlug('api-fixture-archived'),
        draft: postIdBySlug('api-fixture-draft'),
        deleted: postIdBySlug('api-fixture-deleted'),
        existing: postIdBySlug('api-fixture-two'),
      },
    });
  }

  if (mode === 'backfill') {
    var identity = require(__hooks + '/lib/analytics_post_identity.js');
    var rollup = require(__hooks + '/lib/analytics_rollup.js');
    var result = identity.backfillPostIds(dao);
    var refinalized = [];
    var refinalizeError = '';
    // 回填后按真实日结重算受影响日期：rollup 才能把历史浏览还给文章，
    // 而不是继续停在 post/unavailable。
    if (result.updatedRows > 0) {
      var meta = rollup.readMeta();
      for (var d = 0; d < result.days.length; d++) {
        var affected = result.days[d];
        if (!time.isValidDay(affected) || affected >= today) continue;
        if (!time.isValidDay(meta.last_finalized_day) || affected > meta.last_finalized_day) continue;
        try {
          rollup.finalizeDay(affected);
          refinalized.push(affected);
        } catch (error) {
          refinalizeError = String((error && error.code) || 'ROLLUP_FAILED');
        }
      }
    }
    return e.json(200, {
      ok: true,
      mode: mode,
      day: day,
      result: result,
      report: reportRows(),
      refinalized: refinalized,
      refinalizeError: refinalizeError,
    });
  }

  return e.json(400, { ok: false, code: 'INVALID_MODE' });
});

// 模拟「排行查询失败」：只允许把 posts 表临时改名（导出后必须 500 QUERY_FAILED，
// 不能伪装成 0 行 CSV），随后恢复。白名单写死，避免测试夹具变成通用 SQL 执行器。
routerAdd('POST', '/api/test/analytics-api/break-table', function (e) {
  var table = String(e.queryParam('table') || '');
  var mode = String(e.queryParam('mode') || 'rename');
  if (table !== 'posts') {
    return e.json(400, { ok: false, code: 'INVALID_TABLE' });
  }
  var dao = $app.dao();
  if (mode === 'restore') {
    try {
      dao.db().newQuery('ALTER TABLE posts_broken RENAME TO posts').execute();
    } catch (_) { /* 未改名 */ }
    return e.json(200, { ok: true, table: table, mode: mode });
  }
  try {
    dao.db().newQuery('ALTER TABLE posts RENAME TO posts_broken').execute();
  } catch (_) { /* 已改名 */ }
  return e.json(200, { ok: true, table: table, mode: mode });
});

// 追加 N 个不同的非文章 path（每个 1 次浏览），用于验证 CSV 10000 行上限。
// 该日必须落在被测窗口内，且只在截断测试之前调用（会改变当日总量）。
routerAdd('POST', '/api/test/analytics-api/seed-export-paths', function (e) {
  var day = String(e.queryParam('day') || '');
  var count = Number(e.queryParam('count') || 0);
  var time = require(__hooks + '/lib/analytics_time.js');
  var dao = $app.dao();
  var parts = String(day).split('-');
  var baseMs = Date.UTC(Number(parts[0]), Number(parts[1]) - 1, Number(parts[2])) - 8 * 3600000;

  function stamp(ms) {
    return new Date(ms).toISOString().replace('T', ' ').slice(0, 19) + '.000Z';
  }

  var inserted = 0;
  var batchSize = 20;
  var n = 0;
  while (n < count) {
    var size = count - n;
    if (size > batchSize) size = batchSize;
    var sql = 'INSERT INTO page_views (id, created, updated, path, referrer, ua_category,'
      + ' visitor_hash, event, country, region_code, city, post_id, geo_status) VALUES ';
    var params = {};
    for (var b = 0; b < size; b++) {
      var index = n + b;
      if (b > 0) sql += ',';
      var prefix = 'p' + b + '_';
      sql += '({:' + prefix + 'id}, {:' + prefix + 'created}, {:' + prefix + 'updated},'
        + ' {:' + prefix + 'path}, {:' + prefix + 'referrer}, {:' + prefix + 'ua},'
        + ' {:' + prefix + 'vh}, {:' + prefix + 'event}, {:' + prefix + 'country},'
        + ' {:' + prefix + 'region}, {:' + prefix + 'city}, {:' + prefix + 'postId},'
        + ' {:' + prefix + 'geo})';
      var at = stamp(baseMs + 8 * 3600000 + index * 1000);
      params[prefix + 'id'] = $security.randomStringWithAlphabet(15, 'abcdefghijklmnopqrstuvwxyz0123456789');
      params[prefix + 'created'] = at;
      params[prefix + 'updated'] = at;
      params[prefix + 'path'] = '/truncated/' + String(index);
      params[prefix + 'referrer'] = '';
      params[prefix + 'ua'] = 'desktop';
      params[prefix + 'vh'] = 'export-' + day + '-' + index;
      params[prefix + 'event'] = 'pageview';
      params[prefix + 'country'] = 'CN';
      params[prefix + 'region'] = 'beijing';
      params[prefix + 'city'] = '';
      params[prefix + 'postId'] = '';
      params[prefix + 'geo'] = 'resolved';
    }
    dao.db().newQuery(sql).bind(params).execute();
    inserted += size;
    n += size;
  }

  var totals = arrayOf(new DynamicModel({ total: 0 }));
  dao.db().newQuery("SELECT COUNT(*) AS total FROM page_views WHERE path LIKE '/truncated/%'").all(totals);
  return e.json(200, {
    ok: true,
    day: day,
    requested: count,
    inserted: inserted,
    truncatedRows: totals.length ? Number(totals[0].total) : -1,
  });
});
})();
