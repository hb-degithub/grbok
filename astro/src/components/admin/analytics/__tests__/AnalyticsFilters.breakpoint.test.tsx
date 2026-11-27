import React from 'react';
import { afterEach, describe, expect, it } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';

import type { AnalyticsQueryState } from '../../../../lib/analytics/types';

import AnalyticsFilters from '../AnalyticsFilters';

/**
 * 跨断点行为（计划 Task 9 审查修复）。
 *
 * 这里**不 mock `useBreakpoint`**：直接替换 `window.matchMedia`，在测试里翻转
 * `matches` 并派发 `change` 监听，模拟浏览器 resize 穿过 639px 断点。锁定的行为是：
 * 1. 手机抽屉打开时切到桌面：抽屉自动关闭，body 滚动锁释放，桌面 inline 控件出现；
 * 2. 桌面切到手机：筛选入口出现，打开抽屉正常（不是单向的 resize 兼容）。
 */

type ChangeListener = (event: MediaQueryListEvent) => void;

interface FakeMediaQueryList {
  media: string;
  matches: boolean;
  onchange: null;
  listeners: Set<ChangeListener>;
  addEventListener: (type: string, listener: ChangeListener) => void;
  removeEventListener: (type: string, listener: ChangeListener) => void;
  addListener: (listener: ChangeListener) => void;
  removeListener: (listener: ChangeListener) => void;
  dispatchEvent: () => boolean;
}

const QUERY_MOBILE = '(max-width: 639px)';
const QUERY_TABLET = '(min-width: 640px) and (max-width: 1023px)';
const QUERY_DESKTOP = '(min-width: 1024px)';
const QUERY_MOTION = '(prefers-reduced-motion: reduce)';

const registry = new Map<string, FakeMediaQueryList>();
let originalMatchMedia: typeof window.matchMedia;
let hadMatchMedia = false;

function matchesFor(query: string, mobile: boolean): boolean {
  if (query === QUERY_MOBILE) return mobile;
  if (query === QUERY_TABLET) return false;
  if (query === QUERY_DESKTOP) return !mobile;
  if (query === QUERY_MOTION) return true;
  return false;
}

/** 安装可控的 matchMedia：同一 query 永远返回同一个对象，监听在此收集。 */
function installMatchMedia(mobile: boolean): void {
  registry.clear();
  hadMatchMedia = 'matchMedia' in window;
  originalMatchMedia = window.matchMedia;
  const matchMedia = ((query: string) => {
    const existing = registry.get(query);
    if (existing) return existing;
    const listeners = new Set<ChangeListener>();
    const entry: FakeMediaQueryList = {
      media: query,
      matches: matchesFor(query, mobile),
      onchange: null,
      listeners,
      addEventListener: (type, listener) => {
        if (type === 'change') listeners.add(listener);
      },
      removeEventListener: (type, listener) => {
        if (type === 'change') listeners.delete(listener);
      },
      addListener: (listener) => listeners.add(listener),
      removeListener: (listener) => listeners.delete(listener),
      dispatchEvent: () => true,
    };
    registry.set(query, entry);
    return entry as unknown as MediaQueryList;
  }) as typeof window.matchMedia;
  Object.defineProperty(window, 'matchMedia', {
    configurable: true,
    writable: true,
    value: matchMedia,
  });
}

/** 模拟 resize：翻转所有 query 的结果并同步派发 change。 */
function resizeTo(mobile: boolean): void {
  for (const [query, entry] of registry) {
    entry.matches = matchesFor(query, mobile);
  }
  act(() => {
    for (const entry of registry.values()) {
      const event = { matches: entry.matches, media: entry.media } as MediaQueryListEvent;
      entry.listeners.forEach((listener) => listener(event));
    }
  });
}

function Harness() {
  const [query, setQuery] = React.useState<AnalyticsQueryState>({
    range: '30d',
    filters: {},
    dimension: 'post',
    page: 1,
    limit: 20,
    compare: true,
  });
  return (
    <AnalyticsFilters
      query={query}
      options={{ posts: [], referrers: [], countries: [], devices: [] }}
      scope="admin"
      onApply={setQuery}
      onReset={() => setQuery((previous) => ({ ...previous, filters: {} }))}
    />
  );
}

afterEach(() => {
  cleanup();
  if (hadMatchMedia) {
    Object.defineProperty(window, 'matchMedia', {
      configurable: true,
      writable: true,
      value: originalMatchMedia,
    });
  } else {
    delete (window as unknown as { matchMedia?: unknown }).matchMedia;
  }
  document.body.style.overflow = '';
});

describe('AnalyticsFilters · 跨断点 resize', () => {
  it('手机抽屉打开时切到桌面：自动关闭抽屉并释放 body 滚动锁', async () => {
    installMatchMedia(true);
    render(<Harness />);

    const trigger = await screen.findByTestId('filters-trigger');
    fireEvent.click(trigger);
    await screen.findByTestId('filters-drawer');
    expect(document.body.style.overflow).toBe('hidden');

    // 浏览器 resize 穿过 639px：matchMedia 的 change 监听触发 useBreakpoint 重渲染
    resizeTo(false);

    await waitFor(() => {
      expect(screen.queryByTestId('filters-drawer')).toBeNull();
    });
    expect(screen.queryByTestId('filters-trigger')).toBeNull();
    expect(screen.getByTestId('filters-inline')).toBeTruthy();
    // 滚动锁必须释放，否则桌面整页无法滚动
    expect(document.body.style.overflow).not.toBe('hidden');
  });

  it('桌面切到手机：出现筛选入口，抽屉可正常打开', async () => {
    installMatchMedia(false);
    render(<Harness />);

    expect(await screen.findByTestId('filters-inline')).toBeTruthy();
    expect(screen.queryByTestId('filters-trigger')).toBeNull();

    resizeTo(true);

    const trigger = await screen.findByTestId('filters-trigger');
    expect(screen.queryByTestId('filters-inline')).toBeNull();
    fireEvent.click(trigger);
    expect(await screen.findByTestId('filters-drawer')).toBeTruthy();
    expect(document.body.style.overflow).toBe('hidden');

    // 再切回桌面后重复使用同一路径，仍然关闭并解锁（不是一次性的）
    resizeTo(false);
    await waitFor(() => {
      expect(screen.queryByTestId('filters-drawer')).toBeNull();
    });
    expect(document.body.style.overflow).not.toBe('hidden');
  });
});
