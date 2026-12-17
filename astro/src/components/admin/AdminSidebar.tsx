import React, { useEffect, useRef, useState } from 'react';
import { AnimatePresence, motion } from 'framer-motion';
import { useAdminAuth, useAdminLogout, type AdminRole } from '../../hooks/useAdminAuth';
import useBreakpoint from '../../hooks/useBreakpoint';
import { cn } from '../../lib/utils';

interface NavItem {
  href: string;
  label: string;
  icon: string;
  section: string;
  requiredRole: AdminRole;
  hint: string;
  /** 展开态第二行说明：用于区分容易混淆的入口（媒体库 vs 相册管理） */
  description?: string;
}

const navItems: NavItem[] = [
  { href: '/admin', label: '仪表盘', icon: 'M3 12l2-2m0 0l7-7 7 7M5 10v10a1 1 0 001 1h3m10-11l2 2m-2-2v10a1 1 0 01-1 1h-3m-6 0a1 1 0 001-1v-4a1 1 0 011-1h2a1 1 0 011 1v4a1 1 0 001 1m-6 0h6', section: '主控台', requiredRole: 'author', hint: '概览' },
  // Task 9：统计与数据洞察合并为唯一工作台，/admin/stats 由服务端 308 跳到本页。
  { href: '/admin/insights', label: '数据洞察', icon: 'M4 20V4m0 16h16M8 16V9m4 7V6m4 10v-4', section: '主控台', requiredRole: 'author', hint: '洞察' },
  { href: '/admin/monitor', label: '监控', icon: 'M22 12h-4l-3 9L9 3l-3 9H2', section: '主控台', requiredRole: 'admin', hint: '运行状态' },
  { href: '/admin/posts', label: '文章', icon: 'M19 20H5a2 2 0 01-2-2V6a2 2 0 012-2h10a2 2 0 012 2v1m2 13a2 2 0 01-2-2V7m2 13a2 2 0 002-2V9a2 2 0 00-2-2h-2m-4-3H9M7 16h6M7 8h6v4H7V8z', section: '内容', requiredRole: 'author', hint: '撰写' },
  { href: '/admin/comments', label: '评论', icon: 'M7 8h10M7 12h4m1 8l-4-4H5a2 2 0 01-2-2V6a2 2 0 012-2h14a2 2 0 012 2v8a2 2 0 01-2 2h-3l-4 4z', section: '内容', requiredRole: 'admin', hint: '审核' },
  { href: '/admin/tags', label: '标签', icon: 'M7 7h.01M7 3h5c.512 0 1.024.195 1.414.586l7 7a2 2 0 010 2.828l-7 7a2 2 0 01-2.828 0l-7-7A1.994 1.994 0 013 12V7a4 4 0 014-4z', section: '内容', requiredRole: 'author', hint: '分类' },
  { href: '/admin/media', label: '媒体库', icon: 'M4 16l4.586-4.586a2 2 0 012.828 0L16 16m-2-2l1.586-1.586a2 2 0 012.828 0L20 14m-6-6h.01M6 20h12a2 2 0 002-2V6a2 2 0 00-2-2H6a2 2 0 00-2 2v12a2 2 0 002 2z', section: '内容', requiredRole: 'author', hint: '素材', description: '素材仓库：文章封面、正文插图' },
  { href: '/admin/gallery', label: '相册管理', icon: 'M7 3h11a2 2 0 012 2v11M4 7h11a2 2 0 012 2v9a2 2 0 01-2 2H4a2 2 0 01-2-2V9a2 2 0 012-2zM5 16l3-3 2 2 3-3 2 2', section: '内容', requiredRole: 'author', hint: '展示', description: '对外展示的照片墙' },
  { href: '/admin/friend-links', label: '友链', icon: 'M13.828 10.172a4 4 0 00-5.656 0l-4 4a4 4 0 105.656 5.656l1.102-1.101m-.758-4.899a4 4 0 005.656 0l4-4a4 4 0 00-5.656-5.656l-1.1 1.1', section: '内容', requiredRole: 'super_admin', hint: '外链' },
  { href: '/admin/guestbook', label: '留言治理', icon: 'M7 4h10a2 2 0 012 2v14H9a2 2 0 01-2-2V4zM7 4v16M10 9h6M10 13h4', section: '内容', requiredRole: 'super_admin', hint: '留言' },
  { href: '/admin/users', label: '用户', icon: 'M12 4.354a4 4 0 110 5.292M15 21H3v-1a6 6 0 0112 0v1zm0 0h6v-1a6 6 0 00-9-5.197M13 7a4 4 0 11-8 0 4 4 0 018 0z', section: '系统', requiredRole: 'super_admin', hint: '权限' },
  { href: '/admin/announcements', label: '公告', icon: 'M11 5.882V19.24a1.76 1.76 0 01-3.417.592l-2.147-6.15M18 13a3 3 0 100-6M5.436 13.683A4.001 4.001 0 017 6h1.832c4.1 0 7.625-1.234 9.168-3v14c-1.543-1.766-5.067-3-9.168-3H7a3.988 3.988 0 01-1.564-.317z', section: '系统', requiredRole: 'super_admin', hint: '广播' },
  { href: '/admin/settings', label: '设置', icon: 'M10.325 4.317c.426-1.756 2.924-1.756 3.35 0a1.724 1.724 0 002.573 1.066c1.543-.94 3.31.826 2.37 2.37a1.724 1.724 0 001.066 2.573c1.756.426 1.756 2.924 0 3.35a1.724 1.724 0 00-1.066 2.573c.94 1.543-.826 3.31-2.37 2.37a1.724 1.724 0 00-2.573 1.066c-.426 1.756-2.924 1.756-3.35 0a1.724 1.724 0 00-2.573-1.066c-1.543.94-3.31-.826-2.37-2.37a1.724 1.724 0 00-1.066-2.573c-1.756-.426-1.756-2.924 0-3.35a1.724 1.724 0 001.066-2.573c-.94-1.543.826-3.31 2.37-2.37.996.608 2.296.07 2.572-1.065z M15 12a3 3 0 11-6 0 3 3 0 016 0z', section: '系统', requiredRole: 'super_admin', hint: '站点' },
  { href: '/admin/security', label: '安全', icon: 'M9 12l2 2 4-4m5.618-4.016A11.955 11.955 0 0112 2.944a11.955 11.955 0 01-8.618 3.04A12.02 12.02 0 003 9c0 5.591 3.824 10.29 9 11.622 5.176-1.332 9-6.03 9-11.622 0-1.042-.133-2.052-.382-3.016z', section: '系统', requiredRole: 'super_admin', hint: '审计' },
  { href: '/admin/mail', label: '邮件中心', icon: 'M3 8l7.89 5.26a2 2 0 002.22 0L21 8M5 19h14a2 2 0 002-2V7a2 2 0 00-2-2H5a2 2 0 00-2 2v10a2 2 0 002 2z', section: '系统', requiredRole: 'super_admin', hint: '邮件' },
  { href: '/admin/cache', label: '缓存管理', icon: 'M4 4v5h5M20 20v-5h-5M5.5 9A7.5 7.5 0 0118.36 6M18.5 15a7.5 7.5 0 01-12.86 3', section: '系统', requiredRole: 'super_admin', hint: 'ESA' },
  { href: '/admin/audit', label: '审计日志', icon: 'M9 5H7a2 2 0 00-2 2v12a2 2 0 002 2h10a2 2 0 002-2V7a2 2 0 00-2-2h-2M9 5a2 2 0 002 2h2a2 2 0 002-2M9 5a2 2 0 012-2h2a2 2 0 012 2m-6 9l2 2 4-4', section: '系统', requiredRole: 'super_admin', hint: '操作记录' },
  { href: '/admin/ai', label: 'AI 助手', icon: 'M5 3v4M3 5h4M6 17v4m-2-2h4m5-16l2.286 6.857L21 12l-5.714 2.143L13 21l-2.286-6.857L5 12l5.714-2.143L13 3z', section: '系统', requiredRole: 'super_admin', hint: 'AI' },
  { href: '/admin/agent', label: 'Agent 接入', icon: 'M15 7a2 2 0 012 2m4 0a6 6 0 01-7.743 5.743L11 17H9v2H7v2H4a1 1 0 01-1-1v-2.586a1 1 0 01.293-.707l5.964-5.964A6 6 0 1121 9z', section: '系统', requiredRole: 'admin', hint: '受限 API' },
  { href: '/admin/features', label: '功能开关', icon: 'M8 7h8a5 5 0 010 10H8A5 5 0 018 7zM16 9.5a2.5 2.5 0 100 5 2.5 2.5 0 000-5z', section: '系统', requiredRole: 'admin', hint: '开关' },
  { href: '/admin/versions', label: '版本历史', icon: 'M12 15a3 3 0 100-6 3 3 0 000 6zM12 3v6M12 15v6M3 12h6M15 12h6', section: '系统', requiredRole: 'admin', hint: '版本' },
];

const roleLabels: Record<AdminRole, string> = {
  reader: '普通用户',
  author: '作者',
  admin: '管理员',
  super_admin: '超级管理员',
};

/** 细网格：冷灰线，低对比，只出现在品牌区，避免整栏噪点。 */
const gridStyle = {
  backgroundImage:
    'linear-gradient(var(--sf-line-soft) 1px, transparent 1px), linear-gradient(90deg, var(--sf-line-soft) 1px, transparent 1px)',
  backgroundSize: '16px 16px',
} as const;

function isActivePath(href: string, currentPath: string) {
  return href === '/admin' ? currentPath === '/admin' || currentPath === '/admin/' : currentPath.startsWith(href);
}

function getScrollbarWidth() {
  return typeof window !== 'undefined' ? window.innerWidth - document.documentElement.clientWidth : 0;
}

export default function AdminSidebar() {
  const { isDesktop } = useBreakpoint();
  const [collapsed, setCollapsed] = useState(() => {
    if (typeof window === 'undefined') return false;
    const stored = window.localStorage.getItem('admin-sidebar-collapsed');
    if (stored !== null) return stored === 'true';
    return !isDesktop;
  });
  const [drawerOpen, setDrawerOpen] = useState(false);
  const drawerRef = useRef<HTMLElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const { logout } = useAdminLogout();
  const { hasPermission, user } = useAdminAuth();
  const currentPath = typeof window !== 'undefined' ? window.location.pathname : '';
  const visibleItems = navItems.filter((item) => hasPermission(item.requiredRole));
  const sections = [...new Set(visibleItems.map((item) => item.section))];
  const width = collapsed ? 72 : 248;
  const initial = user?.name?.charAt(0)?.toUpperCase() || user?.email?.charAt(0)?.toUpperCase() || '?';
  const role = user?.role as AdminRole | undefined;

  useEffect(() => {
    const syncSidebarWidth = () => {
      if (!isDesktop) {
        document.documentElement.style.setProperty('--admin-sidebar-width', '0px');
        return;
      }
      document.documentElement.style.setProperty('--admin-sidebar-width', collapsed ? '4.5rem' : '15.5rem');
      window.localStorage.setItem('admin-sidebar-collapsed', String(collapsed));
    };
    syncSidebarWidth();
  }, [collapsed, isDesktop]);

  useEffect(() => {
    if (!drawerOpen) return;
    const originalOverflow = document.body.style.overflow;
    const originalPaddingRight = document.body.style.paddingRight;
    const scrollbarWidth = getScrollbarWidth();
    document.body.style.overflow = 'hidden';
    if (scrollbarWidth > 0) document.body.style.paddingRight = `${scrollbarWidth}px`;
    const focusTimer = window.setTimeout(() => {
      const firstFocusable = drawerRef.current?.querySelector<HTMLElement>('a[href], button:not([disabled]), [tabindex]:not([tabindex="-1"])');
      (firstFocusable ?? drawerRef.current)?.focus({ preventScroll: true });
    }, 60);
    return () => {
      window.clearTimeout(focusTimer);
      document.body.style.overflow = originalOverflow;
      document.body.style.paddingRight = originalPaddingRight;
      triggerRef.current?.focus({ preventScroll: true });
    };
  }, [drawerOpen]);

  useEffect(() => {
    if (!drawerOpen) return;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setDrawerOpen(false);
    };
    document.addEventListener('keydown', handleKeyDown);
    return () => document.removeEventListener('keydown', handleKeyDown);
  }, [drawerOpen]);

  const handleLogout = () => {
    setDrawerOpen(false);
    logout();
  };

  const renderNav = (isCollapsed: boolean, onNavigate?: () => void) => (
    <>
      <nav className="flex-1 overflow-y-auto px-2 py-3 pb-[calc(0.75rem+env(safe-area-inset-bottom))]">
        {sections.map((section, sectionIndex) => (
          <div key={section} className="mb-4">
            {!isCollapsed && (
              <div className="mb-2 flex items-center gap-2 px-2">
                <span className="font-mono text-caption tracking-[0.2em] text-[var(--sf-ink-3)]">{String(sectionIndex + 1).padStart(2, '0')}</span>
                <span className="font-mono text-caption uppercase tracking-[0.18em] text-[var(--sf-ink-3)]">{section}</span>
                <span className="ml-1 h-px flex-1 bg-[var(--sf-line)]" aria-hidden="true" />
              </div>
            )}
            <div className="space-y-0.5">
              {visibleItems.filter((item) => item.section === section).map((item) => {
                const active = isActivePath(item.href, currentPath);
                return (
                  <a
                    key={item.href}
                    href={item.href}
                    title={isCollapsed ? (item.description ? `${item.label} · ${item.description}` : item.label) : undefined}
                    onClick={onNavigate}
                    className={cn(
                      'group relative flex min-h-11 items-center gap-3 rounded-[3px] px-2.5 text-sm font-medium transition-colors',
                      isCollapsed && 'justify-center px-0',
                      active ? 'bg-[var(--sf-line-soft)] text-[var(--sf-ink)]' : 'text-[var(--sf-ink-2)] hover:bg-[var(--sf-line-soft)] hover:text-[var(--sf-ink)]'
                    )}
                    aria-current={active ? 'page' : undefined}
                  >
                    {active && <span className="absolute left-0 top-1/2 h-6 w-[2px] -translate-y-1/2 bg-[var(--sf-accent)]" aria-hidden="true" />}
                    <svg className={cn('h-[18px] w-[18px] shrink-0', active ? 'text-[var(--sf-accent)]' : 'text-[var(--sf-ink-3)] group-hover:text-[var(--sf-ink-2)]')} fill="none" viewBox="0 0 24 24" stroke="currentColor" aria-hidden="true"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={1.5} d={item.icon} /></svg>
                    {!isCollapsed && (
                      <>
                        <span className="min-w-0 flex-1">
                          <span className="block truncate">{item.label}</span>
                          {item.description && (
                            <span className="mt-0.5 block truncate font-mono text-caption leading-tight tracking-[0.02em] text-[var(--sf-ink-3)]">
                              {item.description}
                            </span>
                          )}
                        </span>
                        <span className={cn('shrink-0 rounded-[2px] border px-1.5 py-0.5 font-mono text-caption leading-none tracking-wide', active ? 'border-[var(--sf-accent)] text-[var(--sf-accent)]' : 'border-[var(--sf-line)] text-[var(--sf-ink-3)]')}>{item.hint}</span>
                      </>
                    )}
                  </a>
                );
              })}
            </div>
          </div>
        ))}
      </nav>

      <div className="border-t border-[var(--sf-line)] p-2.5 pb-[max(0.625rem,env(safe-area-inset-bottom))]">
        <a
          href="/"
          onClick={onNavigate}
          className={cn('mb-2 flex min-h-11 items-center gap-3 rounded-[3px] border border-[var(--sf-line)] bg-[var(--sf-surface)] px-2.5 text-sm text-[var(--sf-ink-2)] transition-colors hover:border-[var(--sf-line-control)] hover:text-[var(--sf-ink)]', isCollapsed && 'justify-center px-0')}
          title="查看站点"
        >
          <svg className="h-[18px] w-[18px] shrink-0" fill="none" viewBox="0 0 24 24" stroke="currentColor" aria-hidden="true"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={1.5} d="M14 3h7m0 0v7m0-7L10 14m-1 7H5a2 2 0 01-2-2V5a2 2 0 012-2h4" /></svg>
          {!isCollapsed && <span>查看站点</span>}
        </a>
        <div className={cn('mb-2 rounded-[3px] border border-[var(--sf-line)] bg-[var(--sf-canvas)] p-2', isCollapsed && 'flex justify-center p-1.5')}>
          <div className="flex items-center gap-2">
            <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-[2px] bg-[var(--sf-accent)] font-mono text-xs font-bold text-[var(--sf-canvas)]">{initial}</div>
            {!isCollapsed && (
              <div className="min-w-0 flex-1">
                <div className="truncate text-xs font-semibold text-[var(--sf-ink)]">{user?.name || '后台用户'}</div>
                <div className="truncate font-mono text-caption tracking-wide text-[var(--sf-ink-3)]">{user?.email || '已登录'}</div>
              </div>
            )}
          </div>
          {!isCollapsed && role && (
            <div className="mt-2 inline-flex items-center gap-1.5 rounded-[2px] border border-[var(--sf-accent)] px-2 py-0.5 font-mono text-caption uppercase tracking-[0.14em] text-[var(--sf-accent)]">
              <span className="h-1 w-1 rounded-full bg-[var(--sf-accent)]" aria-hidden="true" />
              {roleLabels[role]}
            </div>
          )}
        </div>
        <button
          onClick={handleLogout}
          className={cn('flex min-h-11 w-full items-center gap-3 rounded-[3px] border border-transparent px-2.5 text-sm text-[var(--sf-ink-2)] transition-colors hover:border-[var(--sf-line)] hover:bg-[var(--sf-line-soft)] hover:text-[var(--sf-ink)]', isCollapsed && 'justify-center px-0')}
          title="退出登录"
          aria-label="退出登录"
        >
          <svg className="h-[18px] w-[18px] shrink-0" fill="none" viewBox="0 0 24 24" stroke="currentColor" aria-hidden="true"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={1.5} d="M17 16l4-4m0 0l-4-4m4 4H7m6 4v1a3 3 0 01-3 3H6a3 3 0 01-3-3V7a3 3 0 013-3h4a3 3 0 013 3v1" /></svg>
          {!isCollapsed && <span>退出登录</span>}
        </button>
      </div>
    </>
  );

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        onClick={() => setDrawerOpen(true)}
        className="fixed left-3 top-[calc(0.75rem+env(safe-area-inset-top))] z-50 flex h-11 w-11 items-center justify-center rounded-[3px] border border-[var(--sf-line-control)] bg-[var(--sf-surface)] text-[var(--sf-ink-2)] transition-colors hover:text-[var(--sf-ink)] lg:hidden"
        aria-label="打开后台菜单"
        aria-expanded={drawerOpen}
        aria-controls="admin-mobile-sidebar"
      >
        <svg className="h-5 w-5" fill="none" viewBox="0 0 24 24" stroke="currentColor" aria-hidden="true"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={1.6} d="M4 7h16M4 12h16M4 17h16" /></svg>
      </button>

      <motion.aside
        animate={{ width }}
        transition={{ duration: 0.24, ease: [0.16, 1, 0.3, 1] }}
        className="fixed inset-y-0 left-0 z-40 hidden h-auto flex-col border-r border-[var(--sf-line)] bg-[var(--sf-surface)] lg:flex"
      >
        <div
          className="relative flex h-16 items-center justify-between overflow-hidden border-b border-[var(--sf-line)] px-3"
          style={gridStyle}
        >
          {!collapsed && (
            <a href="/admin" className="relative z-10 min-w-0 text-[var(--sf-ink)]" aria-label="后台首页">
              <div className="flex items-center gap-2.5">
                <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-[2px] bg-[var(--sf-accent)] font-mono text-sm font-bold text-[var(--sf-canvas)]">B</span>
                <div className="min-w-0">
                  <div className="truncate text-label font-bold leading-tight tracking-tight">博客后台</div>
                  <div className="mt-0.5 font-mono text-caption uppercase tracking-[0.18em] text-[var(--sf-ink-3)]">Operate / Publish</div>
                </div>
              </div>
            </a>
          )}
          <button
            onClick={() => setCollapsed(!collapsed)}
            className="relative z-10 flex h-10 w-10 shrink-0 items-center justify-center rounded-[3px] border border-[var(--sf-line)] bg-[var(--sf-surface)] text-[var(--sf-ink-2)] transition-colors hover:border-[var(--sf-line-control)] hover:text-[var(--sf-ink)]"
            aria-label="切换侧边栏"
            title="切换侧边栏"
          >
            <svg className="h-4 w-4" fill="none" viewBox="0 0 24 24" stroke="currentColor" aria-hidden="true"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={1.6} d={collapsed ? 'M9 5l7 7-7 7' : 'M15 19l-7-7 7-7'} /></svg>
          </button>
        </div>
        {renderNav(collapsed)}
      </motion.aside>

      <AnimatePresence>
        {drawerOpen && (
          <>
            <motion.div
              initial={{ opacity: 0 }}
              animate={{ opacity: 1 }}
              exit={{ opacity: 0 }}
              className="fixed inset-0 z-50 bg-black/45 lg:hidden"
              onClick={() => setDrawerOpen(false)}
              aria-hidden="true"
            />
            <motion.aside
              id="admin-mobile-sidebar"
              ref={drawerRef}
              tabIndex={-1}
              role="dialog"
              aria-modal="true"
              aria-label="后台菜单"
              initial={{ x: '-100%' }}
              animate={{ x: 0 }}
              exit={{ x: '-100%' }}
              transition={{ type: 'spring', damping: 28, stiffness: 260 }}
              className="fixed inset-y-0 left-0 z-50 flex h-auto max-h-none w-[min(20rem,88dvw)] max-w-[calc(100dvw-env(safe-area-inset-right))] flex-col border-r border-[var(--sf-line)] bg-[var(--sf-surface)] focus-ring lg:hidden"
              onClick={(event) => event.stopPropagation()}
            >
              <div
                className="relative flex min-h-16 items-center justify-between overflow-hidden border-b border-[var(--sf-line)] px-4 pt-[max(env(safe-area-inset-top),0.5rem)]"
                style={gridStyle}
              >
                <a href="/admin" onClick={() => setDrawerOpen(false)} className="relative z-10 min-w-0 text-[var(--sf-ink)]" aria-label="后台首页">
                  <div className="flex items-center gap-2.5">
                    <span className="flex h-9 w-9 items-center justify-center rounded-[2px] bg-[var(--sf-accent)] font-mono text-sm font-bold text-[var(--sf-canvas)]">B</span>
                    <div className="min-w-0">
                      <div className="truncate text-label font-bold leading-tight tracking-tight">博客后台</div>
                      <div className="mt-0.5 font-mono text-caption uppercase tracking-[0.18em] text-[var(--sf-ink-3)]">Mobile Console</div>
                    </div>
                  </div>
                </a>
                <button
                  type="button"
                  onClick={() => setDrawerOpen(false)}
                  className="relative z-10 flex h-11 w-11 shrink-0 items-center justify-center rounded-[3px] border border-[var(--sf-line)] bg-[var(--sf-surface)] text-[var(--sf-ink-2)] transition-colors hover:border-[var(--sf-line-control)] hover:text-[var(--sf-ink)]"
                  aria-label="关闭后台菜单"
                >
                  <svg className="h-5 w-5" fill="none" viewBox="0 0 24 24" stroke="currentColor" aria-hidden="true"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={1.6} d="M6 18L18 6M6 6l12 12" /></svg>
                </button>
              </div>
              {renderNav(false, () => setDrawerOpen(false))}
            </motion.aside>
          </>
        )}
      </AnimatePresence>
    </>
  );
}
