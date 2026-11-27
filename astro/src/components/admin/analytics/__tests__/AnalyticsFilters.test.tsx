import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';

import type {
  AnalyticsQueryState,
  AnalyticsScope,
} from '../../../../lib/analytics/types';

/**
 * 后台筛选器（计划 Task 9 / 设计 §3.2、§4.3）。
 *
 * 组件只做「筛选状态 → 完整、已净化的 AnalyticsQueryState」：
 * - 每次变更都发出**完整查询**（不是零散筛选项），调用方用 hook 的 setter 写 URL，
 *   因此地址栏是唯一事实来源；
 * - 桌面 inline 即时应用；手机抽屉先攒草稿，应用/取消都不改错 state；
 * - postId 与 path 互斥、country 与 region 必须自洽、公开范围不接受管理筛选；
 * - 选项只来自当前 overview Top N + 链接里已选中的值，不新增 options 接口。
 *
 * URL 写入/刷新/后退由 InsightsDashboard.test.tsx 用真实 useAnalytics 覆盖；
 * 这里锁定组件契约（发出什么、草稿怎么收口、焦点与角色门槛）。
 */

const { breakpoint } = vi.hoisted(() => ({
  breakpoint: { isMobile: false, isTablet: false, isDesktop: true },
}));

vi.mock('../../../../hooks/useBreakpoint', () => ({
  default: () => ({
    ...breakpoint,
    currentBreakpoint: breakpoint.isMobile ? 'mobile' : breakpoint.isDesktop ? 'desktop' : 'tablet',
    prefersReducedMotion: true,
  }),
}));

import AnalyticsFilters, {
  buildInsightsFilterOptions,
  canonicalInsightsUrl,
  sanitizeAnalyticsQueryState,
  type AnalyticsFilterOptions,
} from '../AnalyticsFilters';

const POSTS: AnalyticsFilterOptions['posts'] = [
  { value: 'post1', label: '文章一' },
  { value: 'post2', label: '文章二' },
];
const OPTIONS: AnalyticsFilterOptions = {
  posts: POSTS,
  referrers: [{ value: 'https://example.com', label: 'https://example.com' }],
  countries: [{ value: 'CN', label: 'CN' }],
  devices: [
    { value: 'desktop', label: '桌面' },
    { value: 'mobile', label: '手机' },
  ],
};

function q(overrides: Partial<AnalyticsQueryState> = {}): AnalyticsQueryState {
  return {
    range: '30d',
    filters: {},
    dimension: 'post',
    page: 1,
    limit: 20,
    compare: true,
    ...overrides,
  };
}

interface HarnessProps {
  initial: AnalyticsQueryState;
  scope?: AnalyticsScope;
  options?: AnalyticsFilterOptions;
  onEmit: (next: AnalyticsQueryState) => void;
}

/** 受控外壳：组件发出完整查询，外壳保存它（等价于调用方写 URL 后的回读）。 */
function Harness({ initial, scope = 'admin', options = OPTIONS, onEmit }: HarnessProps) {
  const [query, setQuery] = React.useState<AnalyticsQueryState>(initial);
  return (
    <AnalyticsFilters
      query={query}
      options={options}
      scope={scope}
      onApply={(next) => {
        onEmit(next);
        setQuery(next);
      }}
      onReset={() => {
        const next: AnalyticsQueryState = { ...query, filters: {} };
        onEmit(next);
        setQuery(next);
      }}
    />
  );
}

function lastEmit(onEmit: ReturnType<typeof vi.fn>): AnalyticsQueryState {
  const call = onEmit.mock.calls.at(-1);
  expect(call, '组件必须发出完整查询').toBeTruthy();
  return call![0] as AnalyticsQueryState;
}

beforeEach(() => {
  breakpoint.isMobile = false;
  breakpoint.isDesktop = true;
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe('AnalyticsFilters · 旧入口 canonical 目标', () => {
  it('把 /admin/stats 的 query 原样带到 /admin/insights（不丢 range / 筛选 / compare）', () => {
    expect(canonicalInsightsUrl('?range=7d&country=CN&compare=1')).toBe(
      '/admin/insights?range=7d&country=CN&compare=1',
    );
    // 无 query 时不制造空问号
    expect(canonicalInsightsUrl('')).toBe('/admin/insights');
    // 只有 hash 也不制造 query
    expect(canonicalInsightsUrl('#section')).toBe('/admin/insights');
    // 缺问号的朴素 query 也补齐
    expect(canonicalInsightsUrl('range=7d&compare=0')).toBe('/admin/insights?range=7d&compare=0');
    // hash 不带进新地址（old link 的锚点在新页面不存在）
    expect(canonicalInsightsUrl('?range=7d#old')).toBe('/admin/insights?range=7d');
  });
});

describe('AnalyticsFilters · 查询净化（失败关闭）', () => {
  it('丢弃后端会拒绝的值，而不是发一个必然 400 的请求', () => {
    const next = sanitizeAnalyticsQueryState(
      q({
        filters: {
          postId: 'post1',
          country: 'CHN', // 三字母 → 非法
          device: 'toaster', // 不在契约枚举
          referrerOrigin: 'javascript:alert(1)', // 非 http(s) origin
          path: 'about', // 不以 / 开头
        },
      }),
      'admin',
    );
    expect(next.filters).toEqual({ postId: 'post1' });
    expect(next.range).toBe('30d');
    expect(next.compare).toBe(true);
  });

  it('postId 与 path 互斥：保留对象筛选，丢弃 page 路径', () => {
    const next = sanitizeAnalyticsQueryState(
      q({ filters: { postId: 'post1', path: '/about' }, dimension: 'path' }),
      'admin',
    );
    expect(next.filters).toEqual({ postId: 'post1' });
    // 维度必须跟随保留下来的对象筛选，否则服务端 400
    expect(next.dimension).toBe('post');
  });

  it('只有 path 时维度跟随 path', () => {
    const next = sanitizeAnalyticsQueryState(
      q({ filters: { path: '/about' }, dimension: 'post' }),
      'admin',
    );
    expect(next.filters).toEqual({ path: '/about' });
    expect(next.dimension).toBe('path');
  });

  it('country 与 region 不一致时丢弃 region，保留合法的 country', () => {
    const next = sanitizeAnalyticsQueryState(
      q({ filters: { country: 'CN', region: 'US|california' } }),
      'admin',
    );
    expect(next.filters).toEqual({ country: 'CN' });
  });

  it('公开范围不保留管理筛选（作者不能借 URL 触达地区/设备维度）', () => {
    const next = sanitizeAnalyticsQueryState(
      q({
        filters: {
          postId: 'post1',
          path: '/about',
          country: 'CN',
          region: 'CN|beijing',
          device: 'mobile',
        },
      }),
      'public',
    );
    expect(next.filters).toEqual({ postId: 'post1' });
    expect(next.dimension).toBeUndefined();
  });

  it('非法 range / 非布尔 compare 失败关闭到默认值', () => {
    const next = sanitizeAnalyticsQueryState(
      { ...q(), range: '999d' as never, compare: 'yes' as never },
      'admin',
    );
    expect(next.range).toBe('30d');
    expect(next.compare).toBe(true);
  });
});

describe('AnalyticsFilters · 选项只来自 Top N + 当前 URL', () => {
  it('从 overview 的 Top N 派生选项，作者无设备数据时不虚构设备', () => {
    const adminOptions = buildInsightsFilterOptions({
      topPosts: [
        { key: 'post1', title: '文章一', slug: 'post-one', views: 10, visitorDays: 4 },
      ],
      topReferrers: [{ key: 'https://example.com', views: 3 }],
      countries: [{ key: 'CN', level: 'high' }],
      topDevices: [{ key: 'desktop', views: 9, visitorDays: 3 }],
    } as never);
    expect(adminOptions.posts).toEqual([{ value: 'post1', label: '文章一' }]);
    expect(adminOptions.referrers).toEqual([
      { value: 'https://example.com', label: 'https://example.com' },
    ]);
    expect(adminOptions.countries).toEqual([{ value: 'CN', label: 'CN' }]);
    expect(adminOptions.devices).toEqual([{ value: 'desktop', label: '桌面' }]);

    // 公开 overview 的 topDevices 是 null（无权限），不是空数组「没有数据」
    const authorOptions = buildInsightsFilterOptions({
      topPosts: [],
      topReferrers: [],
      countries: [],
      topDevices: null,
    } as never);
    expect(authorOptions.devices).toEqual([]);
  });

  it('链接里已选中的值即使不在 Top N 也出现在选项里（不清空用户选择）', async () => {
    const onEmit = vi.fn();
    render(
      <Harness initial={q({ filters: { postId: 'legacy-post' } })} onEmit={onEmit} />,
    );
    await waitFor(() => {
      const select = screen.getByLabelText('文章') as HTMLSelectElement;
      expect(select.value).toBe('legacy-post');
      expect(
        Array.from(select.options).map((option) => option.value),
      ).toContain('legacy-post');
    });
  });
});

describe('AnalyticsFilters · 桌面 inline 原子应用', () => {
  it('选择文章会发出完整查询，并清掉互斥的 path', async () => {
    const onEmit = vi.fn();
    render(
      <Harness
        initial={q({ range: '7d', filters: { path: '/about' }, dimension: 'path', compare: false })}
        onEmit={onEmit}
      />,
    );

    fireEvent.change(screen.getByLabelText('文章'), { target: { value: 'post2' } });

    const next = lastEmit(onEmit);
    expect(next.filters).toEqual({ postId: 'post2' });
    expect(next.dimension).toBe('post');
    // 时间范围与环比是同一份查询的一部分，不被筛选变更重置
    expect(next.range).toBe('7d');
    expect(next.compare).toBe(false);
    expect(next.page).toBe(1);
    expect(next.limit).toBe(20);
  });

  it('输入页面路径（回车）会清掉互斥的 postId', async () => {
    const onEmit = vi.fn();
    render(<Harness initial={q({ filters: { postId: 'post1' } })} onEmit={onEmit} />);

    const input = screen.getByLabelText('页面路径');
    fireEvent.change(input, { target: { value: '/about' } });
    fireEvent.keyDown(input, { key: 'Enter' });

    const next = lastEmit(onEmit);
    expect(next.filters).toEqual({ path: '/about' });
    expect(next.dimension).toBe('path');
  });

  it('非法路径不写进筛选（保持原条件并提示）', async () => {
    const onEmit = vi.fn();
    render(<Harness initial={q({ filters: { postId: 'post1' } })} onEmit={onEmit} />);

    const input = screen.getByLabelText('页面路径');
    fireEvent.change(input, { target: { value: 'javascript:alert(1)' } });
    fireEvent.keyDown(input, { key: 'Enter' });

    expect(onEmit).not.toHaveBeenCalled();
    expect(screen.getByText(/页面路径无效/)).toBeTruthy();
  });

  it('清理 country / region 不自洽的组合：切换设备后丢弃 region', async () => {
    const onEmit = vi.fn();
    render(
      <Harness
        initial={q({ filters: { country: 'CN', region: 'US|california' } })}
        onEmit={onEmit}
      />,
    );

    fireEvent.change(screen.getByLabelText('设备'), { target: { value: 'mobile' } });

    const next = lastEmit(onEmit);
    expect(next.filters).toEqual({ country: 'CN', device: 'mobile' });
  });

  it('时间范围与环比开关都发出完整查询', async () => {
    const onEmit = vi.fn();
    render(<Harness initial={q()} onEmit={onEmit} />);

    fireEvent.click(screen.getByRole('button', { name: '近 7 天' }));
    expect(lastEmit(onEmit).range).toBe('7d');

    fireEvent.click(screen.getByRole('switch', { name: /环比/ }));
    expect(lastEmit(onEmit).compare).toBe(false);
  });
});

describe('AnalyticsFilters · 已选 chips / reset', () => {
  it('展示已选筛选 chips，可单项移除，也可全部清除', async () => {
    const onEmit = vi.fn();
    render(
      <Harness
        initial={q({ filters: { postId: 'post1', referrerOrigin: 'https://example.com' } })}
        onEmit={onEmit}
      />,
    );

    const chips = screen.getByTestId('active-filters');
    expect(chips.textContent).toContain('文章');
    expect(chips.textContent).toContain('来源');

    fireEvent.click(screen.getByRole('button', { name: '移除筛选：文章' }));
    expect(lastEmit(onEmit).filters).toEqual({ referrerOrigin: 'https://example.com' });

    fireEvent.click(screen.getByRole('button', { name: '清除全部筛选' }));
    expect(lastEmit(onEmit).filters).toEqual({});
    // reset 不清时间范围
    expect(lastEmit(onEmit).range).toBe('30d');
  });

  it('没有筛选时 reset 不可用、chips 区为空', () => {
    render(<Harness initial={q()} onEmit={vi.fn()} />);
    expect(screen.queryByTestId('active-filters')).toBeNull();
    expect((screen.getByRole('button', { name: '清除全部筛选' }) as HTMLButtonElement).disabled).toBe(true);
  });
});

describe('AnalyticsFilters · 角色门槛', () => {
  it('管理员可见国家/地区、地区、设备交叉筛选', () => {
    render(<Harness initial={q()} scope="admin" onEmit={vi.fn()} />);
    expect(screen.getByLabelText('国家/地区')).toBeTruthy();
    expect(screen.getByLabelText('地区')).toBeTruthy();
    expect(screen.getByLabelText('设备')).toBeTruthy();
  });

  it('作者（public scope）看不到管理筛选', () => {
    render(<Harness initial={q()} scope="public" onEmit={vi.fn()} />);
    expect(screen.queryByLabelText('国家/地区')).toBeNull();
    expect(screen.queryByLabelText('地区')).toBeNull();
    expect(screen.queryByLabelText('设备')).toBeNull();
  });

  it('作者（public scope）不渲染无效的环比开关，只有管理员显示控制', () => {
    const { rerender } = render(
      <Harness initial={q({ compare: false })} scope="public" onEmit={vi.fn()} />,
    );
    // public canonical 允许 compare=0，但作者没有开关可操作（setCompare 会被 hook 拒绝）
    expect(screen.queryByRole('switch')).toBeNull();
    expect(screen.queryByText(/环比上一周期/)).toBeNull();

    rerender(<Harness initial={q()} scope="admin" onEmit={vi.fn()} />);
    expect(screen.getByRole('switch', { name: /环比上一周期/ })).toBeTruthy();
  });
});

describe('AnalyticsFilters · 手机抽屉', () => {
  beforeEach(() => {
    breakpoint.isMobile = true;
    breakpoint.isDesktop = false;
  });

  it('桌面 inline 的控件在手机上收进抽屉，仅保留筛选入口', () => {
    render(<Harness initial={q()} onEmit={vi.fn()} />);
    expect(screen.getByTestId('filters-trigger')).toBeTruthy();
    expect(screen.queryByLabelText('文章')).toBeNull();
    expect(screen.queryByTestId('filters-inline')).toBeNull();
  });

  it('应用：把抽屉里攒下的多个筛选作为一份完整查询发出', async () => {
    const onEmit = vi.fn();
    render(
      <Harness initial={q({ range: '7d', compare: false })} onEmit={onEmit} />,
    );

    fireEvent.click(screen.getByTestId('filters-trigger'));
    const drawer = await screen.findByTestId('filters-drawer');
    expect(drawer.getAttribute('role')).toBe('dialog');
    expect(drawer.getAttribute('aria-modal')).toBe('true');

    fireEvent.change(screen.getByLabelText('文章'), { target: { value: 'post1' } });
    fireEvent.change(screen.getByLabelText('设备'), { target: { value: 'mobile' } });
    // 草稿阶段不发出任何变更
    expect(onEmit).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: '应用' }));

    expect(onEmit).toHaveBeenCalledTimes(1);
    const next = lastEmit(onEmit);
    expect(next.filters).toEqual({ postId: 'post1', device: 'mobile' });
    expect(next.range).toBe('7d');
    expect(next.compare).toBe(false);
    expect(screen.queryByTestId('filters-drawer')).toBeNull();
  });

  it('应用：读取尚未回车的路径文本，不丢失最后一次输入', async () => {
    const onEmit = vi.fn();
    render(<Harness initial={q()} onEmit={onEmit} />);

    fireEvent.click(screen.getByTestId('filters-trigger'));
    await screen.findByTestId('filters-drawer');

    // 只输入、不回车的文本仍停留在输入框里；草稿阶段不发变更。
    fireEvent.change(screen.getByLabelText('页面路径'), { target: { value: '/about' } });
    expect(onEmit).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: '应用' }));

    expect(onEmit).toHaveBeenCalledTimes(1);
    const next = lastEmit(onEmit);
    expect(next.filters).toEqual({ path: '/about' });
    expect(next.dimension).toBe('path');
    expect(screen.queryByTestId('filters-drawer')).toBeNull();
  });

  it('应用：国家/地区 / 地区文本同样被读取（country 与 region 自洽）', async () => {
    const onEmit = vi.fn();
    render(<Harness initial={q()} onEmit={onEmit} />);

    fireEvent.click(screen.getByTestId('filters-trigger'));
    await screen.findByTestId('filters-drawer');

    fireEvent.change(screen.getByLabelText('国家/地区'), { target: { value: 'cn' } });
    fireEvent.change(screen.getByLabelText('地区'), { target: { value: 'CN|beijing' } });
    fireEvent.click(screen.getByRole('button', { name: '应用' }));

    expect(onEmit).toHaveBeenCalledTimes(1);
    expect(lastEmit(onEmit).filters).toEqual({ country: 'CN', region: 'CN|beijing' });
  });

  it('回车与应用一致：先回车提交一个文本，再点应用不丢另一个', async () => {
    const onEmit = vi.fn();
    render(<Harness initial={q()} onEmit={onEmit} />);

    fireEvent.click(screen.getByTestId('filters-trigger'));
    await screen.findByTestId('filters-drawer');

    const pathInput = screen.getByLabelText('页面路径');
    fireEvent.change(pathInput, { target: { value: '/about' } });
    fireEvent.keyDown(pathInput, { key: 'Enter' });
    expect(onEmit).not.toHaveBeenCalled();

    fireEvent.change(screen.getByLabelText('地区'), { target: { value: 'CN|beijing' } });
    fireEvent.click(screen.getByRole('button', { name: '应用' }));

    expect(onEmit).toHaveBeenCalledTimes(1);
    expect(lastEmit(onEmit).filters).toEqual({ path: '/about', region: 'CN|beijing' });
  });

  it('非法文本点应用不发出变更：提示错误并保持抽屉打开', async () => {
    const onEmit = vi.fn();
    render(<Harness initial={q()} onEmit={onEmit} />);

    fireEvent.click(screen.getByTestId('filters-trigger'));
    await screen.findByTestId('filters-drawer');

    fireEvent.change(screen.getByLabelText('页面路径'), {
      target: { value: 'javascript:alert(1)' },
    });
    fireEvent.click(screen.getByRole('button', { name: '应用' }));

    expect(onEmit).not.toHaveBeenCalled();
    expect(screen.getByTestId('filters-drawer')).toBeTruthy();
    expect(screen.getByText(/页面路径无效/)).toBeTruthy();
  });

  it('输入文本后再次操作其它控件，文本不会丢失', async () => {
    const onEmit = vi.fn();
    render(<Harness initial={q()} onEmit={onEmit} />);

    fireEvent.click(screen.getByTestId('filters-trigger'));
    await screen.findByTestId('filters-drawer');

    fireEvent.change(screen.getByLabelText('页面路径'), { target: { value: '/about' } });
    fireEvent.change(screen.getByLabelText('设备'), { target: { value: 'mobile' } });
    fireEvent.click(screen.getByRole('button', { name: '应用' }));

    expect(onEmit).toHaveBeenCalledTimes(1);
    expect(lastEmit(onEmit).filters).toEqual({ path: '/about', device: 'mobile' });
  });

  it('取消：丢弃草稿，不改变任何 state，焦点回到入口', async () => {
    const onEmit = vi.fn();
    render(<Harness initial={q({ filters: { postId: 'post1' } })} onEmit={onEmit} />);

    const trigger = screen.getByTestId('filters-trigger');
    fireEvent.click(trigger);
    await screen.findByTestId('filters-drawer');

    fireEvent.change(screen.getByLabelText('文章'), { target: { value: 'post2' } });
    fireEvent.click(screen.getByRole('button', { name: '取消' }));

    expect(onEmit).not.toHaveBeenCalled();
    expect(screen.queryByTestId('filters-drawer')).toBeNull();
    await waitFor(() => expect(document.activeElement).toBe(trigger));
  });

  it('Esc 关闭抽屉并归还焦点', async () => {
    const onEmit = vi.fn();
    render(<Harness initial={q()} onEmit={onEmit} />);

    const trigger = screen.getByTestId('filters-trigger');
    fireEvent.click(trigger);
    const drawer = await screen.findByTestId('filters-drawer');

    fireEvent.keyDown(drawer, { key: 'Escape' });

    expect(onEmit).not.toHaveBeenCalled();
    expect(screen.queryByTestId('filters-drawer')).toBeNull();
    await waitFor(() => expect(document.activeElement).toBe(trigger));
  });

  it('焦点陷阱：Tab 到末尾回到第一个可聚焦元素，Shift+Tab 反向', async () => {
    render(<Harness initial={q()} onEmit={vi.fn()} />);

    fireEvent.click(screen.getByTestId('filters-trigger'));
    const drawer = await screen.findByTestId('filters-drawer');
    const focusables = Array.from(
      drawer.querySelectorAll<HTMLElement>(
        'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])',
      ),
    );
    expect(focusables.length).toBeGreaterThan(2);

    const first = focusables[0]!;
    const last = focusables[focusables.length - 1]!;

    last.focus();
    fireEvent.keyDown(drawer, { key: 'Tab' });
    expect(document.activeElement).toBe(first);

    first.focus();
    fireEvent.keyDown(drawer, { key: 'Tab', shiftKey: true });
    expect(document.activeElement).toBe(last);
  });
});
