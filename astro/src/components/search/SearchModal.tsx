import React, { useCallback, useEffect, useRef, useState } from 'react';
import { AnimatePresence, motion, MotionConfig } from 'framer-motion';
import { sanitizeHtml } from '../../lib/security';
import { modalOverlayVariants, modalPanelVariants } from '../../lib/motion';
import { cn } from '../../lib/utils';
import useBreakpoint from '../../hooks/useBreakpoint';

interface SearchResult {
  type: 'post' | 'tag';
  id: string;
  title: string;
  url: string;
  excerpt: string;
  score?: number;
  published_at?: string;
}

const LISTBOX_ID = 'search-listbox';
/** 与服务端 /api/search 一致：少于 2 个字符不发起请求，直接提示。 */
const MIN_QUERY_LENGTH = 2;

/** 从 URL 提取可读的路径片段作为面包屑 */
function urlToBreadcrumb(url: string): string {
  try {
    const path = new URL(url, 'http://x').pathname;
    return path.replace(/^\//, '').replace(/\/$/, '').split('/').filter(Boolean).join(' › ');
  } catch {
    return url;
  }
}

function SearchSkeleton() {
  return (
    <div className="flex flex-col gap-1 px-2 py-1" aria-hidden="true">
      {[0, 1, 2].map((i) => (
        <div key={i} className="flex flex-col gap-2 rounded-[3px] border border-[var(--sf-line-soft)] px-3 py-3 sm:px-4" style={{ opacity: 1 - i * 0.25 }}>
          <div className="skeleton h-4 w-2/5" />
          <div className="skeleton h-3 w-full" />
          <div className="skeleton h-3 w-3/4" />
        </div>
      ))}
    </div>
  );
}

function EmptyState({ icon, title, hint }: { icon: React.ReactNode; title: string; hint?: string }) {
  return (
    <div className="flex flex-col items-center gap-3 px-4 py-12 text-center">
      <div className="flex h-12 w-12 items-center justify-center rounded-[3px] border border-[var(--sf-line)] bg-[var(--sf-canvas)] text-[var(--sf-ink-3)]">
        {icon}
      </div>
      <p className="break-words text-sm font-medium leading-snug text-[var(--sf-ink)]">{title}</p>
      {hint && <p className="max-w-xs break-words text-xs leading-relaxed text-[var(--sf-ink-3)]">{hint}</p>}
    </div>
  );
}

function Kbd({ children }: { children: React.ReactNode }) {
  return (
    <kbd className="inline-flex h-5 min-w-5 items-center justify-center rounded-[3px] border border-[var(--sf-line)] bg-[var(--sf-canvas)] px-1.5 font-mono text-caption font-medium text-[var(--sf-ink-3)]">
      {children}
    </kbd>
  );
}

export default function SearchModal() {
  const [isOpen, setIsOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [results, setResults] = useState<SearchResult[]>([]);
  // 服务端 total 是“完整匹配数”，results 只是 limit 截断后的前 N 条；
  // null 表示当前响应没有可信 total（不得用 results.length 冒充完整计数）。
  const [total, setTotal] = useState<number | null>(null);
  const [selectedIndex, setSelectedIndex] = useState(0);
  const [isLoading, setIsLoading] = useState(false);
  const [loadError, setLoadError] = useState(false);
  const { isMobile } = useBreakpoint();
  const [isLandscapePhone, setIsLandscapePhone] = useState(false);

  useEffect(() => {
    const checkLandscape = () => {
      setIsLandscapePhone(isMobile && window.innerHeight < 520);
    };
    checkLandscape();
    window.addEventListener('resize', checkLandscape, { passive: true });
    return () => window.removeEventListener('resize', checkLandscape);
  }, [isMobile]);

  const inputRef = useRef<HTMLInputElement>(null);
  const resultsRef = useRef<HTMLDivElement>(null);
  const previousActiveElement = useRef<HTMLElement | null>(null);
  // 搜索竞态防护：请求序号 + AbortController。
  // 关键词变更 / 清空 / 关闭弹窗时，旧请求必须失效，避免慢响应覆盖新结果。
  const searchSeqRef = useRef(0);
  const abortRef = useRef<AbortController | null>(null);

  useEffect(() => {
    const openSearch = () => setIsOpen(true);
    const handleKeyDown = (event: KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'k') {
        event.preventDefault();
        setIsOpen(true);
      }
      if (event.key === 'Escape') setIsOpen(false);
    };

    window.addEventListener('blog-search-open', openSearch);
    window.addEventListener('keydown', handleKeyDown);
    return () => {
      window.removeEventListener('blog-search-open', openSearch);
      window.removeEventListener('keydown', handleKeyDown);
    };
  }, []);

  useEffect(() => {
    if (!isOpen) {
      // 关闭时立即让在途请求失效，避免关闭后旧响应回写 state。
      searchSeqRef.current += 1;
      abortRef.current?.abort();
      abortRef.current = null;
      setQuery('');
      setResults([]);
      setTotal(null);
      setSelectedIndex(0);
      setIsLoading(false);
      setLoadError(false);
      previousActiveElement.current?.focus({ preventScroll: true });
      return;
    }

    previousActiveElement.current = document.activeElement as HTMLElement | null;
    const originalOverflow = document.body.style.overflow;
    const originalPaddingRight = document.body.style.paddingRight;
    const scrollbarWidth = window.innerWidth - document.documentElement.clientWidth;

    document.body.style.overflow = 'hidden';
    if (scrollbarWidth > 0) document.body.style.paddingRight = `${scrollbarWidth}px`;

    const timer = window.setTimeout(() => inputRef.current?.focus(), 100);
    return () => {
      window.clearTimeout(timer);
      document.body.style.overflow = originalOverflow;
      document.body.style.paddingRight = originalPaddingRight;
    };
  }, [isOpen]);

  // 搜索竞态防护：请求序号比对 + AbortController，丢弃过期响应
  useEffect(() => {
    const trimmed = query.trim();

    // 与服务端 /api/search 的最小长度对齐：不足 2 字符不发请求，给出明确提示。
    if (trimmed.length < MIN_QUERY_LENGTH) {
      searchSeqRef.current += 1;
      abortRef.current?.abort();
      abortRef.current = null;
      setResults([]);
      setTotal(null);
      setSelectedIndex(0);
      setIsLoading(false);
      setLoadError(false);
      return;
    }

    // 防抖等待期也是 pending：先清旧错误/旧结果并进入 loading，
    // 否则上一次查询的空结果会在新关键词下闪出“没有找到”，旧错误也会残留。
    // 清空旧结果同时避免 loading 期间 Enter 跳到上一个关键词的条目。
    setIsLoading(true);
    setLoadError(false);
    setResults([]);
    setTotal(null);
    setSelectedIndex(0);

    const timer = window.setTimeout(async () => {
      abortRef.current?.abort();
      const controller = new AbortController();
      abortRef.current = controller;
      const seq = ++searchSeqRef.current;
      try {
        const response = await fetch(`/api/search?q=${encodeURIComponent(trimmed)}&limit=10`, {
          signal: controller.signal,
        });
        if (!response.ok) throw new Error('Search failed');
        const data = await response.json();
        if (controller.signal.aborted || seq !== searchSeqRef.current) return; // 已有更新的请求，丢弃过期结果
        const nextResults = Array.isArray(data.results) ? data.results : [];
        const parsedTotal = Number(data.total);
        setResults(nextResults);
        // total 不可信时保持 null：UI 只显示已展示条数，不用 results.length 冒充完整计数。
        setTotal(Number.isFinite(parsedTotal) && parsedTotal >= 0 ? Math.floor(parsedTotal) : null);
        setSelectedIndex(0);
      } catch (error) {
        if (controller.signal.aborted || seq !== searchSeqRef.current) return;
        console.error('搜索失败:', error);
        setLoadError(true);
      } finally {
        if (!controller.signal.aborted && seq === searchSeqRef.current) setIsLoading(false);
      }
    }, 250);

    return () => {
      window.clearTimeout(timer);
      abortRef.current?.abort();
      abortRef.current = null;
    };
  }, [query]);

  useEffect(() => {
    // 按 role="option" 查询选项节点，避免 sr-only 等辅助元素导致索引错位
    const el = resultsRef.current?.querySelectorAll('[role="option"]')[selectedIndex] as HTMLElement | undefined;
    el?.scrollIntoView({ block: 'nearest' });
  }, [selectedIndex, results]);

  const handleInputKeyDown = useCallback(
    (event: React.KeyboardEvent) => {
      switch (event.key) {
        case 'ArrowDown':
          event.preventDefault();
          if (results.length === 0) break;
          setSelectedIndex((value) => Math.min(value + 1, results.length - 1));
          break;
        case 'ArrowUp':
          event.preventDefault();
          if (results.length === 0) break;
          setSelectedIndex((value) => Math.max(value - 1, 0));
          break;
        case 'Enter':
          event.preventDefault();
          if (results[selectedIndex]) {
            window.location.href = results[selectedIndex].url;
            setIsOpen(false);
          }
          break;
      }
    },
    [results, selectedIndex]
  );

  const activeOptionId = results[selectedIndex] ? `search-option-${selectedIndex}` : undefined;
  const trimmedQuery = query.trim();
  const isQueryTooShort = trimmedQuery.length > 0 && trimmedQuery.length < MIN_QUERY_LENGTH;
  const hasEnoughQuery = trimmedQuery.length >= MIN_QUERY_LENGTH;
  // total 来自服务端“完整匹配数”；null 表示不可信，此时只表述已展示条数，
  // 绝不用 results.length（limit 截断后的条数）冒充完整匹配数。
  const displayedCount = results.length;
  const totalCount = total ?? displayedCount;
  const hasTruncatedResults = total !== null && total > displayedCount;
  const resultCountText = hasTruncatedResults
    ? `共 ${totalCount} 条结果，显示前 ${displayedCount} 条`
    : `${displayedCount} 条结果`;
  const statusText = loadError
    ? '搜索服务暂时不可用'
    : isQueryTooShort
      ? `至少输入 ${MIN_QUERY_LENGTH} 个字符`
      : isLoading
        ? '正在搜索'
        : hasEnoughQuery && displayedCount === 0 && totalCount === 0
          ? '未找到相关结果'
          : displayedCount > 0
            ? resultCountText
            : '';

  return (
    <MotionConfig reducedMotion="user">
      <AnimatePresence>
        {isOpen && (
          <motion.div
            className="fixed inset-0 z-[var(--z-search)] flex items-stretch justify-center overflow-hidden p-0 sm:items-start sm:px-4 sm:py-6 md:pt-[12vh]"
            variants={modalOverlayVariants}
            initial="hidden"
            animate="visible"
            exit="exit"
          >
            <div
              className="absolute inset-0 bg-black/45"
              onClick={() => setIsOpen(false)}
              aria-hidden="true"
            />

            <motion.div
              role="dialog"
              aria-modal="true"
              aria-label="搜索文章"
              variants={modalPanelVariants}
              initial="hidden"
              animate="visible"
              exit="exit"
              className="relative z-10 flex h-[var(--vvh,100dvh)] max-h-[100dvh] w-full max-w-full flex-col overflow-hidden rounded-none border border-[var(--sf-line)] bg-[var(--sf-surface)] will-change-transform sm:h-auto sm:max-h-[min(80dvh,42rem)] sm:max-w-2xl sm:rounded-[3px]"
              onClick={(event) => event.stopPropagation()}
            >
            {/* 输入区：实底表面 + 细线，输入框与 Input.tsx 使用同一组令牌 */}
            <div className="flex min-h-[60px] shrink-0 items-center gap-2 border-b border-[var(--sf-line)] bg-[var(--sf-canvas)] px-3 py-2 pt-[max(env(safe-area-inset-top),0.5rem)] sm:pt-2">
              <svg className="h-[18px] w-[18px] shrink-0 text-[var(--sf-ink-3)]" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2} aria-hidden="true">
                <path strokeLinecap="round" strokeLinejoin="round" d="M21 21l-6-6m2-5a7 7 0 11-14 0 7 7 0 0114 0z" />
              </svg>
              <input
                ref={inputRef}
                type="text"
                role="combobox"
                aria-expanded={results.length > 0}
                aria-controls={LISTBOX_ID}
                aria-activedescendant={activeOptionId}
                aria-autocomplete="list"
                aria-label="搜索文章"
                value={query}
                onChange={(event) => setQuery(event.target.value)}
                onKeyDown={handleInputKeyDown}
                placeholder="搜索文章…"
                className="min-h-[40px] min-w-0 flex-1 rounded-[3px] border border-[var(--sf-line-control)] bg-[var(--sf-surface)] px-3 py-2.5 text-[16px] leading-snug text-[var(--sf-ink)] placeholder:text-[var(--sf-ink-3)] outline-none transition-colors duration-200 focus-visible:border-[var(--sf-accent)] focus-visible:ring-2 focus-visible:ring-[var(--sf-accent)] focus-visible:ring-offset-0 sm:text-sm"
              />
              {isLoading && (
                <span className="h-4 w-4 shrink-0 animate-spin rounded-full border-2 border-[var(--sf-line-strong)] border-t-[var(--sf-accent)]" aria-hidden="true" />
              )}
              <button
                type="button"
                onClick={() => setIsOpen(false)}
                aria-label="关闭搜索"
                className="focus-ring ml-1 inline-flex h-9 w-9 shrink-0 items-center justify-center rounded-[3px] text-[var(--sf-ink-3)] transition-colors hover:bg-[var(--sf-line-soft)] hover:text-[var(--sf-ink)] sm:h-7 sm:w-auto sm:px-2"
              >
                <Kbd><span className="hidden sm:inline">esc</span></Kbd>
                <svg className="h-5 w-5 sm:hidden" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2} aria-hidden="true">
                  <path strokeLinecap="round" strokeLinejoin="round" d="M6 18 18 6M6 6l12 12" />
                </svg>
              </button>
            </div>

            {/* 结果区 */}
            <div
              ref={resultsRef}
              id={LISTBOX_ID}
              role="listbox"
              aria-label="搜索结果"
              className={cn(
                'min-h-0 flex-1 overflow-y-auto overscroll-contain p-2 pb-[calc(0.5rem+env(safe-area-inset-bottom))] sm:max-h-[60vh] sm:pb-2',
                isLandscapePhone && 'max-h-[60dvh]'
              )}
            >
              <div className="sr-only" aria-live="polite">{statusText}</div>

              {loadError && (
                <EmptyState
                  icon={
                    <svg className="h-5 w-5" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={1.8}>
                      <path strokeLinecap="round" strokeLinejoin="round" d="M12 9v3.75m0 3.75h.008v.008H12v-.008zM12 21a9 9 0 100-18 9 9 0 000 18z" />
                    </svg>
                  }
                  title="搜索服务暂时不可用"
                  hint="请稍后重试；如果持续失败，请联系站点管理员。"
                />
              )}

              {!loadError && isLoading && hasEnoughQuery && <SearchSkeleton />}

              {!loadError && !isLoading && isQueryTooShort && (
                <EmptyState
                  icon={
                    <svg className="h-5 w-5" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={1.8}>
                      <path strokeLinecap="round" strokeLinejoin="round" d="M21 21l-6-6m2-5a7 7 0 11-14 0 7 7 0 0114 0z" />
                    </svg>
                  }
                  title={`至少输入 ${MIN_QUERY_LENGTH} 个字符`}
                  hint="输入更完整的关键词后再搜索。"
                />
              )}

              {!loadError && !isLoading && displayedCount === 0 && totalCount === 0 && hasEnoughQuery && (
                <EmptyState
                  icon={
                    <svg className="h-5 w-5" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={1.8}>
                      <path strokeLinecap="round" strokeLinejoin="round" d="M21 21l-6-6m2-5a7 7 0 11-14 0 7 7 0 0114 0z" />
                    </svg>
                  }
                  title={`没有找到与「${trimmedQuery}」相关的内容`}
                  hint="试试更短的关键词，或检查拼写。"
                />
              )}

              {!loadError && results.length === 0 && !trimmedQuery && (
                <EmptyState
                  icon={
                    <svg className="h-5 w-5" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={1.8}>
                      <path strokeLinecap="round" strokeLinejoin="round" d="M16.862 4.487l1.687-1.688a1.875 1.875 0 112.652 2.652L6.832 19.82a4.5 4.5 0 01-1.897 1.13l-2.685.8.8-2.685a4.5 4.5 0 011.13-1.897l12.682-12.68z" />
                    </svg>
                  }
                  title="输入关键词开始搜索"
                  hint="支持搜索文章标题与正文内容。"
                />
              )}

              {!isLoading &&
                results.map((result, index) => (
                  <a
                    key={result.id}
                    id={`search-option-${index}`}
                    role="option"
                    aria-selected={index === selectedIndex}
                    href={result.url}
                    onMouseEnter={() => setSelectedIndex(index)}
                    onClick={() => setIsOpen(false)}
                    className={cn(
                      'focus-ring group flex min-h-11 flex-col gap-1 rounded-[3px] border px-3 py-3 transition-colors duration-150 sm:px-4',
                      index === selectedIndex
                        ? 'border-[var(--sf-accent)] bg-[var(--sf-canvas)]'
                        : 'border-transparent hover:border-[var(--sf-line)] hover:bg-[var(--sf-line-soft)]'
                    )}
                  >
                    <span className="flex items-baseline justify-between gap-3">
                      <span
                        className={cn(
                          'break-words text-[15px] font-medium leading-snug transition-colors',
                          index === selectedIndex
                            ? 'text-[var(--sf-accent-ink)]'
                            : 'text-[var(--sf-ink)]'
                        )}
                      >
                        {result.title || '无标题'}
                      </span>
                      <span className="shrink-0 font-mono text-caption leading-snug text-[var(--sf-ink-3)]">
                        {urlToBreadcrumb(result.url)}
                      </span>
                    </span>
                    <span
                      className="line-clamp-2 break-words text-label leading-relaxed text-[var(--sf-ink-2)] [overflow-wrap:anywhere] [&_mark]:rounded-[2px] [&_mark]:bg-[var(--sf-line-soft)] [&_mark]:px-0.5 [&_mark]:text-[var(--sf-accent-ink)]"
                      dangerouslySetInnerHTML={{ __html: sanitizeHtml(result.excerpt || '') }}
                    />
                  </a>
                ))}
            </div>

            {/* 底部快捷键栏 */}
            <div className="hidden shrink-0 items-center justify-between border-t border-[var(--sf-line)] px-4 py-2.5 text-xs text-[var(--sf-ink-3)] sm:flex">
              <div className="flex items-center gap-4">
                <span className="flex items-center gap-1.5">
                  <Kbd>↑</Kbd>
                  <Kbd>↓</Kbd>
                  <span className="ml-0.5">导航</span>
                </span>
                <span className="flex items-center gap-1.5">
                  <Kbd>↵</Kbd>
                  <span className="ml-0.5">打开</span>
                </span>
                <span className="flex items-center gap-1.5">
                  <Kbd>esc</Kbd>
                  <span className="ml-0.5">关闭</span>
                </span>
              </div>
              {results.length > 0 && (
                <span className="tabular-nums text-[var(--sf-ink-2)]">{resultCountText}</span>
              )}
            </div>
            </motion.div>
          </motion.div>
        )}
      </AnimatePresence>
    </MotionConfig>
  );
}
