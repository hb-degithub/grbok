// @vitest-environment node
// 只读源码文本的静态契约测试；node 环境下才能直接使用 node:fs（jsdom 会 externalize）。
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';

/**
 * 文章详情页（pages/posts/[slug].astro）纳入科幻简约全站改造的静态契约。
 *
 * 这一层只锁定两类东西：
 *   1. 详情页的真实数据/安全/交互链路没有被「视觉改造」顺手删掉
 *      （fetchPost、公开作者回退、Markdown 渲染 + 净化、heading id、阅读进度、
 *       TOC、评论区、分享、PostActions）；
 *   2. 设计语言统一：结构色走 var(--sf-*)，去掉旧调色板、玻璃、重阴影、
 *      大面积渐变与大圆角；正文无 JS 也可读。
 *
 * 交互行为（点赞/收藏/登录提示）由 PostActions.test.tsx 在 jsdom 中覆盖，
 * 这里不用正则假装验证行为。
 */

function readSource(relPath: string): string {
  // 测试文件位于 src/__tests__/，以 src/ 为基准解析相对路径
  return readFileSync(new URL(`../${relPath}`, import.meta.url), 'utf8');
}

const page = readSource('pages/posts/[slug].astro');
const actions = readSource('components/posts/PostActions.tsx');
// P1：正文 + 目录的渲染流水线从页面搬到 lib/markdown-cache，静态契约需要同时看这两处。
const markdownCache = readSource('lib/markdown-cache.ts');
// B16：作者名片拆成独立组件（水合后补取），字段白名单在数据层收口。
const authorCard = readSource('components/posts/PostAuthorCard.tsx');
const authorCardLib = readSource('lib/public-author-card.ts');

/* ------------------------------------------------------------------ */
/* 源码级岛屿结构解析（R1 复审：交互岛不能嵌套在装饰岛里）             */
/* ------------------------------------------------------------------ */

/** 一个 `client:*` 岛在源码中的区间（含配对标签的全部子内容）。 */
interface IslandRange {
  name: string;
  start: number;
  end: number;
}

/**
 * 扫描 Astro 模板，返回所有 `client:*` 岛的区间。
 *
 * 为什么必须做结构解析而不是字符串包含：`<ScrollReveal client:visible>` 里再放
 * `<PostActions client:visible>` 在 Astro 里是**嵌套岛** —— 内层交互岛要等外层
 * 装饰岛水合后才可用，点赞/收藏因此被装饰动画拖住。原测试只断言「源码里有
 * PostActions」，对这种错误结构完全无感。
 *
 * 解析只需要覆盖本仓库的写法：大写组件名 + `client:*` 指令 + 自闭合或配对。
 * 属主是 `<astro-island>` 的真实 DOM 结构由 E2E 再验一遍。
 */
function findIslandRanges(source: string): IslandRange[] {
  const ranges: IslandRange[] = [];
  const stack: Array<{ name: string; start: number; isIsland: boolean }> = [];
  const tag = /<(\/?)([A-Z][A-Za-z0-9]*)\b([^>]*)>/g;
  let match: RegExpExecArray | null;

  while ((match = tag.exec(source)) !== null) {
    const [raw, closing, name, attrs] = match;
    const end = match.index + raw.length;

    if (closing === '/') {
      let openIndex = -1;
      for (let i = stack.length - 1; i >= 0; i -= 1) {
        if (stack[i]!.name === name) {
          openIndex = i;
          break;
        }
      }
      if (openIndex >= 0) {
        const [open] = stack.splice(openIndex);
        if (open!.isIsland) ranges.push({ name: open!.name, start: open!.start, end });
      }
      continue;
    }

    const isIsland = /\bclient:/.test(attrs);
    // 自闭合：属性区以 `/` 结尾（`<PostActions … client:visible />`）。
    if (/\/\s*$/.test(attrs)) {
      if (isIsland) ranges.push({ name, start: match.index, end });
      continue;
    }
    stack.push({ name, start: match.index, isIsland });
  }

  return ranges;
}

/** 找出被另一个岛完整包住的岛（内层岛在源码区间上落在外层岛区间内）。 */
function findNestedIslands(source: string): Array<{ outer: string; inner: string }> {
  const ranges = findIslandRanges(source);
  const nested: Array<{ outer: string; inner: string }> = [];
  for (const outer of ranges) {
    for (const inner of ranges) {
      if (outer === inner) continue;
      if (inner.start > outer.start && inner.end <= outer.end) {
        nested.push({ outer: outer.name, inner: inner.name });
      }
    }
  }
  return nested;
}

/** 改造前的冷暖撞色调色板：改造后只允许石墨 + 冷灰 + 单一青色令牌。 */
const LEGACY_PALETTE =
  /\b(?:bg|text|border|from|via|to|ring|outline|divide|placeholder|fill|stroke|shadow)-(?:zinc|neutral|stone|slate|gray|grey|teal|cyan|indigo|violet|purple|emerald|sky|blue)-\d{2,3}/;

/** 规格明确要移除/避免的视觉手段。 */
const FORBIDDEN_VISUALS: Array<{ label: string; pattern: RegExp }> = [
  { label: '玻璃拟态 backdrop-blur', pattern: /backdrop-blur/ },
  { label: '玻璃工具类', pattern: /(?:class|className)="[^"]*\bglass(?:-strong|-overlay)?\b/ },
  { label: '重阴影 shadow-(xs|sm|md|lg|xl|2xl)', pattern: /\bshadow-(?:xs|sm|md|lg|xl|2xl)\b/ },
  { label: '任意值阴影 shadow-[', pattern: /shadow-\[/ },
  { label: 'CSS box-shadow', pattern: /box-shadow\s*:/ },
  { label: '大面积渐变', pattern: /(?:bg-gradient-to-|linear-gradient|radial-gradient)/ },
  { label: '大圆角 rounded-(md|lg|xl|2xl|3xl)', pattern: /\brounded-(?:md|lg|xl|2xl|3xl)\b/ },
  { label: '旧卡片类 card', pattern: /\bcard\b/ },
  { label: '旧按钮工具类（primary / ghost）', pattern: /\bbtn-(?:primary|ghost)\b/ },
  { label: '旧主题覆写 dark:', pattern: /dark:(?:bg|text|border)-/ },
];

describe('文章详情页 · 数据与安全链路', () => {
  it('保留 SSR fetchPost；作者名片由同一次 posts 查询提供，不再串行等待第二次请求', () => {
    for (const token of [
      'async function fetchPost',
      'cachedFetchJson',
      'expand=author',
      'status="published"',
      'AbortSignal.timeout(3000)',
    ]) {
      expect(page, `详情页数据链路丢失：${token}`).toContain(token);
    }

    // B16：可公开作者名/头像由 pb_hooks/public_author.pb.js 在 posts 响应里补
    // （record.mergeExpand），页面只读 post.expand.author，不得再 await 第二次请求。
    expect(page, '正文不得再串行等待第二次作者请求').not.toContain('/api/public/authors/');
    expect(page, '页面不得再自己拼作者回退 URL').not.toMatch(/await[\s\S]{0,160}?public\/authors/);
    expect(page, '合并数据从 expand 读取').toContain('post.expand?.author');
    expect(page).toContain("import PostAuthorCard from '../../components/posts/PostAuthorCard'");
    expect(page).toMatch(/<PostAuthorCard\b[^>]*\bauthor=\{post\.expand\?\.author[^>]*>/);
    expect(page).toMatch(/<PostAuthorCard\b[^>]*\bauthorId=\{post\.author[^>]*>/);
    expect(page, '作者名片必须自己独立水合，不能拖住正文').toMatch(
      /<PostAuthorCard\b[^>]*\bclient:/,
    );
  });

  it('作者名片只消费 name/avatar 白名单字段（不含 email/role/level）', () => {
    expect(authorCardLib).toContain('PUBLIC_AUTHOR_CARD_FIELDS');
    expect(authorCardLib).toMatch(/PUBLIC_AUTHOR_CARD_FIELDS\s*=\s*\['name',\s*'avatar'\]/);
    for (const source of [authorCard, authorCardLib]) {
      expect(source).not.toMatch(/\bauthor\??\.(?:email|role|level|username)\b/);
    }
  });

  it('正文经 renderMarkdown（Markdown 解析 + 净化）后才交给 set:html（P1 走 SSR 渲染缓存）', () => {
    // P1：页面不再自己跑渲染管线，正文 / 目录统一由 lib/markdown-cache 产出；
    // 底层仍是 renderMarkdown（marked + DOMPurify），一致性由 markdown-cache 单测锁定。
    expect(page).toContain("import { renderPostWithCache } from '../../lib/markdown-cache'");
    expect(page).toContain('renderPostWithCache(post)');
    expect(page).toMatch(/set:html=\{safeContent\}/);
    expect(page, '不得把未净化的 post.content 直接注入').not.toMatch(/set:html=\{post\.content\}/);
    // 页面不得绕过缓存层直接渲染，也不得直接调用共用净化器
    expect(page).not.toContain('renderMarkdown(post.content)');
    expect(page).not.toContain('sanitizeHtml(post.content)');
    expect(markdownCache).toContain("from './markdown'");
  });

  it('为 h2/h3 注入稳定 slug 与旧锚点别名供 TOC 使用（R6）', () => {
    // 解析/注入逻辑收口到 lib/post-headings；P1 后由 lib/markdown-cache 的渲染
    // 流水线调用，页面只消费缓存结果。稳定 slug、重名去重与旧 #heading-N 兼容
    // 由 post-headings 单测覆盖。
    expect(markdownCache).toContain("import { injectHeadingIds, type PostHeading } from './post-headings'");
    expect(markdownCache).toContain('injectHeadingIds(html)');
    expect(page).toContain('const headings = renderedPost?.headings ?? [];');
    expect(page, '旧序号锚点不应在页面里重新生成').not.toContain('`heading-${headingIndex++}`');
  });

  it('文末相关文章来自 SSR 已发布过滤，失败静默降级为空（R6）', () => {
    expect(page).toContain(
      "import { fetchRelatedPosts, type RelatedPostLink } from '../../lib/related-posts'",
    );
    expect(page).toContain(
      'const relatedPosts: RelatedPostLink[] = post ? await fetchRelatedPosts(post, {}, 1) : [];',
    );
    // 只有拿到候选才渲染续读块；否则回退到既有的返回列表/首页导航。
    expect(page).toContain('{relatedPosts.length > 0 && (');
    expect(page).toContain('href={`/posts/${related.slug}`}');
    expect(page).toContain('data-related-posts');
  });

  it('正文渲染与作者名片解耦：名片失败/超时只落在名片自己的固定占位（B16）', () => {
    // 页面在渲染正文前只等待 fetchPost 这一次 SSR 取数；作者名片由组件在水合后
    // 补取，失败静默（行为由 PostAuthorCard.test.tsx 覆盖）。
    const renderIndex = page.indexOf('renderPostWithCache(post)');
    expect(renderIndex).toBeGreaterThan(-1);
    expect(page.indexOf('PostAuthorCard'), '名片必须在正文渲染决策之后').toBeGreaterThan(
      renderIndex,
    );

    // 不得出现「取文章 → await 作者 → 再渲染」的串行结构，也不得再吞掉作者异常。
    expect(page).not.toMatch(/await\s+cachedFetchJson<[^>]*author/i);
    expect(page).not.toContain('作者信息只是装饰');
  });
});

describe('文章详情页 · 结构与会话组件', () => {
  it('保留阅读进度、评论区、分享与 PostActions 交互岛', () => {
    for (const token of [
      "import ReadingProgress from '../../components/effects/ReadingProgress'",
      '<ReadingProgress client:visible />',
      "import CommentSection from '../../components/comments/CommentSection'",
      '<CommentSection postId={post.id} client:visible />',
      "import ShareButton from '../../components/ui/ShareButton'",
      '<ShareButton client:visible />',
      "import PostActions from '../../components/posts/PostActions'",
      '<PostActions postId={post.id} initialLikes={post.likes ?? 0} client:visible />',
    ]) {
      expect(page, `详情页交互岛丢失：${token}`).toContain(token);
    }
  });

  it('Mermaid 岛屿按需挂载：只有正文含图表时才渲染', () => {
    expect(page).toContain("import MermaidRenderer from '../../components/posts/MermaidRenderer'");
    // P1：mermaid 探测随渲染产物一起缓存，页面只读缓存里的布尔值
    expect(page).toContain('const hasMermaid = renderedPost?.hasMermaid ?? false;');
    expect(markdownCache).toContain('hasMermaid: injected.html.includes(\'class="mermaid"\')');
    expect(page).toMatch(/\{hasMermaid && <MermaidRenderer client:idle \/>\}/);
  });

  it('保留 TOC 的移动端与桌面侧栏两处渲染', () => {
    expect(page).toContain("import TableOfContents from '../../components/posts/TableOfContents'");
    expect(page.match(/<TableOfContents\b/g)).toHaveLength(2);
    expect(page.match(/headings=\{headings\}/g)).toHaveLength(2);
    expect(page).toContain('lg:hidden');
    expect(page).toMatch(/hidden[^"]*lg:block/);
  });

  it('交互岛不嵌套：PostActions 必须独立水合，不能被装饰岛包住', () => {
    // 不要求页面保留 ScrollReveal —— 「有 ScrollReveal」不是契约；
    // 契约是任何 client:* 岛都不能嵌套在另一个 client:* 岛里。
    expect(
      findNestedIslands(page),
      '存在嵌套客户端岛：内层交互岛（点赞/收藏）要等外层装饰岛水合后才可用',
    ).toEqual([]);
    expect(page, 'PostActions 必须以 client:* 指令独立渲染').toMatch(
      /<PostActions\b[^>]*\bclient:/,
    );
  });

  it('标题/顶部返回/正文/文末导航不在任何客户端岛内（无 JS 与慢网首帧可读）', () => {
    const ranges = findIslandRanges(page);
    const targets: Array<[string, string]> = [
      ['顶部返回链接', 'class="mb-8 inline-flex'],
      ['文章标题与元信息', 'class="post-hero'],
      ['正文容器', 'class="prose reveal-content'],
      ['文末导航', 'aria-label="文章导航"'],
    ];

    for (const [label, needle] of targets) {
      const index = page.indexOf(needle);
      expect(index, `${label} 的标记不存在：${needle}`).toBeGreaterThan(-1);
      const container = ranges.find((range) => index >= range.start && index < range.end);
      expect(
        container,
        `${label} 被包在客户端岛 ${container?.name ?? ''} 内：无 JS / 慢网首帧会被隐藏`,
      ).toBeUndefined();
    }
  });

  it('正文仍挂在 .prose 上，真实内容通过 set:html 注入', () => {
    expect(page).toContain('class="prose reveal-content');
    expect(page).toMatch(/set:html=\{safeContent\}/);
  });
});

describe('文章详情页 · 正文无 JS 可读', () => {
  it('隐藏动效由 JS 添加的 .is-reveal-ready 门控，而不是默认透明', () => {
    expect(page).toContain('.reveal-content.is-reveal-ready > div > *');
    // 不能存在不加门控、直接把正文透明度归零的规则
    expect(page).not.toMatch(/\.reveal-content\s*>\s*div\s*>\s*\*\s*\{[^}]*opacity:\s*0/);
    expect(page).not.toMatch(/class="[^"]*\bopacity-0\b/);
  });

  it('保留减少动效偏好：prefers-reduced-motion 下直接可见', () => {
    expect(page).toContain('@media (prefers-reduced-motion: reduce)');
    expect(page).toContain('.reveal-content.is-reveal-ready > div > *.revealed');
  });
});

describe('文章详情页 · 科幻视觉契约', () => {
  it('结构色统一走 --sf-* 令牌，并保留等宽短标签/编号', () => {
    const sfCount = (page.match(/var\(--sf-/g) ?? []).length;
    expect(sfCount, '详情页 --sf-* 令牌使用过少').toBeGreaterThan(20);
    for (const label of [
      'font-mono',
      'uppercase',
      'Article / 01',
      'Body / 02',
      'React / 03',
      'Comments / 04',
      'Contents / 目录',
    ]) {
      expect(page, `缺少等宽短标签/编号：${label}`).toContain(label);
    }
  });

  it.each(FORBIDDEN_VISUALS)('详情页不引入 $label', ({ pattern }) => {
    expect(page).not.toMatch(pattern);
  });

  it('详情页不再使用旧调色板（zinc/teal/…）', () => {
    const hit = page.match(LEGACY_PALETTE);
    expect(hit?.[0] ?? null, `详情页仍含旧调色板：${hit?.[0]}`).toBeNull();
  });

  it('内容主标题仍是唯一的 h1，且来自 post.title', () => {
    expect(page.match(/<h1\b/g)).toHaveLength(1);
    expect(page).toMatch(/<h1[^>]*>[\s\S]{0,200}?\{post\.title\}/);
  });

  it('封面使用细线框，无重阴影', () => {
    expect(page).toContain('post-cover');
    expect(page).toMatch(/class="post-cover[^"]*border border-\[var\(--sf-line\)\]/);
  });

  it('底部返回链接清晰：列表 + 首页入口与文章导航语义', () => {
    expect((page.match(/返回文章列表/g) ?? []).length).toBeGreaterThanOrEqual(3);
    expect(page).toContain('aria-label="文章导航"');
    expect(page).toContain('返回首页');
    expect(page).toContain('min-h-11');
  });

  it('not found 空态使用统一细线风格，不复用旧按钮令牌', () => {
    for (const token of ['Not Found / 404', '文章不存在', '该文章可能已被删除']) {
      expect(page, `空态丢失：${token}`).toContain(token);
    }
  });
});

describe('PostActions · 科幻视觉层（行为由组件测试守护）', () => {
  it('按钮只使用 --sf-* 令牌并保持 min-h-11 触控高度', () => {
    expect(actions).toContain('var(--sf-');
    expect(actions).toContain('min-h-11');
    expect(actions).not.toMatch(LEGACY_PALETTE);
    expect(actions).not.toMatch(/dark:/);
  });

  it.each(FORBIDDEN_VISUALS)('PostActions 不引入 $label', ({ pattern }) => {
    expect(actions).not.toMatch(pattern);
  });

  it('保留登录态判断、postService 调用、aria-pressed 与错误提示', () => {
    for (const token of [
      'export default function PostActions',
      'getPocketBase',
      'postService.likePost',
      'postService.unlikePost',
      'postService.bookmarkPost',
      'postService.unbookmarkPost',
      'aria-pressed={isLiked}',
      'aria-pressed={isBookmarked}',
      'role="status"',
      'role="alert"',
      '请先登录后再点赞或收藏',
      '操作过于频繁，请稍后再试',
      '点赞失败，请稍后再试',
      '收藏失败，请稍后再试',
    ]) {
      expect(actions, `PostActions 契约丢失：${token}`).toContain(token);
    }
  });
});
