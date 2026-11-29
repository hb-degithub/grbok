/**
 * R7 归档验收 · SSR 侧 PocketBase 夹具（仅测试用，不进入生产）。
 *
 * 为什么需要它：
 *   `src/pages/archive.astro` 的总数、年份分组与分页全部来自 SSR 取数。
 *   主套件把 PB 指向不监听端口，只能验证故障态；要验证「501 篇总数真实、
 *   第 501 篇可达、跨年按 Asia/Shanghai 归属」，必须有一个可预测的数据源。
 *
 * 数据（确定性生成，不落 JSON 文件）：
 *   - 501 篇已发布：2026 年 380 篇 + 2025 年 121 篇；
 *   - 跨年边界：2025-12-31T18:00:00Z（上海 2026-01-01 02:00）必须归入 2026；
 *     2025-12-31T15:59:59.999Z（上海 2025-12-31 23:59:59.999）仍归 2025；
 *   - 同时间戳一对 same-a / same-b：排序必须用 id 倒序兜底；
 *   - 最早一篇 oldest-2025 落在 2025 年第 3 页（121 篇 / 每页 50）；
 *   - 2 篇草稿：夹具只在 filter 含 status="published" 时隐藏，漏掉过滤就会混入。
 *
 * 接口：
 *   GET  /health                     就绪探针
 *   GET  /__requests                 请求日志（证明 SSR 真实翻页取全量）
 *   GET  /__meta                     期望值（总数、年份计数、同时间戳页码等）
 *   POST /__control {"failPostsList": N}  一次性注入 N 次列表故障；0 清零
 *   GET  /api/collections/announcements/records   BaseLayout 预取，返回空列表
 *   GET  /api/collections/posts/records           PB 列表语义（status / sort / page / perPage）
 *
 * 启动：ARCHIVE_FIXTURE_PORT=8196 node e2e/sci-fi-site/archive-pb-fixture.mjs
 */
import { createServer } from 'node:http';

const HOST = '127.0.0.1';
const PORT = Number(process.env.ARCHIVE_FIXTURE_PORT ?? 8196);

const READ_PAGE = 50;
const PB_MAX_PER_PAGE = 500;
const totalPagesFor = (count) => (count ? Math.ceil(count / READ_PAGE) : 0);

const pad = (value, width = 4) => String(value).padStart(width, '0');

const posts2026 = (() => {
  const count = 374;
  const start = Date.UTC(2025, 11, 31, 16, 30, 0);
  const end = Date.UTC(2026, 11, 30, 15, 0, 0);
  const step = (end - start) / (count - 1);
  const generated = Array.from({ length: count }, (_, index) => {
    const n = pad(index + 1);
    return {
      id: `post-2026-${n}`,
      collectionId: 'pbc_posts',
      collectionName: 'posts',
      title: `2026 年文章 ${n}`,
      slug: `post-2026-${n}`,
      status: 'published',
      published_at: new Date(start + step * index).toISOString().replace('T', ' '),
    };
  });
  const specials = [
    { id: 'post-2026-boundary-midnight', title: '2026 年边界 · 零点', slug: 'boundary-2026-midnight', published_at: '2025-12-31 16:00:00.000Z' },
    { id: 'post-2026-boundary-early', title: '2026 年边界 · 凌晨', slug: 'boundary-2026-early', published_at: '2025-12-31 18:00:00.000Z' },
    { id: 'post-2026-boundary-late', title: '2026 年边界 · 清晨', slug: 'boundary-2026-late', published_at: '2025-12-31 23:59:59.000Z' },
    { id: 'post-same-b', title: '同时间戳 · B', slug: 'same-b', published_at: '2026-06-01 04:00:00.000Z' },
    { id: 'post-same-a', title: '同时间戳 · A', slug: 'same-a', published_at: '2026-06-01 04:00:00.000Z' },
    { id: 'post-2026-end', title: '2026 年最后一天', slug: 'post-2026-end', published_at: '2026-12-31 15:00:00.000Z' },
  ].map((post) => ({ ...post, collectionId: 'pbc_posts', collectionName: 'posts', status: 'published' }));
  return [...generated, ...specials];
})();

const posts2025 = (() => {
  const count = 119;
  const start = Date.UTC(2025, 11, 30, 0, 0, 0);
  const end = Date.UTC(2025, 1, 1, 0, 0, 0);
  const step = (end - start) / (count - 1);
  const generated = Array.from({ length: count }, (_, index) => {
    const n = pad(index + 1);
    return {
      id: `post-2025-${n}`,
      collectionId: 'pbc_posts',
      collectionName: 'posts',
      title: `2025 年文章 ${n}`,
      slug: `post-2025-${n}`,
      status: 'published',
      published_at: new Date(start + step * index).toISOString().replace('T', ' '),
    };
  });
  const specials = [
    { id: 'post-2025-boundary-late', title: '2025 年边界 · 岁末', slug: 'boundary-2025-late', published_at: '2025-12-31 15:59:59.999Z' },
    { id: 'post-2025-oldest', title: '全站最早一篇文章', slug: 'oldest-2025', published_at: '2025-01-01 00:00:00.000Z' },
  ].map((post) => ({ ...post, collectionId: 'pbc_posts', collectionName: 'posts', status: 'published' }));
  return [...generated, ...specials];
})();

const drafts = [
  { id: 'post-draft-2026', title: 'DRAFT_TITLE_SENTINEL_2026', slug: 'draft-2026', status: 'draft', published_at: '2026-05-01 00:00:00.000Z' },
  { id: 'post-draft-2025', title: 'DRAFT_TITLE_SENTINEL_2025', slug: 'draft-2025', status: 'draft', published_at: '2025-05-01 00:00:00.000Z' },
].map((post) => ({ ...post, collectionId: 'pbc_posts', collectionName: 'posts' }));

const published = [...posts2026, ...posts2025];

function sortRecords(records) {
  return [...records].sort((left, right) => {
    if (left.published_at !== right.published_at) {
      return left.published_at < right.published_at ? 1 : -1;
    }
    return left.id < right.id ? 1 : -1;
  });
}

const sortedPublished = sortRecords(published);
const sorted2026 = sortedPublished.filter((post) => !post.id.startsWith('post-2025-'));
const sorted2025 = sortedPublished.filter((post) => post.id.startsWith('post-2025-'));
const sameIndex = sorted2026.findIndex((post) => post.slug === 'same-b');

/** 夹具自述的期望值：spec 不复制生成算法，只消费这里。 */
const META = {
  totalItems: published.length,
  years: [
    { year: 2026, totalItems: sorted2026.length, totalPages: totalPagesFor(sorted2026.length) },
    { year: 2025, totalItems: sorted2025.length, totalPages: totalPagesFor(sorted2025.length) },
  ],
  perPage: READ_PAGE,
  sameTimestamp: { page: Math.floor(sameIndex / READ_PAGE) + 1, before: 'same-b', after: 'same-a' },
  oldest: { slug: 'oldest-2025', year: 2025, page: totalPagesFor(sorted2025.length) },
  boundary: {
    belongsTo2026: 'boundary-2026-early',
    belongsTo2025: 'boundary-2025-late',
  },
  draftTitles: drafts.map((post) => post.title),
};

const requestLog = [];
const injectedFailures = [];
let failRemaining = 0;

function sendJson(res, status, body) {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(payload),
    'access-control-allow-origin': '*',
    'cache-control': 'no-store',
  });
  res.end(payload);
}

function readBody(req) {
  return new Promise((resolve) => {
    let raw = '';
    req.on('data', (chunk) => {
      raw += chunk;
      if (raw.length > 64 * 1024) req.destroy();
    });
    req.on('end', () => {
      try {
        resolve(raw ? JSON.parse(raw) : {});
      } catch {
        resolve({});
      }
    });
  });
}

function positiveInt(value, fallback) {
  const parsed = Number.parseInt(String(value ?? ''), 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

function pageResponse(items, page, perPage) {
  return {
    page,
    perPage,
    totalItems: items.length,
    totalPages: items.length ? Math.max(1, Math.ceil(items.length / perPage)) : 0,
    items: items.slice((page - 1) * perPage, page * perPage),
  };
}

const server = createServer(async (req, res) => {
  const url = new URL(req.url ?? '/', `http://${HOST}:${PORT}`);
  const pathname = url.pathname;

  if (pathname === '/health') {
    sendJson(res, 200, { ok: true });
    return;
  }

  if (pathname === '/__meta') {
    sendJson(res, 200, META);
    return;
  }

  if (pathname === '/__requests') {
    sendJson(res, 200, { requests: requestLog, injected: injectedFailures, failRemaining });
    return;
  }

  if (pathname === '/__control' && req.method === 'POST') {
    const body = await readBody(req);
    const count = Number.parseInt(String(body.failPostsList ?? 0), 10);
    failRemaining = Number.isFinite(count) && count > 0 ? count : 0;
    sendJson(res, 200, { failRemaining });
    return;
  }

  requestLog.push({ method: req.method, url: req.url, ua: req.headers['user-agent'] ?? '' });

  if (pathname === '/api/collections/announcements/records') {
    sendJson(res, 200, { page: 1, perPage: 3, totalItems: 0, totalPages: 0, items: [] });
    return;
  }

  if (pathname === '/api/collections/posts/records') {
    if (failRemaining > 0) {
      failRemaining -= 1;
      injectedFailures.push({ url: req.url });
      sendJson(res, 503, { code: 503, message: 'injected posts list failure' });
      return;
    }

    const filter = url.searchParams.get('filter') ?? '';
    // 与真实 PB 同一防伪口径：漏掉 status="published" 时草稿会混进结果。
    const publishedOnly = /status\s*=\s*"published"/.test(filter);
    const pool = sortRecords(publishedOnly ? published : [...published, ...drafts]);
    const page = positiveInt(url.searchParams.get('page'), 1);
    const perPage = Math.min(positiveInt(url.searchParams.get('perPage'), 30), PB_MAX_PER_PAGE);
    sendJson(res, 200, pageResponse(pool, page, perPage));
    return;
  }

  sendJson(res, 404, { code: 404, message: `no route for ${pathname}` });
});

server.listen(PORT, HOST, () => {
  console.log(`[archive-pb-fixture] listening on http://${HOST}:${PORT} (${published.length} published)`);
});
