import React, { useEffect, useMemo, useRef, useState, useCallback } from 'react';
import { motion, MotionConfig, useScroll, useMotionValueEvent, AnimatePresence } from 'framer-motion';
import Dock from '../reactbits/Dock';
import SideNav from './SideNav';
import { useAuthStatus } from '../../hooks/useAuthStatus';
import { getUserDisplayName, getUserInitial } from '../../hooks/useAuthStatus';
import { SITE_CONFIG } from '../../config/site';
import { EASE_OUT_EXPO, menuPopVariants } from '../../lib/motion';
import { cn } from '../../lib/utils';

type ThemeMode = 'system' | 'time' | 'light' | 'dark';

const THEME_STORAGE_KEY = 'blog-theme-mode';
const MENU_WIDTH_PX = 224;
const VIEWPORT_MARGIN_PX = 16;

function computeMenuLeft(trigger: HTMLElement | null): number {
  if (typeof window === 'undefined') return VIEWPORT_MARGIN_PX;
  const maxLeft = Math.max(VIEWPORT_MARGIN_PX, window.innerWidth - MENU_WIDTH_PX - VIEWPORT_MARGIN_PX);
  if (!trigger) {
    return Math.max(VIEWPORT_MARGIN_PX, Math.round((window.innerWidth - MENU_WIDTH_PX) / 2));
  }
  const rect = trigger.getBoundingClientRect();
  const centered = Math.round(rect.left + rect.width / 2 - MENU_WIDTH_PX / 2);
  return Math.min(maxLeft, Math.max(VIEWPORT_MARGIN_PX, centered));
}

const navItems = [
  { href: '/', label: '首页', icon: 'M3 12l2-2m0 0l7-7 7 7M5 10v10a1 1 0 001 1h3m10-11l2 2m-2-2v10a1 1 0 01-1 1h-3m-6 0a1 1 0 001-1v-4a1 1 0 011-1h2a1 1 0 011 1v4a1 1 0 001 1m-6 0h6' },
  { href: '/posts', label: '文章', icon: 'M19 20H5a2 2 0 01-2-2V6a2 2 0 012-2h10a2 2 0 012 2v1m2 13a2 2 0 01-2-2V7m2 13a2 2 0 002-2V9a2 2 0 00-2-2h-2m-4-3H9M7 16h6M7 8h6v4H7V8z' },
  { href: '/tags', label: '标签', icon: 'M7 7h.01M7 3h5c.512 0 1.024.195 1.414.586l7 7a2 2 0 010 2.828l-7 7a2 2 0 01-2.828 0l-7-7A1.994 1.994 0 013 12V7a4 4 0 014-4z' },
  { href: '/archive', label: '归档', icon: 'M5 8h14M5 8a2 2 0 110-4h14a2 2 0 110 4M5 8v10a2 2 0 002 2h10a2 2 0 002-2V8m-9 4h4' },
  { href: '/about', label: '关于', icon: 'M13 16h-1v-4h-1m1-4h.01M21 12a9 9 0 11-18 0 9 9 0 0118 0z' },
];

// 「更多」折叠栏条目：后续子项目（友链/留言板/相册/项目/订阅）逐个追加到这里
const MORE_LINKS: Array<{ href: string; label: string; description: string; icon: string; external?: boolean }> = [
  { href: '/stats', label: '访问统计', description: '全站访问数据与热门内容', icon: 'M3 3v18h18M7 14l4-4 3 3 5-6' },
  { href: '/status', label: '运行状态', description: '服务可用性与延迟实时监测', icon: 'M22 12h-4l-3 9L9 3l-3 9H2' },
  { href: SITE_CONFIG.probeUrl, label: '服务器探针', description: '多节点实时负载与三网延迟', icon: 'M5 12h14M5 12a2 2 0 01-2-2V6a2 2 0 012-2h14a2 2 0 012 2v4a2 2 0 01-2 2M5 12a2 2 0 00-2 2v4a2 2 0 002 2h14a2 2 0 002-2v-4a2 2 0 00-2-2m-2-4h.01M17 16h.01', external: true },
  { href: '/links', label: '友情链接', description: '朋友们的站点', icon: 'M13.828 10.172a4 4 0 00-5.656 0l-4 4a4 4 0 105.656 5.656l1.102-1.101m-.758-4.899a4 4 0 005.656 0l4-4a4 4 0 00-5.656-5.656l-1.1 1.1' },
  { href: '/guestbook', label: '留言板', description: '留下你的足迹', icon: 'M8 12h.01M12 12h.01M16 12h.01M21 12c0 4.418-4.03 8-9 8a9.863 9.863 0 01-4.255-.949L3 20l1.395-3.72C3.512 15.042 3 13.574 3 12c0-4.418 4.03-8 9-8s9 3.582 9 8z' },
  { href: '/gallery', label: '相册', description: '照片与生活', icon: 'M4 16l4.586-4.586a2 2 0 012.828 0L16 16m-2-2l1.586-1.586a2 2 0 012.828 0L20 14m-6-6h.01M6 20h12a2 2 0 002-2V6a2 2 0 00-2-2H6a2 2 0 00-2 2v12a2 2 0 002 2z' },
  { href: '/projects', label: '项目', description: '做过的和正在做的', icon: 'M10 20l4-16m4 4l4 4-4 4M6 16l-4-4 4-4' },
  { href: '/subscribe', label: '订阅', description: 'RSS 订阅更新', icon: 'M6 5c7.18 0 13 5.82 13 13M6 11a7 7 0 017 7m-6 0a1 1 0 11-2 0 1 1 0 012 0z' },
];

const themeOptions: Array<{ mode: ThemeMode; label: string; description: string; icon: string }> = [
  { mode: 'system', label: '跟随系统', description: '手机和电脑系统设置', icon: 'M12 3v1m0 16v1m9-9h-1M4 12H3m15.364 6.364-.707-.707M6.343 6.343l-.707-.707m12.728 0-.707.707M6.343 17.657l-.707.707M16 12a4 4 0 11-8 0 4 4 0 018 0z' },
  { mode: 'time', label: '按时间', description: '19:00 后自动暗色', icon: 'M12 6v6l4 2m5-2a9 9 0 11-18 0 9 9 0 0118 0z' },
  { mode: 'light', label: '亮色', description: '手动固定亮色', icon: 'M12 3v2m0 14v2m7.071-16.071-1.414 1.414M6.343 17.657l-1.414 1.414M21 12h-2M5 12H3m16.071 7.071-1.414-1.414M6.343 6.343 4.929 4.929M16 12a4 4 0 11-8 0 4 4 0 018 0z' },
  { mode: 'dark', label: '暗色', description: '手动固定暗色', icon: 'M21 12.79A9 9 0 1111.21 3 7 7 0 0021 12.79z' },
];

function readThemeMode(): ThemeMode {
  if (typeof window === 'undefined') return 'system';
  try {
    const saved = window.localStorage.getItem(THEME_STORAGE_KEY) as ThemeMode | null;
    return themeOptions.some((item) => item.mode === saved) ? (saved as ThemeMode) : 'system';
  } catch {
    return 'system';
  }
}

function readResolvedTheme(): 'light' | 'dark' {
  if (typeof document === 'undefined') return 'light';
  return document.documentElement.classList.contains('dark') ? 'dark' : 'light';
}

function Icon({ d, size = 22 }: { d: string; size?: number }) {
  return (
    <svg width={size} height={size} fill="none" viewBox="0 0 24 24" stroke="currentColor" aria-hidden="true">
      <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={1.6} d={d} />
    </svg>
  );
}

export default function Header() {
  const [isVisible, setIsVisible] = useState(true);
  const [currentPath, setCurrentPath] = useState<string>('');
  const [themeMode, setThemeMode] = useState<ThemeMode>('system');
  const [resolvedTheme, setResolvedTheme] = useState<'light' | 'dark'>('light');
  const [themeMenuOpen, setThemeMenuOpen] = useState(false);
  const [moreMenuOpen, setMoreMenuOpen] = useState(false);
  const [sideNavOpen, setSideNavOpen] = useState(false);
  const lastScrollY = useRef(0);
  const menuRef = useRef<HTMLDivElement>(null);
  const moreMenuRef = useRef<HTMLDivElement>(null);
  const activeTriggerRef = useRef<HTMLElement | null>(null);
  const [menuLeft, setMenuLeft] = useState<number>(VIEWPORT_MARGIN_PX);
  const { scrollY } = useScroll();
  const { user, isAuthenticated, isLoading } = useAuthStatus();

  const closeMenus = useCallback((restoreFocus: boolean) => {
    setThemeMenuOpen(false);
    setMoreMenuOpen(false);
    if (restoreFocus && activeTriggerRef.current && document.contains(activeTriggerRef.current)) {
      activeTriggerRef.current.focus();
    }
  }, []);

  useEffect(() => {
    const syncTheme = () => {
      setThemeMode(readThemeMode());
      setResolvedTheme(readResolvedTheme());
    };

    setCurrentPath(window.location.pathname);
    syncTheme();

    // Header 被 transition:persist 持久化，ClientRouter 客户端导航时不会重挂载，
    // 需要监听 astro:page-load 同步当前路径，否则 Dock 激活指示不随页面切换更新。
    const syncPath = () => setCurrentPath(window.location.pathname);
    document.addEventListener('astro:page-load', syncPath);

    const observer = new MutationObserver(syncTheme);
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ['class', 'data-theme-mode'] });
    window.addEventListener('storage', syncTheme);
    window.addEventListener('blog-theme-change', syncTheme);

    return () => {
      document.removeEventListener('astro:page-load', syncPath);
      observer.disconnect();
      window.removeEventListener('storage', syncTheme);
      window.removeEventListener('blog-theme-change', syncTheme);
    };
  }, []);

  // 标记"本次 pointerdown 已因外部点击关闭"，防止随后 click 重新打开
  const closedByOutsideClickRef = useRef(false);

  useEffect(() => {
    if (!themeMenuOpen && !moreMenuOpen) return;
    const container = themeMenuOpen ? menuRef.current : moreMenuRef.current;
    if (container) {
      const target =
        container.querySelector<HTMLElement>('[role="menuitemradio"][aria-checked="true"]') ??
        container.querySelector<HTMLElement>('[role="menuitemradio"], [role="menuitem"]');
      target?.focus();
    }

    const handleResize = () => {
      setMenuLeft(computeMenuLeft(activeTriggerRef.current));
    };
    const handlePointerDown = (event: PointerEvent) => {
      closedByOutsideClickRef.current = false;
      const inTheme = menuRef.current?.contains(event.target as Node);
      const inMore = moreMenuRef.current?.contains(event.target as Node);
      if (!inTheme && !inMore) {
        closedByOutsideClickRef.current = true;
        closeMenus(false);
      }
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        closeMenus(true);
      }
    };
    window.addEventListener('resize', handleResize);
    document.addEventListener('pointerdown', handlePointerDown);
    document.addEventListener('keydown', handleKeyDown);
    return () => {
      window.removeEventListener('resize', handleResize);
      document.removeEventListener('pointerdown', handlePointerDown);
      document.removeEventListener('keydown', handleKeyDown);
    };
  }, [themeMenuOpen, moreMenuOpen, closeMenus]);

  const handleMenuKeyDown = useCallback((event: React.KeyboardEvent<HTMLDivElement>) => {
    const items = Array.from(
      event.currentTarget.querySelectorAll<HTMLElement>('[role="menuitemradio"], [role="menuitem"]')
    );
    if (items.length === 0) return;
    const currentIndex = items.indexOf(document.activeElement as HTMLElement);

    if (event.key === 'ArrowDown') {
      event.preventDefault();
      items[(currentIndex + 1 + items.length) % items.length]?.focus();
    } else if (event.key === 'ArrowUp') {
      event.preventDefault();
      items[(currentIndex - 1 + items.length) % items.length]?.focus();
    } else if (event.key === 'Home') {
      event.preventDefault();
      items[0]?.focus();
    } else if (event.key === 'End') {
      event.preventDefault();
      items[items.length - 1]?.focus();
    } else if (event.key === 'Tab') {
      event.preventDefault();
      closeMenus(true);
    }
  }, [closeMenus]);

  useMotionValueEvent(scrollY, 'change', (latest) => {
    const delta = latest - lastScrollY.current;
    if (latest < 80) setIsVisible(true);
    else if (delta > 5) {
      setIsVisible(false);
      // 滚动隐藏时关闭下拉菜单，避免菜单悬停原地
      setThemeMenuOpen(false);
      setMoreMenuOpen(false);
    }
    else if (delta < -5) setIsVisible(true);
    lastScrollY.current = latest;
  });

  const activeThemeLabel = useMemo(() => themeOptions.find((item) => item.mode === themeMode)?.label ?? '跟随系统', [themeMode]);

  const setMode = (mode: ThemeMode, event?: React.MouseEvent<HTMLButtonElement>) => {
    try {
      window.localStorage.setItem(THEME_STORAGE_KEY, mode);
    } catch {
      // Storage blocked (Safari private mode etc.) — still apply theme for this session.
    }
    const triggerEl = event?.currentTarget ?? activeTriggerRef.current;
    const rect = triggerEl?.getBoundingClientRect();
    const hasCoords = Boolean(event && (event.clientX !== 0 || event.clientY !== 0));
    const origin = hasCoords && event
      ? { x: event.clientX, y: event.clientY }
      : rect
        ? { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 }
        : null;
    const win = window as unknown as {
      __blogApplyTheme?: () => void;
      __blogApplyThemeAt?: (o: { x: number; y: number } | null) => void;
    };
    if (origin && typeof win.__blogApplyThemeAt === 'function') {
      win.__blogApplyThemeAt(origin);
    } else {
      win.__blogApplyTheme?.();
    }
    window.dispatchEvent(new Event('blog-theme-change'));
    closeMenus(true);
  };

  const openSearch = useCallback(() => {
    window.dispatchEvent(new Event('blog-search-open'));
  }, []);

  const isActive = (href: string) => {
    if (href === '/') return currentPath === '/';
    return currentPath.startsWith(href);
  };

  // Build dock items: nav links + search + theme + auth
  const dockItems = useMemo(() => {
    const items = [
      ...navItems.map((item) => ({
        icon: <Icon d={item.icon} />,
        label: item.label,
        href: item.href,
        active: isActive(item.href),
      })),
      {
        icon: <Icon d="M21 21l-6-6m2-5a7 7 0 11-14 0 7 7 0 0114 0z" />,
        label: '搜索',
        onClick: openSearch,
        active: false,
      },
      {
        icon: (
          <span className="orbital-theme-icons" aria-hidden="true">
            <svg className="orbital-theme-icon orbital-theme-icon--sun" width={22} height={22} fill="none" viewBox="0 0 24 24" stroke="currentColor">
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={1.6} d="M12 3v2m0 14v2m7.071-16.071-1.414 1.414M6.343 17.657l-1.414 1.414M21 12h-2M5 12H3m16.071 7.071-1.414-1.414M6.343 6.343 4.929 4.929M16 12a4 4 0 11-8 0 4 4 0 018 0z" />
            </svg>
            <svg className="orbital-theme-icon orbital-theme-icon--moon" width={22} height={22} fill="none" viewBox="0 0 24 24" stroke="currentColor">
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={1.6} d="M21 12.79A9 9 0 1111.21 3 7 7 0 0021 12.79z" />
            </svg>
          </span>
        ),
        label: `主题：${activeThemeLabel}`,
        onClick: (triggerEl?: HTMLElement | null) => {
          if (closedByOutsideClickRef.current) { closedByOutsideClickRef.current = false; return; }
          activeTriggerRef.current = triggerEl ?? null;
          setMenuLeft(computeMenuLeft(triggerEl ?? null));
          setThemeMenuOpen((open) => !open);
          setMoreMenuOpen(false);
        },
        hasPopup: 'menu',
        expanded: themeMenuOpen,
        active: false,
      },
      {
        icon: <Icon d="M5 12h.01M12 12h.01M19 12h.01M6 12a1 1 0 11-2 0 1 1 0 012 0zm7 0a1 1 0 11-2 0 1 1 0 012 0zm7 0a1 1 0 11-2 0 1 1 0 012 0z" />,
        label: '更多',
        onClick: (triggerEl?: HTMLElement | null) => {
          if (closedByOutsideClickRef.current) { closedByOutsideClickRef.current = false; return; }
          activeTriggerRef.current = triggerEl ?? null;
          setMenuLeft(computeMenuLeft(triggerEl ?? null));
          setMoreMenuOpen((open) => !open);
          setThemeMenuOpen(false);
        },
        hasPopup: 'menu',
        expanded: moreMenuOpen,
        active: MORE_LINKS.some((link) => isActive(link.href)),
      },
    ];

    // Add auth item
    if (!isLoading) {
      if (isAuthenticated) {
        const displayName = getUserDisplayName(user);
        const initial = getUserInitial(user);
        items.push({
          icon: (
            <div className="flex h-[22px] w-[22px] items-center justify-center rounded-full bg-[var(--sf-accent)] text-xs font-bold text-[var(--sf-on-accent)]">
              {initial}
            </div>
          ),
          label: displayName,
          href: '/admin',
          active: currentPath.startsWith('/admin'),
        });
      } else {
        items.push({
          icon: <Icon d="M11 16l-4-4m0 0l4-4m-4 4h14m-5 4v1a3 3 0 01-3 3H6a3 3 0 01-3-3V7a3 3 0 013-3h7a3 3 0 013 3v1" />,
          label: '登录',
          href: '/login',
          active: currentPath.startsWith('/login'),
        });
      }
    }
    return items;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [currentPath, resolvedTheme, activeThemeLabel, themeMenuOpen, moreMenuOpen, isLoading, isAuthenticated, user]);

  return (
    // 顶层用 <header>：此前是裸 fragment，导致全站没有 banner 地标（可访问性审计 P1-1）。
    <header>
      {/* Mobile: hamburger + SideNav (hidden on desktop) */}
      <button
        type="button"
        onClick={() => setSideNavOpen(true)}
        className="focus-ring fixed left-3 top-3 z-50 inline-flex h-11 w-11 items-center justify-center rounded-[4px] border border-[var(--sf-line-control)] bg-[var(--sf-surface)] text-[var(--sf-ink-2)] transition-colors hover:border-[var(--sf-accent)] hover:text-[var(--sf-accent-ink)] sm:hidden"
        aria-label="打开导航菜单"
        aria-controls="mobile-side-nav"
        aria-expanded={sideNavOpen}
      >
        <svg className="h-4 w-4" fill="none" viewBox="0 0 24 24" stroke="currentColor" aria-hidden="true">
          <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={1.8} d="M4 7h16M4 12h16M4 17h16" />
        </svg>
      </button>

      {/* Desktop: top Dock (hidden on mobile) */}
      <MotionConfig reducedMotion="user">
        <motion.nav
          aria-label="主导航"
          initial={false}
          animate={{ y: isVisible ? 0 : -120 }}
          transition={{ duration: 0.24, ease: EASE_OUT_EXPO }}
          className="pointer-events-none fixed inset-x-0 top-0 z-50 hidden will-change-transform sm:block"
        >
          <Dock
            items={dockItems}
            panelHeight={64}
            baseItemSize={46}
            magnification={62}
            distance={180}
          />

          {/* Theme dropdown */}
          <AnimatePresence>
            {themeMenuOpen && (
              <motion.div
                ref={menuRef}
                variants={menuPopVariants}
                initial="hidden"
                animate="visible"
                exit="exit"
                style={{ left: `${menuLeft}px` }}
                onKeyDown={handleMenuKeyDown}
                className="orbital-dropdown pointer-events-auto fixed top-20 w-[min(14rem,calc(100vw-2rem))] origin-top overflow-hidden p-1.5"
                role="menu"
              >
                <div className="mb-1 flex items-center justify-between border-b border-[var(--sf-line-soft)] px-2.5 py-1.5 font-mono text-caption text-[var(--sf-ink-3)]" aria-hidden="true">
                  <span>当前界面</span>
                  <span className="orbital-theme-roller text-[var(--sf-accent-ink)]">
                    <span className="orbital-theme-roller__track">
                      <span className="orbital-theme-roller__word orbital-theme-roller__word--light">浅色模式</span>
                      <span className="orbital-theme-roller__word orbital-theme-roller__word--dark">暗色模式</span>
                    </span>
                  </span>
                </div>
                {themeOptions.map((item) => (
                  <button
                    key={item.mode}
                    type="button"
                    onClick={(e) => setMode(item.mode, e)}
                    className={cn(
                      'focus-ring flex min-h-[44px] sm:min-h-[40px] w-full items-center gap-3 rounded-[4px] px-3 py-2 text-left leading-snug transition-colors',
                      themeMode === item.mode
                        ? 'bg-[var(--sf-accent-soft)] text-[var(--sf-accent-ink)]'
                        : 'text-[var(--sf-ink-2)] hover:bg-[var(--sf-line-soft)] hover:text-[var(--sf-ink)]'
                    )}
                    role="menuitemradio"
                    aria-checked={themeMode === item.mode}
                  >
                    <svg className="h-4 w-4 shrink-0" fill="none" viewBox="0 0 24 24" stroke="currentColor" aria-hidden="true">
                      <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={1.7} d={item.icon} />
                    </svg>
                    <span className="min-w-0 break-words">
                      <span className="block text-sm font-semibold leading-5">{item.label}</span>
                      <span className="block text-xs leading-4 text-[var(--sf-ink-2)]">{item.description}</span>
                    </span>
                  </button>
                ))}
              </motion.div>
            )}
          </AnimatePresence>

          {/* More dropdown */}
          <AnimatePresence>
            {moreMenuOpen && (
              <motion.div
                ref={moreMenuRef}
                variants={menuPopVariants}
                initial="hidden"
                animate="visible"
                exit="exit"
                style={{ left: `${menuLeft}px` }}
                onKeyDown={handleMenuKeyDown}
                className="orbital-dropdown pointer-events-auto fixed top-20 w-[min(14rem,calc(100vw-2rem))] origin-top overflow-hidden p-1.5"
                role="menu"
              >
                {MORE_LINKS.map((item) => (
                  <a
                    key={item.href}
                    href={item.href}
                    target={item.external ? '_blank' : undefined}
                    rel={item.external ? 'noopener noreferrer' : undefined}
                    onClick={() => closeMenus(false)}
                    className={cn(
                      'focus-ring flex min-h-[44px] sm:min-h-[40px] w-full items-center gap-3 rounded-[4px] px-3 py-2 text-left leading-snug transition-colors',
                      !item.external && isActive(item.href)
                        ? 'bg-[var(--sf-line-soft)] text-[var(--sf-ink)]'
                        : 'text-[var(--sf-ink-2)] hover:bg-[var(--sf-line-soft)] hover:text-[var(--sf-ink)]'
                    )}
                    role="menuitem"
                  >
                    <svg className="h-4 w-4 shrink-0" fill="none" viewBox="0 0 24 24" stroke="currentColor" aria-hidden="true">
                      <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={1.7} d={item.icon} />
                    </svg>
                    <span className="min-w-0 break-words">
                      <span className="block text-sm font-semibold leading-5">{item.label}</span>
                      <span className="block text-xs leading-4 text-[var(--sf-ink-2)]">{item.description}</span>
                    </span>
                  </a>
                ))}
              </motion.div>
            )}
          </AnimatePresence>

        </motion.nav>
      </MotionConfig>

      <SideNav id="mobile-side-nav" isOpen={sideNavOpen} onClose={() => setSideNavOpen(false)} currentPath={currentPath} />
    </header>
  );
}
