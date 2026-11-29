import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { render, screen, cleanup } from '@testing-library/react';
import { renderToStaticMarkup } from 'react-dom/server';
import React from 'react';

import PostCard from './PostCard';
import type { Post, PostTag } from '../../types/pocketbase';
import type { PostCardPost } from '../../types/pocketbase';

/**
 * PostCard 回归测试：阅读路径改造后卡片收敛为「编号行 + 细线分隔」。
 *
 * 设计约束（docs/superpowers/specs/2026-11-19-orbital-log-frontend-redesign.md）：
 *   - 编号索引替代卡片网格，序号两位等宽，可跨分页连续；
 *   - 保留真实标题 / 日期 / 摘要 / 阅读时长 / 封面缩略，不虚构数据；
 *   - 整行仍是单个链接，键盘可达、有可读的 aria-label；
 *   - 标签只来自既有的 post_tags 关系（expand.tag_id），不伪造记录里不存在的字段。
 *
 * 这里锁定的都是「改造后仍必须成立」的行为契约，而不是像素级样式。
 */

function makePost(
  overrides: Partial<Post> & { contentLength?: number } = {},
): Post & { contentLength?: number } {
  return {
    id: 'post-1',
    title: '编号行里的真实标题',
    slug: 'numbered-row-post',
    content: 'x'.repeat(600), // 600 字 → 2 分钟阅读
    excerpt: '这是文章摘要，用于确认摘要仍然渲染。',
    cover: '',
    status: 'published',
    author: 'user-1',
    published_at: '2026-01-02T03:04:05.000Z',
    views: 0,
    created: '2026-01-02T03:04:05.000Z',
    updated: '2026-01-02T03:04:05.000Z',
    ...overrides,
  };
}

function makeTag(name: string): PostTag {
  return {
    id: 'pt-1',
    post_id: 'post-1',
    tag_id: 'tag-1',
    created: '2026-01-02T03:04:05.000Z',
    updated: '2026-01-02T03:04:05.000Z',
    expand: {
      tag_id: {
        id: 'tag-1',
        name,
        slug: 'tag-1',
        description: '',
        created: '2026-01-02T03:04:05.000Z',
        updated: '2026-01-02T03:04:05.000Z',
      },
    },
  };
}

describe('PostCard（编号行）', () => {
  beforeEach(() => {
    cleanup();
  });

  afterEach(() => {
    cleanup();
  });

  it('默认按 index 生成两位编号', () => {
    render(<PostCard post={makePost()} index={0} />);
    expect(screen.getByText('01')).toBeTruthy();
  });

  it('ordinal 覆盖默认编号，供分页跨页连续编号', () => {
    render(<PostCard post={makePost()} index={0} ordinal={13} />);
    expect(screen.getByText('13')).toBeTruthy();
    expect(screen.queryByText('01')).toBeNull();
  });

  it('保留真实标题、日期与摘要', () => {
    const post = makePost();
    render(<PostCard post={post} />);

    expect(screen.getByText(post.title)).toBeTruthy();
    expect(screen.getByText(post.excerpt)).toBeTruthy();

    const time = document.querySelector('time');
    expect(time).not.toBeNull();
    expect(time?.getAttribute('datetime')).toBe(post.published_at);
  });

  it('阅读时长按正文字数计算，且至少 1 分钟', () => {
    render(<PostCard post={makePost({ content: 'x'.repeat(600) })} />);
    expect(screen.getByText('2 分钟阅读')).toBeTruthy();

    cleanup();

    render(<PostCard post={makePost({ content: '' })} />);
    expect(screen.getByText('1 分钟阅读')).toBeTruthy();
  });

  it('保留封面缩略图，无封面时不渲染图片', () => {
    render(
      <PostCard post={makePost({ cover: 'https://cdn.example.com/cover.png' })} />,
    );
    const img = screen.getByRole('img');
    expect(img.getAttribute('alt')).toBe('编号行里的真实标题');
    expect(img.getAttribute('src')).toBe('https://cdn.example.com/cover.png');

    cleanup();

    render(<PostCard post={makePost({ cover: '' })} />);
    expect(screen.queryByRole('img')).toBeNull();
  });

  it('整行是单个链接，带可读的 aria-label', () => {
    render(<PostCard post={makePost()} />);

    const link = screen.getByRole('link', { name: '阅读文章：编号行里的真实标题' });
    expect(link.getAttribute('href')).toBe('/posts/numbered-row-post');
  });

  it('保留标签徽标（expand.post_tags 首个标签）', () => {
    render(
      <PostCard
        post={makePost({
          expand: {
            'post_tags(post_id)': [makeTag('前端工程')],
          },
        })}
      />,
    );

    expect(screen.getByText('前端工程')).toBeTruthy();
  });

  it('按 post_tags 关系展示全部关联标签（不止第一个）', () => {
    render(
      <PostCard
        post={makePost({
          expand: {
            'post_tags(post_id)': [makeTag('前端工程'), makeTag('Astro')],
          },
        })}
      />,
    );

    expect(screen.getByText('前端工程')).toBeTruthy();
    expect(screen.getByText('Astro')).toBeTruthy();
  });

  it('没有 post_tags 关系数据时不渲染标签（不用记录自身 name 伪造）', () => {
    // 只有关系记录、没有 expand.tag_id：真实数据里拿不到标签名，就不能编一个。
    const relationWithoutTag: PostTag = {
      id: 'pt-1',
      post_id: 'post-1',
      tag_id: 'tag-1',
      created: '2026-01-02T03:04:05.000Z',
      updated: '2026-01-02T03:04:05.000Z',
    };

    render(
      <PostCard
        post={makePost({
          expand: {
            'post_tags(post_id)': [
              { ...relationWithoutTag, name: '伪造标签' } as unknown as PostTag,
            ],
          },
        })}
      />,
    );

    expect(screen.queryByText('伪造标签')).toBeNull();
    expect(screen.queryByText('tag-1')).toBeNull();
  });

  it('无摘要时不渲染摘要段落', () => {
    render(<PostCard post={makePost({ excerpt: '' })} />);
    expect(screen.queryByText('这是文章摘要，用于确认摘要仍然渲染。')).toBeNull();
  });

  it('序号与标题文本都被链接包裹（整行可点击）', () => {
    const { container } = render(<PostCard post={makePost()} />);
    const link = container.querySelector('a');
    expect(link).not.toBeNull();
    expect(link?.textContent).toContain('01');
    expect(link?.textContent).toContain('编号行里的真实标题');
  });

  it('SSR 首份 HTML 不写死 opacity:0（无 JS 时文章行必须可见）', () => {
    // R2 审查阻塞项 C1：`initial="hidden"` 会被 framer-motion 渲成
    // style="opacity:0;transform:translateY(8px)"。关闭 JS 时这一行永远不可见。
    const markup = renderToStaticMarkup(<PostCard post={makePost()} index={3} />);

    expect(markup, 'SSR 必须直出真实标题与文章链接').toContain('编号行里的真实标题');
    expect(markup).toContain('href="/posts/numbered-row-post"');

    const opacities = [...markup.matchAll(/style="([^"]*)"/g)]
      .map((match) => match[1]?.match(/opacity:\s*([0-9.]+)/)?.[1])
      .filter((value): value is string => Boolean(value))
      .map(Number);
    expect(opacities.filter((value) => !(value > 0)), 'SSR 首份 HTML 不得出现 opacity:0').toEqual(
      [],
    );
  });
});

/**
 * B14：阅读时长口径必须与既有显示逐字一致。
 *
 * 既有规则（改造前）：`Math.max(1, Math.ceil(content.length / 300))`，
 * `.length` 是 JS UTF-16 码元数（中文 1 / emoji 2），空正文兜底 1 分钟。
 * 列表投影只带 `contentLength`（正文被剥掉），所以卡片必须先读投影值，
 * 再回退到完整的 `content`，两条路径对同一篇文章必须给出相同分钟数。
 */
describe('PostCard · 阅读时长口径（B14）', () => {
  beforeEach(() => {
    cleanup();
  });

  afterEach(() => {
    cleanup();
  });

  /** 投影条目：只有卡片字段 + contentLength，没有正文。 */
  function projected(contentLength: number): PostCardPost {
    return {
      id: 'post-1',
      title: '编号行里的真实标题',
      slug: 'numbered-row-post',
      excerpt: '这是文章摘要，用于确认摘要仍然渲染。',
      cover: '',
      published_at: '2026-01-02T03:04:05.000Z',
      contentLength,
    };
  }

  it.each([
    [0, 1],
    [1, 1],
    [299, 1],
    [300, 1],
    [301, 2],
    [600, 2],
    [601, 3],
  ])('contentLength=%i → %i 分钟（不足 1 分钟按 1 计）', (length, minutes) => {
    render(<PostCard post={projected(length)} />);
    expect(screen.getByText(`${minutes} 分钟阅读`)).toBeTruthy();
  });

  it('中文正文按字符计：300 字 1 分钟，301 字 2 分钟', () => {
    render(<PostCard post={projected('中'.repeat(300).length)} />);
    expect(screen.getByText('1 分钟阅读')).toBeTruthy();

    cleanup();

    render(<PostCard post={projected('中'.repeat(301).length)} />);
    expect(screen.getByText('2 分钟阅读')).toBeTruthy();
  });

  it('emoji 按 JS 字符串长度（UTF-16 码元）计，与改造前一致', () => {
    // 😀 的 .length 是 2：150 个 = 300 码元 → 1 分钟；151 个 = 302 → 2 分钟。
    expect('😀'.repeat(150)).toHaveLength(300);
    render(<PostCard post={projected('😀'.repeat(150).length)} />);
    expect(screen.getByText('1 分钟阅读')).toBeTruthy();

    cleanup();

    render(<PostCard post={projected('😀'.repeat(151).length)} />);
    expect(screen.getByText('2 分钟阅读')).toBeTruthy();
  });

  it('空正文（完整记录 content 为空）仍是 1 分钟', () => {
    render(<PostCard post={makePost({ content: '' })} />);
    expect(screen.getByText('1 分钟阅读')).toBeTruthy();
  });

  it('投影条目与完整记录对同一篇文章给出相同分钟数', () => {
    const content = '文'.repeat(900);
    const full = makePost({ content });
    render(<PostCard post={full} />);
    expect(screen.getByText('3 分钟阅读')).toBeTruthy();

    cleanup();

    render(<PostCard post={{ ...projected(content.length) }} />);
    expect(screen.getByText('3 分钟阅读')).toBeTruthy();
  });

  it('contentLength 优先于残留的 content（投影是唯一数据源）', () => {
    render(<PostCard post={makePost({ content: 'x'.repeat(300), contentLength: 600 })} />);
    expect(screen.getByText('2 分钟阅读')).toBeTruthy();
  });
});
