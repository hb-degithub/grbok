import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';

/**
 * SearchModal R3 前端契约：
 *   - 与服务端 /api/search 一致的最小长度 2：1 字符不请求、给出明确提示；
 *   - 2 字符起才发请求，URL 仍是 `/api/search?q=<encoded>&limit=10`（URL 不变）；
 *   - 关键词变更/关闭弹窗时，旧的慢请求必须失效（请求序号 + AbortController）；
 *   - 上下键在结果内移动选中项、不越界；Escape 关闭后焦点归还触发元素。
 */

vi.mock('../../hooks/useBreakpoint', () => ({
  default: () => ({
    isMobile: false,
    isTablet: false,
    isDesktop: true,
    currentBreakpoint: 'desktop',
    prefersReducedMotion: true,
  }),
}));

import SearchModal from './SearchModal';

interface SearchResult {
  type: 'post' | 'tag';
  id: string;
  title: string;
  url: string;
  excerpt: string;
  score?: number;
}

function responseWith(results: SearchResult[]) {
  return {
    ok: true,
    json: async () => ({ query: 'q', results, total: results.length }),
  } as unknown as Response;
}

function makeResult(id: string, title: string): SearchResult {
  return { type: 'post', id, title, url: `/posts/${id}`, excerpt: `${title} 摘要`, score: 20 };
}

function openSearch() {
  act(() => {
    window.dispatchEvent(new Event('blog-search-open'));
  });
}

function typeQuery(value: string) {
  const input = screen.getByRole('combobox');
  fireEvent.change(input, { target: { value } });
  return input;
}

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe('SearchModal · R3 最小长度与请求竞态', () => {
  let fetchMock: ReturnType<typeof vi.fn>;
  let originalScrollIntoView: typeof Element.prototype.scrollIntoView;

  beforeEach(() => {
    fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    originalScrollIntoView = Element.prototype.scrollIntoView;
    Element.prototype.scrollIntoView = vi.fn();
  });

  afterEach(() => {
    cleanup();
    Element.prototype.scrollIntoView = originalScrollIntoView;
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('不足 2 个字符不发起请求，并显示明确提示', async () => {
    render(<SearchModal />);
    openSearch();
    await screen.findByRole('combobox');

    typeQuery('缓');
    await act(async () => {
      await wait(400);
    });

    expect(fetchMock).not.toHaveBeenCalled();
    expect(screen.getAllByText('至少输入 2 个字符').length).toBeGreaterThan(0);
  });

  it('2 个字符起才请求，URL 与响应字段契约不变', async () => {
    fetchMock.mockResolvedValueOnce(responseWith([makeResult('p1', '缓存')]));
    render(<SearchModal />);
    openSearch();
    await screen.findByRole('combobox');

    typeQuery('缓存');
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));

    expect(String(fetchMock.mock.calls[0][0])).toBe('/api/search?q=%E7%BC%93%E5%AD%98&limit=10');
    expect(await screen.findByText('缓存')).toBeTruthy();
  });

  it('旧慢请求返回后不得覆盖新关键词的结果（请求序号 + abort）', async () => {
    let resolveFirst: (value: Response) => void = () => {};
    const firstRequest = new Promise<Response>((resolve) => {
      resolveFirst = resolve;
    });
    fetchMock
      .mockReturnValueOnce(firstRequest)
      .mockResolvedValueOnce(responseWith([makeResult('p2', '新结果')]));

    render(<SearchModal />);
    openSearch();
    await screen.findByRole('combobox');

    typeQuery('缓存');
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));

    typeQuery('缓存技术');
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
    expect(await screen.findByText('新结果')).toBeTruthy();

    // 旧请求此时才返回：必须被序号/abort 丢弃。
    await act(async () => {
      resolveFirst(responseWith([makeResult('p1', '旧结果')]));
      await firstRequest;
    });

    expect(screen.queryByText('旧结果')).toBeNull();
    expect(screen.getByText('新结果')).toBeTruthy();
  });

  it('关闭弹窗会 abort 在途请求，避免关闭后回写 state', async () => {
    let capturedSignal: AbortSignal | undefined;
    fetchMock.mockImplementation((_url: string, init?: RequestInit) => {
      capturedSignal = init?.signal ?? undefined;
      return new Promise(() => {});
    });

    render(<SearchModal />);
    openSearch();
    await screen.findByRole('combobox');

    typeQuery('缓存');
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    expect(capturedSignal?.aborted).toBe(false);

    act(() => {
      fireEvent.keyDown(window, { key: 'Escape' });
    });
    await waitFor(() => expect(capturedSignal?.aborted).toBe(true));
  });

  it('Escape 关闭后焦点归还触发元素', async () => {
    const trigger = document.createElement('button');
    trigger.type = 'button';
    trigger.textContent = '打开搜索';
    document.body.appendChild(trigger);
    trigger.focus();

    render(<SearchModal />);
    openSearch();
    await screen.findByRole('combobox');

    act(() => {
      fireEvent.keyDown(window, { key: 'Escape' });
    });

    await waitFor(() => expect(document.activeElement).toBe(trigger));
    trigger.remove();
  });

  it('上下键在结果内移动选中项且不越界', async () => {
    fetchMock.mockResolvedValueOnce(
      responseWith([makeResult('p1', '结果一'), makeResult('p2', '结果二')])
    );
    render(<SearchModal />);
    openSearch();
    await screen.findByRole('combobox');

    typeQuery('缓存');
    await screen.findAllByRole('option');

    const input = screen.getByRole('combobox');
    expect(input.getAttribute('aria-activedescendant')).toBe('search-option-0');

    fireEvent.keyDown(input, { key: 'ArrowDown' });
    expect(input.getAttribute('aria-activedescendant')).toBe('search-option-1');

    fireEvent.keyDown(input, { key: 'ArrowDown' });
    expect(input.getAttribute('aria-activedescendant')).toBe('search-option-1');

    fireEvent.keyDown(input, { key: 'ArrowUp' });
    expect(input.getAttribute('aria-activedescendant')).toBe('search-option-0');
  });
});
