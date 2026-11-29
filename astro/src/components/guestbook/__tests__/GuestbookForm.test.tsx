import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';

/**
 * B9 留言表单契约（2026-11-28 计划第 9 项）：
 * - 表单不再自己持有 useGuestbook，也不再自己刷新列表；
 * - 提交结果由容器（GuestbookBoard）传入，表单只消费创建记录的真实 status；
 * - pending 必须显示「已提交，等待审核」；
 * - show 视为已公开；
 * - 失败保留用户输入，成功后清空。
 */

const { showToastMock } = vi.hoisted(() => ({ showToastMock: vi.fn() }));

vi.mock('../../ui/Toast', () => ({ showToast: showToastMock }));

import GuestbookForm from '../GuestbookForm';
import type { GuestbookMessage } from '../../../hooks/domains/useGuestbook';

function created(status: 'pending' | 'show' = 'pending'): GuestbookMessage {
  return {
    id: 'new-message',
    nickname: 'HB',
    content: '你好，轨道日志',
    created: '2026-11-29T00:00:00.000Z',
    status,
    aiModerated: false,
    aiVerdict: '',
    aiReason: '',
  };
}

function fillForm(nickname = '  HB  ', content = '  你好，轨道日志  ') {
  fireEvent.change(screen.getByLabelText('昵称'), { target: { value: nickname } });
  fireEvent.change(screen.getByPlaceholderText(/说点什么吧/), { target: { value: content } });
}

beforeEach(() => {
  showToastMock.mockReset();
});

afterEach(cleanup);

describe('GuestbookForm · 提交路径', () => {
  it('pending：显示「已提交，等待审核」，成功后清空输入', async () => {
    const onSubmit = vi.fn().mockResolvedValue(created('pending'));

    render(<GuestbookForm onSubmit={onSubmit} />);
    fillForm();
    fireEvent.click(screen.getByRole('button', { name: '发布留言' }));

    await waitFor(() =>
      expect(onSubmit).toHaveBeenCalledWith({ nickname: 'HB', content: '你好，轨道日志' }),
    );
    await waitFor(() =>
      expect(showToastMock).toHaveBeenCalledWith('已提交，等待审核', 'success'),
    );
    expect(showToastMock).not.toHaveBeenCalledWith('留言已提交，审核通过后公开展示', 'success');

    await waitFor(() => {
      expect((screen.getByLabelText('昵称') as HTMLInputElement).value).toBe('');
      expect((screen.getByPlaceholderText(/说点什么吧/) as HTMLTextAreaElement).value).toBe('');
    });
  });

  it('show：使用创建记录的真实状态，视为已公开并清空输入', async () => {
    const onSubmit = vi.fn().mockResolvedValue(created('show'));

    render(<GuestbookForm onSubmit={onSubmit} />);
    fillForm('HB', '直接公开');
    fireEvent.click(screen.getByRole('button', { name: '发布留言' }));

    await waitFor(() => expect(showToastMock).toHaveBeenCalledWith('留言已发布', 'success'));
    await waitFor(() => {
      expect((screen.getByLabelText('昵称') as HTMLInputElement).value).toBe('');
      expect((screen.getByPlaceholderText(/说点什么吧/) as HTMLTextAreaElement).value).toBe('');
    });
  });

  it('提交失败不触发成功反馈，表单内容保留', async () => {
    const onSubmit = vi.fn().mockResolvedValue(null);

    render(<GuestbookForm onSubmit={onSubmit} />);
    fillForm('HB', '再说一次');
    fireEvent.click(screen.getByRole('button', { name: '发布留言' }));

    await waitFor(() => expect(showToastMock).toHaveBeenCalledWith(expect.any(String), 'error'));
    expect(showToastMock).not.toHaveBeenCalledWith(expect.any(String), 'success');
    expect((screen.getByLabelText('昵称') as HTMLInputElement).value).toBe('HB');
    expect((screen.getByPlaceholderText(/说点什么吧/) as HTMLTextAreaElement).value).toBe('再说一次');
  });

  it('提交抛错时同样保留输入', async () => {
    const onSubmit = vi.fn().mockRejectedValue(new Error('network down'));

    render(<GuestbookForm onSubmit={onSubmit} />);
    fillForm('HB', '异常也不丢');
    fireEvent.click(screen.getByRole('button', { name: '发布留言' }));

    await waitFor(() => expect(showToastMock).toHaveBeenCalledWith(expect.any(String), 'error'));
    expect((screen.getByPlaceholderText(/说点什么吧/) as HTMLTextAreaElement).value).toBe('异常也不丢');
  });
});
