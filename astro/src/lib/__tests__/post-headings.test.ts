// @vitest-environment node
/**
 * R6 · 正文标题锚点契约。
 *
 * 旧实现按出现顺序注入 `heading-0`/`heading-1`：前面插入一个新小节，后面所有
 * 已分享链接都会指向错误的小节。这里锁定新契约：
 *   1. 稳定 slug：保留中文/英文/数字，去掉行内 HTML 与标点，空串回退 `section`；
 *   2. 重名追加 `-2`/`-3`，且只依赖标题内容（前插章节不改变既有 id）；
 *   3. 每个标题同时输出旧 `heading-N` 锚点别名，旧分享链接仍能定位；
 *   4. 只处理 h2/h3，其余 HTML 原样保留。
 */
import { describe, expect, it } from 'vitest';
import { injectHeadingIds, slugifyHeadingText } from '../post-headings';

describe('slugifyHeadingText · 可读稳定 ID', () => {
  it('中文标题原样保留（可读、可分享）', () => {
    expect(slugifyHeadingText('安装依赖')).toBe('安装依赖');
    expect(slugifyHeadingText('为什么要用 SSR')).toBe('为什么要用-ssr');
  });

  it('去掉标点、空白折叠为单个连字符', () => {
    expect(slugifyHeadingText('Install & Configure: PocketBase')).toBe(
      'install-configure-pocketbase',
    );
    expect(slugifyHeadingText('一、轨道与读数')).toBe('一轨道与读数');
    expect(slugifyHeadingText('1. 安装依赖')).toBe('1-安装依赖');
    expect(slugifyHeadingText("What's new?")).toBe('whats-new');
    expect(slugifyHeadingText('C++ 与 Rust')).toBe('c-与-rust');
  });

  it('大小写归一，已有连字符保留但不会产生连续/首尾连字符', () => {
    expect(slugifyHeadingText('Setup -- Getting Started')).toBe('setup-getting-started');
    expect(slugifyHeadingText('-already-slugged-')).toBe('already-slugged');
  });

  it('空串 / 纯标点回退 section', () => {
    expect(slugifyHeadingText('')).toBe('section');
    expect(slugifyHeadingText('   ')).toBe('section');
    expect(slugifyHeadingText('——：！？')).toBe('section');
  });
});

describe('injectHeadingIds · 注入与去重', () => {
  it('为 h2/h3 注入稳定 id 并收集目录项（纯文本标题）', () => {
    const result = injectHeadingIds(
      '<p>前言</p><h2><code>useEffect</code> 入门</h2><h3>API &amp; 生命周期</h3><p>正文</p>',
    );

    expect(result.headings).toEqual([
      { id: 'useeffect-入门', text: 'useEffect 入门', level: 2, legacyId: 'heading-0' },
      { id: 'api-生命周期', text: 'API & 生命周期', level: 3, legacyId: 'heading-1' },
    ]);
    expect(result.html).toContain('<h2 id="useeffect-入门"><code>useEffect</code> 入门</h2>');
    expect(result.html).toContain('<h3 id="api-生命周期">API &amp; 生命周期</h3>');
    expect(result.html).toContain('<p>前言</p>');
  });

  it('重名标题追加 -2/-3（不改第一处）', () => {
    const result = injectHeadingIds('<h2>概述</h2><h2>概述</h2><h2>概述</h2>');

    expect(result.headings.map((heading) => heading.id)).toEqual(['概述', '概述-2', '概述-3']);
  });

  it('标题文本本身是 heading-N 时不会和旧别名冲突', () => {
    const result = injectHeadingIds('<h2>heading 1</h2><h2>heading 1</h2>');

    // heading-1 被留给旧链接别名，稳定 id 必须让位并继续去重
    expect(result.headings.map((heading) => heading.id)).toEqual(['heading-1-2', 'heading-1-3']);
    const aliasIds = [...result.html.matchAll(/\bid="(heading-\d+)"/g)].map((match) => match[1]);
    expect(aliasIds).toEqual(['heading-0', 'heading-1']);
  });

  it('前插无关章节后，既有标题的 id 不变（旧链接不断裂）', () => {
    const before = injectHeadingIds('<h2>安装</h2><h2>配置</h2>');
    const after = injectHeadingIds('<h2>全新的前言</h2><h2>安装</h2><h2>配置</h2>');

    expect(after.headings.slice(1).map((heading) => heading.id)).toEqual(
      before.headings.map((heading) => heading.id),
    );
  });

  it('每个标题都带旧 heading-N 锚点别名，且别名在标题之前（旧链接仍可定位）', () => {
    const result = injectHeadingIds('<h2>安装</h2><h3>配置</h3>');

    expect(result.legacyToId).toEqual({ 'heading-0': '安装', 'heading-1': '配置' });
    expect(result.html).toContain(
      '<span id="heading-0" data-heading-legacy="0" aria-hidden="true"></span><h2 id="安装">安装</h2>',
    );
    expect(result.html).toContain(
      '<span id="heading-1" data-heading-legacy="1" aria-hidden="true"></span><h3 id="配置">配置</h3>',
    );
    // 别名必须排在标题元素前面，浏览器才会滚到标题位置而不是下一个段落
    expect(result.html.indexOf('id="heading-0"')).toBeLessThan(result.html.indexOf('id="安装"'));
  });

  it('只处理 h2/h3，h1/h4 与其它标签原样保留', () => {
    const html = '<h1 id="page">页面标题</h1><h4>四级</h4><div>文本</div>';
    const result = injectHeadingIds(html);

    expect(result.html).toBe(html);
    expect(result.headings).toEqual([]);
    expect(result.legacyToId).toEqual({});
  });

  it('空正文/无标题时返回原样', () => {
    expect(injectHeadingIds('')).toEqual({ html: '', headings: [], legacyToId: {} });
    expect(injectHeadingIds('<p>只有正文</p>')).toEqual({
      html: '<p>只有正文</p>',
      headings: [],
      legacyToId: {},
    });
  });
});
