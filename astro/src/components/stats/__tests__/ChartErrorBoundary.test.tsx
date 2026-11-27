import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import React, { Suspense, lazy } from 'react';
import ChartErrorBoundary from '../ChartErrorBoundary';

/**
 * 错误边界契约：3D 懒加载 chunk 的 import 被拒绝（离线 / 404 / CSP）时，
 * 异常是渲染期抛出的，Suspense 不会捕获；必须由错误边界收敛成 onError，
 * 让调用方降级到 2D，而不是把整块统计页一起拖垮。
 */

// 模块级创建：import 只在首次渲染时才真正执行。
const LazyRejecting = lazy(() =>
  Promise.reject(new Error('Failed to fetch dynamically imported module')),
);

afterEach(() => {
  vi.restoreAllMocks();
});

describe('ChartErrorBoundary', () => {
  it('懒加载 import 被拒绝时回调 onError，且不影响同一页面其他区块', async () => {
    const onError = vi.fn();
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    try {
      render(
        <div>
          <p>页面其他区块</p>
          <ChartErrorBoundary onError={onError}>
            <Suspense fallback={<span>3D 加载中</span>}>
              <LazyRejecting />
            </Suspense>
          </ChartErrorBoundary>
        </div>,
      );

      await waitFor(() => expect(onError).toHaveBeenCalledTimes(1));
      expect(onError.mock.calls[0][0]).toBeInstanceOf(Error);
      // 页面其余部分必须继续存活（排行 / 统计卡不在边界内）。
      expect(screen.getByText('页面其他区块')).toBeTruthy();
    } finally {
      errorSpy.mockRestore();
    }
  });

  it('捕获渲染异常，并在 resetKey 变化后清除错误状态', async () => {
    let shouldThrow = true;
    function Flaky() {
      if (shouldThrow) throw new Error('render failed');
      return <p>已恢复</p>;
    }

    const onError = vi.fn();
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    try {
      const { rerender } = render(
        <ChartErrorBoundary onError={onError} resetKey={0}>
          <Flaky />
        </ChartErrorBoundary>,
      );

      expect(onError).toHaveBeenCalledTimes(1);

      shouldThrow = false;
      rerender(
        <ChartErrorBoundary onError={onError} resetKey={1}>
          <Flaky />
        </ChartErrorBoundary>,
      );

      await waitFor(() => expect(screen.getByText('已恢复')).toBeTruthy());
    } finally {
      errorSpy.mockRestore();
    }
  });
});
