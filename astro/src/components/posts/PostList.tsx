import React, { useCallback, useState } from 'react';
import { motion, MotionConfig } from 'framer-motion';
import { usePosts } from '../../hooks/usePocketBase';
import type { InitialPostFeed, PostFeedItem } from '../../lib/posts-feed';
import type { Post } from '../../types/pocketbase';
import PostCard from './PostCard';

interface PostListProps {
  /** 首屏页码，通常由页面从 URL 的 ?page= 读出后传入。 */
  initialPage?: number;
  perPage?: number;
  tagSlug?: string;
  /**
   * 是否把当前页码同步到 URL 的 ?page=。
   *
   * 阅读页（/posts、/tags/[slug]）开启：分页渲染成真实 `<a href="?page=N">`，
   * 无 JS 也能整页导航，有 JS 时由岛接管并 replaceState 同步 URL。
   * 首页等「嵌入列表」保持关闭：分页仍是按钮，绝不改写首页 URL。
   */
  syncPageQuery?: boolean;
  /**
   * SSR 直出的当前页快照。
   *
   * 有它且 `queryKey` 与当前查询一致时，首帧直接渲染真实文章、首次 effect 不发
   * 请求；只有用户主动翻页/切标签/点重试时才走客户端取数。取数失败时同样带
   * `error` 传进来，由列表显示错误态，绝不伪装成「暂无文章」。
   */
  initialFeed?: InitialPostFeed;
}

function cn(...classes: (string | boolean | undefined)[]) {
  return classes.filter(Boolean).join(' ');
}

/** 页码只接受有限正整数；非法值（0 / NaN / 负数）收敛到第 1 页。 */
function normalizePage(value: number | undefined): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return 1;
  return Math.max(1, Math.trunc(value));
}

/**
 * 查询条件指纹（客户端镜像）。
 *
 * 必须与 `astro/src/lib/posts-feed.ts` 的 `buildFeedQueryKey` 逐字一致：格式
 * `posts:page=<n>;perPage=<n>;tag=<slug>`。两处不一致会导致水合后误判为
 * 「查询不同」，白跑一次重复请求；契约由 posts-feed.test.ts 锁定。
 */
function buildFeedQueryKey(page: number, perPage: number, tagSlug?: string): string {
  return `posts:page=${normalizePage(page)};perPage=${perPage};tag=${(tagSlug ?? '').trim()}`;
}

/**
 * 列表投影 → PostCard 需要的 `Post`。
 *
 * 首份 HTML / 岛屿 props 里只带 `contentLength`（正文已投影掉，避免把整篇正文
 * 塞进每个列表页）。PostCard 目前只读 `post.content?.length` 估算阅读时长
 * （原计划第 14 项的派生字段交付后会改成直接读投影字段），这里用 length-only
 * 兼容对象保持既有「N 分钟阅读」口径，不把正文写进 HTML。
 */
function toCardPost(item: PostFeedItem): Post {
  const { contentLength, ...rest } = item;
  return { ...rest, content: { length: contentLength } as unknown as string };
}

/**
 * 用 history.replaceState 把页码写回 ?page=。
 *
 * 用 replace 而不是 push：翻页是同一个列表视图的状态变化，不应在浏览器历史里
 * 生成一串中间页；用户按返回时仍回到进入列表前的页面。非浏览器或受限环境
 * （沙箱 iframe、被禁用 history）下静默降级，列表功能不受影响。
 */
function writePageQuery(page: number): void {
  if (typeof window === 'undefined' || !window.history?.replaceState) return;
  try {
    const url = new URL(window.location.href);
    if (page > 1) url.searchParams.set('page', String(page));
    else url.searchParams.delete('page');
    window.history.replaceState(window.history.state, '', `${url.pathname}${url.search}${url.hash}`);
  } catch {
    // URL 改写失败不能影响翻页本身。
  }
}

/** 有限页码窗口：首尾页 + 当前页附近 ±2，中间用省略号占位，避免 200 页时铺满。 */
type PageToken = number | 'gap';

function buildPageWindow(current: number, total: number): PageToken[] {
  if (total <= 0) return [];
  const pages = new Set<number>([1, total]);
  for (let page = current - 2; page <= current + 2; page += 1) {
    if (page >= 1 && page <= total) pages.add(page);
  }
  const ordered = [...pages].sort((left, right) => left - right);
  const tokens: PageToken[] = [];
  ordered.forEach((page, index) => {
    if (index > 0 && page - (ordered[index - 1] as number) > 1) tokens.push('gap');
    tokens.push(page);
  });
  return tokens;
}

/** 阅读页分页链接：相对 `?page=N` 在 /posts/ 与 /tags/[slug] 下都能整页导航。 */
function pageHref(page: number): string {
  return `?page=${page}`;
}

/** 骨架行：与最终行的列结构一致，避免加载完成时的布局跳动。 */
function SkeletonRow() {
  return (
    <motion.li
      initial={false}
      animate={{ opacity: 1 }}
      className="flex items-start gap-x-4 border-b border-[var(--sf-line-soft)] py-6 sm:gap-x-6"
      aria-hidden="true"
    >
      <div className="h-3 w-8 shrink-0 skeleton" />
      <div className="min-w-0 flex-1 space-y-2.5">
        <div className="h-4 w-3/4 skeleton" />
        <div className="h-3 w-full skeleton" />
        <div className="h-3 w-1/2 skeleton" />
      </div>
    </motion.li>
  );
}

/**
 * 文章列表 —— 编号行索引。
 *
 * 数据流（R2）：
 *   - 页面 SSR 直出当前页 `initialFeed`；首帧直接渲染真实文章与 `<a href>` 链接，
 *     不再先渲染骨架；
 *   - 水合后首帧比对 `initialFeed.queryKey` 与当前查询：一致 ⇒ `usePosts`
 *     以 `enabled: false` 启动，首次 effect 零请求；
 *   - 只有用户主动翻页、切换标签或点击失败重试才取数；requestSeq 由 usePosts
 *     维护，过期响应不会覆盖新页；
 *   - 独立列表页的分页是真实 `<a href="?page=N">`（无 JS 可整页翻页），点击由
 *     岛 preventDefault 接管并 replaceState 同步 `?page=`；首页嵌入列表仍是按钮、
 *     不改 URL；
 *   - 错误 / 越界 / 空数据三态彼此区分：错误 `role="alert"` + 重试，越界
 *     `role="alert"` + 回第 1 页链接，空数据才是「暂无文章」。
 *
 * 视觉与动效：整棵子树包在 MotionConfig reducedMotion="user" 里，跟随系统
 * 「减少动态效果」降级；列表用 ol 承载序号语义并显式保留 role="list"。
 */
export default function PostList({
  initialPage = 1,
  perPage = 6,
  tagSlug,
  syncPageQuery = false,
  initialFeed,
}: PostListProps) {
  const [currentPage, setCurrentPage] = useState(() => normalizePage(initialPage));
  // true = 用户已经主动改过查询，必须走客户端取数；SSR 快照不再复用。
  const [clientMode, setClientMode] = useState(false);

  // 首帧同步比对就够：不在 effect 里判断，避免首帧先发一次请求再发现 key 相同。
  const reuseInitialFeed =
    !clientMode && Boolean(initialFeed) && initialFeed!.queryKey === buildFeedQueryKey(currentPage, perPage, tagSlug);

  const { posts, loading, error, totalPages, retry } = usePosts(currentPage, perPage, tagSlug, {
    enabled: !reuseInitialFeed,
  });

  const cards = reuseInitialFeed ? initialFeed!.items.map(toCardPost) : posts;
  const isLoading = reuseInitialFeed ? false : loading;
  const activeError = reuseInitialFeed
    ? initialFeed!.error
      ? new Error(initialFeed!.error)
      : null
    : error;
  const pageCount = reuseInitialFeed ? initialFeed!.totalPages : totalPages;

  // 越界页与「没有文章」必须区分：越界不渲染文章，也不静默夹到最后一页。
  // `!isLoading` 是必需的（R2 审查阻塞项 I1）：切到客户端取数的那一帧，pageCount
  // 还是上一次查询的旧值（例如首屏 1 页），新页码会被误判成越界并先闪一屏错误提示。
  const outOfRange = !activeError && !isLoading && pageCount > 0 && currentPage > pageCount;

  const requestPage = useCallback(
    (next: number) => {
      const target = normalizePage(next);
      if (target === currentPage && !activeError) return;
      setCurrentPage(target);
      setClientMode(true);
      if (syncPageQuery) writePageQuery(target);
    },
    [activeError, currentPage, syncPageQuery],
  );

  const handleRetry = useCallback(() => {
    // SSR 失败时先切到客户端模式，再触发一次真实取数；不是整页 reload。
    setClientMode(true);
    retry();
  }, [retry]);

  /**
   * 分页锚点点击：普通左键才由岛接管。
   *
   * Ctrl/Cmd/Shift/Alt 点击与中键是浏览器「在新标签/新窗口打开」的原生手势，
   * 一旦 preventDefault 就会失效——这是链接最基本的可用性，不能被软导航吃掉。
   */
  const handlePagingClick = useCallback(
    (event: React.MouseEvent<HTMLAnchorElement>, next: number) => {
      if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || event.button !== 0) {
        return;
      }
      // 有 JS 时由岛接管：不发整页导航，只发一次客户端列表请求。
      event.preventDefault();
      requestPage(next);
    },
    [requestPage],
  );

  const pageTokens = buildPageWindow(currentPage, pageCount);
  // 无 JS 的兜底入口：阅读页回到当前页 URL，首页回到 `/`。
  const retryHref = syncPageQuery ? pageHref(currentPage) : '/';

  let content: React.ReactNode;

  if (activeError) {
    content = (
      <motion.div
        initial={false}
        animate={{ opacity: 1, y: 0 }}
        role="alert"
        className="flex flex-col items-start gap-4 border-y border-[var(--sf-line)] px-1 py-12"
      >
        <p className="font-mono text-caption uppercase tracking-[0.2em] text-[var(--sf-ink-3)]">
          ERR / 取数失败（服务不可用）
        </p>
        <p className="text-sm text-[var(--sf-ink-2)]">加载失败，请稍后重试</p>
        <div className="flex flex-wrap items-center gap-3">
          <button
            type="button"
            onClick={handleRetry}
            className="inline-flex min-h-[44px] items-center justify-center gap-2 rounded-[3px] border border-[var(--sf-line-control)] bg-[var(--sf-surface)] px-4 font-mono text-xs uppercase tracking-[0.14em] text-[var(--sf-ink)] transition-colors duration-200 hover:border-[var(--sf-accent)] hover:text-[var(--sf-accent-ink)] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--sf-accent)]"
          >
            <svg className="h-4 w-4" fill="none" viewBox="0 0 24 24" stroke="currentColor" aria-hidden="true">
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M4 4v5h.582m15.356 2A8.001 8.001 0 004.582 9m0 0H9m11 11v-5h-.581m0 0a8.003 8.003 0 01-15.357-2m15.357 2H15" />
            </svg>
            重试
          </button>
          {/* 无 JS 时按钮不可用：保留一个真实链接作为重试 / 返回入口。 */}
          <a href={retryHref} className="inline-flex min-h-[44px] items-center font-mono text-xs uppercase tracking-[0.14em] text-[var(--sf-ink-2)] underline-offset-4 hover:text-[var(--sf-accent-ink)] hover:underline">
            重新加载列表
          </a>
        </div>
      </motion.div>
    );
  } else if (outOfRange) {
    content = (
      <motion.div
        initial={false}
        animate={{ opacity: 1, y: 0 }}
        role="alert"
        className="border-y border-[var(--sf-line)] px-1 py-16 text-center"
      >
        <p className="font-mono text-caption uppercase tracking-[0.2em] text-[var(--sf-ink-3)]">
          OUT OF RANGE / 页码越界
        </p>
        <p className="mt-3 text-sm text-[var(--sf-ink-2)]">
          第 {currentPage} 页超出当前列表范围（共 {pageCount} 页），这里没有可显示的文章。
        </p>
        <a href={pageHref(1)} className="orbital-action mt-5 inline-flex">
          回到第 1 页
        </a>
      </motion.div>
    );
  } else if (isLoading) {
    content = (
      <div role="status" aria-live="polite" aria-label="加载中">
        <ul className="list-none border-t border-[var(--sf-line)] p-0">
          {Array.from({ length: perPage }).map((_, i) => (
            <SkeletonRow key={i} />
          ))}
        </ul>
        <span className="sr-only">正在加载文章...</span>
      </div>
    );
  } else if (cards.length === 0) {
    content = (
      <motion.div
        initial={false}
        animate={{ opacity: 1, y: 0 }}
        className="border-y border-[var(--sf-line)] px-1 py-16 text-center"
      >
        <p className="font-mono text-caption uppercase tracking-[0.2em] text-[var(--sf-ink-3)]">EMPTY / 0</p>
        <p className="mt-3 text-sm text-[var(--sf-ink-2)]">暂无文章</p>
      </motion.div>
    );
  } else {
    content = (
      <div>
        {/* 翻页只做一次短暂的淡入：不做 exit 动画，避免旧列表占用退出时间才换内容。 */}
        <motion.div
          key={currentPage}
          initial={false}
          animate={{ opacity: 1, y: 0 }}
        >
          {/* role="list" 显式保留列表语义，避免 list-style:none 被部分浏览器移除角色 */}
          <ol role="list" className="list-none border-t border-[var(--sf-line)] p-0">
            {cards.map((post, index) => (
              <li key={post.id}>
                <PostCard post={post} index={index} ordinal={(currentPage - 1) * perPage + index + 1} />
              </li>
            ))}
          </ol>
        </motion.div>

        {pageCount > 1 && (
          <motion.nav
            initial={false}
            animate={{ opacity: 1 }}
            aria-label="文章分页"
            className="mt-8 flex flex-wrap items-center gap-2"
          >
            <span className="mr-auto font-mono text-caption uppercase tracking-[0.18em] text-[var(--sf-ink-3)]">
              PAGE / {currentPage} / {pageCount}
            </span>
            {syncPageQuery &&
              (currentPage > 1 ? (
                <motion.a
                  href={pageHref(currentPage - 1)}
                  onClick={(event) => handlePagingClick(event, currentPage - 1)}
                  whileTap={{ scale: 0.96 }}
                  aria-label="上一页"
                  className="flex h-11 min-w-11 items-center justify-center rounded-[3px] border border-[var(--sf-line)] bg-transparent px-3 font-mono text-sm no-underline text-[var(--sf-ink-2)] transition-colors duration-200 hover:border-[var(--sf-line-strong)] hover:text-[var(--sf-ink)] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--sf-accent)] sm:h-9 sm:min-w-9"
                >
                  ←
                </motion.a>
              ) : (
                <span
                  aria-label="上一页"
                  aria-disabled="true"
                  className="flex h-11 min-w-11 items-center justify-center rounded-[3px] border border-[var(--sf-line-soft)] px-3 font-mono text-sm text-[var(--sf-ink-3)] opacity-50 sm:h-9 sm:min-w-9"
                >
                  ←
                </span>
              ))}
            {pageTokens.map((page, index) =>
              page === 'gap' ? (
                <span
                  key={`gap-${index}`}
                  aria-hidden="true"
                  className="px-1 font-mono text-sm text-[var(--sf-ink-3)]"
                >
                  …
                </span>
              ) : syncPageQuery ? (
                <motion.a
                  key={page}
                  href={pageHref(page)}
                  onClick={(event) => handlePagingClick(event, page)}
                  whileTap={{ scale: 0.96 }}
                  aria-current={currentPage === page ? 'page' : undefined}
                  aria-label={`第 ${page} 页`}
                  className={cn(
                    'flex h-11 min-w-11 items-center justify-center rounded-[3px] border px-3 font-mono text-sm no-underline transition-colors duration-200 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--sf-accent)] sm:h-9 sm:min-w-9',
                    currentPage === page
                      ? 'border-[var(--sf-accent)] bg-[var(--sf-accent)] text-[var(--sf-canvas)]'
                      : 'border-[var(--sf-line)] bg-transparent text-[var(--sf-ink-2)] hover:border-[var(--sf-line-strong)] hover:text-[var(--sf-ink)]',
                  )}
                >
                  {page}
                </motion.a>
              ) : (
                <motion.button
                  key={page}
                  type="button"
                  onClick={() => requestPage(page)}
                  whileTap={{ scale: 0.96 }}
                  aria-current={currentPage === page ? 'page' : undefined}
                  aria-label={`第 ${page} 页`}
                  className={cn(
                    'flex h-11 min-w-11 items-center justify-center rounded-[3px] border px-3 font-mono text-sm transition-colors duration-200 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--sf-accent)] sm:h-9 sm:min-w-9',
                    currentPage === page
                      ? 'border-[var(--sf-accent)] bg-[var(--sf-accent)] text-[var(--sf-canvas)]'
                      : 'border-[var(--sf-line)] bg-transparent text-[var(--sf-ink-2)] hover:border-[var(--sf-line-strong)] hover:text-[var(--sf-ink)]',
                  )}
                >
                  {page}
                </motion.button>
              ),
            )}
            {syncPageQuery &&
              (pageCount > 0 && currentPage < pageCount ? (
                <motion.a
                  href={pageHref(currentPage + 1)}
                  onClick={(event) => handlePagingClick(event, currentPage + 1)}
                  whileTap={{ scale: 0.96 }}
                  aria-label="下一页"
                  className="flex h-11 min-w-11 items-center justify-center rounded-[3px] border border-[var(--sf-line)] bg-transparent px-3 font-mono text-sm no-underline text-[var(--sf-ink-2)] transition-colors duration-200 hover:border-[var(--sf-line-strong)] hover:text-[var(--sf-ink)] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--sf-accent)] sm:h-9 sm:min-w-9"
                >
                  →
                </motion.a>
              ) : (
                <span
                  aria-label="下一页"
                  aria-disabled="true"
                  className="flex h-11 min-w-11 items-center justify-center rounded-[3px] border border-[var(--sf-line-soft)] px-3 font-mono text-sm text-[var(--sf-ink-3)] opacity-50 sm:h-9 sm:min-w-9"
                >
                  →
                </span>
              ))}
          </motion.nav>
        )}
      </div>
    );
  }

  return <MotionConfig reducedMotion="user">{content}</MotionConfig>;
}
