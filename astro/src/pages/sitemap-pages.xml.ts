import type { APIRoute } from 'astro';

/** 保持 SSR 构建零预渲染页面的既有约定：这些端点每次请求动态生成。 */
export const prerender = false;

/**
 * R4 · 静态内容子地图（`/sitemap-pages.xml`）
 *
 * 只输出**显式公开内容白名单**：首页、文章列表、标签、归档与关于/友链/相册/留言板/
 * 项目/订阅/状态/统计等静态页。账号流程（登录、注册、找回/重置密码、邮箱验证、
 * 邮箱变更确认）、离线页、封禁提示页、演示文章与后台一律不收录 —— 它们要么是
 * 一次性动作，要么会被 `noindex`/鉴权拦截，出现在 sitemap 里只会稀释抓取预算。
 *
 * 为什么不用构建期 `@astrojs/sitemap`（已移除该集成）：
 * SSR 站点没有预渲染文章页，构建期收集到的只是「文件系统里的页面路由」，既拿不到
 * PB 里的真实文章，又会把 `/offline/`、`/posts/demo/` 这类页面写进去；而且产物是
 * `dist/client/sitemap-*.xml` 静态文件，Caddy `file_server` 会优先直出，发布/撤稿
 * 永远不生效。因此改为 SSR 端点动态生成。
 *
 * 本文件同时提供子地图共用的 XML 工具与缓存/失败响应约定：
 * - 成功：`public, max-age=60, s-maxage=60`（有界短 TTL）；
 * - 失败：`503` + `Cache-Control: no-store`，绝不把故障缓存成空地图。
 */

/**
 * 公开静态内容白名单（顺序即输出顺序，便于人工核对）。
 * 新增收录页面时只改这里；尾部斜杠与站内 canonical 保持一致。
 */
export const PUBLIC_STATIC_PATHS = [
  '/',
  '/posts/',
  '/tags/',
  '/archive/',
  '/about/',
  '/links/',
  '/gallery/',
  '/guestbook/',
  '/projects/',
  '/subscribe/',
  '/status/',
  '/stats/',
] as const;

/** 有界短 TTL（秒）：发布/撤稿最多延迟这么久被爬虫看到。 */
export const SITEMAP_CACHE_TTL_SECONDS = 60;

/** 成功响应的缓存头：短 TTL 且允许 CDN 缓存，但不是 immutable。 */
export const SITEMAP_CACHE_CONTROL = `public, max-age=${SITEMAP_CACHE_TTL_SECONDS}, s-maxage=${SITEMAP_CACHE_TTL_SECONDS}`;

/** 故障响应的缓存头：任何中间层都不许缓存 503/空结果。 */
export const SITEMAP_NO_STORE = 'no-store, max-age=0';

export const XML_DECLARATION = '<?xml version="1.0" encoding="UTF-8"?>';
export const SITEMAP_NAMESPACE = 'http://www.sitemaps.org/schemas/sitemap/0.9';

/** 兜底站点地址：仅当 Astro `site` 未配置时使用，与 feed 的历史兜底保持一致。 */
const FALLBACK_SITE_URL = 'http://localhost:4321';

/** 站点地址去尾斜杠；`site` 未配置时回退本地地址（构建期护栏另有一道 localhost 检查）。 */
export function resolveSiteUrl(site: URL | undefined): string {
  return (site?.toString() || FALLBACK_SITE_URL).replace(/\/+$/, '');
}

/** XML 文本与属性转义。URL 里的 `&` 也必须转义，否则整份地图非法。 */
export function escapeXml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

/** 基于 `site` 生成规范绝对 URL（已做 XML 转义）。 */
export function absoluteUrl(siteUrl: string, path: string): string {
  return escapeXml(new URL(path, siteUrl).href);
}

/**
 * PocketBase 时间 → W3C datetime（`lastmod`）。
 * 非法/缺失返回 null，调用方省略 `<lastmod>` 而不是输出 `Invalid Date`。
 */
export function toLastmod(value: string | undefined | null): string | null {
  if (!value) return null;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

/** 单个 `<url>` 条目；`lastmod` 缺失时不输出该字段。 */
export function buildUrlEntry(loc: string, lastmod?: string | null): string {
  const lastmodTag = lastmod ? `<lastmod>${lastmod}</lastmod>` : '';
  return `  <url><loc>${loc}</loc>${lastmodTag}</url>`;
}

/** 统一的取数失败响应：503 + no-store，供 posts/index 子地图与 feed 复用语义。 */
export function sitemapUnavailable(reason: string, retryAfterSeconds = 60): Response {
  return new Response(reason, {
    status: 503,
    headers: {
      'Content-Type': 'text/plain; charset=utf-8',
      'Cache-Control': SITEMAP_NO_STORE,
      'Retry-After': String(retryAfterSeconds),
    },
  });
}

export function xmlResponse(xml: string): Response {
  return new Response(xml, {
    status: 200,
    headers: {
      'Content-Type': 'application/xml; charset=utf-8',
      'Cache-Control': SITEMAP_CACHE_CONTROL,
    },
  });
}

export const GET: APIRoute = ({ site }) => {
  const siteUrl = resolveSiteUrl(site);
  const entries = PUBLIC_STATIC_PATHS.map((path) => buildUrlEntry(absoluteUrl(siteUrl, path))).join('\n');
  const xml = `${XML_DECLARATION}\n<urlset xmlns="${SITEMAP_NAMESPACE}">\n${entries}\n</urlset>\n`;
  return xmlResponse(xml);
};
