import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render } from '@testing-library/react';
import ReadingProgress from './ReadingProgress';

function mockScrollMetrics(scrollTop: number, scrollHeight: number, clientHeight: number) {
  Object.defineProperty(document.documentElement, 'scrollTop', {
    configurable: true,
    writable: true,
    value: scrollTop,
  });
  Object.defineProperty(document.documentElement, 'scrollHeight', {
    configurable: true,
    value: scrollHeight,
  });
  Object.defineProperty(document.documentElement, 'clientHeight', {
    configurable: true,
    value: clientHeight,
  });
}

describe('ReadingProgress · GPU scaleX 滚动进度', () => {
  let rafQueue: FrameRequestCallback[] = [];

  beforeEach(() => {
    rafQueue = [];
    vi.spyOn(window, 'requestAnimationFrame').mockImplementation((cb) => {
      rafQueue.push(cb);
      return rafQueue.length;
    });
    vi.spyOn(window, 'cancelAnimationFrame').mockImplementation(() => {});
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it('挂载即同步初始滚动位置，滚动时经 rAF 更新 scaleX 且不触发布局 width 变更', () => {
    mockScrollMetrics(500, 2000, 1000);
    const { container } = render(<ReadingProgress />);

    const bar = container.querySelector('.origin-left') as HTMLDivElement | null;
    expect(bar).not.toBeNull();
    expect(bar!.style.transform).toBe('scaleX(0.5)');
    expect(bar!.style.width).toBe('');

    mockScrollMetrics(1000, 2000, 1000);
    fireEvent.scroll(window);
    expect(rafQueue).toHaveLength(1);
    rafQueue.shift()!(16);
    expect(bar!.style.transform).toBe('scaleX(1)');

    // 边界钳制：超出范围不会超过 1 或低于 0
    mockScrollMetrics(1500, 2000, 1000);
    fireEvent.scroll(window);
    rafQueue.shift()!(32);
    expect(bar!.style.transform).toBe('scaleX(1)');
  });

  it('短页面（不可滚动）保持 scaleX(0)', () => {
    mockScrollMetrics(0, 800, 900);
    const { container } = render(<ReadingProgress />);
    const bar = container.querySelector('.origin-left') as HTMLDivElement | null;
    expect(bar!.style.transform).toBe('scaleX(0)');
  });
});
