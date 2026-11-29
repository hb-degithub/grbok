// @vitest-environment node
// 只读源码文本的静态契约；node 环境才能直接使用 node:fs（jsdom 会把 node:fs externalize）。
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

/**
 * B17 标签页装配契约（2026-11-28 计划第 17 项）。
 *
 * 运行时行为由 `lib/__tests__/tag-summary.test.ts` 与隔离 PocketBase 夹具覆盖；
 * 这里只锁定 Astro 模板的装配方式，防止后续改动把并行读取、分页或降级分支改回去：
 *   - 标签列表与文章关系查询必须先并行，且各自 try/catch 降级；
 *   - 当前页标签的总数 / 前三篇来自服务端分组接口，页面不再自行截断 500 条；
 *   - 标签列表分页明确，翻页是真实 `<a href>`（无 JS 也能翻页）；
 *   - 零篇标签仍逐行输出，不按总数过滤；
 *   - 只读汇总 hook 只查询 published，且没有任何写操作。
 */

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(HERE, '../../../..');
const ASTRO_SRC = resolve(REPO_ROOT, 'astro/src');
const read = (absPath: string) => readFileSync(absPath, 'utf8');

const stripComments = (src: string) => src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');

const files = {
  page: read(resolve(ASTRO_SRC, 'pages/tags.astro')),
  lib: read(resolve(ASTRO_SRC, 'lib/tag-summary.ts')),
  hook: read(resolve(REPO_ROOT, 'pb_hooks/tag_summary.pb.js')),
} as const;

const pageCode = stripComments(files.page);

describe('标签页 · 并行读取与各自降级', () => {
  it('标签列表与文章关系两路并行，不是串行 await', () => {
    const parallel = pageCode.match(/Promise\.all\(\s*\[[\s\S]*?\]\s*\)/);
    expect(parallel, '缺少 Promise.all([...]) 并行读取').not.toBeNull();
    expect(parallel?.[0]).toContain('fetchTagPage(');
    expect(parallel?.[0]).toContain('fetchTagPostFallback(');

    // 旧写法：先 await 标签，再 await 500 条关系。
    expect(pageCode).not.toMatch(/const tags = await fetchTags\(\)/);
    expect(pageCode).not.toMatch(/const tagPostMap = await fetchTagPostMap\(\)/);
    expect(pageCode).not.toContain('perPage=200');
  });

  it('两路查询各自 try/catch 返回 error，不把异常抛到页面顶层', () => {
    for (const name of ['fetchTagPage', 'fetchTagPostFallback']) {
      const fn = pageCode.match(new RegExp(`async function ${name}\\([\\s\\S]*?\\n\\}`));
      expect(fn, `未找到 ${name}`).not.toBeNull();
      expect(fn?.[0], `${name} 必须自带 catch 降级`).toContain('catch');
      expect(fn?.[0], `${name} 失败返回 error 字段`).toContain('error');
    }
  });

  it('当前页标签走服务端分组统计，不再本地只取 500 条关系当总数', () => {
    expect(pageCode).toContain('fetchTagSummaries(');
    expect(pageCode).toContain('buildTagIndexRows(');
    expect(pageCode).toMatch(/fetchTagSummaries\(\s*[\w.]*items\.map\(/);
    // 汇总失败时页面展示降级提示，而不是静默显示 0 篇。
    expect(pageCode).toContain('role="alert"');
  });
});

describe('标签页 · 明确分页 + 真实链接', () => {
  it('页码从 ?page= 读取并收敛', () => {
    expect(pageCode).toContain("Astro.url.searchParams.get('page')");
    expect(pageCode).toContain('normalizeTagPage(');
    expect(pageCode).toContain('TAG_INDEX_PER_PAGE');
  });

  it('分页导航使用真实 <a href>，不是 JS 翻页', () => {
    expect(pageCode).toContain('aria-label="标签分页"');
    expect(pageCode).toContain('href={tagPageHref(');
    expect((pageCode.match(/href=\{tagPageHref\(/g) ?? []).length).toBeGreaterThanOrEqual(2);
    expect(pageCode).toContain('rel="prev"');
    expect(pageCode).toContain('rel="next"');
    expect(pageCode).toContain('aria-current="page"');
    // 页面里不挂任何客户端翻页脚本。
    expect(pageCode).not.toContain('<script');
  });

  it('标签查询带稳定排序与最小字段，分页边界不抖动', () => {
    expect(pageCode).toContain('-created,id');
    expect(pageCode).toContain('fields');
    expect(pageCode).toContain("'id,name,slug,description'");
  });
});

describe('标签页 · 零篇保留', () => {
  it('页面按行模型逐条渲染，不按总数过滤', () => {
    expect(pageCode).toMatch(/rows\.map\(/);
    expect(pageCode).not.toMatch(/rows\.filter\(/);
    expect(pageCode).not.toMatch(/total\s*>\s*0\s*\?\s*rows/);
  });

  it('零篇标签仍有入口与「暂无文章」提示', () => {
    expect(pageCode).toContain('/tags/${tag.slug}');
    expect(pageCode).toContain('暂无文章');
    expect(pageCode).toContain('暂无标签');
  });
});

describe('只读汇总 hook', () => {
  it('匿名可读的只读路由，不注册写操作', () => {
    expect(files.hook).toContain("routerAdd('GET', '/api/public/tag-summary'");
    expect(files.hook).not.toMatch(/routerAdd\('(POST|PUT|PATCH|DELETE)'/);
    expect(files.hook).not.toMatch(/saveRecord\(|dao\(\)\.save|INSERT INTO|UPDATE posts|DELETE FROM/);
  });

  it('数据库分组只统计已发布文章，并按 published_at DESC, id DESC 取前三篇', () => {
    expect(files.hook).toContain("p.status = 'published'");
    expect(files.hook).toContain('COUNT(*) OVER (PARTITION BY pt.tag_id)');
    expect(files.hook).toMatch(/ROW_NUMBER\(\) OVER \(\s*PARTITION BY pt\.tag_id\s*ORDER BY p\.published_at DESC, p\.id DESC\s*\)/);
    expect(files.hook).toMatch(/TOP_POSTS = 3/);
    expect(files.hook).toMatch(/WHERE rn <= /);
  });

  it('tagIds 走白名单校验与参数绑定，不拼接用户字符串', () => {
    expect(files.hook).toMatch(/tagIds/);
    expect(files.hook).toMatch(/TAG_ID_PATTERN\s*=\s*\/\^\[A-Za-z0-9_-\]/);
    expect(files.hook).toContain('.bind(');
    expect(files.hook).not.toMatch(/tagIds\s*\+/);
  });
});

describe('tag-summary 模块 · 接口与降级语义', () => {
  it('汇总接口路径与超时预算集中在 lib，页面不重复拼 URL', () => {
    expect(files.lib).toContain("'/api/public/tag-summary'");
    expect(files.lib).toContain('AbortSignal.timeout(');
    expect(files.lib).toContain('TAG_SUMMARY_MAX_IDS');
  });

  it('页面只从 lib 取数，不直接 fetch 汇总接口', () => {
    expect(pageCode).not.toContain('/api/public/tag-summary');
  });
});
