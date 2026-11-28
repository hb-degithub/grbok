import type { Post } from '../types/pocketbase';
import { cachedFetchJson } from './pb-cache';
import { pbBaseUrl } from './pb-base-url';

/**
 * 文章列表的同构数据契约（SSR 直出 + 客户端水合复用）。
 *
 * 背景（R2）：`/posts/`、`/tags/[slug]`、首页此前把列表完全交给
 * `<PostList client:visible />`，首份 HTML 只有 12 行骨架；关闭 JS 或组件未进入
 * 视口前看不到任何文章，开启 JS 后水合又对同一页发了一次 PocketBase 请求。
 *
 * 现在页面在 SSR 阶段用这个模块取「URL 当前页」，把 `InitialPostFeed` 作为
 * 普通 props 交给 PostList：首帧直接渲染真实文章，水合后比对 `queryKey` 一致就
 * 复用，不再发重复请求。
 *
 * 边界：
 * - 只读已发布文章（`status = "published"`），草稿/归档永不进入公开列表；
 * - 投影掉正文 `content`（列表不渲染正文，是体积最大的一块），但保留
 *   `contentLength`。PostCard 目前按 `content.length / 300` 估算阅读时长
 *   （原计划第 14 项的派生字段交付前，PostList 用 contentLength 做兼容投影）；
 * - 稳定排序 `-published_at,-id`：同一天发布的两篇文章在分页边界不会因
 *   PB 默认排序抖动而重复/漏掉；
 * - 真实取数失败写进 `error`，绝不返回「空列表」把故障伪装成「暂无文章」。
 */

/** 首页嵌入列表的真实口径：每页 6 篇。 */
export const HOME_FEED_PER_PAGE = 6;
/** `/posts/` 与 `/tags/[slug]` 的真实口径：每页 12 篇。 */
export const LIST_FEED_PER_PAGE = 12;
/** 列表页固定排序：发布时间倒序，再用 id 兜底保证跨页稳定。 */
export const FEED_SORT = '-published_at,-id';

/**
 * PB 侧字段投影。`content` 必须取回（用来量真实字符数保证阅读时长口径一致），
 * 但会在 `toFeedItem` 里被剥掉，不会进入岛屿 props / 首份 HTML。
 */
const FEED_FIELDS = 'id,title,slug,excerpt,cover,status,published_at,content';

/** 单次 PB 请求超时：与详情页 503 分支保持同一预算。 */
const FETCH_TIMEOUT_MS = 3000;

/** SSR 列表缓存：30s 内同一页复用（失败不进缓存，下个请求会真的重试）。 */
const FEED_TTL_MS = 30_000;

/** 标签关系分页上限：PB 单页最多 500 条；20 批 = 1 万条只作防御性护栏。 */
const TAG_RELATION_BATCH = 500;
const TAG_RELATION_MAX_BATCHES = 20;

/** 列表投影条目：正文被投影掉，只留下与阅读时长等价的字符数。 */
export interface PostFeedItem extends Omit<Post, 'content'> {
  /**
   * 正文真实字符数（不是截断后的正文）。
   * PostCard 用 `content.length / 300` 估算阅读时长（原计划第 14 项的兼容口径）。
   */
  contentLength: number;
}

/** 页面与 PostList / usePosts 之间传递的列表快照。 */
export interface InitialPostFeed {
  items: PostFeedItem[];
  page: number;
  perPage: number;
  totalPages: number;
  totalItems: number;
  tagSlug?: string;
  /** 查询条件指纹：SSR 与客户端必须用同一函数生成，相等才复用、不重复请求。 */
  queryKey: string;
  /** 真实取数失败的可读原因；存在即代表「故障」，不是「空数据」。 */
  error?: string;
}

interface PostListResponse {
  items?: Post[];
  page?: number;
  perPage?: number;
  totalItems?: number;
  totalPages?: number;
}

interface TagResponse {
  items?: Array<{ id?: string }>;
}

interface PostTagResponse {
  items?: Array<{ post_id?: string }>;
}

/**
 * 页码收敛：空串 / NaN / 0 / 负数一律回到第 1 页。
 *
 * 与 PostList 的 `normalizePage` 口径必须完全一致，否则 SSR 取的是第 1 页、
 * 水合后 `queryKey` 却对不上，会白跑一次请求。
 */
export function normalizeFeedPage(value: unknown): number {
  const parsed =
    typeof value === 'number' ? value : Number.parseInt(String(value ?? '').trim(), 10);
  return Number.isFinite(parsed) && parsed > 0 ? Math.trunc(parsed) : 1;
}

/**
 * 查询条件指纹（SSR 与浏览器共用；只描述查询，不描述数据）。
 *
 * 格式被 PostList 本地镜像（组件不能用 named export）。两处必须逐字一致，
 * 由 `posts-feed.test.ts` 的 queryKey 契约用例锁定。
 */
export function buildFeedQueryKey(page: number, perPage: number, tagSlug?: string): string {
  const tag = (tagSlug ?? '').trim();
  return `posts:page=${normalizeFeedPage(page)};perPage=${perPage};tag=${tag}`;
}

/** 正文 → 投影条目：剥掉正文，保留真实字符数。 */
export function toFeedItem(record: Post): PostFeedItem {
  const { content, ...rest } = record;
  return { ...rest, contentLength: typeof content === 'string' ? content.length : 0 };
}

/** PB filter 字符串值：去掉引号/反斜杠，避免拼进 `field="value"` 时改变语义。 */
function escapeFilterValue(value: string): string {
  return value.replace(/["\\]/g, '');
}

function postsListUrl(filter: string, page: number, perPage: number): string {
  const params = new URLSearchParams({
    filter,
    sort: FEED_SORT,
    page: String(page),
    perPage: String(perPage),
    fields: FEED_FIELDS,
  });
  return `${pbBaseUrl()}/api/collections/posts/records?${params.toString()}`;
}

/** 标签 slug → id；不存在返回 null（真空态，不是故障）。 */
async function fetchTagId(tagSlug: string): Promise<string | null> {
  const safeSlug = escapeFilterValue(tagSlug);
  const filter = `slug="${safeSlug}"`;
  const params = new URLSearchParams({ filter, perPage: '1', fields: 'id' });
  const data = await cachedFetchJson<TagResponse>(
    `${pbBaseUrl()}/api/collections/tags/records?${params.toString()}`,
    { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) },
    FEED_TTL_MS,
  );
  return data.items?.[0]?.id ?? null;
}

/**
 * 标签 id → 文章 id 列表（沿用既有 tags → post_tags → posts 关系，不改数据契约）。
 *
 * 按 500 一批翻完，避免一个标签超过 500 篇时静默截断；批次上限只作防御性护栏。
 * 排序用 id 保证多批之间不会因为插入/更新而重复或漏读。
 */
async function fetchTagPostIds(tagId: string): Promise<string[]> {
  const safeId = escapeFilterValue(tagId);
  const filter = `tag_id="${safeId}"`;
  const ids: string[] = [];
  for (let batch = 1; batch <= TAG_RELATION_MAX_BATCHES; batch += 1) {
    const params = new URLSearchParams({
      filter,
      fields: 'post_id',
      sort: 'id',
      page: String(batch),
      perPage: String(TAG_RELATION_BATCH),
    });
    const data = await cachedFetchJson<PostTagResponse>(
      `${pbBaseUrl()}/api/collections/post_tags/records?${params.toString()}`,
      { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) },
      FEED_TTL_MS,
    );
    const items = data.items ?? [];
    for (const item of items) {
      if (typeof item.post_id === 'string' && item.post_id) ids.push(item.post_id);
    }
    if (items.length < TAG_RELATION_BATCH) break;
  }
  return ids;
}

export interface FetchPostFeedOptions {
  page: number;
  perPage: number;
  tagSlug?: string;
  /** 页面已经解析过标签 id 时传入，省掉一次 tags 请求。 */
  tagId?: string;
}

/**
 * SSR 取「URL 当前页」的已发布文章快照。
 *
 * 失败 → 返回带 `error` 的空快照（页面据此回 503），**不会**返回一个看起来
 * 正常的空列表；标签不存在 / 标签下没有文章 → 真空态（无 `error`）。
 */
export async function fetchPostFeed(options: FetchPostFeedOptions): Promise<InitialPostFeed> {
  const page = normalizeFeedPage(options.page);
  const { perPage } = options;
  const tagSlug = options.tagSlug;
  const queryKey = buildFeedQueryKey(page, perPage, tagSlug);
  /** 空 / 真空态快照：`totalPages: 0` 让「暂无文章」与「越界」可以区分。 */
  const emptyFeed = { page, perPage, totalPages: 0, totalItems: 0, tagSlug, queryKey };

  try {
    let filter = 'status = "published"';

    if (tagSlug) {
      const tagId = options.tagId ?? (await fetchTagId(tagSlug));
      // 标签不存在：真实空态，不是后端故障，也不该去查文章。
      if (!tagId) return { ...emptyFeed, items: [] };

      const postIds = await fetchTagPostIds(tagId);
      // 标签存在但没有关联文章：同样是真空态。
      if (postIds.length === 0) return { ...emptyFeed, items: [] };
      filter += ` && id in "${postIds.map(escapeFilterValue).join(',')}"`;
    }

    const data = await cachedFetchJson<PostListResponse>(
      postsListUrl(filter, page, perPage),
      { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) },
      FEED_TTL_MS,
    );

    const records = Array.isArray(data.items) ? data.items : [];
    const totalItems =
      typeof data.totalItems === 'number' && Number.isFinite(data.totalItems)
        ? data.totalItems
        : records.length;
    const totalPages =
      typeof data.totalPages === 'number' && Number.isFinite(data.totalPages)
        ? data.totalPages
        : totalItems > 0
          ? Math.ceil(totalItems / perPage)
          : 0;

    return {
      items: records.map(toFeedItem),
      // 页码固定回显「请求的页码」而不是 PB 回包里的 page：越界页 PB 会原样回显，
      // 但页面需要的判断依据是「用户要的是第几页」。
      page,
      perPage: typeof data.perPage === 'number' && data.perPage > 0 ? data.perPage : perPage,
      totalPages: Math.max(0, totalPages),
      totalItems: Math.max(0, totalItems),
      tagSlug,
      queryKey,
    };
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    console.error('[ssr:posts-feed] fetch_failed', {
      page,
      perPage,
      tagSlug: tagSlug ?? null,
      pbUrl: pbBaseUrl(),
      reason,
    });
    // 关键：故障带 error 返回，页面据此 503；绝不伪装成「暂无文章」。
    return { ...emptyFeed, items: [], error: reason };
  }
}
