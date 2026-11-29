#!/usr/bin/env node
/**
 * B14 / 计划第 14 项：文章列表「只取卡片字段」基准（本地 mock，非生产测量）。
 *
 * 目的：在改动前后能量化对比客户端列表请求的响应体积，以及「拿到压缩响应 → 第一张
 * 卡片可渲染」这条链路的耗时；同时验证投影没有改变卡片显示（阅读时长 / 链接 / 封面 /
 * 日期 / 摘要 / 标签）。
 *
 * 三个待比较的响应形态（都是同一批 mock 文章、同一个排序）：
 *   1. baseline   —— 改造前 `usePosts` 的请求：不带 `fields`、`expand=author`。
 *                    PocketBase 返回集合全部字段（正文 + views + seo_* + 时间戳…）；
 *                    作者展开对匿名读者恒为空（users viewRule 只允许本人/管理员），
 *                    所以这里不虚构 expand 内容，只按「空展开」建模。
 *   2. cards       —— 本次改造后的请求：`fields = POST_CARD_FIELDS`（直接从
 *                    `astro/src/hooks/usePocketBase.ts` 导入，避免基准与实现漂移）。
 *   3. cards-nocontent —— 反事实对照：同样的卡片字段但**不取正文**。用来量化
 *                    「保留既有阅读时长口径」需要多少字节——阅读时长按 JS 字符串
 *                    `.length / 300` 计算，PocketBase 的 `fields` 不能返回长度。
 *
 * 第一张卡片时间（`firstCard`）：解压 mock 响应 → JSON.parse → 投影 → 用真实
 * `PostCard` 组件做一次 `renderToStaticMarkup`。**不含**网络 RTT、浏览器布局/绘制、
 * CDN 压缩协商，也不是生产数据；只在单进程内比较两种响应形态的相对开销。
 *
 * 用法：
 *   node scripts/bench-post-list.mjs            # 人类可读表格
 *   node scripts/bench-post-list.mjs --json     # 只输出 JSON
 *   node scripts/bench-post-list.mjs --iterations=60
 */

import { mkdir, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import zlib from 'node:zlib';

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(SCRIPT_DIR, '..');
const ASTRO_DIR = path.join(REPO_ROOT, 'astro');
const TMP_DIR = path.join(ASTRO_DIR, '.bench-post-list.tmp');

const HOME_PAGE_SIZE = 6;
const LIST_PAGE_SIZE = 10;
const WARMUP = 5;

const args = process.argv.slice(2);
const asJson = args.includes('--json');
const iterationsArg = args.find((arg) => arg.startsWith('--iterations='));
const ITERATIONS = Math.max(
  5,
  Number.parseInt(iterationsArg?.split('=')[1] ?? '40', 10) || 40,
);

/**
 * 中文正文：模拟真实文章（比 Lorem 更接近中文博客的压缩率）。
 *
 * 用确定性的字符池拼接，让每段文字互不相同——若各篇复用同一段话，
 * gzip/brotli 会把体积压到真实文章远达不到的程度，基准就没有参考价值。
 */
const HANZI_POOL =
  '的是一了在人有我他这为之大来以个中上们到说国和地也子时道出而要于就下得可你年生自会那后能对着事其里所去行过家十用发天如然作方成者多日都三小军二无同么经法当起与好看学进种将还分此心前面又定见只主没公从';
const WORDS = [
  '列表页', '首屏', '投影', '阅读时长', '压缩', '响应', '缓存', '水合', '字段', '分页',
  '标签', '封面', '摘要', '正文', '接口', '渲染', '体积', '基准', '浏览器', '服务端',
];

function pseudoRandom(seed) {
  let state = (seed * 2654435761) >>> 0;
  return () => {
    state = (state * 1664525 + 1013904223) >>> 0;
    return state / 0xffffffff;
  };
}

function paragraph(seed) {
  const random = pseudoRandom(seed + 1);
  const parts = [];
  for (let i = 0; i < 4; i += 1) {
    parts.push(WORDS[Math.floor(random() * WORDS.length)]);
    for (let j = 0; j < 6; j += 1) {
      parts.push(HANZI_POOL[Math.floor(random() * HANZI_POOL.length)]);
    }
    parts.push('，');
  }
  parts.push('。');
  return `第 ${seed} 段：${parts.join('')}`;
}

/** 生成一篇 mock 文章：既有 PocketBase `posts` 集合字段，也有卡片不用的字段。 */
function mockPost(index) {
  const id = `post_${String(index).padStart(3, '0')}`;
  const longTail = index === 2 ? 3 : 1; // 一篇长文，验证压缩后的体积差异
  const contentLength = index === 10 ? 0 : 900 * longTail; // 一篇空正文
  const chunks = [];
  for (let i = 0, total = 0; total < contentLength; i += 1) {
    // 种子必须是数字：`'0-0' * n` 会得到 NaN → 所有段落同源，压缩率会失真。
    const text = paragraph(index * 1000 + i);
    chunks.push(text);
    total += text.length;
  }
  const body = chunks.join('').slice(0, contentLength);
  const publishedAt = new Date(Date.UTC(2026, 0, 20 - index, 3, 4, 5)).toISOString();
  return {
    collectionId: 'pbc_posts_0001',
    collectionName: 'posts',
    id,
    title: `列表投影基准文章 ${index + 1}：只取卡片字段`,
    slug: `bench-post-${index + 1}`,
    content: body,
    excerpt: '摘要用于验证卡片仍然渲染两行导语，同时不把正文带进列表响应。',
    cover: index % 3 === 0 ? '' : `https://cdn.example.com/covers/${id}.webp`,
    status: 'published',
    author: 'user_0001',
    published_at: publishedAt,
    views: 100 + index,
    is_pinned: index === 0,
    is_featured: false,
    seo_title: `SEO 标题 ${index}`,
    seo_description: 'SEO 描述：列表页并不渲染，属于典型的多余字段。',
    seo_keywords: 'astro,pocketbase,performance',
    reading_time: 0,
    is_ai: false,
    created: publishedAt,
    updated: publishedAt,
  };
}

const DATASET = Array.from({ length: 12 }, (_, index) => mockPost(index));

function pick(record, fields) {
  const out = {};
  for (const field of fields) {
    if (record[field] !== undefined) out[field] = record[field];
  }
  return out;
}

function listPayload(records, size, fields) {
  const items = records.slice(0, size);
  return {
    page: 1,
    perPage: size,
    totalItems: DATASET.length,
    totalPages: Math.ceil(DATASET.length / size),
    items: fields ? items.map((record) => pick(record, fields)) : items,
  };
}

const gzip = (buffer) => zlib.gzipSync(buffer, { level: 9 });
const brotli = (buffer) => zlib.brotliCompressSync(buffer, {
  params: {
    [zlib.constants.BROTLI_PARAM_QUALITY]: 11,
    [zlib.constants.BROTLI_PARAM_SIZE_HINT]: buffer.length,
  },
});

function percentile(sorted, ratio) {
  if (sorted.length === 0) return 0;
  const index = Math.min(sorted.length - 1, Math.ceil(ratio * sorted.length) - 1);
  return sorted[Math.max(0, index)];
}

function summarize(samples) {
  const sorted = [...samples].sort((left, right) => left - right);
  return {
    median: percentile(sorted, 0.5),
    p95: percentile(sorted, 0.95),
    min: sorted[0] ?? 0,
  };
}

/** 用真实 PostCard 把一条投影/完整记录渲染成首份 HTML。 */
function renderFirstCard(moduleExports, cardPost) {
  return moduleExports.renderToStaticMarkup(
    moduleExports.PostCard({ post: cardPost, index: 0, ordinal: 1 }),
  );
}

/** 从渲染结果里抽出用来比对「显示没变」的卡片事实。 */
function cardFacts(markup) {
  const text = markup.replace(/<[^>]+>/g, ' ');
  return {
    minutes: (text.match(/(\d+) 分钟阅读/)?.[1] ?? '') + ' 分钟阅读',
    href: markup.match(/href="([^"]+)"/)?.[1] ?? '',
    hasCover: markup.includes('<img'),
    datetime: markup.match(/datetime="([^"]+)"/)?.[1] ?? '',
    excerpt: markup.includes('摘要用于验证卡片仍然渲染'),
    title: markup.includes('列表投影基准文章'),
  };
}

async function loadRenderer() {
  const require = createRequire(path.join(ASTRO_DIR, 'package.json'));
  let esbuild;
  try {
    esbuild = require('esbuild');
  } catch {
    throw new Error('需要 astro/node_modules/esbuild（先执行 cd astro && npm ci）');
  }

  await rm(TMP_DIR, { recursive: true, force: true });
  await mkdir(TMP_DIR, { recursive: true });
  const outfile = path.join(TMP_DIR, 'entry.mjs');

  // 打包真实的 PostCard / 投影函数 / 字段常量；node_modules 走外部依赖，
  // 保证 React 单例与 astro 项目一致（否则 hooks 会报双 React 实例）。
  await esbuild.build({
    stdin: {
      contents: `
        export { default as PostCard } from './src/components/posts/PostCard.tsx';
        export { renderToStaticMarkup } from 'react-dom/server';
        export { toFeedItem } from './src/lib/posts-feed.ts';
        export { POST_CARD_FIELDS } from './src/hooks/usePocketBase.ts';
      `,
      resolveDir: ASTRO_DIR,
      loader: 'tsx',
      sourcefile: 'bench-entry.tsx',
    },
    outfile,
    bundle: true,
    format: 'esm',
    platform: 'node',
    jsx: 'automatic',
    packages: 'external',
    define: { 'import.meta.env': '{}' },
    logLevel: 'silent',
  });

  return { module: await import(pathToFileURL(outfile).href), outfile };
}

async function main() {
  const { module, outfile } = await loadRenderer();

  const cardFields = module.POST_CARD_FIELDS.split(',');
  const slimFields = cardFields.filter((field) => field !== 'content');

  /** 三种响应形态（home / list 两页）＋ 投影后的岛屿状态。 */
  const variants = [
    { key: 'baseline', label: '改造前：全字段 + expand=author', fields: null },
    { key: 'cards', label: '本次：POST_CARD_FIELDS（含正文，量阅读时长）', fields: cardFields },
    { key: 'cards-nocontent', label: '反事实：卡片字段但不取正文', fields: slimFields },
  ];

  const MOCK_BASE = 'http://127.0.0.1:8090/api/collections/posts/records';
  const mockUrl = (size, extra) =>
    `${MOCK_BASE}?filter=${encodeURIComponent('status = "published"')}&sort=${encodeURIComponent('-published_at,-id')}` +
    `&page=1&perPage=${size}${extra}`;
  const report = {
    generatedAt: new Date().toISOString(),
    note: '本地 mock 基准：不含网络 RTT、浏览器布局/绘制与 CDN 压缩协商；非生产测量。',
    iterations: ITERATIONS,
    dataset: { posts: DATASET.length, totalContentChars: DATASET.reduce((sum, post) => sum + post.content.length, 0) },
    pages: {},
    projections: {},
    parity: {},
  };

  // ---------- 体积 ----------
  for (const [sizeKey, size] of [['home', HOME_PAGE_SIZE], ['list', LIST_PAGE_SIZE]]) {
    const rows = [];
    for (const variant of variants) {
      const payload = listPayload(DATASET, size, variant.fields);
      const raw = Buffer.from(JSON.stringify(payload));
      const query = variant.key === 'baseline'
        ? mockUrl(size, '&expand=author')
        : mockUrl(size, `&fields=${encodeURIComponent((variant.fields ?? cardFields).join(','))}`);
      rows.push({
        key: variant.key,
        label: variant.label,
        url: query.replace('http://127.0.0.1:8090', ''),
        rawBytes: raw.length,
        gzipBytes: gzip(raw).length,
        brotliBytes: brotli(raw).length,
        payload,
        raw,
      });
    }
    const baseline = rows.find((row) => row.key === 'baseline');
    for (const row of rows) {
      row.vsBaselineGzipPct = baseline.gzipBytes
        ? ((row.gzipBytes - baseline.gzipBytes) / baseline.gzipBytes) * 100
        : 0;
      row.vsBaselineRawPct = baseline.rawBytes
        ? ((row.rawBytes - baseline.rawBytes) / baseline.rawBytes) * 100
        : 0;
    }
    report.pages[sizeKey] = {
      perPage: size,
      variants: rows.map(({ payload: _payload, raw: _raw, ...rest }) => rest),
    };
  }

  // ---------- 投影后状态（进入岛屿 props / 不进入首份 HTML） ----------
  for (const [sizeKey, size] of [['home', HOME_PAGE_SIZE], ['list', LIST_PAGE_SIZE]]) {
    const items = DATASET.slice(0, size).map(module.toFeedItem);
    const raw = Buffer.from(JSON.stringify(items));
    report.projections[sizeKey] = {
      items: items.length,
      rawBytes: raw.length,
      gzipBytes: gzip(raw).length,
      contentLeaked: items.some((item) => 'content' in item),
      readingLengthPresent: items.every((item) => typeof item.contentLength === 'number'),
    };
  }

  // ---------- 第一张卡片时间（本地 mock：解压 → 解析 → 投影 → SSR 标记） ----------
  const measure = (run) => {
    for (let i = 0; i < WARMUP; i += 1) run();
    const samples = [];
    let last = undefined;
    for (let i = 0; i < ITERATIONS; i += 1) {
      const start = performance.now();
      last = run();
      samples.push(performance.now() - start);
    }
    return { stats: summarize(samples), last };
  };

  for (const [sizeKey, size] of [['home', HOME_PAGE_SIZE], ['list', LIST_PAGE_SIZE]]) {
    for (const variant of variants) {
      if (variant.key === 'cards-nocontent') continue; // 无法渲染真实分钟数，不参与计时
      const payload = listPayload(DATASET, size, variant.fields);
      const compressed = gzip(Buffer.from(JSON.stringify(payload)));
      const shouldProject = variant.key !== 'baseline';
      const toCard = (record) => (shouldProject ? module.toFeedItem(record) : record);

      // 阶段 1：压缩响应 → 卡片可渲染数据（解压 + JSON 解析 + 投影）
      const parseStage = () => {
        const parsed = JSON.parse(zlib.gunzipSync(compressed).toString('utf8'));
        return toCard(parsed.items[0]);
      };
      const parsedFirst = parseStage();
      // 阶段 2：数据 → 第一张卡片的 SSR 标记
      const renderStage = () => renderFirstCard(module, parsedFirst);
      // 合计：模拟「拿到响应 → 第一张卡片可渲染」的整条链路
      const pipeline = () => renderFirstCard(module, parseStage());

      const parse = measure(parseStage);
      const render = measure(renderStage);
      const total = measure(pipeline);

      const entry = report.pages[sizeKey].variants.find((row) => row.key === variant.key);
      entry.firstCard = {
        medianMs: Number(total.stats.median.toFixed(3)),
        p95Ms: Number(total.stats.p95.toFixed(3)),
        minMs: Number(total.stats.min.toFixed(3)),
        parseMedianMs: Number(parse.stats.median.toFixed(3)),
        renderMedianMs: Number(render.stats.median.toFixed(3)),
      };
      entry.firstCardMarkup = total.last;
    }
  }

  // ---------- 显示一致性：改造前后同一篇文章必须给出同样的卡片事实 ----------
  const firstPage = DATASET.slice(0, LIST_PAGE_SIZE);
  const baselineFacts = firstPage.map((record) =>
    cardFacts(renderFirstCard(module, record)),
  );
  const cardFactsProjected = firstPage.map((record) =>
    cardFacts(renderFirstCard(module, module.toFeedItem(record))),
  );
  const mismatches = baselineFacts
    .map((facts, index) => ({ facts, next: cardFactsProjected[index], index }))
    .filter(({ facts, next }) => JSON.stringify(facts) !== JSON.stringify(next))
    .map(({ facts, next, index }) => ({ index, baseline: facts, cards: next }));

  report.parity = {
    checkedCards: firstPage.length,
    identical: mismatches.length === 0,
    mismatches,
    sampleMinutes: baselineFacts.slice(0, 4).map((facts) => facts.minutes),
  };

  // ---------- 输出 ----------
  if (asJson) {
    console.log(JSON.stringify(report, null, 2));
    await rm(outfile, { force: true });
    await rm(TMP_DIR, { recursive: true, force: true });
    return;
  }

  const kb = (bytes) => `${(bytes / 1024).toFixed(2)} KB`;
  console.log('B14 列表投影基准（本地 mock，非生产）');
  console.log(`数据集：${DATASET.length} 篇 mock 文章，正文合计 ${report.dataset.totalContentChars} 字符`);
  console.log(`字段常量：POST_CARD_FIELDS = ${module.POST_CARD_FIELDS}`);
  console.log('');

  for (const [sizeKey, size] of [['home', HOME_PAGE_SIZE], ['list', LIST_PAGE_SIZE]]) {
    console.log(`== ${sizeKey === 'home' ? '首页' : '列表页'} ${size} 篇（压缩后响应字节）==`);
    console.log('variant    | raw        | gzip       | brotli     | gzip vs 改造前 | firstCard median/p95（解析+渲染）');
    for (const row of report.pages[sizeKey].variants) {
      const firstCard = row.firstCard
        ? `${row.firstCard.medianMs.toFixed(2)} / ${row.firstCard.p95Ms.toFixed(2)} ms（解压解析 ${row.firstCard.parseMedianMs.toFixed(2)} + 渲染 ${row.firstCard.renderMedianMs.toFixed(2)}）`
        : '—（无法给出真实分钟数）';
      console.log(
        `${row.key.padEnd(16)} | ${kb(row.rawBytes).padEnd(10)} | ${kb(row.gzipBytes).padEnd(10)} | ${kb(row.brotliBytes).padEnd(10)} | ${`${row.vsBaselineGzipPct >= 0 ? '+' : ''}${row.vsBaselineGzipPct.toFixed(1)}%`.padEnd(14)} | ${firstCard}`,
      );
    }
    const projection = report.projections[sizeKey];
    console.log(
      `投影后状态（岛屿 props，不含正文）：${kb(projection.rawBytes)} raw / ${kb(projection.gzipBytes)} gzip；` +
        `正文外泄=${projection.contentLeaked}；contentLength 齐全=${projection.readingLengthPresent}`,
    );
    console.log('');
  }

  console.log('显示一致性（改造前完整记录 vs 本次投影，共 10 张卡片）：');
  console.log(
    report.parity.identical
      ? `  ✅ 完全一致（分钟数示例：${report.parity.sampleMinutes.join('、')}；链接 / 封面 / 日期 / 摘要 / 标题全部相同）`
      : `  ❌ 存在差异：${JSON.stringify(report.parity.mismatches, null, 2)}`,
  );
  console.log(`  迭代：warmup ${WARMUP} + ${ITERATIONS} 次；${report.note}`);
  console.log('  阅读时长口径：content.length / 300 向上取整、最少 1 分钟（中文 1、emoji 2 个码元），未改变。');

  await rm(outfile, { force: true });
  await rm(TMP_DIR, { recursive: true, force: true });
}

main().catch(async (error) => {
  await rm(TMP_DIR, { recursive: true, force: true });
  console.error('[bench-post-list] 失败：', error);
  process.exit(1);
});
