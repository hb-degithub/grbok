// @vitest-environment node
/**
 * R6 · 文末「下一篇 / 相关文章」选择契约。
 *
 * 需求：文末只链接**已发布**文章；基于共享标签选出相关文章；当前文章、草稿、
 * 已撤稿、slug 为空的记录一律不能出现在链接里；推荐查询失败必须静默降级为空，
 * 绝不影响正文渲染。
 */
import { describe, expect, it, vi } from 'vitest';
import type { Post } from '../../types/pocketbase';
import {
  buildPublishedCandidatesFilter,
  computeRelatedPosts,
  fetchRelatedPosts,
  selectRelatedPosts,
  type RelatedPostCandidate,
} from '../related-posts';

function post(overrides: Partial<Post> & Record<string, unknown>): Post {
  return {
    id: 'post',
    title: '标题',
    slug: 'slug',
    content: '',
    excerpt: '',
    cover: '',
    status: 'published',
    author: 'author-1',
    published_at: '2026-11-01 08:00:00.000Z',
    views: 0,
    created: '2026-11-01 08:00:00.000Z',
    updated: '2026-11-01 08:00:00.000Z',
    ...overrides,
  } as Post;
}

const current = post({ id: 'post-current', title: '当前文章', slug: 'current' });

describe('selectRelatedPosts · 只链接已发布文章', () => {
  it('排除当前文章、草稿、已撤稿与空 slug', () => {
    const candidates: RelatedPostCandidate[] = [
      { ...post({ id: 'post-current', slug: 'current' }), tagSlugs: ['tag-a'] },
      { ...post({ id: 'post-draft', status: 'draft', slug: 'draft' }), tagSlugs: ['tag-a'] },
      { ...post({ id: 'post-archived', status: 'archived', slug: 'archived' }), tagSlugs: ['tag-a'] },
      { ...post({ id: 'post-empty-slug', slug: '' }), tagSlugs: ['tag-a'] },
      { ...post({ id: 'post-published', slug: 'published' }), tagSlugs: ['tag-a'] },
    ];

    const result = selectRelatedPosts({ ...current, tagSlugs: ['tag-a'] }, candidates, 3);

    expect(result.map((item) => item.id)).toEqual(['post-published']);
    expect(result[0]).toMatchObject({
      id: 'post-published',
      title: '标题',
      slug: 'published',
      published_at: '2026-11-01 08:00:00.000Z',
    });
  });

  it('共享标签多的优先，同分时新的优先', () => {
    const candidates: RelatedPostCandidate[] = [
      {
        ...post({ id: 'post-one-tag-new', published_at: '2026-11-20 00:00:00.000Z' }),
        tagSlugs: ['tag-a'],
      },
      {
        ...post({ id: 'post-two-tags', published_at: '2026-10-01 00:00:00.000Z' }),
        tagSlugs: ['tag-a', 'tag-b'],
      },
      {
        ...post({ id: 'post-one-tag-old', published_at: '2026-09-01 00:00:00.000Z' }),
        tagSlugs: ['tag-b'],
      },
    ];

    const result = selectRelatedPosts({ ...current, tagSlugs: ['tag-a', 'tag-b'] }, candidates, 3);

    expect(result.map((item) => item.id)).toEqual([
      'post-two-tags',
      'post-one-tag-new',
      'post-one-tag-old',
    ]);
  });

  it('没有共享标签的候选不推荐；limit 生效', () => {
    const candidates: RelatedPostCandidate[] = [
      { ...post({ id: 'post-unrelated' }), tagSlugs: ['tag-z'] },
      { ...post({ id: 'post-related-1' }), tagSlugs: ['tag-a'] },
      { ...post({ id: 'post-related-2' }), tagSlugs: ['tag-a'] },
    ];

    // 同分同时间时按 id 倒序兜底，保证不同进程的排序结果完全一致。
    const result = selectRelatedPosts({ ...current, tagSlugs: ['tag-a'] }, candidates, 1);
    expect(result.map((item) => item.id)).toEqual(['post-related-2']);
  });

  it('没有候选时返回空数组（页面回退到返回列表/首页）', () => {
    expect(selectRelatedPosts({ ...current, tagSlugs: ['tag-a'] }, [], 1)).toEqual([]);
  });
});

describe('computeRelatedPosts · 既有相关文章算法保持可用', () => {
  it('仍按共享标签数排序并排除当前文章', () => {
    const result = computeRelatedPosts(
      { ...current, tagSlugs: ['tag-a', 'tag-b'] },
      [
        { ...post({ id: 'a' }), tagSlugs: ['tag-a'] },
        { ...post({ id: 'b' }), tagSlugs: ['tag-a', 'tag-b'] },
        { ...post({ id: 'post-current' }), tagSlugs: ['tag-a', 'tag-b'] },
      ],
      2,
    );

    expect(result.map((item) => item.id)).toEqual(['b', 'a']);
  });
});

describe('buildPublishedCandidatesFilter · 查询必须限定已发布', () => {
  it('包含 status = "published"、排除当前 id、并转义引号', () => {
    const filter = buildPublishedCandidatesFilter(['post-1', 'post-2'], 'post"current');

    expect(filter).toContain('status = "published"');
    expect(filter).toContain('id != "postcurrent"');
    expect(filter).toContain('(id="post-1" || id="post-2")');
  });

  it('候选 id 为空时只返回已发布过滤，不会退化成全表查询条件', () => {
    expect(buildPublishedCandidatesFilter([], 'post-current')).toBe(
      'status = "published" && id != "post-current"',
    );
  });
});

describe('fetchRelatedPosts · SSR 取数与静默降级', () => {
  it('按当前文章标签取关系，再查已发布候选文章，返回轻量链接', async () => {
    const fetchJson = vi.fn(async (url: string) => {
      const parsed = new URL(url);
      const filter = parsed.searchParams.get('filter') ?? '';

      if (parsed.pathname === '/api/collections/post_tags/records' && filter.includes('post_id=')) {
        return {
          items: [
            { id: 'rel-1', post_id: 'post-related', tag_id: 'tag-a' },
            { id: 'rel-2', post_id: 'post-current', tag_id: 'tag-a' },
          ],
        };
      }
      if (parsed.pathname === '/api/collections/post_tags/records') {
        return { items: [{ id: 'rel-3', post_id: 'post-related', tag_id: 'tag-a' }] };
      }
      // 候选文章查询：夹具故意混入草稿，验证实现层二次过滤
      return {
        items: [
          post({ id: 'post-related', title: '相关文章', slug: 'related' }),
          post({ id: 'post-draft', title: '草稿', slug: 'draft', status: 'draft' }),
        ],
      };
    });

    const result = await fetchRelatedPosts(current, { fetchJson, pbBaseUrl: () => 'http://pb.test' });

    expect(result).toEqual([
      {
        id: 'post-related',
        title: '相关文章',
        slug: 'related',
        published_at: '2026-11-01 08:00:00.000Z',
      },
    ]);

    const filters = fetchJson.mock.calls.map(([url]) => {
      const parsed = new URL(String(url));
      return parsed.searchParams.get('filter') ?? '';
    });
    // 关系查询用当前文章 id；候选文章查询必须限定 published
    expect(filters[0]).toBe('post_id="post-current"');
    expect(filters[filters.length - 1]).toContain('status = "published"');
    expect(filters[filters.length - 1]).toContain('id="post-related"');
  });

  it('当前文章没有标签时直接返回空，不发后续请求', async () => {
    const fetchJson = vi.fn(async () => ({ items: [] }));

    const result = await fetchRelatedPosts(current, { fetchJson, pbBaseUrl: () => 'http://pb.test' });

    expect(result).toEqual([]);
    expect(fetchJson).toHaveBeenCalledTimes(1);
  });

  it('推荐查询失败时静默降级为空（不抛错、不影响正文）', async () => {
    const fetchJson = vi.fn(async () => {
      throw new Error('PB timeout');
    });

    await expect(
      fetchRelatedPosts(current, { fetchJson, pbBaseUrl: () => 'http://pb.test' }),
    ).resolves.toEqual([]);
  });

  it('缺失 id 时不做任何请求', async () => {
    const fetchJson = vi.fn();

    const result = await fetchRelatedPosts({ id: '' }, { fetchJson, pbBaseUrl: () => 'http://pb.test' });

    expect(result).toEqual([]);
    expect(fetchJson).not.toHaveBeenCalled();
  });
});
