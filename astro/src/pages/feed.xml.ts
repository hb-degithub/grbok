import type { APIRoute } from 'astro';

/** 保持 SSR 构建零预渲染页面的既有约定：这些端点每次请求动态生成。 */
export const prerender = false;
import { cachedFetchJson } from '../lib/pb-cache';
import { pbBaseUrl } from '../lib/pb-base-url';

/**
 * R4 · RSS 订阅（`/feed.xml`）
 *
 * 与 sitemap 同一套发布可靠性约定：
 * - PB 故障不再用 `200` 空订阅掩盖（阅读器/搜索引擎会据此认为站点没有任何文章），
 *   而是 `503` + `Retry-After` + `Cache-Control: no-store`；
 * - PB 真正返回 0 篇已发布文章时，仍是合法的 `200` 空订阅；
 * - 单次 PB 请求 3 秒超时（`AbortSignal.timeout`），避免坏连接把 SSR worker 挂住；
 * - 摘要缺失时只使用**已请求字段**兜底：`excerpt → title → slug`。旧实现兜底引用
 *   了未在 `fields` 中请求的 `content`，于是永远输出空 `<description>`。
 */

/** PB 请求超时（毫秒）：3 秒内必须给出结论。 */
export const PB_FETCH_TIMEOUT_MS = 3000;

/** 有界短 TTL：feed 阅读器轮询不再穿透到 PB，故障也不会被缓存。 */
export const FEED_CACHE_TTL_SECONDS = 60;

const FEED_CACHE_TTL_MS = FEED_CACHE_TTL_SECONDS * 1000;
const FEED_CACHE_CONTROL = `public, max-age=${FEED_CACHE_TTL_SECONDS}, s-maxage=${FEED_CACHE_TTL_SECONDS}`;
const FEED_NO_STORE = 'no-store, max-age=0';
const FEED_RETRY_AFTER_SECONDS = 60;
/** 订阅只暴露最近 50 篇；与旧实现一致，不扩大到全站。 */
const FEED_ITEM_LIMIT = 50;

interface PBPost {
  id: string;
  title: string;
  slug: string;
  excerpt?: string;
  published_at?: string;
  updated?: string;
}

function escapeXml(str: string): string {
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

/** 故障响应：503 + Retry-After + no-store（任何缓存层都不许把它当空订阅缓存）。 */
function feedUnavailable(): Response {
  return new Response('RSS temporarily unavailable: PocketBase request failed.', {
    status: 503,
    headers: {
      'Content-Type': 'text/plain; charset=utf-8',
      'Cache-Control': FEED_NO_STORE,
      'Retry-After': String(FEED_RETRY_AFTER_SECONDS),
    },
  });
}

/** 已发布文章列表 URL：只请求 feed 真正输出的字段，不拖正文。 */
function feedPostsUrl(pbUrl: string): string {
  const params = new URLSearchParams({
    filter: 'status="published"',
    sort: '-published_at',
    fields: 'id,title,slug,excerpt,published_at,updated',
    perPage: String(FEED_ITEM_LIMIT),
  });
  return `${pbUrl}/api/collections/posts/records?${params.toString()}`;
}

export const GET: APIRoute = async ({ site }) => {
  const siteUrl = (site?.toString() || 'http://localhost:4321').replace(/\/$/, '');
  // SSR 取数走服务端回环地址，浏览器侧仍用公网域名（见 pb-base-url.ts）
  const pbUrl = pbBaseUrl();

  let posts: PBPost[];
  try {
    const data = await cachedFetchJson<{ items?: PBPost[] }>(
      feedPostsUrl(pbUrl),
      { signal: AbortSignal.timeout(PB_FETCH_TIMEOUT_MS) },
      FEED_CACHE_TTL_MS,
    );
    if (!Array.isArray(data?.items)) {
      // 200 但不是 PB 列表形状：按故障处理，不能静默发布空订阅。
      throw new Error('unexpected PocketBase feed payload');
    }
    posts = data.items;
  } catch (error) {
    console.error('[feed] PocketBase 取数失败，返回 503（不发布空订阅）', error);
    return feedUnavailable();
  }

  const items = posts
    .map((post) => {
      const postUrl = `${siteUrl}/posts/${post.slug}`;
      const pubDate = post.published_at
        ? new Date(post.published_at).toUTCString()
        : new Date(post.updated || Date.now()).toUTCString();
      // 兜底只用已请求字段：没有摘要时用标题（空标题再退到 slug），绝不引用 content。
      const description = escapeXml(post.excerpt?.trim() || post.title?.trim() || post.slug || postUrl);

      return `    <item>
      <title>${escapeXml(post.title ?? '')}</title>
      <link>${escapeXml(postUrl)}</link>
      <description>${description}</description>
      <pubDate>${pubDate}</pubDate>
      <guid isPermaLink="true">${escapeXml(postUrl)}</guid>
    </item>`;
    })
    .join('\n');

  const rss = `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0" xmlns:atom="http://www.w3.org/2005/Atom">
  <channel>
    <title>胡巴的博客</title>
    <link>${escapeXml(siteUrl)}/</link>
    <description>胡巴的个人博客，记录技术、思考与生活。</description>
    <language>zh-CN</language>
    <atom:link href="${escapeXml(siteUrl)}/feed.xml" rel="self" type="application/rss+xml"/>
${items}
  </channel>
</rss>`;

  return new Response(rss, {
    status: 200,
    headers: {
      'Content-Type': 'application/xml; charset=utf-8',
      'Cache-Control': FEED_CACHE_CONTROL,
    },
  });
};
