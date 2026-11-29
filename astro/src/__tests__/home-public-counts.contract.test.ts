// @vitest-environment node
// 只读源码文本的静态契约；node 环境才能直接使用 node:fs。
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * B15 首页公开计数装配契约（2026-11-28 计划第 15 项）。
 *
 * 关键约束：
 * - 文章/标签数只 SSR 取一次，资料卡通过 props 复用，不再二次请求；
 * - 评论数不进 SSR 首屏等待链，只在资料卡可见时由浏览器补一次；
 * - 计数请求全部裁剪成最小字段（id）。
 *
 * 运行时行为由 useSiteCounts / service 单测覆盖，这里只锁定页面装配，
 * 防止后续重构把第二次文章/标签请求重新塞回首页。
 */

const SRC_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const read = (relPath: string) => readFileSync(resolve(SRC_ROOT, relPath), 'utf8');
const stripComments = (src: string) =>
  src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');

const files = {
  index: read('pages/index.astro'),
  profileCard: read('components/sidebar/ProfileCard.tsx'),
  useSiteCounts: read('hooks/domains/useSiteCounts.ts'),
  siteStatsService: read('lib/services/siteStatsService.ts'),
  commentSidebarService: read('lib/services/commentSidebarService.ts'),
  recentComments: read('components/sidebar/RecentComments.tsx'),
} as const;

describe('首页公开计数 · SSR 只取一次', () => {
  it('文章/标签计数仍由 SSR 取数，查询裁剪为 id', () => {
    expect(files.index).toContain("fetchCount('posts', 'status = \"published\"')");
    expect(files.index).toContain("fetchCount('tags')");
    expect(files.index).toContain('fields=id');
  });

  it('评论计数不进入 SSR 首屏等待链', () => {
    expect(files.index).not.toMatch(/fetchCount\(\s*['"]comments['"]/);
    expect(files.index).not.toContain('/api/collections/comments/');
    // fetchCount 定义 + 两次调用，多一处就说明重复取数回来了。
    expect((files.index.match(/fetchCount\(/g) ?? []).length).toBe(3);
  });

  it('SSR 已取的文章/标签数通过 props 传给资料卡，资料卡仍是 client:visible', () => {
    expect(files.index).toMatch(/<ProfileCard\b[^>]*client:visible/);
    expect(files.index).toContain('postsCount={postsCount}');
    expect(files.index).toContain('tagsCount={tagsCount}');
    expect(files.profileCard).toContain('useSiteCounts(');
    expect(files.profileCard).toContain('postsCount');
    expect(files.profileCard).toContain('tagsCount');
  });

  it('资料卡计数只补公开评论数，不再调用三连计数接口', () => {
    const hookCode = stripComments(files.useSiteCounts);
    expect(hookCode).toContain('getPublicCommentCount');
    expect(hookCode).not.toContain('getSiteCounts');
  });
});

describe('公开评论计数 · 与最近列表同一来源', () => {
  it('siteStatsService 的评论计数委托给 commentSidebarService 的 public_comments 计数', () => {
    const statsCode = stripComments(files.siteStatsService);
    expect(statsCode).toContain('commentSidebarService.getPublicCount()');
    expect(statsCode).toContain("SITE_COUNT_FIELDS = 'id'");
    expect(statsCode).not.toContain("collection('comments')");
  });

  it('侧栏最近评论读 public_comments，不再读受限的 comments 集合', () => {
    const sidebarCode = stripComments(files.commentSidebarService);
    expect(sidebarCode).toContain("PUBLIC_COMMENT_COLLECTION = 'public_comments'");
    expect(sidebarCode).toContain('post_id.status = "published"');
    expect(sidebarCode).toContain('deleted = false');
    expect(sidebarCode).not.toContain("super('comments')");
    expect(files.recentComments).toContain('useRecentComments(5)');
  });
});
