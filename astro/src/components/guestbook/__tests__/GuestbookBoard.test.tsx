import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';

/**
 * B9 留言板行为契约（2026-11-28 计划第 9 项）：
 * - 普通留言（服务端 pending）：1 次创建 + 0 次列表刷新，提示「已提交，等待审核」；
 * - 直接公开（服务器/管理员返回 show）：1 次创建 + 恰好 1 次第一页刷新；
 * - 创建失败保留输入，不刷新列表；
 * - 公开成功但刷新失败：只允许重试读取，绝不重复创建；
 * - 既有的分页失败、首屏错误、加载更多失败可见性保持不变。
 */

const { getListMock, createMock, showToastMock } = vi.hoisted(() => ({
  getListMock: vi.fn(),
  createMock: vi.fn(),
  showToastMock: vi.fn(),
}));

vi.mock('../../../lib/pocketbase', () => ({
  getPocketBase: () => ({
    collection: () => ({ getList: getListMock, create: createMock }),
  }),
}));

vi.mock('../../ui/Toast', () => ({ showToast: showToastMock }));

import GuestbookBoard from '../GuestbookBoard';

function message(id: string, content: string, status = 'show') {
  return {
    id,
    nickname: 'HB',
    content,
    created: '2026-01-01T00:00:00.000Z',
    status,
    ai_moderated: false,
    ai_verdict: '',
    ai_reason: '',
  };
}

function created(id: string, status: 'pending' | 'show') {
  return {
    id,
    nickname: 'HB',
    content: '新留言',
    created: '2026-11-29T00:00:00.000Z',
    status,
    ai_moderated: false,
    ai_verdict: '',
    ai_reason: '',
  };
}

function pageResult(page: number, items: ReturnType<typeof message>[], totalPages = 2) {
  return { page, perPage: 20, totalItems: items.length * 2, totalPages, items };
}

function submitMessage(nickname: string, content: string) {
  fireEvent.change(screen.getByLabelText('昵称'), { target: { value: nickname } });
  fireEvent.change(screen.getByPlaceholderText(/说点什么吧/), { target: { value: content } });
  fireEvent.click(screen.getByRole('button', { name: '发布留言' }));
}

function retryButtons() {
  return screen.getAllByRole('button').filter((button) => /重新加载|重试/.test(button.textContent ?? ''));
}

beforeEach(() => {
  getListMock.mockReset();
  createMock.mockReset();
  showToastMock.mockReset();
});

afterEach(cleanup);

describe('GuestbookBoard · 提交后的刷新计数', () => {
  it('普通留言：1 次创建 + 0 次列表刷新，并显示「已提交，等待审核」', async () => {
    getListMock.mockResolvedValueOnce(pageResult(1, [message('m1', '第一条留言')]));
    createMock.mockResolvedValue(created('new-pending', 'pending'));

    render(<GuestbookBoard />);
    expect(await screen.findByText('第一条留言')).toBeTruthy();
    const baseline = getListMock.mock.calls.length;

    submitMessage('HB', '待审核留言');

    await waitFor(() => expect(createMock).toHaveBeenCalledTimes(1));
    await waitFor(() =>
      expect(showToastMock).toHaveBeenCalledWith('已提交，等待审核', 'success'),
    );
    expect(getListMock).toHaveBeenCalledTimes(baseline);
    // pending 记录不得被塞进公开留言墙。
    expect(screen.queryByText('待审核留言')).toBeNull();
  });

  it('直接公开：1 次创建 + 恰好 1 次第一页刷新', async () => {
    getListMock
      .mockResolvedValueOnce(pageResult(1, [message('m1', '旧留言')]))
      .mockResolvedValueOnce(pageResult(1, [message('new', '新留言'), message('m1', '旧留言')], 1));
    createMock.mockResolvedValue(created('new', 'show'));

    render(<GuestbookBoard />);
    expect(await screen.findByText('旧留言')).toBeTruthy();
    const baseline = getListMock.mock.calls.length;

    submitMessage('HB', '新留言');

    expect(await screen.findByText('新留言')).toBeTruthy();
    await waitFor(() => expect(getListMock).toHaveBeenCalledTimes(baseline + 1));
    const refreshCall = getListMock.mock.calls[baseline];
    expect(refreshCall[0]).toBe(1);
    expect(refreshCall[1]).toBe(20);
    // 给可能的重复刷新留出时间窗，仍必须只有一次。
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(getListMock).toHaveBeenCalledTimes(baseline + 1);
  });

  it('创建失败：保留输入且不刷新列表', async () => {
    getListMock.mockResolvedValueOnce(pageResult(1, [message('m1', '旧留言')], 1));
    createMock.mockRejectedValue(new Error('guestbook rate limited'));

    render(<GuestbookBoard />);
    expect(await screen.findByText('旧留言')).toBeTruthy();
    const baseline = getListMock.mock.calls.length;

    submitMessage('HB', '失败也要留下');

    await waitFor(() =>
      expect(showToastMock).toHaveBeenCalledWith(expect.any(String), 'error'),
    );
    expect(createMock).toHaveBeenCalledTimes(1);
    expect(getListMock).toHaveBeenCalledTimes(baseline);
    expect((screen.getByPlaceholderText(/说点什么吧/) as HTMLTextAreaElement).value).toBe('失败也要留下');
  });

  it('公开成功但刷新失败：只显示读取重试，重试不会再次创建', async () => {
    getListMock
      .mockResolvedValueOnce(pageResult(1, [message('m1', '旧留言')], 1))
      .mockRejectedValueOnce(new Error('refresh failed'))
      .mockResolvedValueOnce(pageResult(1, [message('m2', '刷新后的留言')], 1));
    createMock.mockResolvedValue(created('new', 'show'));

    render(<GuestbookBoard />);
    expect(await screen.findByText('旧留言')).toBeTruthy();

    submitMessage('HB', '新留言');

    const alert = await screen.findByRole('alert');
    expect(alert.getAttribute('data-state')).toBe('refresh-error');
    expect(alert.textContent).toContain('刷新失败');
    expect(screen.getByText('旧留言')).toBeTruthy();
    expect(createMock).toHaveBeenCalledTimes(1);
    expect(retryButtons()).toHaveLength(1);

    fireEvent.click(screen.getByRole('button', { name: '重新加载' }));
    expect(await screen.findByText('刷新后的留言')).toBeTruthy();
    expect(createMock).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(screen.queryByRole('alert')).toBeNull());
  });
});

describe('GuestbookBoard · 分页与失败可见', () => {
  it('加载更多失败时就地提示并保留已有留言', async () => {
    getListMock
      .mockResolvedValueOnce(pageResult(1, [message('m1', '第一条留言')]))
      .mockRejectedValueOnce(new Error('page 2 failed'))
      .mockResolvedValueOnce(pageResult(2, [message('m2', '第二条留言')]));

    render(<GuestbookBoard />);
    expect(await screen.findByText('第一条留言')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: '加载更多' }));

    const alert = await screen.findByRole('alert');
    expect(alert.getAttribute('data-state')).toBe('load-more-error');
    expect(alert.textContent).toContain('加载更多失败');
    expect(screen.getByText('第一条留言')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: '重试加载更多' }));
    expect(await screen.findByText('第二条留言')).toBeTruthy();
    await waitFor(() => expect(screen.queryByText(/加载更多失败/)).toBeNull());
  });

  it('首屏失败显示错误态，重试成功后渲染留言', async () => {
    getListMock.mockRejectedValueOnce(new Error('boom'));

    render(<GuestbookBoard />);
    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toContain('留言加载失败');
    expect(screen.queryByText('还没有留言，来抢沙发～')).toBeNull();

    getListMock.mockResolvedValueOnce(pageResult(1, [message('m1', '重试后的留言')], 1));
    fireEvent.click(screen.getByRole('button', { name: '重新加载' }));

    expect(await screen.findByText('重试后的留言')).toBeTruthy();
  });

  it('成功刷新会清掉上一次的「加载更多失败」提示', async () => {
    getListMock
      .mockResolvedValueOnce(pageResult(1, [message('m1', '旧留言')], 2))
      .mockRejectedValueOnce(new Error('page 2 failed'))
      .mockResolvedValueOnce(pageResult(1, [message('m9', '新留言'), message('m1', '旧留言')], 1));
    createMock.mockResolvedValue(created('m9', 'show'));

    render(<GuestbookBoard />);
    expect(await screen.findByText('旧留言')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: '加载更多' }));
    const alert = await screen.findByRole('alert');
    expect(alert.getAttribute('data-state')).toBe('load-more-error');

    submitMessage('HB', '新留言');

    expect(await screen.findByText('新留言')).toBeTruthy();
    await waitFor(() => expect(screen.queryByRole('alert')).toBeNull());
  });

  it('加载更多失败时只显示一个重试按钮', async () => {
    getListMock
      .mockResolvedValueOnce(pageResult(1, [message('m1', '第一条留言')], 2))
      .mockRejectedValueOnce(new Error('page 2 failed'));

    render(<GuestbookBoard />);
    expect(await screen.findByText('第一条留言')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: '加载更多' }));
    await screen.findByRole('alert');

    expect(screen.queryByRole('button', { name: '加载更多' })).toBeNull();
    const retries = retryButtons();
    expect(retries).toHaveLength(1);
    expect(retries[0].textContent).toContain('重试加载更多');
  });

  it('首屏加载时只显示骨架，不显示「暂无留言」', async () => {
    let resolveFirst: (value: unknown) => void = () => {};
    getListMock.mockReturnValueOnce(
      new Promise((resolve) => {
        resolveFirst = resolve;
      }),
    );

    render(<GuestbookBoard />);
    expect(screen.queryByText('还没有留言，来抢沙发～')).toBeNull();
    expect(screen.getByRole('status').textContent).toContain('留言加载中');

    resolveFirst(pageResult(1, [], 1));
    expect(await screen.findByText('还没有留言，来抢沙发～')).toBeTruthy();
  });
});
