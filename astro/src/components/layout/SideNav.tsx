import React, { useEffect, useRef, useMemo } from 'react';
import { motion, AnimatePresence } from 'framer-motion';
import { SITE_CONFIG } from '../../config/site';
import { useAuthStatus } from '../../hooks/useAuthStatus';
import useBreakpoint from '../../hooks/useBreakpoint';
import { EASE_OUT_EXPO, SPRING_DRAWER } from '../../lib/motion';

interface SideNavProps {
  id?: string;
  isOpen: boolean;
  onClose: () => void;
  currentPath: string;
}

interface SideNavItem {
  href: string;
  label: string;
  icon: string;
  external?: boolean;
}

const mainNavItems: SideNavItem[] = [
  { href: '/', label: '首页', icon: 'M3 12l2-2m0 0l7-7 7 7M5 10v10a1 1 0 001 1h3m10-11l2 2m-2-2v10a1 1 0 01-1 1h-3m-6 0a1 1 0 001-1v-4a1 1 0 011-1h2a1 1 0 011 1v4a1 1 0 001 1m-6 0h6' },
  { href: '/posts', label: '文章', icon: 'M19 20H5a2 2 0 01-2-2V6a2 2 0 012-2h10a2 2 0 012 2v1m2 13a2 2 0 01-2-2V7m2 13a2 2 0 002-2V9a2 2 0 00-2-2h-2m-4-3H9M7 16h6M7 8h6v4H7V8z' },
  { href: '/tags', label: '标签', icon: 'M7 7h.01M7 3h5c.512 0 1.024.195 1.414.586l7 7a2 2 0 010 2.828l-7 7a2 2 0 01-2.828 0l-7-7A1.994 1.994 0 013 12V7a4 4 0 014-4z' },
  { href: '/archive', label: '归档', icon: 'M5 8h14M5 8a2 2 0 110-4h14a2 2 0 110 4M5 8v10a2 2 0 002 2h10a2 2 0 002-2V8m-9 4h4' },
  { href: '/about', label: '关于', icon: 'M13 16h-1v-4h-1m1-4h.01M21 12a9 9 0 11-18 0 9 9 0 0118 0z' },
];

// 「更多功能」分组条目：后续子项目（友链/留言板等）逐个追加到这里
const moreNavItems: SideNavItem[] = [
  { href: '/stats', label: '访问统计', icon: 'M3 3v18h18M7 14l4-4 3 3 5-6' },
  { href: '/status', label: '运行状态', icon: 'M22 12h-4l-3 9L9 3l-3 9H2' },
  { href: SITE_CONFIG.probeUrl, label: '服务器探针', icon: 'M5 12h14M5 12a2 2 0 01-2-2V6a2 2 0 012-2h14a2 2 0 012 2v4a2 2 0 01-2 2M5 12a2 2 0 00-2 2v4a2 2 0 002 2h14a2 2 0 002-2v-4a2 2 0 00-2-2m-2-4h.01M17 16h.01', external: true },
  { href: '/links', label: '友情链接', icon: 'M13.828 10.172a4 4 0 00-5.656 0l-4 4a4 4 0 105.656 5.656l1.102-1.101m-.758-4.899a4 4 0 005.656 0l4-4a4 4 0 00-5.656-5.656l-1.1 1.1' },
  { href: '/guestbook', label: '留言板', icon: 'M8 12h.01M12 12h.01M16 12h.01M21 12c0 4.418-4.03 8-9 8a9.863 9.863 0 01-4.255-.949L3 20l1.395-3.72C3.512 15.042 3 13.574 3 12c0-4.418 4.03-8 9-8s9 3.582 9 8z' },
  { href: '/gallery', label: '相册', icon: 'M4 16l4.586-4.586a2 2 0 012.828 0L16 16m-2-2l1.586-1.586a2 2 0 012.828 0L20 14m-6-6h.01M6 20h12a2 2 0 002-2V6a2 2 0 00-2-2H6a2 2 0 00-2 2v12a2 2 0 002 2z' },
  { href: '/projects', label: '项目', icon: 'M10 20l4-16m4 4l4 4-4 4M6 16l-4-4 4-4' },
  { href: '/subscribe', label: '订阅', icon: 'M6 5c7.18 0 13 5.82 13 13M6 11a7 7 0 017 7m-6 0a1 1 0 11-2 0 1 1 0 012 0z' },
];

const adminNavItem: SideNavItem = { href: '/admin', label: '管理后台', icon: 'M10.325 4.317c.426-1.756 2.924-1.756 3.35 0a1.724 1.724 0 002.573 1.066c1.543-.94 3.31.826 2.37 2.37a1.724 1.724 0 001.066 2.573c1.756.426 1.756 2.924 0 3.35a1.724 1.724 0 00-1.066 2.573c.94 1.543-.826 3.31-2.37 2.37a1.724 1.724 0 00-2.573 1.066c-.426 1.756-2.924 1.756-3.35 0a1.724 1.724 0 00-2.573-1.066c-1.543.94-3.31-.826-2.37-2.37a1.724 1.724 0 00-1.066-2.573c-1.756-.426-1.756-2.924 0-3.35a1.724 1.724 0 001.066-2.573c-.94-1.543.826-3.31 2.37-2.37.996.608 2.296.07 2.572-1.065z M15 12a3 3 0 11-6 0 3 3 0 016 0z' };
const loginNavItem: SideNavItem = { href: '/login', label: '登录', icon: 'M11 16l-4-4m0 0l4-4m-4 4h14m-5 4v1a3 3 0 01-3 3H6a3 3 0 01-3-3V7a3 3 0 013-3h7a3 3 0 013 3v1' };

const DRAWER_TRANSITION = SPRING_DRAWER;

function getStaggerVariants(reduced: boolean) {
  if (reduced) {
    return {
      container: {
        hidden: { opacity: 1 },
        visible: { opacity: 1, transition: { staggerChildren: 0, delayChildren: 0 } },
      },
      item: {
        hidden: { opacity: 1, x: 0 },
        visible: { opacity: 1, x: 0, transition: { duration: 0 } },
      },
    };
  }
  return {
    container: {
      hidden: { opacity: 0 },
      visible: { opacity: 1, transition: { staggerChildren: 0.03, delayChildren: 0.05 } },
    },
    item: {
      hidden: { opacity: 0, x: -10 },
      visible: { opacity: 1, x: 0, transition: { duration: 0.22, ease: EASE_OUT_EXPO } },
    },
  };
}

function getScrollbarWidth() {
  return typeof window !== 'undefined' ? window.innerWidth - document.documentElement.clientWidth : 0;
}

export default function SideNav({ id, isOpen, onClose, currentPath }: SideNavProps) {
  const drawerRef = useRef<HTMLElement>(null);
  const previousActiveElement = useRef<HTMLElement | null>(null);
  const { isAuthenticated, isLoading, canAccessAdmin } = useAuthStatus();
  const { prefersReducedMotion } = useBreakpoint();
  const staggerVariants = useMemo(() => getStaggerVariants(prefersReducedMotion), [prefersReducedMotion]);
  const secondaryNavItems = useMemo(() => [
    canAccessAdmin ? adminNavItem : null,
    !isLoading && !isAuthenticated ? loginNavItem : null,
  ].filter((item): item is typeof adminNavItem => Boolean(item)), [canAccessAdmin, isLoading, isAuthenticated]);

  const isActive = (href: string) => {
    if (href === '/') return currentPath === '/';
    return currentPath.startsWith(href);
  };

  // 记录触发元素，关闭后归还焦点
  useEffect(() => {
    if (isOpen) {
      previousActiveElement.current = document.activeElement as HTMLElement | null;
    }
  }, [isOpen]);

  // ESC 关闭
  useEffect(() => {
    if (!isOpen) return;
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        onClose();
      }
    };
    document.addEventListener('keydown', handleKeyDown);
    return () => document.removeEventListener('keydown', handleKeyDown);
  }, [isOpen, onClose]);

  // 焦点管理：打开时移入抽屉，关闭时归还
  useEffect(() => {
    if (isOpen) {
      const timer = setTimeout(() => {
        const focusable = drawerRef.current?.querySelector<HTMLElement>(
          'a[href], button:not([disabled]), input, textarea, select, [tabindex]:not([tabindex="-1"])'
        );
        (focusable ?? drawerRef.current)?.focus({ preventScroll: true });
      }, 50);
      return () => clearTimeout(timer);
    }
    if (previousActiveElement.current) {
      previousActiveElement.current.focus({ preventScroll: true });
    }
  }, [isOpen]);

  // 滚动锁定
  useEffect(() => {
    if (!isOpen) return;
    const originalOverflow = document.body.style.overflow;
    const originalPaddingRight = document.body.style.paddingRight;
    const scrollbarWidth = getScrollbarWidth();
    document.body.style.overflow = 'hidden';
    if (scrollbarWidth > 0) {
      document.body.style.paddingRight = `${scrollbarWidth}px`;
    }
    return () => {
      document.body.style.overflow = originalOverflow;
      document.body.style.paddingRight = originalPaddingRight;
    };
  }, [isOpen]);

  // Tab 焦点循环
  const handleDrawerKeyDown = (e: React.KeyboardEvent<HTMLElement>) => {
    if (e.key !== 'Tab') return;
    const focusables = Array.from(
      drawerRef.current?.querySelectorAll<HTMLElement>(
        'a[href], button:not([disabled]), input, textarea, select, [tabindex]:not([tabindex="-1"])'
      ) ?? []
    );
    if (focusables.length === 0) return;
    const first = focusables[0];
    const last = focusables[focusables.length - 1];
    if (e.shiftKey && document.activeElement === first) {
      e.preventDefault();
      last.focus();
    } else if (!e.shiftKey && document.activeElement === last) {
      e.preventDefault();
      first.focus();
    }
  };

  const handleDrawerClick = (e: React.MouseEvent) => e.stopPropagation();
  const handleLinkClick = () => onClose();

  return (
    <AnimatePresence>
      {isOpen && (
        <>
          <motion.div
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            transition={prefersReducedMotion ? { duration: 0 } : { duration: 0.2, ease: EASE_OUT_EXPO }}
            onClick={onClose}
            className="fixed inset-0 z-50 bg-black/40"
            aria-hidden="true"
          />
          <motion.aside
            id={id}
            ref={drawerRef}
            tabIndex={-1}
            role="dialog"
            aria-modal="true"
            aria-label="移动端侧边导航"
            initial={prefersReducedMotion ? { x: 0 } : { x: '-100%' }}
            animate={{ x: 0 }}
            exit={prefersReducedMotion ? { x: 0 } : { x: '-100%' }}
            transition={prefersReducedMotion ? { duration: 0 } : DRAWER_TRANSITION}
            onClick={handleDrawerClick}
            onKeyDown={handleDrawerKeyDown}
            className="fixed inset-y-0 left-0 z-50 flex h-auto max-h-none w-[min(288px,88dvw)] max-w-[calc(100dvw-env(safe-area-inset-right))] flex-col overflow-hidden border-r border-[var(--sf-line)] bg-[var(--sf-canvas)] will-change-transform focus-ring"
          >
            <div className="flex min-h-[56px] shrink-0 items-center justify-between gap-3 border-b border-[var(--sf-line)] px-3 py-2 pt-[max(env(safe-area-inset-top),0.5rem)] sm:px-5">
              <a href="/" className="flex min-h-[40px] min-w-0 items-center gap-2.5">
                <div className="flex h-[36px] w-[36px] shrink-0 items-center justify-center rounded-[2px] bg-[var(--sf-accent)] text-lg font-bold text-[var(--sf-on-accent)]">
                  {SITE_CONFIG.logoText}
                </div>
                <span className="min-w-0 break-words text-base font-bold leading-tight text-[var(--sf-ink)]">{SITE_CONFIG.name}</span>
              </a>
              <button
                type="button"
                onClick={onClose}
                className="focus-ring flex h-[40px] min-h-[40px] w-[40px] min-w-[40px] shrink-0 items-center justify-center rounded-[2px] text-[var(--sf-ink-3)] transition-colors hover:bg-[var(--sf-line-soft)] hover:text-[var(--sf-ink)]"
                aria-label="关闭侧边导航"
              >
                <svg className="h-5 w-5" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M6 18L18 6M6 6l12 12" />
                </svg>
              </button>
            </div>

            <nav className="flex min-h-0 flex-1 flex-col overflow-y-auto overscroll-contain p-3 pb-[calc(1rem+env(safe-area-inset-bottom))] sm:p-4">
              <motion.div
                className="space-y-1"
                variants={staggerVariants.container}
                initial="hidden"
                animate="visible"
              >
                <p className="mb-2 break-words px-3 text-xs font-semibold uppercase tracking-wider text-[var(--sf-ink-3)]">主导航</p>
                {mainNavItems.map((item) => (
                  <motion.a
                    key={item.href}
                    href={item.href}
                    target={item.external ? '_blank' : undefined}
                    rel={item.external ? 'noopener noreferrer' : undefined}
                    onClick={handleLinkClick}
                    variants={staggerVariants.item}
                    className={`flex min-h-[44px] min-w-0 items-center gap-3 rounded-[2px] px-3 py-3 text-sm font-medium leading-snug transition-colors ${
                      !item.external && isActive(item.href)
                        ? 'bg-[var(--sf-line-soft)] text-[var(--sf-ink)]'
                        : 'text-[var(--sf-ink-2)] hover:bg-[var(--sf-line-soft)] hover:text-[var(--sf-ink)]'
                    }`}
                    aria-current={!item.external && isActive(item.href) ? 'page' : undefined}
                  >
                    <svg className="h-5 w-5 shrink-0" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                      <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={1.5} d={item.icon} />
                    </svg>
                    <span className="min-w-0 break-words">{item.label}</span>
                  </motion.a>
                ))}
              </motion.div>

              <motion.div
                className="mt-6 space-y-1"
                variants={staggerVariants.container}
                initial="hidden"
                animate="visible"
              >
                <p className="mb-2 break-words px-3 text-xs font-semibold uppercase tracking-wider text-[var(--sf-ink-3)]">更多功能</p>
                {moreNavItems.map((item) => (
                  <motion.a
                    key={item.href}
                    href={item.href}
                    target={item.external ? '_blank' : undefined}
                    rel={item.external ? 'noopener noreferrer' : undefined}
                    onClick={handleLinkClick}
                    variants={staggerVariants.item}
                    className={`flex min-h-[44px] min-w-0 items-center gap-3 rounded-[2px] px-3 py-3 text-sm font-medium leading-snug transition-colors ${
                      !item.external && isActive(item.href)
                        ? 'bg-[var(--sf-line-soft)] text-[var(--sf-ink)]'
                        : 'text-[var(--sf-ink-2)] hover:bg-[var(--sf-line-soft)] hover:text-[var(--sf-ink)]'
                    }`}
                    aria-current={!item.external && isActive(item.href) ? 'page' : undefined}
                  >
                    <svg className="h-5 w-5 shrink-0" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                      <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={1.5} d={item.icon} />
                    </svg>
                    <span className="min-w-0 break-words">{item.label}</span>
                  </motion.a>
                ))}
              </motion.div>

              <motion.div
                className="mt-6 space-y-1"
                variants={staggerVariants.container}
                initial="hidden"
                animate="visible"
              >
                <p className="mb-2 break-words px-3 text-xs font-semibold uppercase tracking-wider text-[var(--sf-ink-3)]">其他</p>
                {secondaryNavItems.map((item) => (
                  <motion.a
                    key={item.href}
                    href={item.href}
                    target={item.external ? '_blank' : undefined}
                    rel={item.external ? 'noopener noreferrer' : undefined}
                    onClick={handleLinkClick}
                    variants={staggerVariants.item}
                    className={`flex min-h-[44px] min-w-0 items-center gap-3 rounded-[2px] px-3 py-3 text-sm font-medium leading-snug transition-colors ${
                      !item.external && isActive(item.href)
                        ? 'bg-[var(--sf-line-soft)] text-[var(--sf-ink)]'
                        : 'text-[var(--sf-ink-2)] hover:bg-[var(--sf-line-soft)] hover:text-[var(--sf-ink)]'
                    }`}
                    aria-current={!item.external && isActive(item.href) ? 'page' : undefined}
                  >
                    <svg className="h-5 w-5 shrink-0" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                      <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={1.5} d={item.icon} />
                    </svg>
                    <span className="min-w-0 break-words">{item.label}</span>
                  </motion.a>
                ))}
              </motion.div>
            </nav>
          </motion.aside>
        </>
      )}
    </AnimatePresence>
  );
}
