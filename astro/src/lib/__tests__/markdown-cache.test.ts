// @vitest-environment node
/**
 * P1 · SSR 正文 + 目录渲染缓存契约。
 *
 * 需求（计划 §P1，226–239 行）：
 *   1. 同文重复请求只调用一次底层渲染器；
 *   2. 改正文 / 改标题立即命中新的缓存键（内容哈希，不用 post.updated）；
 *   3. 撤稿（status !== 'published'）绝不因旧缓存放行，也不写入缓存；
 *   4. RENDERER_VERSION 变更后旧条目全部失效；
 *   5. 条数 / 累计字节双维 LRU 淘汰；
 *   6. 单条超过 512KiB 的产物跳过缓存、单次现算；
 *   7. Markdown 异常退化出的 `<pre>` 结果绝不入缓存；
 *   8. 缓存结果与「renderMarkdown → DOMPurify → strip → injectHeadingIds」
 *      手工流水线逐字一致（净化链路不变）。
 */
import { createHash } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { renderMarkdown, stripDuplicateTitleHeading } from '../markdown';
import { injectHeadingIds } from '../post-headings';
import {
  MAX_ENTRIES,
  MAX_ENTRY_BYTES,
  MAX_TOTAL_BYTES,
  PostRenderCache,
  RENDERER_VERSION,
  buildPostRenderCacheKey,
  estimatePostRenderBytes,
  type PostRender,
  type PostRenderDocument,
  type PostRenderInput,
} from '../markdown-cache';

const PUBLISHED = 'published';

/** 一条合法的已发布文章记录（含详情页实际会传入的字段）。 */
function makePost(overrides: Partial<PostRenderInput> = {}): PostRenderInput {
  return {
    id: 'post_a1b2c3',
    title: '缓存与吞吐',
    content: '# 缓存与吞吐\n\n正文段落。\n',
    status: PUBLISHED,
    ...overrides,
  };
}

function makeRender(safeHtml: string): PostRender {
  return { safeHtml, headings: [], hasMermaid: false };
}

/** 可注入的渲染器：默认返回确定性的 HTML，便于断言调用次数与内容。 */
function countingRenderer() {
  const calls: PostRenderInput[] = [];
  const renderDocument = vi.fn((post: PostRenderInput): PostRenderDocument => {
    calls.push(post);
    return {
      render: makeRender(`<h2 id="sec"><span id="heading-0" data-heading-legacy="0"></span>正文 ${post.id}</h2>`),
      degraded: false,
    };
  });
  return { renderDocument, calls };
}

/** 固定大小的渲染产物（字节淘汰用例需要可预测的体积）。 */
function fixedSizeRender(fill: string): PostRender {
  const safeHtml = `<p>${fill.repeat(900)}</p>`;
  return { safeHtml, headings: [{ id: 'sec', text: '小节', level: 2, legacyId: 'heading-0' }], hasMermaid: false };
}

describe('缓存键 · 内容哈希', () => {
  it('键格式为 `${id}:${version}:${sha256(title + "\\0" + content)}`', () => {
    const post = makePost({ title: '标题', content: '# 正文\n\n内容' });
    const digest = createHash('sha256').update('标题\0# 正文\n\n内容', 'utf8').digest('hex');

    expect(buildPostRenderCacheKey(post, 'v9')).toBe(`post_a1b2c3:v9:${digest}`);
    expect(buildPostRenderCacheKey(post, RENDERER_VERSION)).toBe(
      `post_a1b2c3:${RENDERER_VERSION}:${digest}`,
    );
  });

  it('改正文或改标题都会生成不同的键；views 等无关字段不改变键', () => {
    const base = makePost();
    const key = buildPostRenderCacheKey(base, RENDERER_VERSION);

    expect(buildPostRenderCacheKey({ ...base, content: '另一段正文' }, RENDERER_VERSION)).not.toBe(key);
    expect(buildPostRenderCacheKey({ ...base, title: '另一个标题' }, RENDERER_VERSION)).not.toBe(key);
    const withUnrelatedMetadata = Object.assign({}, base, {
      views: 99_999,
      published_at: '2026-01-01 00:00:00Z',
      excerpt: '无关摘要',
    });
    expect(buildPostRenderCacheKey(withUnrelatedMetadata, RENDERER_VERSION)).toBe(key);
    expect(buildPostRenderCacheKey({ ...base, content: '另一段正文' }, RENDERER_VERSION)).not.toBe(
      buildPostRenderCacheKey(base, 'v0'),
    );
  });
});

describe('同文一次渲染', () => {
  it('重复请求只调用一次底层渲染器，其余命中缓存', () => {
    const { renderDocument } = countingRenderer();
    const cache = new PostRenderCache({ renderDocument });
    const post = makePost();

    const first = cache.render(post);
    const second = cache.render(post);

    expect(renderDocument).toHaveBeenCalledTimes(1);
    expect(second.safeHtml).toBe(first.safeHtml);
    expect(cache.stats.hits).toBe(1);
    expect(cache.stats.misses).toBe(1);
    expect(cache.stats.entries).toBe(1);
  });

  it('命中缓存返回的对象与缓存内部状态隔离（调用方改写不影响后续请求）', () => {
    const { renderDocument } = countingRenderer();
    const cache = new PostRenderCache({ renderDocument });
    const post = makePost();

    const first = cache.render(post);
    first.safeHtml = '被调用方改写';
    first.headings.push({ id: 'evil', text: 'evil', level: 2, legacyId: 'heading-9' });

    const second = cache.render(post);

    expect(second.safeHtml).not.toBe('被调用方改写');
    expect(second.headings.map((heading) => heading.id)).not.toContain('evil');
    expect(renderDocument).toHaveBeenCalledTimes(1);
  });

  it('清空缓存后重新渲染（回滚 / 测试入口）', () => {
    const { renderDocument } = countingRenderer();
    const cache = new PostRenderCache({ renderDocument });
    const post = makePost();

    cache.render(post);
    cache.clear();
    cache.render(post);

    expect(renderDocument).toHaveBeenCalledTimes(2);
    expect(cache.stats.entries).toBe(1);
  });
});

describe('改正文 / 改标题立即生效', () => {
  it('正文改动生成新条目，两个版本各自只渲染一次', () => {
    const { renderDocument } = countingRenderer();
    const cache = new PostRenderCache({ renderDocument });
    const v1 = makePost({ content: '第一版正文' });
    const v2 = makePost({ content: '第二版正文' });

    cache.render(v1);
    cache.render(v2);
    cache.render(v1);
    cache.render(v2);

    expect(renderDocument).toHaveBeenCalledTimes(2);
    expect(cache.stats.entries).toBe(2);
    expect(cache.stats.hits).toBe(2);
  });

  it('仅标题改动也会立即失效（标题参与正文首个 h2 的剥离）', () => {
    const { renderDocument } = countingRenderer();
    const cache = new PostRenderCache({ renderDocument });
    const oldTitle = makePost({ title: '旧标题', content: '相同正文' });
    const newTitle = makePost({ title: '新标题', content: '相同正文' });

    cache.render(oldTitle);
    cache.render(newTitle);
    cache.render(oldTitle);

    expect(renderDocument).toHaveBeenCalledTimes(2);
    expect(cache.stats.hits).toBe(1);
  });
});

describe('撤稿不得命中旧缓存', () => {
  it('status !== published 时绝不查缓存，也不写入缓存', () => {
    const { renderDocument } = countingRenderer();
    const cache = new PostRenderCache({ renderDocument });
    const published = makePost();

    cache.render(published); // miss，写入
    cache.render(published); // hit
    const retracted = { ...published, status: 'archived' };

    cache.render(retracted);
    // 关键断言：撤稿记录没有命中旧缓存，底层渲染器被真实调用
    expect(renderDocument).toHaveBeenCalledTimes(2);
    expect(cache.stats.hits).toBe(1);
    expect(cache.stats.skippedUnpublished).toBe(1);

    // 撤稿结果不写入缓存：再次请求仍然现算
    cache.render(retracted);
    expect(renderDocument).toHaveBeenCalledTimes(3);
    expect(cache.stats.entries).toBe(1);
    expect(cache.stats.skippedUnpublished).toBe(2);
  });

  it('草稿（draft）与缺失 status 同样不放行', () => {
    const { renderDocument } = countingRenderer();
    const cache = new PostRenderCache({ renderDocument });
    const published = makePost();
    cache.render(published);

    cache.render({ ...published, status: 'draft' });
    cache.render({ ...published, status: undefined });

    expect(renderDocument).toHaveBeenCalledTimes(3);
    expect(cache.stats.entries).toBe(1);
    expect(cache.stats.skippedUnpublished).toBe(2);
  });
});

describe('RENDERER_VERSION 变更自动全量失效', () => {
  it('版本切换后同一篇文章必须重新渲染', () => {
    let version = '2026-11-29.1';
    const { renderDocument } = countingRenderer();
    const cache = new PostRenderCache({ rendererVersion: () => version, renderDocument });
    const post = makePost();

    cache.render(post);
    cache.render(post);
    expect(renderDocument).toHaveBeenCalledTimes(1);

    version = '2026-12-01.2';
    cache.render(post);

    expect(renderDocument).toHaveBeenCalledTimes(2);
    expect(cache.stats.entries).toBe(2);

    // 新版本下再次请求命中新条目，旧版本条目不可达
    cache.render(post);
    expect(renderDocument).toHaveBeenCalledTimes(2);
    expect(cache.stats.hits).toBe(2);
  });
});

describe('双维有界 · LRU 淘汰', () => {
  it('超出最大条数时淘汰最久未使用的一条', () => {
    const { renderDocument } = countingRenderer();
    const cache = new PostRenderCache({ maxEntries: 2, renderDocument });
    const a = makePost({ id: 'post_a' });
    const b = makePost({ id: 'post_b' });
    const c = makePost({ id: 'post_c' });

    cache.render(a);
    cache.render(b);
    cache.render(a); // 刷新 a 的最近使用顺序
    cache.render(c); // 触发淘汰：b 是 LRU

    expect(cache.stats.entries).toBe(2);
    expect(cache.stats.evictions).toBe(1);

    cache.render(b); // b 已被淘汰，必须重新渲染
    expect(renderDocument).toHaveBeenCalledTimes(4);

    cache.render(b); // 刚插入的 b 命中缓存
    expect(renderDocument).toHaveBeenCalledTimes(4);

    cache.render(c); // c 仍在缓存中（淘汰的是 b，不是 c）
    expect(renderDocument).toHaveBeenCalledTimes(4);
    expect(cache.stats.hits).toBe(3);
  });

  it('超出累计字节上限时淘汰最久未使用的条目，且总量受控', () => {
    const size = estimatePostRenderBytes(fixedSizeRender('a'));
    const { renderDocument } = countingRenderer();
    const fill = (post: PostRenderInput) => ({
      render: fixedSizeRender(post.id.slice(-1)),
      degraded: false,
    });
    const cache = new PostRenderCache({
      maxEntries: 128,
      maxTotalBytes: size * 2,
      renderDocument,
    });
    // 让每条渲染产物大小与 estimatePostRenderBytes 的样本一致
    renderDocument.mockImplementation((post: PostRenderInput) => fill(post));

    cache.render(makePost({ id: 'post_a' }));
    cache.render(makePost({ id: 'post_a' })); // 命中，不改变字节总量
    cache.render(makePost({ id: 'post_b' }));
    cache.render(makePost({ id: 'post_c' }));

    expect(cache.stats.entries).toBe(2);
    expect(cache.stats.totalBytes).toBeLessThanOrEqual(size * 2);
    expect(cache.stats.evictions).toBeGreaterThanOrEqual(1);

    // 最早插入的 a 被淘汰，需要重新渲染
    const callsBefore = renderDocument.mock.calls.length;
    cache.render(makePost({ id: 'post_a' }));
    expect(renderDocument.mock.calls.length).toBe(callsBefore + 1);
  });

  it('默认上限：128 条 / 16 MiB / 单条 512 KiB', () => {
    expect(MAX_ENTRIES).toBe(128);
    expect(MAX_TOTAL_BYTES).toBe(16 * 1024 * 1024);
    expect(MAX_ENTRY_BYTES).toBe(512 * 1024);
  });
});

describe('超长单文跳过缓存', () => {
  it('单条产物超过上限时现算且不写入缓存', () => {
    const { renderDocument } = countingRenderer();
    renderDocument.mockImplementation((post: PostRenderInput) => ({
      render: makeRender(`<p>${post.id}</p>${'超长内容'.repeat(2000)}`),
      degraded: false,
    }));
    const cache = new PostRenderCache({ maxEntryBytes: 512, renderDocument });
    const post = makePost({ id: 'post_huge' });

    cache.render(post);
    expect(cache.stats.entries).toBe(0);
    expect(cache.stats.totalBytes).toBe(0);
    expect(cache.stats.skippedOversize).toBe(1);

    cache.render(post);
    expect(renderDocument).toHaveBeenCalledTimes(2);
    expect(cache.stats.skippedOversize).toBe(2);
  });

  it('不超过上限的产物正常入缓存（边界内）', () => {
    const { renderDocument } = countingRenderer();
    const cache = new PostRenderCache({ maxEntryBytes: 4096, renderDocument });
    const post = makePost();

    cache.render(post);
    cache.render(post);

    expect(renderDocument).toHaveBeenCalledTimes(1);
    expect(cache.stats.entries).toBe(1);
    expect(cache.stats.skippedOversize).toBe(0);
  });
});

describe('Markdown 异常退化的结果绝不入缓存', () => {
  it('degraded（<pre> 兜底）结果不入缓存，下次仍现算', () => {
    const degradedHtml = '<pre><code class="hljs">解析失败的原文</code></pre>';
    const renderDocument = vi.fn((_: PostRenderInput): PostRenderDocument => ({
      render: makeRender(degradedHtml),
      degraded: true,
    }));
    const cache = new PostRenderCache({ renderDocument });
    const post = makePost();

    expect(cache.render(post).safeHtml).toBe(degradedHtml);
    expect(cache.stats.entries).toBe(0);
    expect(cache.stats.skippedDegraded).toBe(1);

    cache.render(post);
    expect(renderDocument).toHaveBeenCalledTimes(2);
    expect(cache.stats.skippedDegraded).toBe(2);
  });
});

describe('净化链路不变（与手工流水线逐字一致）', () => {
  const post = makePost({
    id: 'post_pipeline',
    title: '真正的标题',
    content: [
      '# 真正的标题',
      '',
      '## 小节',
      '',
      '```js',
      'const answer = 42;',
      '```',
      '',
      '<div class="mermaid">graph TD; A-->B;</div>',
      '',
      '<script>alert(1)</script>',
      '<img src="x" onerror="alert(2)">',
      '',
      '行内公式 $a^2+b^2=c^2$。',
    ].join('\n'),
  });

  it('safeHtml / headings / hasMermaid 与 renderMarkdown → strip → inject 完全一致', () => {
    const cache = new PostRenderCache();
    const cached = cache.render(post);

    const expectedInjected = injectHeadingIds(
      stripDuplicateTitleHeading(renderMarkdown(post.content ?? ''), post.title ?? ''),
    );

    expect(cached.safeHtml).toBe(expectedInjected.html);
    expect(cached.headings).toEqual(expectedInjected.headings);
    expect(cached.hasMermaid).toBe(true);
  });

  it('缓存命中不会绕过 DOMPurify 净化（script / onerror 仍被清除）', () => {
    const cached = new PostRenderCache().render(post);

    expect(cached.safeHtml).not.toContain('<script');
    expect(cached.safeHtml).not.toContain('onerror');
    expect(cached.safeHtml).toContain('id="小节"');
    expect(cached.safeHtml).toContain('data-heading-legacy="0"');
  });

  it('hasMermaid 只在正文真的包含 mermaid 容器时为 true', () => {
    const cache = new PostRenderCache();
    expect(cache.render(makePost({ id: 'post_plain', content: '普通正文' })).hasMermaid).toBe(false);
    expect(cache.render(makePost({ id: 'post_mmd', content: '```mermaid\ngraph TD; A-->B;\n```' })).hasMermaid).toBe(true);
  });
});
