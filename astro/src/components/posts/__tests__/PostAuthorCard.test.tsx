/**
 * B16 · 作者名片组件契约（RED 先写）。
 *
 * 计划 §16（117–121 行）要求：作者名片不得再阻塞文章首屏。
 *   - 合并查询命中时（SSR 已带 name/avatar）直接出名字，不发起任何请求；
 *   - 合并数据缺失时才在**水合后**补一次公开作者请求；
 *   - 不论加载中 / 失败 / 头像为空，名片尺寸固定（h-6 头像盒 + 固定宽度名字槽），
 *     这样名字出现时不会推动日期、阅读时长、浏览数，CLS 保持 0。
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import { renderToString } from 'react-dom/server';
import React from 'react';

vi.mock('../../../lib/public-author-card', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../lib/public-author-card')>();
  return {
    ...actual,
    fetchPublicAuthorCard: vi.fn(),
  };
});

import PostAuthorCard from '../PostAuthorCard';
import { fetchPublicAuthorCard, resolveAuthorAvatarUrl } from '../../../lib/public-author-card';

const fetchAuthorMock = vi.mocked(fetchPublicAuthorCard);
const AUTHOR_ID = 'm0nqn4ces57c7gd';

beforeEach(() => {
  vi.clearAllMocks();
  fetchAuthorMock.mockResolvedValue({ name: '星野', avatar: '' });
});

afterEach(() => {
  cleanup();
});

describe('PostAuthorCard · SSR 已带合并数据（合并查询命中）', () => {
  it('直接渲染名字与首字母，不发起公开作者请求', () => {
    render(<PostAuthorCard author={{ name: '星野', avatar: '' }} authorId={AUTHOR_ID} />);

    expect(screen.getByText('星野')).toBeTruthy();
    expect(screen.getByText('星')).toBeTruthy();
    expect(fetchAuthorMock).not.toHaveBeenCalled();
    expect(screen.getByText('星野').closest('[data-author-card]')?.getAttribute('data-author-state')).toBe('ready');
  });

  it('头像为空时使用固定 h-6 w-6 的首字母占位，不渲染 img', () => {
    const { container } = render(<PostAuthorCard author={{ name: '星野', avatar: '' }} authorId={AUTHOR_ID} />);

    const box = container.querySelector('[data-author-avatar]');
    expect(box).not.toBeNull();
    expect(box?.className).toContain('h-6');
    expect(box?.className).toContain('w-6');
    expect(box?.querySelector('img')).toBeNull();
    expect(box?.textContent).toBe('星');
  });

  it('名字槽位在任何状态下都是固定宽度，避免名字到达时推挤同行元信息', () => {
    const { container } = render(<PostAuthorCard author={{ name: '星野', avatar: '' }} authorId={AUTHOR_ID} />);
    const name = container.querySelector('[data-author-name]');
    expect(name).not.toBeNull();
    expect(name?.className).toContain('w-[5.5rem]');
    expect(name?.className).toContain('truncate');
  });

  it('绝对头像地址在 SSR 与首帧就渲染 img（两端一致，不产生水合警告）', () => {
    const html = renderToString(<PostAuthorCard author={{ name: '星野', avatar: 'https://cdn.test/a.png' }} />);
    expect(html).toContain('<img');
    expect(html).toContain('https://cdn.test/a.png');
    expect(html).toContain('data-author-avatar-img');
  });

  it('PB 相对头像路径在 SSR 首帧不渲染 img（避免服务端回环地址与公开地址不一致）', () => {
    const html = renderToString(
      <PostAuthorCard author={{ name: '星野', avatar: '/api/files/users/u1/a.png' }} />,
    );
    expect(html).not.toContain('<img');
    expect(html).toContain('星');
  });
});

describe('PostAuthorCard · 延迟加载（合并数据缺失，旧 PB / 钩子未生效）', () => {
  it('水合后才补一次公开作者请求，名字到达后仅在固定槽位内变化', async () => {
    render(<PostAuthorCard author={null} authorId={AUTHOR_ID} />);

    // 首帧：固定尺寸占位，不等待网络
    const root = screen.getByTestId('post-author-card');
    expect(root.getAttribute('data-author-state')).toBe('loading');
    expect(root.querySelector('[data-author-name]')?.className).toContain('w-[5.5rem]');

    await waitFor(() => expect(screen.getByText('星野')).toBeTruthy());

    expect(fetchAuthorMock).toHaveBeenCalledTimes(1);
    expect(fetchAuthorMock.mock.calls[0]?.[0]).toBe(AUTHOR_ID);
    expect(root.getAttribute('data-author-state')).toBe('ready');
    expect(root.querySelector('[data-author-name]')?.className).toContain('w-[5.5rem]');
  });

  it('请求超时 / 失败时保留固定尺寸占位并标记不可用，不抛错', async () => {
    fetchAuthorMock.mockResolvedValue(null);
    const { container } = render(<PostAuthorCard author={null} authorId={AUTHOR_ID} />);

    await waitFor(() =>
      expect(container.querySelector('[data-author-card]')?.getAttribute('data-author-state')).toBe('unavailable'),
    );

    const root = container.querySelector('[data-author-card]');
    expect(root?.querySelector('[data-author-avatar]')?.className).toContain('h-6');
    expect(root?.querySelector('[data-author-name]')?.className).toContain('w-[5.5rem]');
    expect(root?.querySelector('[data-author-name]')?.textContent).toBe('—');
  });

  it('名片的失败不影响页面其它内容（请求 reject 也只停在占位态）', async () => {
    fetchAuthorMock.mockRejectedValue(new DOMException('timeout', 'TimeoutError'));
    const { container } = render(<PostAuthorCard author={null} authorId={AUTHOR_ID} />);

    await waitFor(() =>
      expect(container.querySelector('[data-author-card]')?.getAttribute('data-author-state')).toBe('unavailable'),
    );
    expect(container.querySelector('[data-author-card]')).not.toBeNull();
  });

  it('没有 authorId 也没有合并数据时不渲染名片（名片缺失不占位、不请求）', () => {
    const { container } = render(<PostAuthorCard author={null} authorId="" />);
    expect(container.querySelector('[data-author-card]')).toBeNull();
    expect(fetchAuthorMock).not.toHaveBeenCalled();
  });

  it('有合并数据时即使 authorId 缺失也直接显示（不再回源）', () => {
    render(<PostAuthorCard author={{ name: '胡巴', avatar: '' }} authorId="" />);
    expect(screen.getByText('胡巴')).toBeTruthy();
    expect(fetchAuthorMock).not.toHaveBeenCalled();
  });

  it('相对头像路径在水合后按 PB 基地址补全（渲染 img，盒子尺寸不变）', async () => {
    fetchAuthorMock.mockResolvedValue({ name: '星野', avatar: '/api/files/users/u1/a.png' });
    const { container } = render(<PostAuthorCard author={null} authorId={AUTHOR_ID} />);

    await waitFor(() => expect(container.querySelector('[data-author-avatar-img]')).not.toBeNull());

    const img = container.querySelector('[data-author-avatar-img]');
    expect(img?.getAttribute('src')).toBe(
      resolveAuthorAvatarUrl('/api/files/users/u1/a.png', { browser: true }),
    );
    expect(container.querySelector('[data-author-avatar]')?.className).toContain('h-6');
  });
});
