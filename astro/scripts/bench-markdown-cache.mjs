#!/usr/bin/env node
/**
 * P1 · SSR 正文 + 目录渲染缓存基准。
 *
 * 夹具：与计划 §1.2 基线一致的「30 个短代码块、5,730 字符」合成文章
 * （基线：无缓存时 renderMarkdown 热身后 15 次渲染中位数 16.08 ms）。
 * 刻意不额外塞 KaTeX 公式：公式会放大 jsdom/DOMPurify 的既有常驻开销，
 * 把缓存本身的收益与内存边界搅在一起。
 *
 * 测量项：
 *   1. 冷渲染（清空缓存后的完整流水线：marked + highlight.js → DOMPurify
 *      → stripDuplicateTitleHeading → injectHeadingIds）的中位数与 P95；
 *   2. 热命中（同文重复请求，直接读缓存）的中位数与 P95；
 *   3. 进程 RSS 峰值（冷渲染 + 热命中阶段）；
 *   4. 缓存自身的内存边界：用合成渲染器（绕过 Markdown/净化管线）填入
 *      256 条 64 KiB 产物，验证条数 / 累计字节双维上限与 RSS 增量。
 *
 * 为什么用 esbuild 先打包一次：src/lib 下是扩展名省略的 TS import，Node 原生
 * ESM 解析不了；这里用仓库已有的 esbuild devDependency 把本地模块打成一个
 * 临时 .mjs（三方包保持 external，避免把 jsdom 打进来）再 import，不新增依赖、
 * 不改动任何构建产物。
 *
 * 用法：cd astro && node scripts/bench-markdown-cache.mjs
 */
import { build } from 'esbuild';
import { mkdir, rm } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = resolve(SCRIPT_DIR, '..');
const BUNDLE_DIR = join(PROJECT_ROOT, 'node_modules', '.cache', 'p1-markdown-bench');
const BUNDLE_FILE = join(BUNDLE_DIR, 'markdown-cache.mjs');

/** 计划基线的夹具口径：30 个代码块 / 5,730 字符。 */
const CODE_BLOCK_COUNT = 30;
const FIXTURE_LENGTH = 5730;
/** 冷渲染次数与计划基线一致（15 次取中位数）。 */
const COLD_ITERATIONS = 15;
/** 热命中迭代次数（缓存命中是微秒级，多跑几轮取中位数更稳）。 */
const WARM_ITERATIONS = 200;
/** 合成填充轮数：大于 MAX_ENTRIES，确保触发淘汰。 */
const FILL_ROUNDS = 256;
/** 每条合成产物的 HTML 体积（64 KiB，接近一篇长文的正文）。 */
const SYNTHETIC_ENTRY_CHARS = 64 * 1024;

/**
 * 合成夹具：30 个短代码块 + 小节标题，最后用中文正文补齐/裁剪到精确 5,730 字符。
 */
function buildFixture() {
  const parts = [
    '# 基准文章：30 个短代码块',
    '',
    '这是一篇用于测量 SSR 渲染吞吐的合成文章，包含围栏代码块、标题与普通段落。',
    '',
  ];

  for (let index = 1; index <= CODE_BLOCK_COUNT; index += 1) {
    parts.push(`## 小节 ${index}`, '');
    parts.push('```js');
    parts.push(`const value${index} = ${index} * 2; // 第 ${index} 段`);
    parts.push('```', '');
    parts.push(`第 ${index} 节正文：一段普通说明文字，用来模拟真实文章的行文长度。`, '');
  }

  let content = parts.join('\n');
  const filler = '基准正文补充说明，用于把合成文章补齐到计划规定的字符数。\n';
  while (content.length < FIXTURE_LENGTH) content += filler;

  return content.slice(0, FIXTURE_LENGTH);
}

function median(values) {
  const sorted = [...values].sort((left, right) => left - right);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0 ? (sorted[middle - 1] + sorted[middle]) / 2 : sorted[middle];
}

function percentile(values, ratio) {
  const sorted = [...values].sort((left, right) => left - right);
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil(sorted.length * ratio) - 1));
  return sorted[index];
}

function formatMs(value) {
  return `${value.toFixed(3)} ms`;
}

function formatMiB(bytes) {
  return `${(bytes / 1024 / 1024).toFixed(1)} MiB`;
}

/** 把本地 TS 模块打成一个可被 Node 直接 import 的临时 ESM 包。 */
async function loadCacheModule() {
  await rm(BUNDLE_DIR, { recursive: true, force: true });
  await mkdir(BUNDLE_DIR, { recursive: true });

  await build({
    entryPoints: [join(PROJECT_ROOT, 'src', 'lib', 'markdown-cache.ts')],
    outfile: BUNDLE_FILE,
    bundle: true,
    format: 'esm',
    platform: 'node',
    target: 'node22',
    packages: 'external',
    logLevel: 'silent',
  });

  return import(`${pathToFileURL(BUNDLE_FILE).href}?t=${Date.now()}`);
}

async function main() {
  const fixture = buildFixture();
  const codeBlockCount = (fixture.match(/^```/gm) ?? []).length / 2;

  if (fixture.length !== FIXTURE_LENGTH || codeBlockCount !== CODE_BLOCK_COUNT) {
    throw new Error(`夹具不符合基线：length=${fixture.length} blocks=${codeBlockCount}`);
  }

  const cacheModule = await loadCacheModule();
  const { PostRenderCache, MAX_ENTRIES, MAX_TOTAL_BYTES, MAX_ENTRY_BYTES, RENDERER_VERSION } =
    cacheModule;

  const post = {
    id: 'bench_post_0001',
    title: '基准文章：30 个短代码块',
    content: fixture,
    status: 'published',
  };

  console.log('P1 · markdown-cache benchmark');
  console.log(`node ${process.version} | RENDERER_VERSION=${RENDERER_VERSION}`);
  console.log(
    `fixture: ${fixture.length} chars / ${codeBlockCount} code blocks | limits: ${MAX_ENTRIES} entries / ${formatMiB(MAX_TOTAL_BYTES)} / ${formatMiB(MAX_ENTRY_BYTES)} per entry`,
  );
  console.log('');

  // 预热：把 marked / highlight.js / DOMPurify 的一次性成本排除在计时之外。
  const cache = new PostRenderCache();
  const renderedHtml = cache.render(post).safeHtml;
  cache.clear();

  let rssPeak = process.memoryUsage().rss;
  const trackRss = () => {
    const rss = process.memoryUsage().rss;
    if (rss > rssPeak) rssPeak = rss;
  };
  trackRss();

  // 1) 冷渲染：每次都清空缓存，走完整流水线。
  const cold = [];
  for (let index = 0; index < COLD_ITERATIONS; index += 1) {
    cache.clear();
    const startedAt = performance.now();
    cache.render(post);
    cold.push(performance.now() - startedAt);
    trackRss();
  }
  const coldRssPeak = rssPeak;

  // 2) 热命中：同文重复请求。
  cache.clear();
  cache.render(post);
  const warm = [];
  for (let index = 0; index < WARM_ITERATIONS; index += 1) {
    const startedAt = performance.now();
    cache.render(post);
    warm.push(performance.now() - startedAt);
  }
  trackRss();
  const warmRssPeak = rssPeak;
  const warmStats = cache.stats;

  // 3) 缓存自身的内存边界：合成渲染器绕过 Markdown/净化管线，
  //    只测「128 条 / 16 MiB」双维上限与 LRU 淘汰本身的内存行为。
  const syntheticCache = new PostRenderCache({
    renderDocument: () => ({
      render: { safeHtml: `<p>${'x'.repeat(SYNTHETIC_ENTRY_CHARS)}</p>`, headings: [], hasMermaid: false },
      degraded: false,
    }),
  });
  const syntheticRssBefore = process.memoryUsage().rss;
  for (let index = 0; index < FILL_ROUNDS; index += 1) {
    syntheticCache.render({ ...post, id: `bench_fill_${String(index).padStart(4, '0')}` });
    trackRss();
  }
  const syntheticRssAfter = process.memoryUsage().rss;
  const syntheticStats = syntheticCache.stats;
  syntheticCache.clear();

  const coldMedian = median(cold);
  const warmMedian = median(warm);
  const speedup = warmMedian > 0 ? coldMedian / warmMedian : Number.POSITIVE_INFINITY;

  console.log('指标                中位数         P95           样本');
  console.log(
    `冷渲染（完整流水线） ${formatMs(coldMedian).padEnd(13)} ${formatMs(percentile(cold, 0.95)).padEnd(13)} ${cold.length}`,
  );
  console.log(
    `热命中（读缓存）     ${formatMs(warmMedian).padEnd(13)} ${formatMs(percentile(warm, 0.95)).padEnd(13)} ${warm.length}`,
  );
  console.log(`加速比              ${speedup.toFixed(1)}x`);
  console.log('');
  console.log(`渲染产物 HTML 长度：${renderedHtml.length} chars`);
  console.log(
    `热命中统计：hits=${warmStats.hits} misses=${warmStats.misses} entries=${warmStats.entries} totalBytes=${warmStats.totalBytes}`,
  );
  console.log(
    `缓存自身上限（合成 ${SYNTHETIC_ENTRY_CHARS / 1024} KiB × ${FILL_ROUNDS} 次）：entries=${syntheticStats.entries} totalBytes=${formatMiB(syntheticStats.totalBytes)} evictions=${syntheticStats.evictions}`,
  );
  console.log(
    `RSS 峰值：冷渲染后 ${formatMiB(coldRssPeak)} / 热命中后 ${formatMiB(warmRssPeak)} / 全程 ${formatMiB(rssPeak)}`,
  );
  console.log(
    `合成填充 RSS 增量：${formatMiB(Math.max(0, syntheticRssAfter - syntheticRssBefore))}（缓存自身 totalBytes=${formatMiB(syntheticStats.totalBytes)}）`,
  );
  console.log('');
  console.log(
    'JSON ' +
      JSON.stringify({
        rendererVersion: RENDERER_VERSION,
        fixture: { chars: fixture.length, codeBlocks: codeBlockCount, htmlChars: renderedHtml.length },
        cold: { iterations: cold.length, medianMs: coldMedian, p95Ms: percentile(cold, 0.95) },
        warm: { iterations: warm.length, medianMs: warmMedian, p95Ms: percentile(warm, 0.95) },
        speedup,
        rss: {
          coldPeakBytes: coldRssPeak,
          warmPeakBytes: warmRssPeak,
          overallPeakBytes: rssPeak,
          syntheticFillDeltaBytes: Math.max(0, syntheticRssAfter - syntheticRssBefore),
        },
        cache: {
          entries: syntheticStats.entries,
          totalBytes: syntheticStats.totalBytes,
          evictions: syntheticStats.evictions,
          skippedOversize: syntheticStats.skippedOversize,
        },
      }),
  );

  if (syntheticStats.entries > MAX_ENTRIES) throw new Error('缓存条数超过 MAX_ENTRIES');
  if (syntheticStats.totalBytes > MAX_TOTAL_BYTES) {
    throw new Error('缓存累计字节超过 MAX_TOTAL_BYTES');
  }
  if (!(warmMedian < coldMedian)) {
    console.warn('警告：热命中中位数没有低于冷渲染，缓存可能未生效');
  }

  await rm(BUNDLE_DIR, { recursive: true, force: true });
}

main().catch((error) => {
  console.error('[bench] 失败:', error);
  process.exitCode = 1;
});
