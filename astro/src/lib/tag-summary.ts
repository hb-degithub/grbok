import { cachedFetchJson } from './pb-cache';
import { pbBaseUrl } from './pb-base-url';

/**
 * 标签索引页（`/tags`）的数据装配。
 *
 * 2026-11-28 计划第 17 项背景：
 * - 旧实现先拉 `tags?perPage=200`，再拉 `post_tags?perPage=500&expand=post_id`，
 *   两段串行，且 500 条关系之外的标签文章被静默截断，`总数` 与 `前三篇` 都不可信；
 * - 现在标签列表与文章关系查询并行（各自降级），随后由只读汇总接口
 *   （`pb_hooks/tag_summary.pb.js`）在数据库里按当前页标签分组，返回准确的
 *   已发布文章总数与按 `published_at DESC, id DESC` 排序的前三篇；
 * - 零篇标签必须保留：页面行模型对每个标签都输出一行，而不是过滤掉 0 篇的标签；
 * - 汇总失败时回退到并行的关系快照（可能不完整，标记为 `relation-fallback`）；
 *   两级都失败时 `total` 为 `null`（未知），绝不伪装成「0 篇」。
 *
 * 本模块只读；不发起任何写请求。
 */

/** 标签列表每页 24 个（`/tags?page=N`，SSR 真分页，无 JS 也能翻页）。 */
export const TAG_INDEX_PER_PAGE = 24;

/** 每个标签展示的最新文章数。 */
export const TAG_TOP_POST_COUNT = 3;

/** 单次汇总请求允许携带的标签 id 上限（当前页最多 24 个，留出余量）。 */
export const TAG_SUMMARY_MAX_IDS = 48;

/** 只读汇总接口（见 `pb_hooks/tag_summary.pb.js`）。 */
const TAG_SUMMARY_PATH = '/api/public/tag-summary';

/** 单次 PB 请求超时：与页面/详情页 3s 预算保持一致。 */
const FETCH_TIMEOUT_MS = 3000;

/** SSR 缓存：60s 内同一标签页复用（失败不缓存，下个请求会真的重试）。 */
const TTL_MS = 60_000;

/** PB id 的安全白名单：只允许 URL 安全字符，其余直接丢弃（SQL 仍用参数绑定）。 */
const TAG_ID_PATTERN = /^[A-Za-z0-9_-]{1,32}$/;

export interface TagIndexItem {
  id: string;
  name: string;
  slug: string;
  description: string;
}

export interface TagSummaryPost {
  id: string;
  title: string;
  slug: string;
  published_at: string;
}

export interface TagSummaryGroup {
  total: number;
  posts: TagSummaryPost[];
}

/** 服务端分组结果；`ok=false` 表示接口故障，页面应展示降级提示。 */
export interface TagSummaryResult {
  ok: boolean;
  groups: Map<string, TagSummaryGroup>;
  error?: string;
}

/** 并行的 `post_tags` 关系快照（只用于汇总失败时的降级展示）。 */
export interface TagRelationSnapshot {
  groups: Map<string, TagSummaryGroup>;
  error?: string;
}

/**
 * 行数据来源：
 * - `database`：服务端分组统计（准确）；
 * - `relation-fallback`：汇总接口故障，退回并行关系快照（可能不完整）；
 * - `unknown`：两级都失败，总数为未知（渲染成 `—`，不是 0）。
 */
export type TagSummarySource = 'database' | 'relation-fallback' | 'unknown';

export interface TagIndexRow {
  tag: TagIndexItem;
  total: number | null;
  posts: TagSummaryPost[];
  source: TagSummarySource;
}

/** 页码收敛：空串 / NaN / 0 / 负数一律回到第 1 页（与列表页 `normalizeFeedPage` 同口径）。 */
export function normalizeTagPage(value: unknown): number {
  const parsed =
    typeof value === 'number' ? value : Number.parseInt(String(value ?? '').trim(), 10);
  return Number.isFinite(parsed) && parsed > 0 ? Math.trunc(parsed) : 1;
}

/** 分页链接：第 1 页保持干净的 `/tags`，其余页 `?page=N`（真实 `<a href>`）。 */
export function tagPageHref(page: number): string {
  const normalized = normalizeTagPage(page);
  return normalized > 1 ? `/tags?page=${normalized}` : '/tags';
}

/** 与 PB `-published_at,-id` 文本排序一致的比较器（同发布时间用 id 兜底）。 */
export function compareTagSummaryPosts(left: TagSummaryPost, right: TagSummaryPost): number {
  const leftAt = String(left?.published_at ?? '');
  const rightAt = String(right?.published_at ?? '');
  if (leftAt !== rightAt) return leftAt < rightAt ? 1 : -1;
  const leftId = String(left?.id ?? '');
  const rightId = String(right?.id ?? '');
  if (leftId !== rightId) return leftId < rightId ? 1 : -1;
  return 0;
}

/** 按 `published_at DESC, id DESC` 排序（不修改入参）。 */
export function sortTagSummaryPosts(posts: TagSummaryPost[]): TagSummaryPost[] {
  return [...posts].sort(compareTagSummaryPosts);
}

function normalizeTotal(value: unknown): number {
  const parsed = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? Math.trunc(parsed) : 0;
}

function normalizePost(value: unknown): TagSummaryPost | null {
  if (!value || typeof value !== 'object') return null;
  const raw = value as Record<string, unknown>;
  const id = typeof raw.id === 'string' ? raw.id.trim() : '';
  const slug = typeof raw.slug === 'string' ? raw.slug.trim() : '';
  if (!id || !slug) return null;
  return {
    id,
    title: typeof raw.title === 'string' ? raw.title : '',
    slug,
    published_at: typeof raw.published_at === 'string' ? raw.published_at : '',
  };
}

/** 汇总接口回包 → tag_id 索引（只接受本次请求过的 id，并按时间/id 归一化排序）。 */
function parseSummaryGroups(body: unknown, requestedIds: string[]): Map<string, TagSummaryGroup> {
  const groups = new Map<string, TagSummaryGroup>();
  const allowed = new Set(requestedIds);
  const list = (body as { groups?: unknown })?.groups;
  if (!Array.isArray(list)) return groups;
  for (const item of list) {
    if (!item || typeof item !== 'object') continue;
    const raw = item as Record<string, unknown>;
    const tagId = typeof raw.tagId === 'string' ? raw.tagId : '';
    if (!allowed.has(tagId)) continue;
    const posts: TagSummaryPost[] = [];
    if (Array.isArray(raw.posts)) {
      for (const post of raw.posts) {
        const normalized = normalizePost(post);
        if (normalized) posts.push(normalized);
      }
    }
    groups.set(tagId, {
      total: normalizeTotal(raw.total),
      posts: sortTagSummaryPosts(posts).slice(0, TAG_TOP_POST_COUNT),
    });
  }
  return groups;
}

function safeTagIds(tagIds: string[]): string[] {
  const seen = new Set<string>();
  const ids: string[] = [];
  for (const value of tagIds) {
    const id = String(value ?? '').trim();
    if (!TAG_ID_PATTERN.test(id) || seen.has(id)) continue;
    seen.add(id);
    ids.push(id);
    if (ids.length >= TAG_SUMMARY_MAX_IDS) break;
  }
  return ids;
}

/**
 * 当前页标签 → 服务端分组统计（总数 + 前三篇）。
 *
 * 失败降级为空 Map + `ok=false`，**不抛异常**：标签列表本身可以照常渲染。
 */
export async function fetchTagSummaries(tagIds: string[]): Promise<TagSummaryResult> {
  const ids = safeTagIds(tagIds);
  if (ids.length === 0) return { ok: true, groups: new Map() };

  const params = new URLSearchParams({ tagIds: ids.join(',') });
  try {
    const body = await cachedFetchJson<unknown>(
      `${pbBaseUrl()}${TAG_SUMMARY_PATH}?${params.toString()}`,
      { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) },
      TTL_MS,
    );
    return { ok: true, groups: parseSummaryGroups(body, ids) };
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    console.error('[ssr:tag-summary] summary_failed', { count: ids.length, reason });
    return { ok: false, groups: new Map(), error: reason };
  }
}

/**
 * 页面行模型：每个标签一行（零篇标签也保留）。
 *
 * - 汇总成功：缺失分组 = 真实 0 篇（`database`）；
 * - 汇总失败：用并行关系快照（`relation-fallback`）；
 * - 两级都失败：`total=null`（`unknown`），前端渲染 `—` 而不是编造 0 篇。
 */
export function buildTagIndexRows(
  tags: TagIndexItem[],
  summary: TagSummaryResult,
  fallback: TagRelationSnapshot,
): TagIndexRow[] {
  return tags.map((tag) => {
    const exact = summary.ok ? summary.groups.get(tag.id) : undefined;
    if (exact) {
      return {
        tag,
        total: normalizeTotal(exact.total),
        posts: sortTagSummaryPosts(exact.posts).slice(0, TAG_TOP_POST_COUNT),
        source: 'database',
      };
    }
    if (summary.ok) {
      return { tag, total: 0, posts: [], source: 'database' };
    }

    const degraded = fallback.groups.get(tag.id);
    if (degraded) {
      return {
        tag,
        total: normalizeTotal(degraded.total),
        posts: sortTagSummaryPosts(degraded.posts).slice(0, TAG_TOP_POST_COUNT),
        source: 'relation-fallback',
      };
    }
    return { tag, total: null, posts: [], source: 'unknown' };
  });
}
