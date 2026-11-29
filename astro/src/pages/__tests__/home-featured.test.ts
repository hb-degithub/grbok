// @vitest-environment node
// 只读源码文本的静态契约测试；node 环境下才能直接用 node:fs（jsdom 会 externalize）。
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * R8 · 首页首屏精选（`docs/superpowers/plans/2026-11-28-reader-experience-and-release.md` §R8）。
 *
 * 页面取数发生在 Astro frontmatter 的模块顶层，不能在 vitest 里直接渲染；因此这里
 * 锁定「实现必须写对的取数与渲染契约」，真实行为（选择、排除、回退、390px 热区）
 * 由专属浏览器验收 `e2e/sci-fi-site/home-featured.spec.ts` 用真实 PocketBase 夹具验证。
 *
 * 契约要点：
 *   1. 只选 `status = "published" && is_featured = true` 的最新一篇（`-published_at`）；
 *   2. 请求 `fields` **不含 `content`**，正文只在详情页拉取；
 *   3. 无精选 / 取数失败 → `null`，Hero 平滑回退原首屏，不留空占位；
 *   4. 首屏只渲染标题、最多两行摘要与 ≥44px 的明确阅读入口；
 *   5. 保留轨道日志视觉识别（OrbitalScene / RequestPath）与紧凑 `/status/` 入口。
 */

const SRC_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const read = (relPath: string) => readFileSync(resolve(SRC_ROOT, relPath), 'utf8');

const files = {
  index: read('pages/index.astro'),
  hero: read('components/home/HomeHero.astro'),
} as const;

/** 取出 `const NAME = '...'` 形式的字符串常量，避免整文件正则误匹配到注释里的同名文字。 */
function stringConstant(source: string, name: string): string | null {
  const match = source.match(new RegExp(`const\\s+${name}\\s*=\\s*'([^']*)'`));
  return match?.[1] ?? null;
}

/** 取 `async function NAME(...) { ... }` 的函数体（按首个 `\n}` 收口，页面里的函数都很短）。 */
function functionBody(source: string, name: string): string | null {
  const start = source.indexOf(`async function ${name}`);
  if (start === -1) return null;
  const end = source.indexOf('\n}', start);
  if (end === -1) return null;
  return source.slice(start, end + 2);
}

describe('R8 首页首屏精选 · SSR 取数契约', () => {
  it('只查已发布精选：status = "published" && is_featured = true，按 -published_at 取最新 1 篇', () => {
    const filter = stringConstant(files.index, 'FEATURED_FILTER');
    expect(filter, 'index.astro 缺少精选查询 filter 常量 FEATURED_FILTER').not.toBeNull();
    expect(filter).toContain('status = "published"');
    expect(filter).toContain('is_featured = true');

    expect(files.index, '精选排序必须复用 R2 的稳定排序 -published_at,-id').toMatch(
      /sort:\s*FEED_SORT|sort:\s*'?-published_at/,
    );
    expect(files.index, '精选只取 1 篇（perPage=1）').toMatch(/perPage:\s*'1'/);
  });

  it('精选请求 fields 不含 content：首屏复用 R2 轻量投影，正文只在详情页拉取', () => {
    const fields = stringConstant(files.index, 'FEATURED_FIELDS');
    expect(fields, 'index.astro 缺少精选字段投影常量 FEATURED_FIELDS').not.toBeNull();
    expect(fields, '精选必须展示标题').toContain('title');
    expect(fields, '精选必须能跳到文章详情').toContain('slug');
    expect(fields, '精选需要摘要').toContain('excerpt');
    expect(fields, '首屏绝不请求正文 content').not.toMatch(/(^|,)\s*content\s*(,|$)/);

    // 请求参数必须真的用上这个投影（防止常量声明了却拉全量字段）。
    expect(files.index).toMatch(/fields:\s*FEATURED_FIELDS/);
  });

  it('取数失败或没有精选时返回 null，由 Hero 回退原首屏，不把首页打成错误页', () => {
    const body = functionBody(files.index, 'fetchFeaturedPost');
    expect(body, 'index.astro 缺少 fetchFeaturedPost()').not.toBeNull();
    expect(body, '精选取数必须有 try/catch 兜底').toContain('catch');
    expect(body, '失败/空精选必须返回 null（而不是抛错或伪造文章）').toContain('return null');

    expect(files.index, '首页仍需保留原列表取数（R2）').toContain('fetchPostFeed');
    expect(files.index, 'Hero 必须收到可为空的 featured').toMatch(/<HomeHero\s+featured=\{featured\}/);
  });

  it('精选与列表/计数并行取数，不给首页 TTFB 叠加串行等待', () => {
    const start = files.index.indexOf('Promise.all([');
    expect(start, '首页应使用 Promise.all 并行取数').toBeGreaterThan(-1);
    const end = files.index.indexOf(']);', start);
    const block = files.index.slice(start, end === -1 ? undefined : end);
    expect(block, '精选取数必须加入首页 Promise.all').toContain('fetchFeaturedPost()');
  });
});

describe('R8 首页首屏精选 · Hero 渲染契约', () => {
  it('只在有精选时渲染首屏精选块，无精选时保留原首屏（标题/CTA/请求链路）', () => {
    const hero = files.hero;
    expect(hero, '精选块必须由 featured 条件渲染').toContain('{featured && (');
    expect(hero, '精选块需要稳定的可测试标识').toContain('data-home-featured="true"');

    // 原首屏内容仍必须在：站点标题、主 CTA、真实请求链路。
    expect(hero).toContain('id="home-hero-title"');
    expect(hero).toContain('浏览全部文章');
    expect(hero).toContain('<RequestPath client:visible />');
    expect(hero).toContain('真实请求链路');
  });

  it('首屏只显示标题、最多两行摘要与明确的阅读入口', () => {
    const hero = files.hero;
    expect(hero, '精选标题链接到文章详情').toMatch(/href=\{`\/posts\/\$\{featured\.slug\}`\}/);
    expect(hero, '阅读入口文案必须明确是「阅读精选」').toContain('阅读精选');
    expect(hero, '摘要必须限制为最多两行').toMatch(/-webkit-line-clamp:\s*2/);

    // 阅读入口点击热区 ≥44px（实际给 48px，留出 1px 边框误差）。
    const ctaCss = hero.slice(hero.indexOf('.orbital-hero__featured-cta'), hero.indexOf('.orbital-hero__cta'));
    expect(ctaCss, '缺少精选阅读入口样式').not.toBe('');
    expect(ctaCss).toMatch(/min-height:\s*(4[4-9]|[5-9]\d)px/);
  });

  it('390px 标题换行不溢出：精选标题允许任意位置断行', () => {
    const idx = files.hero.indexOf('.orbital-hero__featured-title');
    expect(idx, '缺少精选标题样式').toBeGreaterThan(-1);
    const block = files.hero.slice(idx, files.hero.indexOf('.orbital-hero__featured-excerpt'));
    expect(block, '长标题（中文/英文混排）必须允许断行').toContain('overflow-wrap: anywhere');
  });

  it('保留轨道日志视觉识别与紧凑的状态入口链接', () => {
    const hero = files.hero;
    expect(hero, '轨道日志装饰层仍在').toContain('<OrbitalScene />');
    expect(hero, '紧凑状态入口应指向完整状态页').toContain('href="/status/"');
    expect(hero, '状态入口保持紧凑小字（不缺数据、不新开大区块）').toContain('orbital-hero__status-link');
  });
});
