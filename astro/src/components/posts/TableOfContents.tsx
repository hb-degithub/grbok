import React, { useState, useEffect, useRef, useCallback } from 'react';
import { motion, AnimatePresence, useReducedMotion } from 'framer-motion';
import useBreakpoint from '../../hooks/useBreakpoint';

interface Heading {
  id: string;
  text: string;
  level: number; // 2 or 3
}

interface TableOfContentsProps {
  headings: Heading[];
}

/**
 * 桌面指示条高度：优先取当前行实测 offsetHeight（标题换行时行会高于 44px），
 * 取不到时退回 `.min-h-11`（2.75rem / 44px）作为默认值。
 */
const ACTIVE_MARK_FALLBACK = 44;

/**
 * 点击时的滚动行为：尊重系统「减少动态效果」。
 * 直接读 matchMedia 而不是复用 framer 的 hook，确保点击那一刻的偏好生效。
 */
function prefersReducedMotionNow(): boolean {
  return (
    typeof window !== 'undefined' &&
    typeof window.matchMedia === 'function' &&
    window.matchMedia('(prefers-reduced-motion: reduce)').matches
  );
}

/** 滚动到标题；减少动效时用 `auto`（立即定位），否则平滑滚动。 */
function scrollHeadingIntoView(id: string): void {
  const target = document.getElementById(id);
  if (!target) return;
  target.scrollIntoView({ behavior: prefersReducedMotionNow() ? 'auto' : 'smooth' });
}

/** 同步地址栏 hash：复制链接、刷新、浏览器后退都能回到同一章节。 */
function pushHeadingHash(id: string): void {
  try {
    window.history.pushState(null, '', `#${id}`);
  } catch {
    // 非安全上下文 / 受限环境下不阻塞滚动（hash 只是增强，不是前提）。
  }
}

export default function TableOfContents({ headings }: TableOfContentsProps) {
  const { isMobile } = useBreakpoint();
  const prefersReducedMotion = useReducedMotion();
  const [activeId, setActiveId] = useState<string | null>(null);
  const [activeTop, setActiveTop] = useState(0);
  const [activeHeight, setActiveHeight] = useState(ACTIVE_MARK_FALLBACK);
  const [mobileOpen, setMobileOpen] = useState(false);
  const navRef = useRef<HTMLElement>(null);

  // IntersectionObserver: track which heading is in viewport
  useEffect(() => {
    if (headings.length === 0) return;

    const observer = new IntersectionObserver(
      (entries) => {
        // Track the last heading that entered from the top as active
        entries.forEach((entry) => {
          if (entry.isIntersecting) {
            setActiveId(entry.target.id);
          }
        });
      },
      {
        rootMargin: '-80px 0px -60% 0px',
        threshold: 0,
      }
    );

    headings.forEach(({ id }) => {
      const el = document.getElementById(id);
      if (el) observer.observe(el);
    });

    return () => observer.disconnect();
  }, [headings]);

  // Calculate the top position of the active heading link in the nav
  const updateActiveTop = useCallback(() => {
    if (!navRef.current || !activeId) return;
    const linkEl = navRef.current.querySelector<HTMLElement>(
      `[data-heading-id="${activeId}"]`
    );
    if (linkEl) {
      setActiveTop(linkEl.offsetTop);
      // 标题换行时行高会超过 min-h-11，用实测高度让指示条覆盖整行。
      setActiveHeight(linkEl.offsetHeight || ACTIVE_MARK_FALLBACK);
    }
  }, [activeId]);

  useEffect(() => {
    updateActiveTop();
  }, [updateActiveTop]);

  // 移动端：收起面板会卸载被点击的链接并取消进行中的平滑滚动。
  // 先记下目标，等 AnimatePresence 退出动画结束、面板节点真正移除后再滚动。
  const pendingScrollId = useRef<string | null>(null);

  // Scroll to heading on click（R6：同步地址栏 hash + 尊重减少动态效果）
  const scrollToHeading = useCallback((id: string) => {
    if (!document.getElementById(id)) return;
    // 先写 URL：移动端面板收起期间链接会被卸载，hash 仍然已经生效。
    pushHeadingHash(id);
    if (isMobile) {
      pendingScrollId.current = id;
      setMobileOpen(false);
      return;
    }
    scrollHeadingIntoView(id);
  }, [isMobile]);

  const handleMobilePanelExitComplete = useCallback(() => {
    const id = pendingScrollId.current;
    if (!id) return;
    pendingScrollId.current = null;
    scrollHeadingIntoView(id);
  }, []);

  if (headings.length === 0) return null;

  // Render a single heading link item (mobile 下拉与桌面侧栏共用)
  const renderHeading = (heading: Heading) => {
    const isActive = activeId === heading.id;
    return (
      <a
        key={heading.id}
        data-heading-id={heading.id}
        href={`#${heading.id}`}
        onClick={(e) => {
          // 只接管普通左键点击：Ctrl/Cmd/Shift/中键应保持浏览器原生行为
          // （新标签页打开、复制链接），否则会破坏读者的分享路径。
          if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.altKey || e.shiftKey) {
            return;
          }
          e.preventDefault();
          scrollToHeading(heading.id);
        }}
        className={`
          flex min-h-11 cursor-pointer items-center py-1.5 text-label leading-snug no-underline transition-colors duration-200
          ${heading.level === 3 ? 'pl-7' : 'pl-3'}
          ${
            isActive
              ? 'font-semibold text-[var(--sf-accent-ink)]'
              : 'text-[var(--sf-ink-3)] hover:text-[var(--sf-ink)]'
          }
        `}
      >
        {heading.text}
      </a>
    );
  };

  // Mobile: collapsible dropdown
  if (isMobile) {
    return (
      <div className="mb-4">
        <button
          onClick={() => {
            // 手动开合时丢弃尚未执行的目录跳转，避免收起动画被打断后
            // 面板在下次关闭时误滚动到旧目标。
            pendingScrollId.current = null;
            setMobileOpen((prev) => !prev);
          }}
          className="focus-ring inline-flex min-h-11 items-center gap-2 rounded-[4px] border border-[var(--sf-line)] bg-[var(--sf-surface)] px-3 font-mono text-caption tracking-[0.12em] text-[var(--sf-ink-2)] transition-colors duration-200 hover:border-[var(--sf-line-control)] hover:text-[var(--sf-ink)]"
          aria-expanded={mobileOpen}
          aria-controls="toc-mobile-panel"
        >
          <svg
            className="h-4 w-4 text-[var(--sf-ink-3)]"
            fill="none"
            viewBox="0 0 24 24"
            stroke="currentColor"
            aria-hidden="true"
          >
            <path
              strokeLinecap="round"
              strokeLinejoin="round"
              strokeWidth={1.5}
              d="M3.75 6.75h16.5M3.75 12h16.5m-16.5 5.25h16.5"
            />
          </svg>
          目录
          <motion.span
            animate={{ rotate: mobileOpen ? 180 : 0 }}
            transition={{ duration: 0.2 }}
            className="text-caption text-[var(--sf-ink-3)]"
            aria-hidden="true"
          >
            ▾
          </motion.span>
        </button>

        <AnimatePresence onExitComplete={handleMobilePanelExitComplete}>
          {mobileOpen && (
            <motion.div
              id="toc-mobile-panel"
              initial={{ opacity: 0, height: 0 }}
              animate={{ opacity: 1, height: 'auto' }}
              exit={{ opacity: 0, height: 0 }}
              transition={{ duration: 0.2, ease: [0.16, 1, 0.3, 1] }}
              className="overflow-hidden"
            >
              <nav className="mt-2 rounded-[4px] border border-[var(--sf-line)] bg-[var(--sf-surface)] p-3">
                {headings.map(renderHeading)}
              </nav>
            </motion.div>
          )}
        </AnimatePresence>
      </div>
    );
  }

  // Desktop: vertical sidebar with a hairline rail + sliding accent indicator
  return (
    <nav
      ref={navRef}
      aria-label="目录"
      className="relative w-44 shrink-0"
    >
      {/* 静态细线轨道：没有 active 时也保留结构线，而不是一条空悬的强调色 */}
      <div
        className="absolute inset-y-0 left-0 w-px bg-[var(--sf-line-soft)]"
        aria-hidden="true"
      />

      {/* Sliding active indicator */}
      {activeId && !prefersReducedMotion && (
        <motion.div
          className="orbital-toc-bar absolute left-0 w-[2.5px] bg-[var(--sf-accent)]"
          animate={{ top: activeTop, height: activeHeight }}
          transition={{ type: 'spring', stiffness: 320, damping: 28 }}
          aria-hidden="true"
        />
      )}

      {/* Static indicator for reduced motion */}
      {activeId && prefersReducedMotion && (
        <div
          className="orbital-toc-bar absolute left-0 w-[2.5px] bg-[var(--sf-accent)]"
          style={{ top: activeTop, height: activeHeight }}
          aria-hidden="true"
        />
      )}

      <div className="relative">
        {headings.map(renderHeading)}
      </div>
    </nav>
  );
}
