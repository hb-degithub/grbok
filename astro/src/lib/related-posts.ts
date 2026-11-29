/**
 * 相关文章推荐算法 -- 基于共享标签数计算文章相似度。
 *
 * 纯函数，无副作用，可被 RelatedPosts 组件或 SSR 端调用。
 * 不修改任何现有组件（遵守资产保全协议）。
 *
 * 注意：PocketBase 的 posts 表没有 tags 字段，标签通过 post_tags 关系表关联。
 * 调用方需先通过 post_tags 查询获取每篇文章的 tag slug 数组，再传入此函数。
 *
 * R6 增补：文末「下一篇」在缺少系列元数据时复用同一套共享标签算法，并新增
 * - `selectRelatedPosts`：候选集二次过滤（只链接已发布文章）+ 输出轻量链接；
 * - `fetchRelatedPosts`：SSR 侧的有限查询（最多 3 条），失败静默降级为空，
 *   绝不影响正文渲染。
 */

import type { Post } from '../types/pocketbase';
import { cachedFetchJson } from './pb-cache';
import { pbBaseUrl } from './pb-base-url';
import { buildPostIdOrTerms } from './posts-feed';

interface PostWithTags extends Post {
  /** 从 post_tags 关系表映射而来的 tag slug 数组 */
  tagSlugs?: string[];
}

/** 文末推荐候选：文章记录 + 共享标签数组（可只带轻量字段）。 */
export type RelatedPostCandidate = Partial<Post> & {
  id: string;
  tagSlugs?: string[];
};

/** 文末「下一篇 / 相关文章」链接（只暴露渲染所需字段）。 */
export interface RelatedPostLink {
  id: string;
  title: string;
  slug: string;
  published_at: string;
}

/** 可注入的取数函数签名（默认为 cachedFetchJson，便于单测替换）。 */
export type RelatedFetchJson = (
  url: string,
  init?: RequestInit,
  ttlMs?: number,
) => Promise<unknown>;

export interface RelatedPostSource {
  fetchJson?: RelatedFetchJson;
  pbBaseUrl?: () => string;
}

/** 详情页新增查询的单项预算：推荐失败要快速降级，不能拖慢正文渲染。 */
const RELATED_TIMEOUT_MS = 1500;
/** 与详情页其它取数一致的 30s 缓存。 */
const RELATED_TTL_MS = 30_000;
/** 一篇最多用 20 个标签找相关文章（filter URL 长度可控）。 */
const MAX_RELATED_TAGS = 20;
/** 单向关系候选上限：单次 posts 查询最多 60 个 OR 条件。 */
const MAX_RELATED_CANDIDATES = 60;
/** 关系表单页上限（PB 最大值）；超出会分批，当前实现只取第一页。 */
const RELATION_PAGE_SIZE = 500;

/** PB filter 字符串值：去掉引号/反斜杠，避免拼进 `field="value"` 时改变语义。 */
function escapeFilterValue(value: string): string {
  return String(value ?? '').replace(/["\\]/g, '');
}

function buildTagIdOrTerms(tagIds: string[]): string {
  return tagIds
    .map((id) => escapeFilterValue(id).trim())
    .filter(Boolean)
    .map((id) => `tag_id="${id}"`)
    .join(' || ');
}

/**
 * 候选文章查询 filter：必须限定已发布、排除当前文章，并只挑指定 id。
 *
 * 即便上游夹具/PB 回包混入草稿，`selectRelatedPosts` 仍会二次过滤；
 * 这里的 `status = "published"` 是为了让 PB 侧先排除，避免把撤稿文章取回前端。
 */
export function buildPublishedCandidatesFilter(ids: string[], excludeId: string): string {
  const parts = ['status = "published"'];
  const safeExclude = escapeFilterValue(excludeId).trim();
  if (safeExclude) parts.push(`id != "${safeExclude}"`);
  const orTerms = buildPostIdOrTerms(ids);
  if (orTerms) parts.push(`(${orTerms})`);
  return parts.join(' && ');
}

function toRelatedLink(candidate: RelatedPostCandidate): RelatedPostLink {
  return {
    id: String(candidate.id),
    title: typeof candidate.title === 'string' ? candidate.title : '',
    slug: typeof candidate.slug === 'string' ? candidate.slug : '',
    published_at: typeof candidate.published_at === 'string' ? candidate.published_at : '',
  };
}

function recencyOf(candidate: RelatedPostCandidate): number {
  const raw = typeof candidate.published_at === 'string' ? Date.parse(candidate.published_at) : NaN;
  return Number.isFinite(raw) ? raw : 0;
}

/**
 * 从候选集中选出「已发布」的相关文章（R6 文末导航）。
 *
 * - 只接受 `status === 'published'` 且有非空 slug 的记录；
 * - 排除当前文章与共享标签数为 0 的候选；
 * - 共享标签多者优先，同分按发布时间倒序、id 倒序保证稳定；
 * - 无候选返回空数组，页面回退到既有「返回文章列表 / 返回首页」。
 */
export function selectRelatedPosts(
  current: { id?: string; tagSlugs?: string[] } | null | undefined,
  candidates: RelatedPostCandidate[],
  limit = 1,
): RelatedPostLink[] {
  const currentId = String(current?.id ?? '').trim();
  if (!currentId) return [];

  const currentTags = new Set((current?.tagSlugs ?? []).filter(Boolean));
  if (currentTags.size === 0) return [];

  return candidates
    .filter((candidate) => {
      if (!candidate || candidate.id === currentId) return false;
      if (candidate.status !== 'published') return false;
      return typeof candidate.slug === 'string' && candidate.slug.trim() !== '';
    })
    .map((candidate) => {
      const candidateTags = new Set(candidate.tagSlugs ?? []);
      const shared = [...currentTags].filter((tag) => candidateTags.has(tag)).length;
      return { candidate, shared, recency: recencyOf(candidate) };
    })
    .filter((entry) => entry.shared > 0)
    .sort(
      (left, right) =>
        right.shared - left.shared ||
        right.recency - left.recency ||
        String(right.candidate.id).localeCompare(String(left.candidate.id)),
    )
    .slice(0, Math.max(0, Math.trunc(limit)))
    .map((entry) => toRelatedLink(entry.candidate));
}

/**
 * 旧版「相关文章」算法（保留给既有 RelatedPosts 组件）。
 *
 * R6 的文末导航使用 `selectRelatedPosts`，行为差异仅在多返回共享标签数并做
 * 轻量投影；此处不改动既有签名，避免影响其它调用方。
 */
export function computeRelatedPosts(
  current: PostWithTags,
  all: PostWithTags[],
  limit = 3,
): PostWithTags[] {
  const currentTags = new Set(current.tagSlugs || []);
  if (!currentTags.size) return [];

  return all
    .filter((p) => p.id !== current.id && p.status === 'published')
    .map((p) => {
      const pTags = new Set(p.tagSlugs || []);
      const shared = [...currentTags].filter((t) => pTags.has(t)).length;
      // 时间衰减仅用于同分排序（shared 相同时近期文章优先），不影响是否入选
      const recency = p.published_at ? new Date(p.published_at).getTime() / 1e12 : 0;
      return { post: p, score: shared, recency };
    })
    // 仅推荐有共享标签的文章（shared > 0）
    .filter((x) => x.score > 0)
    .sort((a, b) => b.score - a.score || b.recency - a.recency)
    .slice(0, limit)
    .map((x) => x.post);
}

function relationUrl(base: string, params: URLSearchParams): string {
  return `${base}/api/collections/post_tags/records?${params.toString()}`;
}

/**
 * SSR 取文末相关文章（最多 3 次查询，失败静默返回空）。
 *
 * 查询顺序：当前文章标签 → 这些标签下的文章关系 → 已发布候选文章。
 * 任何一步失败（超时 / PB 故障 / 数据形状异常）都只记一条 warn 并返回空数组，
 * 让详情页照常渲染正文与既有「返回文章列表 / 返回首页」导航。
 */
export async function fetchRelatedPosts(
  current: { id: string; tagSlugs?: string[] },
  source: RelatedPostSource = {},
  limit = 1,
): Promise<RelatedPostLink[]> {
  const postId = String(current?.id ?? '').trim();
  if (!postId) return [];

  const fetchJson: RelatedFetchJson = source.fetchJson ?? cachedFetchJson;
  const base = (source.pbBaseUrl ?? pbBaseUrl)();
  const signal = () => AbortSignal.timeout(RELATED_TIMEOUT_MS);

  try {
    // 1) 当前文章的标签
    const tagParams = new URLSearchParams({
      filter: `post_id="${escapeFilterValue(postId)}"`,
      fields: 'tag_id',
      sort: 'tag_id',
      perPage: String(MAX_RELATED_TAGS),
    });
    const tagData = (await fetchJson(relationUrl(base, tagParams), { signal: signal() }, RELATED_TTL_MS)) as {
      items?: Array<{ tag_id?: string }>;
    };
    const tagIds = [
      ...new Set(
        (tagData.items ?? [])
          .map((item) => (typeof item.tag_id === 'string' ? item.tag_id.trim() : ''))
          .filter(Boolean),
      ),
    ].slice(0, MAX_RELATED_TAGS);
    if (tagIds.length === 0) return [];

    // 2) 共享标签下的其它文章关系（同一篇文章可命中多个标签）
    const relationParams = new URLSearchParams({
      filter: `(${buildTagIdOrTerms(tagIds)})`,
      fields: 'post_id,tag_id',
      sort: 'post_id',
      perPage: String(RELATION_PAGE_SIZE),
    });
    const relationData = (await fetchJson(relationUrl(base, relationParams), { signal: signal() }, RELATED_TTL_MS)) as {
      items?: Array<{ post_id?: string; tag_id?: string }>;
    };

    const sharedTags = new Map<string, string[]>();
    for (const relation of relationData.items ?? []) {
      const relatedId = typeof relation.post_id === 'string' ? relation.post_id.trim() : '';
      const tagId = typeof relation.tag_id === 'string' ? relation.tag_id.trim() : '';
      if (!relatedId || !tagId || relatedId === postId || !tagIds.includes(tagId)) continue;
      const tags = sharedTags.get(relatedId) ?? [];
      if (!tags.includes(tagId)) tags.push(tagId);
      sharedTags.set(relatedId, tags);
    }
    if (sharedTags.size === 0) return [];

    // 3) 已发布候选文章（仅取渲染所需轻量字段）
    const candidateIds = [...sharedTags.keys()].slice(0, MAX_RELATED_CANDIDATES);
    const postParams = new URLSearchParams({
      filter: buildPublishedCandidatesFilter(candidateIds, postId),
      fields: 'id,title,slug,published_at,status',
      sort: '-published_at,-id',
      perPage: String(candidateIds.length),
    });
    const postData = (await fetchJson(
      `${base}/api/collections/posts/records?${postParams.toString()}`,
      { signal: signal() },
      RELATED_TTL_MS,
    )) as { items?: Post[] };

    const candidates: RelatedPostCandidate[] = (postData.items ?? []).map((record) => ({
      ...record,
      tagSlugs: sharedTags.get(record.id) ?? [],
    }));

    return selectRelatedPosts({ id: postId, tagSlugs: tagIds }, candidates, limit);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    console.warn('[ssr:related-posts] fetch_failed', { postId, reason });
    return [];
  }
}
