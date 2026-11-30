'use strict';

const mailCrypto = require('./mail_crypto.js');
const analyticsContract = require('./analytics_contract.js');
const analyticsSchema = require('./analytics_schema.js');

const RATE_LIMIT_PER_MIN = 60;
const STATS_RATE_LIMIT_PER_MIN = 30; // blogStats 查询接口限制更严格
const WINDOW_MS = 60 * 1000;

const rateBuckets = globalThis.statsRateBuckets || (globalThis.statsRateBuckets = {});
const lastCleanupRef = globalThis.statsLastCleanup || (globalThis.statsLastCleanup = { t: Date.now() });

// 2026-11-26 Task 2 复审（设计 §8）：公开国家热度只给离散等级，不给任何国家级
// 精确计数。阈值固定、不随当前最大值动态计算：
//   * max(views, visitorDays) < 5 → 不披露（由 analytics_contract.publicCountry 抑制）；
//   * 5..49 → low，50..499 → medium，>=500 → high。
// 用 max 而不是单看 views：抑制门槛本来就取两者较大者，用同一口径避免出现
// 「views=2 / visitorDays=5 被披露却落在 low 以下」的空档，也保证等级单调。
const COUNTRY_LEVEL_LOW_MIN = 5;
const COUNTRY_LEVEL_MEDIUM_MIN = 50;
const COUNTRY_LEVEL_HIGH_MIN = 500;

function publicCountryLevel(views, visitorDays) {
  const v = typeof views === 'number' && isFinite(views) && views > 0 ? Math.floor(views) : 0;
  const u = typeof visitorDays === 'number' && isFinite(visitorDays) && visitorDays > 0
    ? Math.floor(visitorDays)
    : 0;
  const largest = v > u ? v : u;
  if (largest >= COUNTRY_LEVEL_HIGH_MIN) return 'high';
  if (largest >= COUNTRY_LEVEL_MEDIUM_MIN) return 'medium';
  if (largest >= COUNTRY_LEVEL_LOW_MIN) return 'low';
  return '';
}

function maybeCleanupBuckets() {
  const now = Date.now();
  if (now - lastCleanupRef.t < 5 * 60 * 1000) return;
  lastCleanupRef.t = now;
  for (const key of Object.keys(rateBuckets)) {
    const bucket = rateBuckets[key];
    if (!bucket || bucket.length === 0 || now - bucket[bucket.length - 1] > WINDOW_MS) {
      delete rateBuckets[key];
    }
  }
}

function isRateLimited(key, maxAttempts) {
  maybeCleanupBuckets();
  const now = Date.now();
  const bucket = rateBuckets[key] || (rateBuckets[key] = []);
  while (bucket.length > 0 && now - bucket[0] > WINDOW_MS) bucket.shift();
  if (bucket.length >= maxAttempts) return true;
  bucket.push(now);
  return false;
}

function getHeader(e, name) {
  try {
    return e.request().header.get(name) || '';
  } catch (_) {
    return '';
  }
}

function getClientIP(e) {
  try {
    return require('./client_ip.js').clientIp(e);
  } catch (_) {
    return '';
  }
}

function readBody(e) {
  try {
    const raw = readerToString(e.request().body, 4097);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    return parsed;
  } catch (_) {
    return {};
  }
}

function classifyUA(ua) {
  const value = (ua || '').toLowerCase();
  if (/bot|spider|crawl|slurp|curl|wget|python|headless|scrapy/.test(value)) return 'bot';
  if (/ipad|tablet/.test(value)) return 'tablet';
  if (/mobi|android|iphone|ipod/.test(value)) return 'mobile';
  return 'desktop';
}

// 路径长度上限（与旧实现一致，显式命名）。
const MAX_PATH_LENGTH = 200;

// 允许的路径字符集白名单（2026-10-14 渗透测试 #9 修复；旧实现在 :71-76 只做
// 长度/前缀/`..`/反斜杠校验，<b>hi</b>、\x00、任意文本都能写进公开 topPages）。
//   * RFC 3986 unreserved（A-Za-z0-9 - . _ ~）与 sub-delims/:/@（!$&'()*+,;=:@）
//   * 路径分隔符 /、百分号编码引导符 %（另由 PATH_BAD_ESCAPE_PATTERN 要求后接两位十六进制）
//   * 查询/片段分隔符 ? #（location.pathname 不含它们，extractPostSlug 也会剥离，放行无害）
//   * CJK 汉字 / 日文假名 / 韩文音节的"原字符"：浏览器 location.pathname 通常已把非 ASCII
//     百分号编码为 %XX，但直接放行这些码位不会引入 HTML 注入面（< > " ' 反引号 与全部
//     控制字符都不在集合内），却能避免误伤 /tags/中文 这类路由。
// 明确拒绝：空白（含 \t \n \u3000）、\x00-\x1f、\x7f、< > " ` \ { } | ^ 等。
const PATH_ALLOWED_PATTERN = /^[A-Za-z0-9\-._~!$&'()*+,;=:@\/%?#\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\uac00-\ud7af]+$/;
// 每个 % 必须是合法百分号编码引导：浏览器只会产出 %XX，裸 % 或 %zz 一律拒绝。
const PATH_BAD_ESCAPE_PATTERN = /%(?![0-9A-Fa-f]{2})/;

function isValidPath(path) {
  if (typeof path !== 'string' || path.length === 0 || path.length > MAX_PATH_LENGTH) return false;
  if (path[0] !== '/' || path.startsWith('//')) return false;
  if (path.includes('..') || path.includes('\\')) return false;
  if (!PATH_ALLOWED_PATTERN.test(path)) return false;
  if (PATH_BAD_ESCAPE_PATTERN.test(path)) return false;
  return true;
}

// 2026-11-26 Task 2：先把完整上报值（可含 ?/#）按既有白名单校验，再规范为站内
// pathname：移除 query 与 fragment 及其后的全部内容。校验必须在规范化之前，
// 否则 `/%zz?x`、`//evil.example/path` 这类非法输入会被剥离后的合法前缀掩盖。
// 返回 '' 表示不可接受；调用方必须返回 INVALID_PATH，绝不静默丢弃或写成别的路径。
function normalizePath(rawPath) {
  if (!isValidPath(rawPath)) return '';
  const path = String(rawPath);
  let cut = path.length;
  const query = path.indexOf('?');
  if (query !== -1 && query < cut) cut = query;
  const fragment = path.indexOf('#');
  if (fragment !== -1 && fragment < cut) cut = fragment;
  return path.slice(0, cut);
}

function validTargetShape(value) {
  return typeof value === 'string'
    && value === value.trim()
    && value.length >= 1
    && value.length <= 500
    && /^https?:\/\/[^\s\u0000-\u001f]+$/i.test(value);
}

function isVisibleFriendTarget(dao, target) {
  try {
    return !!dao.findFirstRecordByFilter(
      'friend_links',
      'status = "show" && url = {:target}',
      { target: target },
    );
  } catch (_) {
    return false;
  }
}

// 公开页面榜（/api/blog-stats topPages）的匿名最小披露阈值：
// 必须同时满足总浏览量 >= 5 且独立访客日 >= 3，防止单发/单 IP 刷榜污染公开榜单。
const PUBLIC_TOP_PAGE_MIN_VIEWS = 5;
const PUBLIC_TOP_PAGE_MIN_VISITORS = 3;
// 公开来源榜匿名最小阈值：防止单发伪造 Referrer 污染公开来源榜。
const PUBLIC_TOP_REFERRER_MIN_VIEWS = 3;
const PUBLIC_TOP_REFERRER_MIN_VISITORS = 2;

// 站内合法静态公开路由白名单（与 astro/src/pages 公开页一一对应，均已去除尾部斜杠）。
// 仅白名单静态页、已发布文章（/posts/<slug>）与已存在标签（/tags/<slug>）允许落库 page_views
// 并进入公开统计，杜绝任意自造路径（如 /zq1745a）写入 page_views 或挤占 topPages。
const ALLOWED_STATIC_PATHS = {
  '/': true,
  '/posts': true,
  '/tags': true,
  '/archive': true,
  '/about': true,
  '/stats': true,
  '/status': true,
  '/links': true,
  '/guestbook': true,
  '/gallery': true,
  '/projects': true,
  '/subscribe': true,
};

function isAllowedStaticPath(path) {
  return !!ALLOWED_STATIC_PATHS[path];
}

function safeReferrerOrigin(value) {
  if (typeof value !== 'string') return '';
  var source = value.trim();
  if (!source || /[\u0000-\u001f\u007f]/.test(source)) return '';
  var match = /^(https?):\/\/([^\/?#\\\s]+)(?:[\/?#]|$)/i.exec(source);
  if (!match || !match[2] || match[2].indexOf('@') !== -1) return '';
  var hostPort = match[2].toLowerCase();
  var host = hostPort;
  var colon = hostPort.indexOf(':');
  if (colon !== -1) host = hostPort.slice(0, colon);
  // 拒绝单段主机名（如 https://x）、localhost 与 RFC 2606 保留 .invalid 探测域名
  if (!host || host.indexOf('.') === -1) return '';
  if (host === 'localhost' || host.endsWith('.invalid') || host === 'invalid') return '';
  var origin = match[1].toLowerCase() + '://' + hostPort;
  return origin.length <= 500 ? origin : '';
}

function visitorHash(ip, userAgent, day) {
  return mailCrypto.hashPrivate('stats-visitor-day', ip + '|' + userAgent + '|' + day);
}

function todayString() {
  const now = new Date();
  return now.getFullYear()
    + '-' + String(now.getMonth() + 1).padStart(2, '0')
    + '-' + String(now.getDate()).padStart(2, '0');
}

function rangeStart(range) {
  const days = range === '7d' ? 7 : 30;
  const value = new Date(Date.now() - days * 24 * 60 * 60 * 1000);
  return value.toISOString().replace('T', ' ').slice(0, 19);
}

function queryRows(sql, params, shape) {
  const rows = arrayOf(new DynamicModel(shape));
  $app.dao().db().newQuery(sql).bind(params).all(rows);
  return rows;
}

function isAdminRequest(e) {
  try {
    const info = $apis.requestInfo(e);
    const auth = info && (info.auth || info.authRecord);
    if (!auth) return false;
    const role = String(auth.get('role') || '').trim();
    return role === 'admin' || role === 'super_admin';
  } catch (_) {
    return false;
  }
}

function trackingUnavailable(e) {
  return e.json(503, { ok: false, error: 'TRACKING_UNAVAILABLE' });
}

// 归一化统计路径：剥离 ?query / #hash 与尾部多余斜杠，杜绝通过追加 query 绕过当日去重（F37）。
function normalizeTrackPath(rawPath) {
  var p = String(rawPath || '').trim();
  var q = p.indexOf('?');
  if (q !== -1) p = p.slice(0, q);
  var h = p.indexOf('#');
  if (h !== -1) p = p.slice(0, h);
  while (p.length > 1 && p.charAt(p.length - 1) === '/') p = p.slice(0, p.length - 1);
  return p || '/';
}

// 从上报 path 中提取文章 slug。path 已过 isValidPath 校验（以 / 开头、无 .. 与反斜杠）。
// 容忍查询参数/哈希与尾部斜杠；非 /posts/<slug> 或 slug 中含多级路径时返回 ''。
// 仅用字符串操作（JSVM 禁用部分原生数组方法，见项目已知陷阱）。
function extractPostSlug(path) {
  var p = normalizeTrackPath(path);
  var prefix = '/posts/';
  if (p.indexOf(prefix) !== 0) return '';
  var slug = p.slice(prefix.length);
  if (!slug || slug.indexOf('/') !== -1) return '';
  return slug;
}

// 2026-11-16 渗透测试 #24：只有「存在且已发布」的文章才允许计数。
// 旧实现按 slug 查 posts（不看 status），匿名请求可以把草稿/归档甚至已删除
// 文章的历史 slug 刷出浏览量。slug 可能是 URL 编码形式（浏览器 location.pathname
// 对非 ASCII 会编码），先试原样再试解码；两者都查不到或不是 published 一律返回 null。
//
// 2026-11-26 Task 2 澄清（不放宽采集）：新事件只有在文章 published 时才写
// page_views（含 post_id）；draft / archived / 未知 slug 一律不写 page_views、
// 不增 posts.views。历史已下架文章的唯一归属来源是「删除/下架前已存在的 raw 行」，
// 由 Task 3 回填并汇总进 post:unavailable —— 不扩大新的匿名采集面。
function findPublishedPostBySlug(slug) {
  if (!slug) return null;
  var dao = $app.dao();
  var candidates = [slug];
  var decoded = null;
  try {
    decoded = decodeURIComponent(slug);
  } catch (_) {
    decoded = null;
  }
  if (decoded && decoded !== slug) candidates.push(decoded);
  for (var i = 0; i < candidates.length; i++) {
    try {
      var post = dao.findFirstRecordByFilter(
        'posts',
        'slug = {:slug} && status = "published"',
        { slug: candidates[i] },
      );
      if (post) return post;
    } catch (_) {}
  }
  return null;
}

function extractTagSlug(path) {
  var p = normalizeTrackPath(path);
  var prefix = '/tags/';
  if (p.indexOf(prefix) !== 0) return '';
  var slug = p.slice(prefix.length);
  if (!slug || slug.indexOf('/') !== -1) return '';
  return slug;
}

function findTagBySlug(slug) {
  if (!slug) return null;
  var dao = $app.dao();
  var candidates = [slug];
  var decoded = null;
  try {
    decoded = decodeURIComponent(slug);
  } catch (_) {
    decoded = null;
  }
  if (decoded && decoded !== slug) candidates.push(decoded);
  for (var i = 0; i < candidates.length; i++) {
    try {
      var tag = dao.findFirstRecordByFilter(
        'tags',
        'slug = {:slug}',
        { slug: candidates[i] },
      );
      if (tag) return tag;
    } catch (_) {}
  }
  return null;
}

// 校验并规范化可公开统计的站内路径：
//   1) 站内静态公开路由白名单（/、/posts、/about 等）
//   2) 已发布文章 /posts/<slug>（统一规范为记录自身 slug，消除 /posts/%31 编码重复）
//   3) 已存在标签 /tags/<slug>
// 其余任意自造路径（如 /zq1745a、草稿/下架文章）一律返回 allowed: false。
function resolveAllowedPagePath(rawNormalizedPath) {
  var p = normalizeTrackPath(rawNormalizedPath);
  if (isAllowedStaticPath(p)) {
    return { allowed: true, canonicalPath: p, post: null };
  }
  var postSlug = extractPostSlug(p);
  if (postSlug) {
    var post = findPublishedPostBySlug(postSlug);
    if (!post) return { allowed: false, canonicalPath: '', post: null };
    var canonicalSlug = String(post.get('slug') || postSlug);
    return { allowed: true, canonicalPath: '/posts/' + canonicalSlug, post: post };
  }
  var tagSlug = extractTagSlug(p);
  if (tagSlug) {
    var tag = findTagBySlug(tagSlug);
    if (!tag) return { allowed: false, canonicalPath: '', post: null };
    var canonicalTagSlug = String(tag.get('slug') || tagSlug);
    return { allowed: true, canonicalPath: '/tags/' + canonicalTagSlug, post: null };
  }
  return { allowed: false, canonicalPath: '', post: null };
}

// 集合是否有某字段：迁移未应用的精简夹具环境里 post_id / geo_status 不存在，
// 未知字段写入会让整条事件保存失败，因此只在字段真实存在时写入。
function hasField(collection, name) {
  try {
    return !!collection.schema.getFieldByName(name);
  } catch (_) {
    return false;
  }
}

// 同一 visitor 的每日去重：visitor_hash 本身按日轮换（见 visitorHash），
// 因此「同一 visitor_hash + 同一 path 已有 pageview」等价于当天已计过一次。
// 查询失败时按"已计数"处理：宁可少计一次，也不重复放大浏览量。
function hasExistingPageView(dao, visitorHashValue, path) {
  try {
    var rows = dao.findRecordsByFilter(
      'page_views',
      'visitor_hash = {:hash} && path = {:path} && event = "pageview"',
      '',
      1,
      0,
      { hash: visitorHashValue, path: path },
    );
    return rows.length > 0;
  } catch (_) {
    return true;
  }
}

// 2026-11-27 F37 修复：友链点击按 visitor_hash + target 当日去重。
function hasExistingLinkClick(dao, visitorHashValue, target) {
  try {
    var rows = dao.findRecordsByFilter(
      'page_views',
      'visitor_hash = {:hash} && target = {:target} && event = "link_click"',
      '',
      1,
      0,
      { hash: visitorHashValue, target: target },
    );
    return rows.length > 0;
  } catch (_) {
    return true;
  }
}

// 持久化限流（security_rate_policies 的 view_ip 策略键）。
// 模块缺失只可能出现在只复制部分 lib 的精简夹具环境；此时回退到旧内存桶，
// 保持既有测试契约。模块存在但策略降级/写失败时 fail-closed（503）。
function checkPersistentViewRate(ip) {
  var securityRate;
  try {
    securityRate = require('./security_rate_limit.js');
  } catch (_) {
    return { available: false };
  }
  var subject = ip;
  try {
    subject = securityRate.normalizeIp(ip);
  } catch (_) {
    subject = ip;
  }
  var decision = null;
  try {
    $app.dao().runInTransaction(function (txDao) {
      decision = securityRate.consume(txDao, {
        nowMs: Date.now(),
        entries: [{ policyKey: 'view_ip', subject: subject }],
      });
    });
  } catch (_) {
    return { available: true, failed: true };
  }
  if (!decision || typeof decision.allowed !== 'boolean') return { available: true, failed: true };
  return {
    available: true,
    allowed: decision.allowed,
    retryAfterSeconds: decision.retryAfterSeconds || 1,
  };
}

function trackView(e) {
  const ip = getClientIP(e);
  if (!ip) return trackingUnavailable(e);

  // 2026-11-16 渗透测试 #24：匿名上报纳入持久化限流（view_ip 策略键）。
  const persistentRate = checkPersistentViewRate(ip);
  if (persistentRate.available) {
    if (persistentRate.failed) return trackingUnavailable(e);
    if (!persistentRate.allowed) {
      return e.json(429, { ok: false, error: 'RATE_LIMITED' });
    }
  } else {
    // 精简夹具环境没有 security_rate_limit.js：保留旧内存桶兜底。
    let rateSubject;
    try {
      rateSubject = mailCrypto.hashPrivate('stats-rate-ip', ip);
    } catch (_) {
      return trackingUnavailable(e);
    }
    if (isRateLimited('tv:' + rateSubject, RATE_LIMIT_PER_MIN)) {
      return e.json(429, { ok: false, error: 'RATE_LIMITED' });
    }
  }

  const body = readBody(e);
  const rawPath = typeof body.path === 'string' ? body.path.trim() : '';
  // 2026-11-26 Task 2 + 2026-11-27 F37：先校验完整上报值（可含 ?/#），再剥离 query/fragment 与尾部斜杠。
  // 规范化之后的 pathname 才是落库、去重与文章解析的唯一口径。
  const validatedPath = normalizePath(rawPath);
  if (!validatedPath) {
    return e.json(400, { ok: false, error: 'INVALID_PATH' });
  }
  const path = normalizeTrackPath(validatedPath);

  if (path.startsWith('/admin') || path.startsWith('/api') || path.startsWith('/_')) {
    return e.json(202, { ok: true });
  }

  const event = body.event === 'link_click' ? 'link_click' : 'pageview';
  let target = '';
  if (event === 'link_click') {
    target = body.target;
    if (!validTargetShape(target) || !isVisibleFriendTarget($app.dao(), target)) {
      return e.json(400, { ok: false, error: 'INVALID_TARGET' });
    }
  }

  const referrer = safeReferrerOrigin(body.referrer);
  const userAgent = getHeader(e, 'User-Agent');
  const category = classifyUA(userAgent);
  let visitorHashValue;
  try {
    visitorHashValue = visitorHash(ip, userAgent, todayString());
  } catch (_) {
    return trackingUnavailable(e);
  }

  // 2026-11-30 复测加固：全路径统一收口为站内白名单静态页、已发布文章或已存在标签。
  // 任意自造路径（如 /zq1745a）、草稿/归档/不存在的 slug：返回前端兼容的 202，
  // 不写 page_views、不增 totalViews/todayViews/posts.views，杜绝污染公开统计榜。
  let post = null;
  let canonicalPath = path;
  if (event === 'pageview') {
    const resolved = resolveAllowedPagePath(path);
    if (!resolved.allowed) return e.json(202, { ok: true });
    canonicalPath = resolved.canonicalPath;
    post = resolved.post;
  } else {
    const resolvedLinkPath = resolveAllowedPagePath(path);
    canonicalPath = resolvedLinkPath.allowed ? resolvedLinkPath.canonicalPath : '/links';
  }

  // 访客地理（仅 pageview 解析，link_click 复用意义不大且省一次内网调用）。
  // 在事务外解析，避免内网调用占用写事务。status 由 stats_geo 显式给出：
  // resolved / unavailable（GeoIP 未配置或 MMDB degraded）/ unresolved（已配置但失败）。
  // cacheKey 传当日轮换的 visitor hash：GeoLite2 结果按它做进程内短 TTL 缓存，
  // 既不缓存原始 IP，也不把缓存写进数据库。
  let geo = null;
  if (event === 'pageview') {
    try {
      geo = require('./stats_geo.js').resolve(e, ip, visitorHashValue);
    } catch (_) {
      geo = null;
    }
  }

  try {
    $app.dao().runInTransaction(function (txDao) {
      // 同一 visitor 当天对同一友链目标只计一次点击（F37）。
      if (event === 'link_click' && hasExistingLinkClick(txDao, visitorHashValue, target)) {
        return;
      }

      // 同一 visitor 当天对同一归一化 path 只计一次浏览量；page_views 全量行仍保留，
      // 供 /api/blog-stats 的 totalViews/topPages 使用（限流已约束写入速率）。
      // 走到这里时 post 一定是 published（draft/archived/未知 slug 已在事务外返回），
      // 因此 posts.views 的累计口径与旧实现完全一致。
      var alreadyCounted = false;
      if (post) alreadyCounted = hasExistingPageView(txDao, visitorHashValue, canonicalPath);

      const collection = txDao.findCollectionByNameOrId('page_views');
      const record = new Record(collection);
      record.set('path', canonicalPath);
      record.set('referrer', referrer);
      record.set('ua_category', category);
      record.set('visitor_hash', visitorHashValue);
      record.set('event', event);
      if (event === 'link_click') record.set('target', target);
      // Task 2：published 文章的新事件记录归属；迁移未应用的精简夹具里没有该字段，
      // 未知字段写入会让整条事件保存失败，因此先探测字段是否真实存在。
      if (post && hasField(collection, 'post_id')) record.set('post_id', post.id);
      if (geo && geo.country) {
        record.set('country', geo.country);
        record.set('region_code', geo.region_code || '');
        record.set('city', geo.city || '');
      }
      // geo_status 只写 schema 白名单里的值：迁移没应用时字段不存在（hasField
      // 为 false），解析结果异常时也不会写入未定义枚举污染历史数据。
      if (geo && geo.status && hasField(collection, 'geo_status')
        && analyticsSchema.isGeoStatus(geo.status)) {
        record.set('geo_status', geo.status);
      }
      txDao.saveRecord(record);

      if (post && !alreadyCounted) {
        // 2026-11-27 F37 修复：原子 SQL 自增 views，避免 saveRecord 覆写 posts.updated。
        txDao.db()
          .newQuery('UPDATE posts SET views = COALESCE(views, 0) + 1 WHERE id = {:id}')
          .bind({ id: post.id })
          .execute();
      }
    });
  } catch (_) {
    console.error('[stats][STATS_TRACK_SAVE_FAILED]');
    return trackingUnavailable(e);
  }

  return e.json(202, { ok: true });
}

function blogStats(e) {
  // 速率限制：防止恶意刷查询接口
  const ip = getClientIP(e);
  if (ip) {
    let rateSubject;
    try {
      rateSubject = mailCrypto.hashPrivate('stats-query-ip', ip);
    } catch (_) {
      rateSubject = ip; // 降级使用原始 IP（仅内存中，不落库）
    }
    if (isRateLimited('bs:' + rateSubject, STATS_RATE_LIMIT_PER_MIN)) {
      return e.json(429, { ok: false, error: 'RATE_LIMITED' });
    }
  }

  const range = e.queryParam('range') === '7d' ? '7d' : '30d';
  const wantGeo = e.queryParam('geo') === '1';
  const adminRequest = isAdminRequest(e);
  const wantDetail = e.queryParam('detail') === '1' && adminRequest;

  // 聚合结果 60s 进程缓存：page_views 的 COUNT DISTINCT 全表扫描随数据量增长，
  // /stats 页与首页 StatusMini 重复查询直接命中内存。detail 结果含管理视角数据，
  // 与公开结果分键存放，缓存 key 携带 admin 标记防串。
  const cacheKey = range + '|' + (wantGeo ? 'g1' : 'g0') + '|' + (wantDetail ? 'd1' : 'd0') + (adminRequest ? '|a1' : '|a0');
  const queryCache = globalThis.statsQueryResultCache || (globalThis.statsQueryResultCache = {});
  const cached = queryCache[cacheKey];
  if (cached && cached.expiry > Date.now()) {
    return e.json(200, cached.data);
  }

  const from = rangeStart(range);
  const todayFrom = new Date(new Date().setHours(0, 0, 0, 0))
    .toISOString().replace('T', ' ').slice(0, 19);

  try {
    // 合并基础统计查询：totalViews, todayViews, uniqueVisitors
    const baseStatsRows = queryRows(
      `SELECT 
        COUNT(*) AS total_views,
        COALESCE(SUM(CASE WHEN created >= {:todayFrom} THEN 1 ELSE 0 END), 0) AS today_views,
        COUNT(DISTINCT visitor_hash) AS unique_visitors
      FROM page_views 
      WHERE event = {:ev} AND created >= {:from}`,
      { ev: 'pageview', from: from, todayFrom: todayFrom }, 
      { total_views: 0, today_views: 0, unique_visitors: 0 });

    const baseStats = baseStatsRows[0] || { total_views: 0, today_views: 0, unique_visitors: 0 };

    const dailyRaw = queryRows(
      'SELECT DATE(created, \'localtime\') AS d, COUNT(*) AS c FROM page_views WHERE event = {:ev} AND created >= {:from} GROUP BY DATE(created, \'localtime\') ORDER BY d ASC',
      { ev: 'pageview', from: from }, { d: '', c: 0 });
    // 2026-11-30 复测加固：topPages 读取侧按规范路径归并，并严格校验白名单/已发布文章，
    // 清除历史脏路径（?query、/posts/%31、自造 /zq1745a、已下架文章）；匿名访问额外施加
    // 最小浏览量 + 独立访客日门槛（k-匿名），杜绝单发/单 IP 挤榜。
    const pageRows = queryRows(
      'SELECT path, visitor_hash, COUNT(*) AS c FROM page_views WHERE event = {:ev} AND created >= {:from} GROUP BY path, visitor_hash',
      { ev: 'pageview', from: from }, { path: '', visitor_hash: '', c: 0 });
    const resolveMemo = {};
    const pageBuckets = {};
    for (let i = 0; i < pageRows.length; i++) {
      const row = pageRows[i];
      const norm = normalizeTrackPath(row.path);
      let resolved = resolveMemo[norm];
      if (!resolved) {
        resolved = resolveAllowedPagePath(norm);
        resolveMemo[norm] = resolved;
      }
      if (!resolved.allowed) continue;
      const key = resolved.canonicalPath;
      let bucket = pageBuckets[key];
      if (!bucket) {
        bucket = { path: key, views: 0, visitors: {}, uv: 0 };
        pageBuckets[key] = bucket;
      }
      bucket.views += Number(row.c || 0);
      const vh = String(row.visitor_hash || '');
      if (vh && !bucket.visitors[vh]) {
        bucket.visitors[vh] = true;
        bucket.uv += 1;
      }
    }
    const topPages = [];
    const pageKeys = Object.keys(pageBuckets);
    for (let i = 0; i < pageKeys.length; i++) {
      const bucket = pageBuckets[pageKeys[i]];
      if (!adminRequest && (bucket.views < PUBLIC_TOP_PAGE_MIN_VIEWS || bucket.uv < PUBLIC_TOP_PAGE_MIN_VISITORS)) {
        continue;
      }
      const item = { path: bucket.path, views: bucket.views };
      let insertAt = topPages.length;
      for (let j = 0; j < topPages.length; j++) {
        if (item.views > topPages[j].views || (item.views === topPages[j].views && item.path < topPages[j].path)) {
          insertAt = j;
          break;
        }
      }
      topPages.splice(insertAt, 0, item);
      if (topPages.length > 10) topPages.pop();
    }

    const refRows = queryRows(
      'SELECT referrer, COUNT(*) AS c, COUNT(DISTINCT visitor_hash) AS uv FROM page_views WHERE event = {:ev} AND referrer != \'\' AND created >= {:from} GROUP BY referrer ORDER BY c DESC LIMIT 30',
      { ev: 'pageview', from: from }, { referrer: '', c: 0, uv: 0 });
    const topReferrers = [];
    for (let i = 0; i < refRows.length; i++) {
      const row = refRows[i];
      const safeRef = safeReferrerOrigin(String(row.referrer || ''));
      if (!safeRef) continue;
      const views = Number(row.c || 0);
      const uv = Number(row.uv || 0);
      if (!adminRequest && (views < PUBLIC_TOP_REFERRER_MIN_VIEWS || uv < PUBLIC_TOP_REFERRER_MIN_VISITORS)) {
        continue;
      }
      topReferrers.push({ referrer: safeRef, views: views });
      if (topReferrers.length >= 10) break;
    }

    const response = {
      range: range,
      totalViews: Number(baseStats.total_views || 0),
      todayViews: Number(baseStats.today_views || 0),
      uniqueVisitors: Number(baseStats.unique_visitors || 0),
      daily: dailyRaw.map((row) => ({ date: String(row.d), views: Number(row.c) })),
      topPages: topPages,
      topReferrers: topReferrers,
    };

    if (wantDetail) {
      const uaRaw = queryRows(
        'SELECT ua_category, COUNT(*) AS c FROM page_views WHERE event = {:ev} AND created >= {:from} GROUP BY ua_category ORDER BY c DESC',
        { ev: 'pageview', from: from }, { ua_category: '', c: 0 });
      response.detail = {
        uaCategories: uaRaw.map((row) => ({
          category: String(row.ua_category),
          views: Number(row.c),
        })),
      };
    }

    // 访客地理聚合（geo=1 时对所有用户开放；只返回国家级聚合，绝不返回
    // visitor_hash、单条记录、地区计数或城市字段 —— F26/R8/L2 + 设计 §8）。
    if (wantGeo) {
      const countryRaw = queryRows(
        "SELECT country, COUNT(*) AS c, COUNT(DISTINCT visitor_hash) AS uv FROM page_views WHERE event = {:ev} AND created >= {:from} AND country != '' GROUP BY country ORDER BY country ASC",
        { ev: 'pageview', from: from }, { country: '', c: 0, uv: 0 });
      const countries = [];
      for (let i = 0; i < countryRaw.length; i++) {
        const row = countryRaw[i];
        const disclosed = analyticsContract.publicCountry({
          key: String(row.country),
          views: Number(row.c),
          visitorDays: Number(row.uv),
        });
        if (!disclosed) continue;
        const level = publicCountryLevel(disclosed.views, disclosed.visitorDays);
        if (!level) continue;
        const entry = { country: disclosed.key, level: level };
        // 固定按国家代码升序插入（不用原生 sort，保持 PB JSVM 兼容约定）。
        let insertAt = countries.length;
        for (let j = 0; j < countries.length; j++) {
          if (entry.country < countries[j].country) { insertAt = j; break; }
        }
        countries.splice(insertAt, 0, entry);
      }
      response.geo = { countries: countries };
    }

    queryCache[cacheKey] = { expiry: Date.now() + 60 * 1000, data: response };
    return e.json(200, response);
  } catch (_) {
    console.error('[stats][STATS_QUERY_FAILED]');
    return e.json(500, { ok: false, error: 'QUERY_FAILED' });
  }
}

function friendLinkStats(e) {
  const from = rangeStart('30d');
  try {
    const rows = queryRows(
      'SELECT pv.target, COUNT(*) AS clicks '
        + 'FROM page_views pv '
        + "INNER JOIN friend_links fl ON fl.url = pv.target AND fl.status = 'show' "
        + "WHERE pv.event = 'link_click' "
        + "AND pv.target != '' "
        + 'AND pv.created >= {:from} '
        + 'GROUP BY pv.target '
        + 'ORDER BY clicks DESC, pv.target ASC '
        + 'LIMIT 10',
      { from: from },
      { target: '', clicks: 0 },
    );
    return e.json(200, {
      range: '30d',
      top: rows.map((row) => ({
        target: String(row.target),
        clicks: Number(row.clicks),
      })),
    });
  } catch (_) {
    console.error('[stats][FRIEND_STATS_QUERY_FAILED]');
    return trackingUnavailable(e);
  }
}

// ---------------------------------------------------------------- 调度与保留

// Task 3：唯一的分析调度入口（stats_track.pb.js 的 analytics-daily-finalize 只调它）。
//
// 顺序固定且不可交换：先 backfill 把连续水位日结到昨天，再受保护地清理
// today-89 之前的原始事件。清理必须先看到「已日结」的水位证明，否则宁可一行
// 都不删；顺序反了就等于把「清理未汇总原始数据」重新打开。
//
// 进程内布尔锁只防同一进程的 cron 重入（上一轮尚未结束又被触发）：
//   * 放在 globalThis，不落库、不持久化，进程重启自动消失；
//   * finally 无条件释放：任何一天回填失败都不会让下一轮调度永久停摆；
//   * 重入直接 skip，不并发执行，也不排队堆积出第二份负载。
// 日志只写固定 stage / 结果 / 安全 code：rollup 模块已把内部异常折成固定 code，
// 这里也绝不拼接 error.message（可能带 SQL 片段、约束名或行内容）、raw IP、
// visitor_hash 或原始行。
const ANALYTICS_DAILY_LOCK_KEY = '__analyticsDailyFinalizeRunning';
const ANALYTICS_DAILY_LOG_TAG = '[analytics-rollup]';

function safeRollupCode(error) {
  if (error && typeof error.code === 'string' && error.code) return error.code;
  return 'ROLLUP_FAILED';
}

function runAnalyticsDailyFinalize(nowMs) {
  const now = typeof nowMs === 'number' && isFinite(nowMs) ? nowMs : Date.now();
  if (globalThis[ANALYTICS_DAILY_LOCK_KEY] === true) {
    console.log(ANALYTICS_DAILY_LOG_TAG + ' operation=daily-finalize result=SKIPPED_OVERLAP');
    return { ok: true, skipped: 'OVERLAP', backfill: null, retention: null };
  }

  globalThis[ANALYTICS_DAILY_LOCK_KEY] = true;
  try {
    const rollup = require('./analytics_rollup.js');
    const backfillResult = rollup.backfill(now);
    const retentionResult = rollup.retentionCleanup(now);
    console.log(
      ANALYTICS_DAILY_LOG_TAG
        + ' operation=daily-finalize result=OK'
        + ' finalized=' + Number((backfillResult && backfillResult.finalized) || 0)
        + ' deleted=' + Number((retentionResult && retentionResult.deleted) || 0),
    );
    return { ok: true, skipped: '', backfill: backfillResult, retention: retentionResult };
  } catch (error) {
    const code = safeRollupCode(error);
    console.error(ANALYTICS_DAILY_LOG_TAG + ' operation=daily-finalize result=FAILED code=' + code);
    return { ok: false, skipped: '', code: code, backfill: null, retention: null };
  } finally {
    globalThis[ANALYTICS_DAILY_LOCK_KEY] = false;
  }
}

// 旧入口：保留函数名与 [stats][STATS_RETENTION_FAILED] 日志 marker（历史测试与
// 静态契约依赖），但不再自己 DELETE —— 一律委托 analytics_rollup.retentionCleanup()
// 的「水位 + 已日结证明」守卫。水位缺失时删 0 行；守卫拒绝时按旧语义记一条固定
// marker 并返回安全结果，绝不静默删数据。
function retentionCleanup(nowMs) {
  try {
    return require('./analytics_rollup.js').retentionCleanup(nowMs);
  } catch (_) {
    console.error('[stats][STATS_RETENTION_FAILED]');
    return {
      deleted: 0,
      cutoff: '',
      raw_from_day: '',
      last_finalized_day: '',
      skipped: 'GUARD_BLOCKED',
    };
  }
}

module.exports = {
  trackView: trackView,
  blogStats: blogStats,
  friendLinkStats: friendLinkStats,
  retentionCleanup: retentionCleanup,
  normalizeTrackPath: normalizeTrackPath,
  // Task 3：cron 与真实夹具共用的「先回填、再受保护清理」单一 pipeline。
  runAnalyticsDailyFinalize: runAnalyticsDailyFinalize,
  // 供测试夹具直接穷举字符集白名单（tests/security-rate/login_otp_rate_fixture.pb.js）
  isValidPath: isValidPath,
  // Task 2：完整路径校验后的规范化（去 query/fragment），真实夹具直接断言。
  normalizePath: normalizePath,
  // Task 2 复审：公开国家等级（纯函数，真实夹具逐档断言，不做数值披露）。
  publicCountryLevel: publicCountryLevel,
  MAX_PATH_LENGTH: MAX_PATH_LENGTH,
};
