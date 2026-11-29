/**
 * R6 · 稳定的章节链接与文末下一篇 —— 真实浏览器验收。
 *
 * 覆盖需求里只有浏览器能证明的部分：
 *   1. 标题锚点是按内容生成的稳定 slug（中文可读），不再是序号 heading-N；
 *   2. 旧 `#heading-N` 深链仍能定位到同一章节（零高度别名锚点，无 JS 依赖）；
 *   3. 目录点击同步地址栏 hash，并按 prefers-reduced-motion 切换 smooth/auto；
 *   4. 没有推荐候选时文末优雅回退到既有「返回文章列表 / 返回首页」，且不链接草稿。
 *
 * 数据复用 reading-populated 的只读 PB 夹具；仅由
 * `playwright.reading-anchors.config.ts` 运行，主套件下整文件跳过（PB 不可达）。
 */
import { test, expect, type Page } from '@playwright/test';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { installStorage, isMobileProject, themeOf } from './fixtures';

test.skip(
  process.env.R6_ANCHORS_E2E !== '1',
  'R6 锚点用例仅由 e2e/sci-fi-site/playwright.reading-anchors.config.ts 运行（需要已发布文章夹具）',
);

const DATASET = JSON.parse(
  readFileSync(fileURLToPath(new URL('./reading-populated-dataset.json', import.meta.url)), 'utf8'),
) as { publishedPost: { slug: string; title: string } };

const POST_URL = `/posts/${DATASET.publishedPost.slug}`;

/**
 * 夹具正文四个标题的稳定 slug（对外 URL 契约，故意硬编码而不是复用实现函数：
 * 算法回归时这里必须失败，才能证明已分享链接真的断了）。
 */
const STABLE_IDS = ['一轨道与读数', '11-观测窗口', '二评论与互动', '21-审核边界'];
const LEGACY_IDS = ['heading-0', 'heading-1', 'heading-2', 'heading-3'];

function headingTop(page: Page, id: string) {
  return page.evaluate((targetId) => {
    const el = document.getElementById(targetId);
    if (!el) return null;
    return el.getBoundingClientRect().top;
  }, id);
}

test.describe('R6 · 章节锚点', () => {
  test('标题使用可读稳定 slug，并为每个标题保留旧 heading-N 别名', async ({ page }, testInfo) => {
    await installStorage(page, themeOf(testInfo.project.name));
    await page.goto(POST_URL);

    const headings = page.locator('.reveal-content :is(h2,h3)');
    await expect(headings).toHaveCount(STABLE_IDS.length);

    const snapshot = await headings.evaluateAll((elements) =>
      elements.map((element) => {
        const previous = element.previousElementSibling;
        return {
          id: element.id,
          legacyId: previous?.hasAttribute('data-heading-legacy') ? previous.id : '',
          previousHasLegacyMarker: previous?.hasAttribute('data-heading-legacy') ?? false,
        };
      }),
    );

    expect(snapshot.map((item) => item.id)).toEqual(STABLE_IDS);
    expect(snapshot.every((item) => item.previousHasLegacyMarker)).toBe(true);
    expect(snapshot.map((item) => item.legacyId)).toEqual(LEGACY_IDS);

    // 目录 href 必须指向稳定 slug，而不是旧序号。
    // 移动端两份目录岛都会渲染成折叠按钮（面板未展开时没有 <a>），
    // 移动端 href 断言由 reading-populated.spec.ts 的展开用例覆盖。
    if (!isMobileProject(testInfo.project.name)) {
      const tocHrefs = await page
        .locator('aside nav a[data-heading-id]')
        .evaluateAll((links) => links.map((link) => link.getAttribute('href')));
      expect(tocHrefs).toEqual(STABLE_IDS.map((id) => `#${id}`));
    }
  });

  test('旧 #heading-1 深链仍然定位到「1.1 观测窗口」', async ({ page }, testInfo) => {
    await installStorage(page, themeOf(testInfo.project.name));
    await page.goto(`${POST_URL}#heading-1`);

    await expect(page.locator('#heading-1')).toHaveCount(1);
    await expect
      .poll(() => page.evaluate(() => decodeURIComponent(window.location.hash)))
      .toBe('#heading-1');

    // 旧链接落在标题前的零高度别名上；真正的标题应进入视口（不被固定页头盖住）。
    await expect
      .poll(async () => {
        const top = await headingTop(page, '11-观测窗口');
        return typeof top === 'number' && top >= 0 && top < 400;
      })
      .toBe(true);
  });

  test('目录点击更新 hash，并按 prefers-reduced-motion 切 smooth/auto', async ({ page }, testInfo) => {
    test.skip(isMobileProject(testInfo.project.name), '移动端目录收起竞态由 reading-populated.spec.ts 覆盖');

    await installStorage(page, themeOf(testInfo.project.name));
    // 记录 scrollIntoView 的 behavior：断言「减少动效」真的生效，而不是只改 URL。
    await page.addInitScript(() => {
      const target = window as unknown as { __r6ScrollCalls: Array<{ id: string; behavior: string }> };
      target.__r6ScrollCalls = [];
      const original = Element.prototype.scrollIntoView;
      Element.prototype.scrollIntoView = function (this: Element, arg?: boolean | ScrollIntoViewOptions) {
        const behavior =
          typeof arg === 'object' && arg !== null ? String(arg.behavior ?? 'auto') : 'auto';
        target.__r6ScrollCalls.push({ id: this.id, behavior });
        return original.call(this, arg);
      };
    });
    await page.goto(POST_URL);

    // 等目录岛屿真正水合（React 给宿主节点挂 __reactProps$ 之后 onClick 才存在）。
    await page.waitForFunction(() => {
      const link = document.querySelector('aside nav a');
      return !!link && Object.keys(link).some((key) => key.startsWith('__reactProps$'));
    });

    const smoothLink = page.locator('aside').getByRole('link', { name: '一、轨道与读数' });
    await smoothLink.click();
    await expect
      .poll(() => page.evaluate(() => decodeURIComponent(window.location.hash)))
      .toBe('#一轨道与读数');
    await expect
      .poll(() => page.evaluate(() => (window as unknown as { __r6ScrollCalls: Array<{ behavior: string }> }).__r6ScrollCalls.at(-1)?.behavior))
      .toBe('smooth');

    // 模拟系统「减少动态效果」后，第二次点击必须用 auto（立即定位）。
    await page.emulateMedia({ reducedMotion: 'reduce' });
    const instantLink = page.locator('aside').getByRole('link', { name: '二、评论与互动' });
    await instantLink.click();
    await expect
      .poll(() => page.evaluate(() => decodeURIComponent(window.location.hash)))
      .toBe('#二评论与互动');
    await expect
      .poll(() => page.evaluate(() => (window as unknown as { __r6ScrollCalls: Array<{ behavior: string }> }).__r6ScrollCalls.at(-1)?.behavior))
      .toBe('auto');
  });
});

test.describe('R6 · 文末导航', () => {
  test('无推荐候选时回退到返回列表/首页，且绝不链接草稿', async ({ page }, testInfo) => {
    await installStorage(page, themeOf(testInfo.project.name));
    await page.goto(POST_URL);

    // 夹具没有「当前文章 → 其它文章」的 post_tags 关系，推荐为空：
    // 页面应静默降级为既有导航，而不是渲染空块或报错。
    await expect(page.locator('[data-related-posts]')).toHaveCount(0);

    const nav = page.locator('footer nav[aria-label="文章导航"]');
    await expect(nav.getByRole('link', { name: /返回文章列表/ })).toBeVisible();
    await expect(nav.getByRole('link', { name: /返回首页/ })).toBeVisible();

    const draftSlug = 'draft-never-readable';
    const draftLinks = await page.locator(`a[href*="${draftSlug}"]`).count();
    expect(draftLinks, '文末导航不得链接草稿').toBe(0);
  });
});
