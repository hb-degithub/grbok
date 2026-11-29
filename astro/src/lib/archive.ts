import { cachedFetchJson } from './pb-cache';
import { pbBaseUrl } from './pb-base-url';

/**
 * R7 归档的数据契约（SSR 取数 + 固定时区分组 + 年份分页）。
 *
 * 背景（`docs/superpowers/plans/2026-11-28-reader-experience-and-release.md` §R7）：
 * - 旧归档页写死 `perPage=500` 一次取数，把「截断后的 500 条」当全站总数；
 *   超过 500 篇后更早的文章永远不可达。这里改为按 PB 单页上限（500）翻页读全量
 *   元数据，用 PB 回包的 `totalItems` 校验是否真的读完，读不全就报错——绝不把
 *   不完整扫描伪装成「全站总数」。
 * - 旧分组用 `new Date().getFullYear()`，依赖服务器时区：`2025-12-31T18:00:00Z`
 *   在 UTC 是 2025 年，在 Asia/Shanghai 已是 2026-01-01 02:00。这里固定用
 *   `SITE_TIME_ZONE` 归属年/月，与部署机 TZ 无关。
 * - 旧实现 `catch {}` 吞掉所有错误再渲染「暂无归档文章」。现在失败返回
 *   `state: 'error'`，页面据此回 503 并给出重试入口；「真空」「年份无文章」
 *   「页码越界」各自独立，不允许互相冒充。
 *
 * 排序固定 `-published_at,-id`：同一时间戳的文章在分页边界不会因排序抖动而
 * 重复/漏掉（与 PostList 的稳定排序口径一致）。
 */

/** 站点时区：年份/月份归属与日期展示的唯一来源。 */
export const SITE_TIME_ZONE = 'Asia/Shanghai';
/** 归档页每页条数（读取口径，不是 PB 单次请求上限）。 */
export const ARCHIVE_PER_PAGE = 50;
/** PB 列表单次请求上限（0.22.x 最大 500）。 */
export const ARCHIVE_PB_PER_PAGE = 500;
/** 稳定性排序：发布时间倒序 + id 倒序兜底。 */
export const ARCHIVE_SORT = '-published_at,-id';

/** 单次 PB 请求超时：与详情页/列表页 503 分支保持同一预算。 */
const FETCH_TIMEOUT_MS = 3000;
/** 扫描结果的进程内缓存：60s 内同一批 URL 复用（失败不进缓存，重试会真实回源）。 */
const ARCHIVE_TTL_MS = 60_000;
/**
 * 防御性护栏：50 页 × 500 = 2.5 万篇。超过时宁可报错也不能静默截断——
 * 截断正是 R7 要修的问题。
 */
const MAX_SCAN_PAGES = 50;

/** 归档行只需要这几个字段：不拉正文，也不拉作者关系。 */
export interface ArchivePost {
  id: string;
  title: string;
  slug: string;
  published_at: string;
}

/** 单个月份分组（只包含当前页内的文章，跨页月份会自然出现在两页）。 */
export interface ArchiveMonthGroup {
  month: number;
  posts: ArchivePost[];
}

/** 单个年份分组。 */
export interface ArchiveYearGroup {
  year: number;
  months: ArchiveMonthGroup[];
}

/** 年份导航条目：真实篇数来自完整扫描，不是当前页条数。 */
export interface ArchiveYearSummary {
  year: number;
  totalItems: number;
}

/**
 * SSR 结果状态：
 * - `ok`：正常渲染当前年份的当前页；
 * - `empty`：全站确实 0 篇已发布文章（真实空归档）；
 * - `undated`：有已发布文章，但都缺少有效发布时间，无法按年份归档；
 * - `year-empty`：指定年份没有文章（页面仍 200，并给出有效年份入口）；
 * - `out-of-range`：页码超出该年份总页数（页面仍 200，并给出第 1 页入口）；
 * - `error`：PB 取数失败（页面 503，绝不显示 0 篇/空归档）。
 */
export type ArchiveState = 'ok' | 'empty' | 'undated' | 'year-empty' | 'out-of-range' | 'error';

export interface ArchiveSnapshot {
  state: ArchiveState;
  /** 仅 `error` 存在：可读的失败原因（不含敏感信息）。 */
  error?: string;
  /** 全站已发布文章真实总数（PB totalItems 与实际扫描结果交叉校验后）。 */
  totalItems: number;
  /** 有已发布文章的年份（倒序）与每年真实篇数。 */
  years: ArchiveYearSummary[];
  /** URL 上声明的年份（格式合法时），即使该年没有文章。 */
  requestedYear: number | null;
  /** 实际展示的年份；null = 没有可展示的年份。 */
  selectedYear: number | null;
  page: number;
  perPage: number;
  /** 当前年份真实总页数（0 表示该年没有文章）。 */
  totalPages: number;
  /** 当前年份真实总篇数。 */
  yearTotalItems: number;
  /** 当前页文章（已按稳定顺序排序）。 */
  posts: ArchivePost[];
  /** 当前页按月份分组后的结果。 */
  groups: ArchiveYearGroup[];
  /** 已发布但没有有效发布时间、无法归入年份的篇数（不参与分组/分页）。 */
  undatedCount: number;
}

interface ShanghaiDateParts {
  year: number;
  month: number;
  day: number;
}

const SHANGHAI_PARTS_FORMATTER = new Intl.DateTimeFormat('en-US', {
  timeZone: SITE_TIME_ZONE,
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
});

function pad2(value: number): string {
  return String(value).padStart(2, '0');
}

/**
 * 把任意时间值解析为固定站点时区（Asia/Shanghai）的年/月/日。
 *
 * 不用 `getFullYear()`/`getMonth()`：它们跟随服务器时区，跨年边界会错位；
 * 也不用 `toLocaleDateString()` 直接产出年份：不同 ICU 的标点/历法可能不同。
 * `formatToParts` 取数字化字段，结果与运行环境 locale 无关。
 */
export function shanghaiDateParts(value: string | number | Date): ShanghaiDateParts | null {
  let date: Date;
  if (value instanceof Date) {
    date = value;
  } else if (typeof value === 'number') {
    date = new Date(value);
  } else {
    const text = typeof value === 'string' ? value.trim() : '';
    if (!text) return null;
    date = new Date(text);
  }
  if (Number.isNaN(date.getTime())) return null;

  const parts = SHANGHAI_PARTS_FORMATTER.formatToParts(date);
  const read = (type: Intl.DateTimeFormatPartTypes): number => {
    const found = parts.find((part) => part.type === type);
    return found ? Number.parseInt(found.value, 10) : Number.NaN;
  };
  const year = read('year');
  const month = read('month');
  const day = read('day');
  if (!Number.isFinite(year) || !Number.isFinite(month) || !Number.isFinite(day)) return null;
  return { year, month, day };
}

/** 归档行日期展示（`MM-DD`，东八区）；无效日期返回空串而不是 NaN。 */
export function formatArchiveMonthDay(value: string | number | Date): string {
  const parts = shanghaiDateParts(value);
  return parts ? `${pad2(parts.month)}-${pad2(parts.day)}` : '';
}

/**
 * 与 PB `-published_at,-id` 文本排序完全一致（SQLite BINARY 比较）。
 *
 * 即使 PB 回包已经排好，本地分组前仍再排一次：夹具/代理/缓存层任何一处
 * 丢顺序，归档都不能因此抖动。
 */
export function compareArchivePosts(left: ArchivePost, right: ArchivePost): number {
  const leftAt = String(left.published_at ?? '');
  const rightAt = String(right.published_at ?? '');
  if (leftAt !== rightAt) return leftAt < rightAt ? 1 : -1;
  const leftId = String(left.id ?? '');
  const rightId = String(right.id ?? '');
  if (leftId !== rightId) return leftId < rightId ? 1 : -1;
  return 0;
}

/**
 * 按固定站点时区分组为「年 → 月 → 文章」。
 *
 * 输入先按 `-published_at,-id` 稳定排序；无效/缺失日期不会虚构年份（跳过），
 * 它们由调用方用 `undatedCount` 单独披露。
 */
export function groupArchivePosts(posts: ArchivePost[]): ArchiveYearGroup[] {
  const sorted = [...posts].sort(compareArchivePosts);
  const groups: ArchiveYearGroup[] = [];
  for (const post of sorted) {
    const parts = shanghaiDateParts(post.published_at);
    if (!parts) continue;
    let yearGroup = groups.find((group) => group.year === parts.year);
    if (!yearGroup) {
      yearGroup = { year: parts.year, months: [] };
      groups.push(yearGroup);
    }
    let monthGroup = yearGroup.months.find((group) => group.month === parts.month);
    if (!monthGroup) {
      monthGroup = { month: parts.month, posts: [] };
      yearGroup.months.push(monthGroup);
    }
    monthGroup.posts.push(post);
  }
  return groups;
}

/**
 * 页码收敛：空串 / NaN / 0 / 负数一律回到第 1 页（与 PostList 口径一致）。
 */
export function normalizeArchivePage(value: unknown): number {
  const parsed =
    typeof value === 'number' ? value : Number.parseInt(String(value ?? '').trim(), 10);
  return Number.isFinite(parsed) && parsed > 0 ? Math.trunc(parsed) : 1;
}

/**
 * 年份参数：只接受 4 位数字（1000–9999）。
 * 非法值返回 null（页面回退到「最新有文章的年份」），不猜测、不伪造 1970。
 */
export function parseArchiveYear(value: unknown): number | null {
  const text =
    typeof value === 'number' && Number.isInteger(value)
      ? String(value)
      : String(value ?? '').trim();
  if (!/^\d{4}$/.test(text)) return null;
  const year = Number.parseInt(text, 10);
  return year >= 1000 && year <= 9999 ? year : null;
}

/** 年份分页的真实可分享链接：第 1 页省略 page 参数。 */
export function buildArchiveHref(year: number | null, page: number): string {
  const safePage = normalizeArchivePage(page);
  const params = new URLSearchParams();
  if (year !== null && Number.isFinite(year)) params.set('year', String(year));
  if (safePage > 1) params.set('page', String(safePage));
  const query = params.toString();
  return query ? `/archive?${query}` : '/archive';
}

export type ArchivePageToken = number | 'gap';

/**
 * 分页页码窗口：首尾页始终可见，当前页 ±1；相邻缺 1 页时补成数字，
 * 缺更多时用 `'gap'` 占位，避免整页堆出上百个链接。
 */
export function buildArchivePageTokens(current: number, total: number): ArchivePageToken[] {
  const safeTotal = Math.max(0, Math.trunc(total));
  if (safeTotal <= 0) return [];
  const safeCurrent = Math.min(Math.max(1, Math.trunc(current) || 1), safeTotal);

  const visible = new Set<number>();
  for (let page = safeCurrent - 1; page <= safeCurrent + 1; page += 1) {
    if (page >= 1 && page <= safeTotal) visible.add(page);
  }
  // 贴边时窗口只有 1–2 个页码，补到 3 个，避免出现孤零零的「2」。
  if (visible.size < 3) {
    const start = Math.max(1, Math.min(safeCurrent, safeTotal - 2));
    for (let page = start; page < start + 3; page += 1) {
      if (page >= 1 && page <= safeTotal) visible.add(page);
    }
  }
  visible.add(1);
  visible.add(safeTotal);

  const sorted = [...visible].sort((left, right) => left - right);
  const tokens: ArchivePageToken[] = [];
  for (let index = 0; index < sorted.length; index += 1) {
    const page = sorted[index]!;
    if (index > 0) {
      const previous = sorted[index - 1]!;
      if (page - previous === 2) tokens.push(previous + 1);
      else if (page - previous > 2) tokens.push('gap');
    }
    tokens.push(page);
  }
  return tokens;
}

interface PostsPageResponse {
  items?: unknown[];
  page?: number;
  perPage?: number;
  totalItems?: number;
  totalPages?: number;
}

function postsPageUrl(page: number): string {
  const params = new URLSearchParams({
    filter: 'status="published"',
    sort: ARCHIVE_SORT,
    page: String(page),
    perPage: String(ARCHIVE_PB_PER_PAGE),
    fields: 'id,title,slug,published_at',
  });
  return `${pbBaseUrl()}/api/collections/posts/records?${params.toString()}`;
}

function toArchivePost(record: unknown): ArchivePost | null {
  if (!record || typeof record !== 'object') return null;
  const source = record as Record<string, unknown>;
  const id = typeof source.id === 'string' ? source.id.trim() : '';
  if (!id) return null;
  return {
    id,
    title: typeof source.title === 'string' ? source.title : '',
    slug: typeof source.slug === 'string' ? source.slug : '',
    published_at: typeof source.published_at === 'string' ? source.published_at : '',
  };
}

function toArchivePosts(items: unknown[] | undefined): ArchivePost[] {
  if (!Array.isArray(items)) return [];
  return items
    .map((item) => toArchivePost(item))
    .filter((item): item is ArchivePost => item !== null);
}

/**
 * 翻页读全量已发布文章元数据，并用 PB `totalItems` 校验完整性。
 *
 * 关键取舍：宁可返回「故障」也不能返回「看起来正常但少了几百篇」的归档。
 * 若 PB 声称有 N 篇而扫描只拿到 < N 篇（并发删除、夹具异常、分页错位），
 * 抛错由 `fetchArchive` 归入 error 态。
 */
async function scanPublishedPosts(): Promise<{ posts: ArchivePost[]; totalItems: number }> {
  const first = await cachedFetchJson<PostsPageResponse>(
    postsPageUrl(1),
    { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) },
    ARCHIVE_TTL_MS,
  );
  const firstItems = toArchivePosts(first.items);
  const reportedTotal =
    typeof first.totalItems === 'number' && Number.isFinite(first.totalItems) && first.totalItems >= 0
      ? Math.trunc(first.totalItems)
      : firstItems.length;

  const reportedPages =
    typeof first.totalPages === 'number' && Number.isFinite(first.totalPages) && first.totalPages > 0
      ? Math.trunc(first.totalPages)
      : reportedTotal > 0
        ? Math.ceil(reportedTotal / ARCHIVE_PB_PER_PAGE)
        : 0;
  if (reportedPages > MAX_SCAN_PAGES) {
    throw new Error(
      `归档文章数量超出上限：${reportedPages} 页 > ${MAX_SCAN_PAGES} 页（拒绝静默截断）`,
    );
  }

  const restItems = await Promise.all(
    Array.from({ length: Math.max(0, reportedPages - 1) }, (_, index) => index + 2).map(
      async (page) => {
        const data = await cachedFetchJson<PostsPageResponse>(
          postsPageUrl(page),
          { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) },
          ARCHIVE_TTL_MS,
        );
        return toArchivePosts(data.items);
      },
    ),
  );

  const seen = new Set<string>();
  const posts: ArchivePost[] = [];
  for (const post of [...firstItems, ...restItems.flat()]) {
    if (seen.has(post.id)) continue;
    seen.add(post.id);
    posts.push(post);
  }
  posts.sort(compareArchivePosts);

  // 完整性校验：PB 声称的 totalItems 必须都能读到；少一条都视为故障，
  // 否则页面就会把「截断后的条数」当成全站总数（R7 的原始 bug）。
  if (reportedTotal > 0 && posts.length < reportedTotal) {
    throw new Error(
      `归档扫描不完整：读取 ${posts.length} 篇 / totalItems ${reportedTotal} 篇`,
    );
  }

  return { posts, totalItems: Math.max(reportedTotal, posts.length) };
}

export interface FetchArchiveOptions {
  /** URL 上的 `year` 参数（未校验的原始值）。 */
  year?: unknown;
  /** URL 上的 `page` 参数（未校验的原始值）。 */
  page?: unknown;
}

/**
 * SSR 取归档快照。
 *
 * 失败 → `state: 'error'` + `error`（页面回 503）；绝不返回一个看起来正常的空归档。
 */
export async function fetchArchive(options: FetchArchiveOptions = {}): Promise<ArchiveSnapshot> {
  const page = normalizeArchivePage(options.page);
  const requestedYear = parseArchiveYear(options.year);

  const base: ArchiveSnapshot = {
    state: 'error',
    totalItems: 0,
    years: [],
    requestedYear,
    selectedYear: null,
    page,
    perPage: ARCHIVE_PER_PAGE,
    totalPages: 0,
    yearTotalItems: 0,
    posts: [],
    groups: [],
    undatedCount: 0,
  };

  try {
    const { posts, totalItems } = await scanPublishedPosts();
    const allGroups = groupArchivePosts(posts);
    const years: ArchiveYearSummary[] = allGroups.map((group) => ({
      year: group.year,
      totalItems: group.months.reduce((sum, month) => sum + month.posts.length, 0),
    }));
    const datedTotal = years.reduce((sum, entry) => sum + entry.totalItems, 0);
    const undatedCount = Math.max(0, totalItems - datedTotal);

    // 全站没有一篇可归档的文章：真实空态（或「有文章但都缺日期」）。
    if (years.length === 0) {
      return {
        ...base,
        state: totalItems === 0 ? 'empty' : 'undated',
        totalItems,
        years,
        undatedCount,
      };
    }

    const latestYear = years[0]!.year;
    const selectedYear = requestedYear ?? latestYear;
    const yearTotalItems = years.find((entry) => entry.year === selectedYear)?.totalItems ?? 0;

    // 指定年份无文章：页面 200 + 明确提示，不冒充全站空归档。
    if (yearTotalItems === 0) {
      return {
        ...base,
        state: 'year-empty',
        totalItems,
        years,
        selectedYear,
        undatedCount,
      };
    }

    const totalPages = Math.max(1, Math.ceil(yearTotalItems / ARCHIVE_PER_PAGE));
    // 页码越界：保留真实 totalPages / 年份总数，渲染「回到第 1 页」而不是夹到末页。
    if (page > totalPages) {
      return {
        ...base,
        state: 'out-of-range',
        totalItems,
        years,
        selectedYear,
        totalPages,
        yearTotalItems,
        undatedCount,
      };
    }

    const yearPosts = posts.filter(
      (post) => shanghaiDateParts(post.published_at)?.year === selectedYear,
    );
    const offset = (page - 1) * ARCHIVE_PER_PAGE;
    const pagePosts = yearPosts.slice(offset, offset + ARCHIVE_PER_PAGE);

    return {
      ...base,
      state: 'ok',
      totalItems,
      years,
      selectedYear,
      totalPages,
      yearTotalItems,
      posts: pagePosts,
      groups: groupArchivePosts(pagePosts),
      undatedCount,
    };
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    console.error('[ssr:archive] fetch_failed', {
      page,
      requestedYear,
      reason,
      pbUrl: pbBaseUrl(),
    });
    return { ...base, state: 'error', error: reason };
  }
}
