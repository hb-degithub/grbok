import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, renderHook, waitFor } from '@testing-library/react';

/**
 * B9 useGuestbook 契约（2026-11-28 计划第 9 项）：
 * - postMessage 返回创建记录的真实 status / AI 审核字段；
 * - 创建本身绝不顺带刷新列表（刷新由容器按 status 决定，且只刷一次）；
 * - 创建失败返回 null，让表单保留输入；
 * - 列表项同样映射审核字段，供墙与表单共享同一形状。
 */

const { getListMock, createMock } = vi.hoisted(() => ({
  getListMock: vi.fn(),
  createMock: vi.fn(),
}));

vi.mock('../../../lib/pocketbase', () => ({
  getPocketBase: () => ({
    collection: () => ({ getList: getListMock, create: createMock }),
  }),
}));

import { useGuestbook } from '../useGuestbook';

function record(overrides: Record<string, unknown> = {}) {
  return {
    id: 'gb-1',
    nickname: 'HB',
    content: '留言正文',
    created: '2026-11-29T00:00:00.000Z',
    status: 'pending',
    ai_moderated: false,
    ai_verdict: '',
    ai_reason: '',
    ...overrides,
  };
}

beforeEach(() => {
  getListMock.mockReset();
  createMock.mockReset();
});

afterEach(cleanup);

describe('useGuestbook · 创建记录与刷新职责', () => {
  it('postMessage 返回服务端真实 status 与审核字段，且不触发列表刷新', async () => {
    createMock.mockResolvedValue(record({
      status: 'pending',
      ai_moderated: false,
      ai_verdict: '',
      ai_reason: '',
    }));

    const { result } = renderHook(() => useGuestbook());
    const created = await result.current.postMessage({ nickname: 'HB', content: '待审核留言' });

    expect(createMock).toHaveBeenCalledWith({ nickname: 'HB', content: '待审核留言', status: 'pending' });
    expect(created).toEqual({
      id: 'gb-1',
      nickname: 'HB',
      content: '留言正文',
      created: '2026-11-29T00:00:00.000Z',
      status: 'pending',
      aiModerated: false,
      aiVerdict: '',
      aiReason: '',
    });
    expect(getListMock).not.toHaveBeenCalled();
  });

  it('postMessage 原样透出 show 与管理员写回的审核结论', async () => {
    createMock.mockResolvedValue(record({
      status: 'show',
      ai_moderated: true,
      ai_verdict: 'approve',
      ai_reason: '正常交流',
    }));

    const { result } = renderHook(() => useGuestbook());
    const created = await result.current.postMessage({ nickname: 'HB', content: '公开留言' });

    expect(created?.status).toBe('show');
    expect(created?.aiModerated).toBe(true);
    expect(created?.aiVerdict).toBe('approve');
    expect(created?.aiReason).toBe('正常交流');
    expect(getListMock).not.toHaveBeenCalled();
  });

  it('创建失败返回 null，不做列表刷新', async () => {
    createMock.mockRejectedValue(new Error('forbidden'));

    const { result } = renderHook(() => useGuestbook());
    const created = await result.current.postMessage({ nickname: 'HB', content: '失败' });

    expect(created).toBeNull();
    expect(getListMock).not.toHaveBeenCalled();
  });

  it('列表项映射出 status / ai_* 字段', async () => {
    getListMock.mockResolvedValue({
      page: 1,
      perPage: 20,
      totalItems: 1,
      totalPages: 1,
      items: [record({ status: 'show', ai_moderated: true, ai_verdict: 'approve', ai_reason: 'ok' })],
    });

    const { result } = renderHook(() => useGuestbook());
    await act(async () => {
      await result.current.fetchMessages(1, 20);
    });

    await waitFor(() => expect(result.current.messages).toHaveLength(1));
    expect(result.current.messages[0]).toMatchObject({
      id: 'gb-1',
      status: 'show',
      aiModerated: true,
      aiVerdict: 'approve',
      aiReason: 'ok',
    });
  });
});
