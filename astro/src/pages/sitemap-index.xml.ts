import type { APIRoute } from 'astro';

/** 保持 SSR 构建零预渲染页面的既有约定：这些端点每次请求动态生成。 */
export const prerender = false;
import {
  SITEMAP_NAMESPACE,
  XML_DECLARATION,
  absoluteUrl,
  resolveSiteUrl,
  sitemapUnavailable,
} from './sitemap-pages.xml';
import { probePublishedPosts } from './sitemap-posts.xml';

/**
 * R4 · sitemap 入口（`/sitemap-index.xml`）
 *
 * 保留站内既有公开入口地址（`robots.txt`、`BaseLayout` 的 `<link rel="sitemap">`
 * 与 Caddy 的 `/sitemap.xml → /sitemap-index.xml` 301 都指向这里），只声明两个子地图：
 *   - `/sitemap-pages.xml` —— 显式公开静态内容白名单；
 *   - `/sitemap-posts.xml` —— PocketBase 全部已发布文章。
 *
 * 为什么入口也要探测 PB：子地图 PB 故障时会返回 503，如果入口仍以 200 把爬虫引到
 * 一个 503 子地图，Search Console 会把入口本身也标成坏地图。因此入口先做一次
 * 1 条记录的轻量探活：故障 → `503 + Retry-After + Cache-Control: no-store`；
 * PB 健康但确实 0 篇文章 → 正常 200（合法空站）。
 */

const CHILD_SITEMAPS = ['/sitemap-pages.xml', '/sitemap-posts.xml'] as const;

export const GET: APIRoute = async ({ site }) => {
  try {
    await probePublishedPosts();
  } catch (error) {
    console.error('[sitemap-index] PocketBase 不可用，返回 503（不把爬虫引向坏子地图）', error);
    return sitemapUnavailable('Sitemap temporarily unavailable: PocketBase is not reachable.');
  }

  const siteUrl = resolveSiteUrl(site);
  const children = CHILD_SITEMAPS.map(
    (path) => `  <sitemap><loc>${absoluteUrl(siteUrl, path)}</loc></sitemap>`,
  ).join('\n');
  const xml = `${XML_DECLARATION}\n<sitemapindex xmlns="${SITEMAP_NAMESPACE}">\n${children}\n</sitemapindex>\n`;

  return new Response(xml, {
    status: 200,
    headers: {
      'Content-Type': 'application/xml; charset=utf-8',
      // 入口与子地图同口径短 TTL；故障路径一律 no-store。
      'Cache-Control': `public, max-age=60, s-maxage=60`,
    },
  });
};
