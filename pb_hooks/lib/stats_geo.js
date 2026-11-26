'use strict';

// 访客地理解析：优先读 ESA 边缘注入的地理头（通道 A），
// 缺失时把 ESA 提供的真实访客 IP 经内网签名请求发给 admin-auth 用 GeoLite2 解析（通道 B）。
// 隐私：只返回行政区划代码，原始 IP 不出本函数、不落库。
//
// 2026-11-26 Task 2 加固（fail closed）：
//   * 通道 A 只在 TCP peer 命中 PB_TRUSTED_PROXY_IPS 时采信；任何客户端自带
//     ali-ip-country / ali-geo-* 在不可信 peer 上一律忽略，改用 GeoLite2；
//   * resolve(e, ip, cacheKey) 额外返回 status：resolved / unavailable / unresolved，
//     供 page_views.geo_status 记录，让历史空地理可以区分「未配置」与「解析失败」；
//   * Caddy 侧同时删除客户端传入的这四个地理头（见 Caddyfile / Caddyfile.local），
//     避免 Caddy 作为 PB 唯一可信 peer 时把伪造值「洗白」。
//
// 2026-11-26 Task 2 复审修复：
//   * 可信 peer 的头部已有 country+region+city 时直接短路，不再查询内网 GeoLite2；
//   * admin-auth 返回 degraded:true（MMDB 缺失/不可读）→ unavailable，
//     不能冒充「已配置但解析失败」的 unresolved；
//   * lookup 结果按「当日 HMAC visitor hash」做进程内短 TTL 缓存（成功 60s /
//     失败 15s），只缓存派生后的国家/地区/城市字符串，绝不缓存或落库原始 IP；
//   * 旧的 2 参 resolve(e, ip) 语义保持不变，只是不参与缓存。
var analyticsSchema = require('./analytics_schema.js');
var GEO_STATUS = analyticsSchema.GEO_STATUS;

// ESA 回源规则里配置的地理头（用户在控制台开启后生效）
// 根据 ESA 控制台配置：
// - ali-real-client-ip: 真实客户端 IP（已在 client_ip.js 中使用）
// - ali-ip-country: 客户端 IP 地址的位置信息（国家或地区）
// - ali-geo-country/ali-geo-region/ali-geo-city: 旧版地理头（保留兼容）
var HEADER_COUNTRY = 'ali-ip-country';  // 新的国家标头
var HEADER_COUNTRY_OLD = 'ali-geo-country';  // 旧版兼容
var HEADER_REGION = 'ali-geo-region';
var HEADER_CITY = 'ali-geo-city';

function header(e, name) {
  try {
    return String(e.request().header.get(name) || '').trim();
  } catch (_) {
    return '';
  }
}

// 规范化 ESA 国家头为 ISO alpha-2（ESA 可能返回中文名或代码，统一成代码）
function normalizeCountry(value) {
  var v = String(value || '').trim();
  if (!v) return '';
  // 已是 alpha-2 代码
  if (/^[A-Za-z]{2}$/.test(v)) return v.toUpperCase();
  // ESA 中文国家名映射（扩展版，覆盖更多国家和地区）
  var map = {
    // 亚洲
    '中国': 'CN', '中国香港': 'HK', '中国澳门': 'MO', '中国台湾': 'TW',
    '日本': 'JP', '韩国': 'KR', '朝鲜': 'KP', '蒙古': 'MN',
    '新加坡': 'SG', '马来西亚': 'MY', '泰国': 'TH', '越南': 'VN',
    '菲律宾': 'PH', '印度尼西亚': 'ID', '印度': 'IN', '巴基斯坦': 'PK',
    '孟加拉国': 'BD', '斯里兰卡': 'LK', '尼泊尔': 'NP', '不丹': 'BT',
    '缅甸': 'MM', '老挝': 'LA', '柬埔寨': 'KH', '文莱': 'BN',
    '哈萨克斯坦': 'KZ', '乌兹别克斯坦': 'UZ', '吉尔吉斯斯坦': 'KG',
    '塔吉克斯坦': 'TJ', '土库曼斯坦': 'TM', '阿富汗': 'AF',
    '伊朗': 'IR', '伊拉克': 'IQ', '沙特阿拉伯': 'SA', '阿联酋': 'AE',
    '卡塔尔': 'QA', '科威特': 'KW', '巴林': 'BH', '阿曼': 'OM',
    '也门': 'YE', '约旦': 'JO', '黎巴嫩': 'LB', '叙利亚': 'SY',
    '以色列': 'IL', '巴勒斯坦': 'PS', '土耳其': 'TR', '塞浦路斯': 'CY',
    '亚美尼亚': 'AM', '阿塞拜疆': 'AZ', '格鲁吉亚': 'GE',
    // 欧洲
    '英国': 'GB', '爱尔兰': 'IE', '法国': 'FR', '德国': 'DE',
    '意大利': 'IT', '西班牙': 'ES', '葡萄牙': 'PT', '荷兰': 'NL',
    '比利时': 'BE', '卢森堡': 'LU', '瑞士': 'CH', '奥地利': 'AT',
    '瑞典': 'SE', '挪威': 'NO', '丹麦': 'DK', '芬兰': 'FI',
    '冰岛': 'IS', '波兰': 'PL', '捷克': 'CZ', '斯洛伐克': 'SK',
    '匈牙利': 'HU', '罗马尼亚': 'RO', '保加利亚': 'BG', '希腊': 'GR',
    '阿尔巴尼亚': 'AL', '塞尔维亚': 'RS', '克罗地亚': 'HR', '斯洛文尼亚': 'SI',
    '波黑': 'BA', '黑山': 'ME', '北马其顿': 'MK', '科索沃': 'XK',
    '爱沙尼亚': 'EE', '拉脱维亚': 'LV', '立陶宛': 'LT',
    '白俄罗斯': 'BY', '乌克兰': 'UA', '摩尔多瓦': 'MD', '俄罗斯': 'RU',
    '马耳他': 'MT', '圣马力诺': 'SM', '梵蒂冈': 'VA', '摩纳哥': 'MC',
    '列支敦士登': 'LI', '安道尔': 'AD',
    // 北美洲
    '美国': 'US', '加拿大': 'CA', '墨西哥': 'MX', '危地马拉': 'GT',
    '伯利兹': 'BZ', '洪都拉斯': 'HN', '萨尔瓦多': 'SV', '尼加拉瓜': 'NI',
    '哥斯达黎加': 'CR', '巴拿马': 'PA', '古巴': 'CU', '牙买加': 'JM',
    '海地': 'HT', '多米尼加': 'DO', '波多黎各': 'PR', '巴哈马': 'BS',
    // 南美洲
    '巴西': 'BR', '阿根廷': 'AR', '智利': 'CL', '秘鲁': 'PE',
    '哥伦比亚': 'CO', '委内瑞拉': 'VE', '厄瓜多尔': 'EC', '玻利维亚': 'BO',
    '巴拉圭': 'PY', '乌拉圭': 'UY', '圭亚那': 'GY', '苏里南': 'SR',
    // 大洋洲
    '澳大利亚': 'AU', '新西兰': 'NZ', '斐济': 'FJ', '巴布亚新几内亚': 'PG',
    '所罗门群岛': 'SB', '瓦努阿图': 'VU', '萨摩亚': 'WS', '汤加': 'TO',
    // 非洲
    '埃及': 'EG', '利比亚': 'LY', '突尼斯': 'TN', '阿尔及利亚': 'DZ',
    '摩洛哥': 'MA', '苏丹': 'SD', '南苏丹': 'SS', '埃塞俄比亚': 'ET',
    '索马里': 'SO', '肯尼亚': 'KE', '乌干达': 'UG', '坦桑尼亚': 'TZ',
    '卢旺达': 'RW', '布隆迪': 'BI', '刚果(金)': 'CD', '刚果(布)': 'CG',
    '加蓬': 'GA', '喀麦隆': 'CM', '尼日利亚': 'NG', '尼日尔': 'NE',
    '乍得': 'TD', '中非': 'CF', '马里': 'ML', '布基纳法索': 'BF',
    '科特迪瓦': 'CI', '加纳': 'GH', '多哥': 'TG', '贝宁': 'BJ',
    '塞内加尔': 'SN', '几内亚': 'GN', '塞拉利昂': 'SL', '利比里亚': 'LR',
    '南非': 'ZA', '纳米比亚': 'NA', '博茨瓦纳': 'BW', '津巴布韦': 'ZW',
    '赞比亚': 'ZM', '马拉维': 'MW', '莫桑比克': 'MZ', '马达加斯加': 'MG',
    '毛里求斯': 'MU', '塞舌尔': 'SC', '科摩罗': 'KM',
  };
  return map[v] || '';
}

// 中国省份拼音/英文到中文名的映射（用于 GeoLite2 返回的 region_code）
var REGION_PINYIN_TO_CN = {
  'beijing': '北京', 'tianjin': '天津', 'hebei': '河北', 'shanxi': '山西', 'neimenggu': '内蒙古',
  'liaoning': '辽宁', 'jilin': '吉林', 'heilongjiang': '黑龙江', 'shanghai': '上海', 'jiangsu': '江苏',
  'zhejiang': '浙江', 'anhui': '安徽', 'fujian': '福建', 'jiangxi': '江西', 'shandong': '山东',
  'henan': '河南', 'hubei': '湖北', 'hunan': '湖南', 'guangdong': '广东', 'guangxi': '广西',
  'hainan': '海南', 'chongqing': '重庆', 'sichuan': '四川', 'guizhou': '贵州', 'yunnan': '云南',
  'xizang': '西藏', 'tibet': '西藏', 'shaanxi': '陕西', 'gansu': '甘肃', 'qinghai': '青海', 'ningxia': '宁夏',
  'xinjiang': '新疆', 'taiwan': '台湾', 'xianggang': '香港', 'hongkong': '香港', 'aomen': '澳门', 'macau': '澳门',
};

function normalizeRegion(value, country) {
  var v = String(value || '').trim();
  if (!v) return '';
  // 中国省份：尝试映射到中文名
  if (country === 'CN') {
    var lower = v.toLowerCase().replace(/\s+/g, '_').replace(/-/g, '_');
    // 直接匹配
    if (REGION_PINYIN_TO_CN[lower]) return REGION_PINYIN_TO_CN[lower];
    // 去掉后缀 _sheng/_shi 等再匹配
    var stripped = lower.replace(/_(sheng|shi|zizhiqu|province|city)$/, '');
    if (REGION_PINYIN_TO_CN[stripped]) return REGION_PINYIN_TO_CN[stripped];
    // 已是中文则直接返回
    if (/^[\u4e00-\u9fa5]+$/.test(v)) return v.slice(0, 32);
  }
  // 非中国或未匹配：返回小写下划线格式
  return v.toLowerCase().replace(/\s+/g, '_').slice(0, 32);
}

function normalizeCity(value) {
  return String(value || '').trim().slice(0, 100);
}

// 通道 A：读 ESA 注入的地理头
function fromHeaders(e) {
  // 优先使用新的 ali-ip-country 标头，回退到旧版 ali-geo-country
  var country = normalizeCountry(header(e, HEADER_COUNTRY));
  if (!country) {
    country = normalizeCountry(header(e, HEADER_COUNTRY_OLD));
  }
  if (!country) return null;
  return {
    country: country,
    region_code: normalizeRegion(header(e, HEADER_REGION), country),
    city: normalizeCity(header(e, HEADER_CITY)),
    source: 'esa_header',
  };
}

// IP 格式校验（IPv4 和 IPv6）
function isValidIP(ip) {
  if (!ip || typeof ip !== 'string') return false;
  var v = ip.trim();
  // IPv4: 4 个 0-255 的数字，用点分隔
  var ipv4Regex = /^(?:(?:25[0-5]|2[0-4][0-9]|[01]?[0-9][0-9]?)\.){3}(?:25[0-5]|2[0-4][0-9]|[01]?[0-9][0-9]?)$/;
  if (ipv4Regex.test(v)) return true;
  // IPv6: 简化校验，至少包含 :: 或 8 组十六进制
  var ipv6Regex = /^([0-9a-fA-F]{0,4}:){2,7}[0-9a-fA-F]{0,4}$/;
  if (ipv6Regex.test(v)) return true;
  // IPv6 压缩格式（如 ::1 或 2001:db8::）
  if (v === '::1' || v === '::') return true;
  if (v.indexOf('::') !== -1) {
    var parts = v.split('::');
    if (parts.length === 2) {
      var left = parts[0] ? parts[0].split(':').length : 0;
      var right = parts[1] ? parts[1].split(':').length : 0;
      if (left + right <= 8) return true;
    }
  }
  return false;
}

var GEO_LOOKUP_PATH = '/internal/mail/geo/lookup';

// ---------------------------------------------------------------- 进程内短 TTL 缓存
//
// 设计 §8：GeoLite2 查询按「按日轮换 visitor hash」做进程内正／负缓存，不记录原始 IP。
//   * 成功（拿到国家）缓存 60s；失败/降级（degraded、空结果、网络错误）缓存 15s，
//     避免一个坏库把每个请求都变成内网调用，又不会把故障状态钉住太久；
//   * 缓存键是调用方传入的当日 HMAC visitor hash（同日同 visitor 稳定、跨日自动换键），
//     缓存值只有 country/region_code/city/source 这些派生字符串，绝无 IP；
//   * 缓存只存在于 JSVM 进程内存（globalThis），不写数据库、不进汇总表；
//   * 2 参 resolve(e, ip) 不读写缓存；条目按 TTL 过期，超过上限时先清理过期
//     条目、仍满才整体清空（隐私优先）。
var GEO_CACHE_TTL_SUCCESS_MS = 60 * 1000;
var GEO_CACHE_TTL_FAILURE_MS = 15 * 1000;
var GEO_CACHE_MAX_ENTRIES = 4096;
var GEO_CACHE_PREFIX = 'stats-geo:';

function geoCacheStore() {
  return globalThis.statsGeoCache || (globalThis.statsGeoCache = {});
}

function geoCacheSize() {
  var size = Number(globalThis.statsGeoCacheSize);
  return isFinite(size) && size > 0 ? size : 0;
}

function setGeoCacheSize(size) {
  var value = Math.floor(Number(size));
  if (!isFinite(value) || value < 0) value = 0;
  globalThis.statsGeoCacheSize = value;
}

function geoCacheKey(cacheKey) {
  return GEO_CACHE_PREFIX + String(cacheKey);
}

function readGeoCache(cacheKey) {
  if (!cacheKey) return null;
  var store = geoCacheStore();
  var key = geoCacheKey(cacheKey);
  var entry = store[key];
  if (!entry) return null;
  if (!(entry.expiry > Date.now())) {
    delete store[key];
    // 计数只反映存活条目：过期读取与主动清理都要扣减，避免把历史写入次数当成
    // 当前容量，提前触发整体清空。
    setGeoCacheSize(geoCacheSize() - 1);
    return null;
  }
  return entry;
}

// 只删除已过期条目，返回删除数量；调用方据此把计数校正为 live entry。
function sweepGeoCache() {
  var store = geoCacheStore();
  var now = Date.now();
  var expired = [];
  for (var key in store) {
    if (!Object.prototype.hasOwnProperty.call(store, key)) continue;
    var entry = store[key];
    if (!entry || !(entry.expiry > now)) expired.push(key);
  }
  for (var i = 0; i < expired.length; i++) delete store[expired[i]];
  return expired.length;
}

function clearGeoCache() {
  globalThis.statsGeoCache = {};
  globalThis.statsGeoCacheSize = 0;
}

function writeGeoCache(cacheKey, lookup) {
  if (!cacheKey) return;
  var key = geoCacheKey(cacheKey);
  var store = geoCacheStore();
  var isNew = !store[key];
  // 到达上限时先按 TTL 清理过期条目；只有清理后仍满才整体清空（隐私优先，
  // 也避免为淘汰维护 LRU）。清空后重新取 store，否则会把新条目写进已被丢弃的旧对象。
  if (isNew && geoCacheSize() >= GEO_CACHE_MAX_ENTRIES) {
    setGeoCacheSize(geoCacheSize() - sweepGeoCache());
    if (geoCacheSize() >= GEO_CACHE_MAX_ENTRIES) clearGeoCache();
    store = geoCacheStore();
  }
  var country = lookup.geo && lookup.geo.country ? String(lookup.geo.country) : '';
  store[key] = {
    configured: lookup.configured === true,
    degraded: lookup.degraded === true,
    geo: country ? {
      country: country,
      region_code: lookup.geo.region_code || '',
      city: lookup.geo.city || '',
      source: lookup.geo.source || 'geolite2',
    } : null,
    // 成功 = 真的解析出国家；degraded / 空结果 / 网络失败都按失败 TTL 缓存。
    expiry: Date.now() + (country ? GEO_CACHE_TTL_SUCCESS_MS : GEO_CACHE_TTL_FAILURE_MS),
  };
  if (isNew) globalThis.statsGeoCacheSize = geoCacheSize() + 1;
}

// 诊断计数：只有真正发出内网查询时才 +1，供真实 PB 夹具断言「完整头部零查询」
// 与「同一 visitor 当日只查一次」。计数不含任何访客标识。
function bumpLookupCalls() {
  var current = Number(globalThis.statsGeoLookupCalls);
  if (!isFinite(current) || current < 0) current = 0;
  globalThis.statsGeoLookupCalls = current + 1;
}

function lookupCalls() {
  var current = Number(globalThis.statsGeoLookupCalls);
  return isFinite(current) && current > 0 ? current : 0;
}

// 可信 peer 判定：只有 TCP peer 命中 PB_TRUSTED_PROXY_IPS 时才采信 ESA 地理头。
// client_ip 模块缺失/抛错一律按不可信处理（fail closed），绝不因解析失败而放宽。
function trustedPeer(e) {
  try {
    return require('./client_ip.js').isTrustedPeer(e) === true;
  } catch (_) {
    return false;
  }
}

// 通道 B：经内网签名通道发给 admin-auth 的 GeoLite2 解析
// 复用 mail_gateway 的签名请求机制（同一 internalBaseUrl + HMAC 签名）。
// 返回 { configured, geo, degraded }：
//   * configured=false 表示「内网通道与签名 secret 都未配置」→ unavailable；
//   * configured=true 且 geo=null、degraded=false → 已配置但网络失败/无匹配 → unresolved；
//   * degraded=true 表示 admin-auth 明确报告 MMDB 缺失/不可读 → unavailable。
// 三者绝不能混为一谈（设计 §8）。
function lookupGeo(ip) {
  var result = { configured: false, geo: null, degraded: false };

  var baseUrl = null;
  try {
    baseUrl = require('./mail_gateway.js')._internalBaseUrl();
  } catch (_) {
    return result; // 内网通道未配置 → GeoIP 未配置
  }
  if (!baseUrl) return result;

  var body = JSON.stringify({ ip: String(ip || '') });
  var timestamp = String(Math.floor(Date.now() / 1000));
  var nonce;
  var signature;
  try {
    nonce = $security.randomStringWithAlphabet(
      32,
      'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789_-',
    );
    signature = require('./mail_crypto.js').sign('POST', GEO_LOOKUP_PATH, body, timestamp, nonce);
  } catch (_) {
    return result; // MAIL_INTERNAL_SECRET 未配置 → 仍是「未配置」
  }
  result.configured = true;

  // 已配置但没有可解析的 IP：属于解析失败（unresolved），不是「未配置」。
  if (!isValidIP(ip)) return result;

  bumpLookupCalls();
  try {
    var response = $http.send({
      url: baseUrl + GEO_LOOKUP_PATH,
      method: 'POST',
      body: body,
      headers: {
        'Content-Type': 'application/json',
        'X-Mail-Timestamp': timestamp,
        'X-Mail-Nonce': nonce,
        'X-Mail-Signature': signature,
      },
      timeout: 3,
    });
    var json = response && response.json;
    if (!json || json.ok !== true) return result;
    // admin-auth 的 geo.mjs 在 MMDB 缺失/不可读时返回 degraded:true + 空地理：
    // 这是「未部署/未就绪」，必须映射为 unavailable，而不是解析失败。
    if (json.degraded === true) {
      result.degraded = true;
      return result;
    }
    if (typeof json.country === 'string' && json.country) {
      result.geo = {
        country: json.country || '',
        region_code: normalizeRegion(json.region_code, json.country),
        city: normalizeCity(json.city),
        source: 'geolite2',
      };
    }
  } catch (_) {}
  return result;
}

// 兼容旧导出：只返回解析结果，不暴露配置状态。
function fromIpLookup(ip) {
  return lookupGeo(ip).geo;
}

// 纯状态判定（不读环境变量，可在 JSVM/Node 直接断言）：
//   * 可信 peer 的头部国家 → resolved（ESA 头部权威）
//   * GeoLite2 返回国家 → resolved
//   * admin-auth 明确 degraded（MMDB 缺失/不可读）→ unavailable（未部署，不是解析失败）
//   * GeoIP 通道未配置 → unavailable
//   * 已配置但网络失败 / 空结果 → unresolved
function statusFor(headerAccepted, headerCountry, lookupConfigured, lookupCountry, lookupDegraded) {
  if (headerAccepted && headerCountry) return GEO_STATUS.RESOLVED;
  if (lookupCountry) return GEO_STATUS.RESOLVED;
  if (lookupDegraded === true) return GEO_STATUS.UNAVAILABLE;
  if (!lookupConfigured) return GEO_STATUS.UNAVAILABLE;
  return GEO_STATUS.UNRESOLVED;
}

// 历史空 country 的判定。参数是「是否已证明当时没有配置 GeoIP」：
//   * provenUnconfigured=true → unavailable（当时确实没配置，不是解析失败）；
//   * false → unresolved（不能证明未配置，就按配置了但解析失败处理）。
// 绝不在没有证据时把历史空国家伪装成「未部署」，也绝不反过来把未配置说成失败。
function historicalStatus(provenUnconfigured) {
  return provenUnconfigured === true ? GEO_STATUS.UNAVAILABLE : GEO_STATUS.UNRESOLVED;
}

// 主入口：给 stats_lib.trackView 调用
// e: 请求上下文（读头与 TCP peer），ip: 已解析的真实访客 IP（来自 client_ip.js）
// cacheKey: 可选的当日 HMAC visitor hash；只有传入时才启用进程内缓存（不存 IP）。
// 返回 { country, region_code, city, source, status, cached }。
function resolve(e, ip, cacheKey) {
  var headerAccepted = trustedPeer(e);
  var headerGeo = headerAccepted ? fromHeaders(e) : null;
  var headerCountry = headerGeo && headerGeo.country ? headerGeo.country : '';

  // 可信头部已带 country+region+city：完整信息无需再查 GeoLite2（省一次内网调用，
  // 也避免把本可短路的结果写进缓存）。不完整（缺 region 或 city）才回退查询。
  if (headerCountry && headerGeo.region_code && headerGeo.city) {
    return {
      country: headerCountry,
      region_code: headerGeo.region_code,
      city: headerGeo.city,
      source: 'esa_header',
      status: GEO_STATUS.RESOLVED,
      cached: false,
    };
  }

  var cacheKeyText = typeof cacheKey === 'string' ? cacheKey.trim() : '';
  var lookup = cacheKeyText ? readGeoCache(cacheKeyText) : null;
  var cached = false;
  if (lookup) {
    cached = true;
  } else {
    lookup = lookupGeo(ip);
    if (cacheKeyText) writeGeoCache(cacheKeyText, lookup);
  }

  var lookupCountry = lookup.geo && lookup.geo.country ? lookup.geo.country : '';
  var status = statusFor(headerAccepted, headerCountry, lookup.configured, lookupCountry, lookup.degraded);

  if (headerCountry) {
    // ESA 头返回了国家但省份/城市为空时，用 GeoLite2 补全（国家必须一致）。
    var region = headerGeo.region_code || '';
    var city = headerGeo.city || '';
    var source = 'esa_header';
    if ((!region || !city) && lookupCountry === headerCountry) {
      if (!region && lookup.geo.region_code) region = lookup.geo.region_code;
      if (!city && lookup.geo.city) city = lookup.geo.city;
      source = 'esa_header+geolite2';
    }
    return { country: headerCountry, region_code: region, city: city, source: source, status: status, cached: cached };
  }

  if (lookup.geo) {
    return {
      country: lookup.geo.country || '',
      region_code: lookup.geo.region_code || '',
      city: lookup.geo.city || '',
      source: 'geolite2',
      status: status,
      cached: cached,
    };
  }

  return { country: '', region_code: '', city: '', source: 'none', status: status, cached: cached };
}

module.exports = {
  resolve: resolve,
  _fromHeaders: fromHeaders,
  _fromIpLookup: fromIpLookup,
  _lookupGeo: lookupGeo,
  _normalizeCountry: normalizeCountry,
  _statusFor: statusFor,
  _historicalStatus: historicalStatus,
  _GEO_STATUS: GEO_STATUS,
  // 仅供真实 PB 夹具做「零查询 / 缓存命中」断言，不含任何访客数据。
  _lookupCalls: lookupCalls,
  _clearGeoCache: clearGeoCache,
};
