// @vitest-environment node
/**
 * B16 · 作者名片数据层契约（RED 先写）。
 *
 * 背景（计划 §16，117–121 行）：
 *   详情页旧实现为了显示作者，在拿到文章后**串行**再请求一次
 *   `/api/public/authors/:id`；PB 抖动时正文要多等最多 3s。B16 把作者名片
 *   收敛为「展示用只读数据」，可公开字段只有 name/avatar：
 *     1. 白名单：无论上游返回什么（email / role / level / id …），结果只能有
 *        name、avatar 两个键；
 *     2. 空头像归一为 ''（组件据此渲染固定尺寸占位，不产生 CLS）；
 *     3. 失败/超时/404 一律返回 null，绝不抛错——作者名片是装饰，不能影响正文；
 *     4. 头像相对路径在浏览器侧按 PB 基地址解析；SSR 侧不解析（避免 hydration
 *        不一致）。
 */

import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  fetchPublicAuthorCard,
  normalizePublicAuthorCard,
  resolveAuthorAvatarUrl,
  PUBLIC_AUTHOR_CARD_FIELDS,
} from '../public-author-card';

const AUTHOR_ID = 'm0nqn4ces57c7gd';

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('normalizePublicAuthorCard · 字段白名单', () => {
  it('只保留 name / avatar，丢弃 email、role、level、id 等非展示字段', () => {
    const card = normalizePublicAuthorCard({
      id: AUTHOR_ID,
      email: 'author@example.com',
      role: 'admin',
      level: 9,
      created: '2026-01-01 00:00:00.000Z',
      name: '星野',
      avatar: '/api/files/users/m0nqn4ces57c7gd/avatar.png',
    });

    expect(card).toEqual({
      name: '星野',
      avatar: '/api/files/users/m0nqn4ces57c7gd/avatar.png',
    });
    expect(Object.keys(card ?? {}).sort()).toEqual([...PUBLIC_AUTHOR_CARD_FIELDS].sort());
  });

  it('头像缺失 / 空串 / null 一律归一为空串（组件渲染固定尺寸占位）', () => {
    for (const avatar of [undefined, '', null, '   ']) {
      const card = normalizePublicAuthorCard({ name: '星野', avatar });
      expect(card).toEqual({ name: '星野', avatar: '' });
    }
  });

  it('去掉首尾空白并裁剪超长名字，避免把超长文本塞进固定宽度槽位', () => {
    const card = normalizePublicAuthorCard({ name: '  星野  ', avatar: '' });
    expect(card?.name).toBe('星野');

    const long = normalizePublicAuthorCard({ name: '长'.repeat(200), avatar: '' });
    expect(long?.name.length).toBeLessThanOrEqual(60);
  });

  it('name 缺失 / 非字符串 / 纯空白 → null（不渲染无名片）', () => {
    for (const input of [null, undefined, 'x', 42, {}, { name: '' }, { name: '   ' }, { name: 123 }]) {
      expect(normalizePublicAuthorCard(input)).toBeNull();
    }
  });
});

describe('fetchPublicAuthorCard · 装饰性取数，永不抛错', () => {
  it('成功时返回白名单名片，并请求公开作者接口', async () => {
    const fetchMock = vi.fn(async (_url: unknown) =>
      jsonResponse({ id: AUTHOR_ID, name: '星野', avatar: '', email: 'leak@example.com', role: 'admin' }),
    );
    vi.stubGlobal('fetch', fetchMock);

    const card = await fetchPublicAuthorCard(AUTHOR_ID, { baseUrl: 'http://pb.test' });

    expect(card).toEqual({ name: '星野', avatar: '' });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(String(fetchMock.mock.calls[0]?.[0])).toBe(
      `http://pb.test/api/public/authors/${encodeURIComponent(AUTHOR_ID)}`,
    );
  });

  it('请求带超时信号：作者名片不能无限拖住调用方', async () => {
    const fetchMock = vi.fn(async (_url: unknown, init?: RequestInit) => {
      expect(init?.signal).toBeInstanceOf(AbortSignal);
      return jsonResponse({ name: '星野', avatar: '' });
    });
    vi.stubGlobal('fetch', fetchMock);

    await fetchPublicAuthorCard(AUTHOR_ID, { baseUrl: 'http://pb.test', timeoutMs: 1234 });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('404 / 500 / 网络错误 / 超时中断 → null，不抛错', async () => {
    const cases: Array<() => Promise<Response>> = [
      async () => jsonResponse({ code: 404, message: 'Author not found.' }, 404),
      async () => jsonResponse({ code: 500 }, 500),
      async () => {
        throw new TypeError('fetch failed');
      },
      async () => {
        throw new DOMException('The operation was aborted due to timeout', 'TimeoutError');
      },
    ];

    for (const impl of cases) {
      vi.stubGlobal('fetch', vi.fn(impl));
      await expect(fetchPublicAuthorCard(AUTHOR_ID, { baseUrl: 'http://pb.test' })).resolves.toBeNull();
      vi.unstubAllGlobals();
    }
  });

  it('非法 authorId 直接返回 null，不发起请求', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);

    for (const id of ['', '  ', 'abc', 'x'.repeat(33)]) {
      await expect(fetchPublicAuthorCard(id, { baseUrl: 'http://pb.test' })).resolves.toBeNull();
    }
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('返回体不是对象 / 没名字 → null（不把脏数据交给组件）', async () => {
    for (const body of [null, 'oops', [], { avatar: '/x.png' }]) {
      vi.stubGlobal('fetch', vi.fn(async () => jsonResponse(body)));
      await expect(fetchPublicAuthorCard(AUTHOR_ID, { baseUrl: 'http://pb.test' })).resolves.toBeNull();
      vi.unstubAllGlobals();
    }
  });
});

describe('resolveAuthorAvatarUrl · 头像地址解析', () => {
  it('空头像 → 空串（组件渲染首字母占位）', () => {
    expect(resolveAuthorAvatarUrl('', { browser: true, baseUrl: 'http://pb.test' })).toBe('');
    expect(resolveAuthorAvatarUrl(null, { browser: true, baseUrl: 'http://pb.test' })).toBe('');
  });

  it('绝对地址与 data URL 原样使用（SSR / 浏览器一致，不会造成 hydration 不一致）', () => {
    expect(resolveAuthorAvatarUrl('https://cdn.example.com/a.png', { browser: false })).toBe(
      'https://cdn.example.com/a.png',
    );
    expect(resolveAuthorAvatarUrl('data:image/png;base64,AAA', { browser: false })).toBe(
      'data:image/png;base64,AAA',
    );
  });

  it('PB 相对路径在浏览器侧按 PB 基地址补全', () => {
    expect(
      resolveAuthorAvatarUrl('/api/files/users/u1/a.png', { browser: true, baseUrl: 'http://pb.test/' }),
    ).toBe('http://pb.test/api/files/users/u1/a.png');
    expect(
      resolveAuthorAvatarUrl('api/files/users/u1/a.png', { browser: true, baseUrl: 'http://pb.test' }),
    ).toBe('http://pb.test/api/files/users/u1/a.png');
  });

  it('SSR 侧不解析相对路径（服务端回环地址与浏览器公开地址不同，避免水合不一致）', () => {
    expect(resolveAuthorAvatarUrl('/api/files/users/u1/a.png', { browser: false, baseUrl: 'http://127.0.0.1:8090' })).toBe('');
  });
});
