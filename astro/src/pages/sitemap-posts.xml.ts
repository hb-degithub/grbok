import type { APIRoute } from 'astro';

/** 保持 SSR 构建零预渲染页面的既有约定：这些端点每次请求动态生成。 */
export const prerender = false;
import { cachedFetchJson } from '../lib/pb-cache';
import { pbBaseUrl } from '../lib/pb-base-url';
import {
  SITEMAP_CACHE_TTL_SECONDS,
  SITEMAP_NAMESPACE,
  XML_DECLARATION,
  absoluteUrl,
  buildUrlEntry,
  resolveSiteUrl,
  sitemapUnavailable,
  toLastmod,
  xmlResponse,
} from './sitemap-pages.xml';

/**
 * R4 · 文章子地图（`/sitemap-posts.xml`）
 *
 * 分页遍历 PocketBase **全部** `status="published"` 文章（PB 单页上限 500，翻页取完），
 * 输出规范绝对 URL 与可信 `lastmod`（`updated || published_at`）。
 *
 * 为什么必须 SSR 动态生成：构建期 `@astrojs/sitemap` 在 SSR 模式下拿不到 PB 文章，
 * 且产物是静态文件（Caddy 会优先直出），发布/撤稿永远不反映到地图里。
 *
 * 失败语义（brief 硬要求）：任何一页取数失败（网络错误、非 2xx、负载形状异常）都
 * 直接 `503 + Retry-After + Cache-Control: no-store`。绝不：
 *   - 把故障当「0 篇文章」返回 200 空地图（会让搜索引擎删除已收录页面）；
 *   - 输出「取到一半」的部分地图（会把后面几页的文章误判为已删除）。
 * 成功的 0 篇文章才是合法空地图（200）。
 *
 * 有界短 TTL：PB 响应走 `pb-cache` 的 60s 进程缓存（与 `SITEMAP_CACHE_TTL_SECONDS`
 * 同一口径），发布/撤稿最多延迟一分钟；失败不进缓存，PB 恢复后下一次请求即成功。
 */

/** 单次 PB 请求超时：与 feed 一致，3 秒内必须给出结论。 */
export const SITEMAP_FETCH_TIMEOUT_MS = 3000;

/** PocketBase 单页上限（0.22.x 实测 500），翻页取完全部发布态文章。 */
export const SITEMAP_POSTS_PER_PAGE = 500;

/** sitemaps.org 协议单文件 URL 上限；超过应分片（当前站点规模不触发）。 */
export const SITEMAP_MAX_URLS = 50000;

/** 分页硬上限：超过协议上限仍未取完时 fail-closed，不输出半张地图。 */
const SITEMAP_MAX_PAGES = Math.ceil(SITEMAP_MAX_URLS / SITEMAP_POSTS_PER_PAGE) + 1;

/** PB 响应缓存 TTL（毫秒）：与成功响应的 `max-age` 严格同口径。 */
const PB_CACHE_TTL_MS = SITEMAP_CACHE_TTL_SECONDS * 1000;

const POSTS_ENDPOINT = '/api/collections/posts/records';
/** 双引号写法：PB 0.22.48 与阅读路径现有过滤条件一致（也与 SSR 夹具同口径）。 */
const PUBLISHED_FILTER = 'status="published"';

export interface SitemapPost {
  id: string;
  slug: string;
  updated?: string;
  published_at?: string;
}

/**
 * 构造一页已发布文章的 PB 请求 URL。
 * 只请求 sitemap 需要的投影字段，避免把正文（可能几十 KB/篇）拖进 SSR。
 */
function postsPageUrl(page: number, perPage: number): string {
  const params = new URLSearchParams({
    filter: PUBLISHED_FILTER,
    sort: '-published_at',
    fields: 'id,slug,updated,published_at',
    page: String(page),
    perPage: String(perPage),
  });
  return `${pbBaseUrl()}${POSTS_ENDPOINT}?${params.toString()}`;
}

/**
 * 取全部已发布文章（去重后的 slug 集合）。
 *
 * 去重：PB 翻页期间如果有新发布/修改，可能出现同一 slug 出现在两页（或同页重复），
 * 重复 `<loc>` 会被 Search Console 记为错误，因此按 slug 去重。
 */
export async function fetchPublishedSitemapPosts(): Promise<SitemapPost[]> {
  const posts: SitemapPost[] = [];
  const seenSlugs = new Set<string>();

  for (let page = 1; page <= SITEMAP_MAX_PAGES; page += 1) {
    const data = await cachedFetchJson<{ items?: SitemapPost[] }>(
      postsPageUrl(page, SITEMAP_POSTS_PER_PAGE),
      { signal: AbortSignal.timeout(SITEMAP_FETCH_TIMEOUT_MS) },
      PB_CACHE_TTL_MS,
    );
    const items = data?.items;
    if (!Array.isArray(items)) {
      // 200 但不是 PB 列表形状：按故障处理（fail-closed），不要静默产出空地图。
      throw new Error('unexpected PocketBase posts payload for sitemap');
    }

    for (const post of items) {
      if (!post?.slug || seenSlugs.has(post.slug)) continue;
      seenSlugs.add(post.slug);
      posts.push(post);
      if (posts.length >= SITEMAP_MAX_URLS) return posts;
    }

    if (items.length < SITEMAP_POSTS_PER_PAGE) return posts;
  }

  // 到达分页硬上限仍未取完（协议上限 50,000）：宁可 503 也不发布不完整地图。
  throw new Error('published posts exceed sitemap protocol limit');
}

/**
 * 轻量探活：入口子地图用它区分「PB 健康但 0 篇」与「PB 故障」。
 * 只取 1 条记录，不把整站文章列表拉进入口请求。
 */
export async function probePublishedPosts(): Promise<void> {
  const data = await cachedFetchJson<{ items?: unknown }>(
    postsPageUrl(1, 1),
    { signal: AbortSignal.timeout(SITEMAP_FETCH_TIMEOUT_MS) },
    PB_CACHE_TTL_MS,
  );
  if (!Array.isArray(data?.items)) {
    throw new Error('unexpected PocketBase posts payload for sitemap index');
  }
}

/** 文章 slug → 绝对 URL。slug 经 URL 构造后再做 XML 转义。 */
export function postUrl(siteUrl: string, slug: string): string {
  return absoluteUrl(siteUrl, `/posts/${slug}`);
}

export const GET: APIRoute = async ({ site }) => {
  let posts: SitemapPost[];
  try {
    posts = await fetchPublishedSitemapPosts();
  } catch (error) {
    console.error('[sitemap-posts] PocketBase 取数失败，返回 503（不缓存空地图）', error);
    return sitemapUnavailable('Sitemap temporarily unavailable: published posts could not be loaded.');
  }

  const siteUrl = resolveSiteUrl(site);
  const entries = posts
    .map((post) => buildUrlEntry(postUrl(siteUrl, post.slug), toLastmod(post.updated || post.published_at)))
    .join('\n');
  const xml = `${XML_DECLARATION}\n<urlset xmlns="${SITEMAP_NAMESPACE}">\n${entries}\n</urlset>\n`;
  return xmlResponse(xml);
};
