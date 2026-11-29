/**
 * R8 · 首页首屏精选 —— 专属 PocketBase 夹具（仅测试，不进入生产）。
 *
 * 为什么需要独立夹具：
 * - 首页 SSR 现在会多取一条「已发布精选」轻量记录；共享夹具
 *   `reading-populated-pb-fixture.mjs` 不认识 `is_featured` 条件，若复用它，
 *   「精选过滤有没有写对」会被宽容的夹具掩盖；
 * - R8 还需要证明「精选请求的 fields 不含 content」，因此必须把每次请求的
 *   filter / sort / fields 原样记录到 `/__requests`，让测试检查真实请求参数。
 *
 * 夹具语义与 PocketBase 0.22.48 对齐（故意的「不宽容」）：
 * - filter 里没有 `status = "published"` 时**会**返回草稿 → 漏公开过滤立即失败；
 * - filter 里没有 `is_featured = true` 时返回全部已发布文章 → 漏精选过滤会选错文章；
 * - `sort=-published_at,-id` 真实排序，perPage/page 真实分页；
 * - `fields` 真实投影：请求里没有 content 就绝不返回 content（正文哨兵不会外泄）。
 *
 * `/__control`（仅测试）：
 *   GET  /__control                      读当前状态
 *   POST /__control {"featured": false}  模拟「当前没有精选文章」
 *   POST /__control {"featured": true}   恢复
 *
 * 启动：R8_FIXTURE_PORT=8195 node e2e/sci-fi-site/home-featured-pb-fixture.mjs
 */
import { createServer } from 'node:http';
import { readFileSync } from 'node:fs';
import path from 'node:path';

const HOST = '127.0.0.1';
const PORT = Number(process.env.R8_FIXTURE_PORT ?? 8195);

const dataset = JSON.parse(
  readFileSync(path.join(import.meta.dirname, 'home-featured-dataset.json'), 'utf8'),
);

/** 全量文章池：2 篇精选（1 新 1 旧）+ 1 篇草稿精选 + 1 篇未标精选的新文 + 6 篇普通已发布。 */
const ALL_POSTS = [
  dataset.featuredNewest,
  dataset.featuredOlder,
  dataset.draftFeaturedNewer,
  dataset.nonFeaturedNewer,
  ...dataset.feedPosts,
];

/** 只影响 SSR 的精选过滤结果；关闭后所有记录都被视为「未标精选」。 */
let featuredAvailable = true;

const requestLog = [];
const unmatchedRequests = [];
const sseClients = new Set();

const CORS = {
  'access-control-allow-origin': '*',
  'access-control-allow-methods': 'GET,POST,OPTIONS',
  'access-control-allow-headers': '*',
};

function sendJson(res, status, body) {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    ...CORS,
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(payload),
    'cache-control': 'no-store',
  });
  res.end(payload);
}

function listResponse(items, page = 1, perPage = 20, totalItems = items.length) {
  return {
    page,
    perPage,
    totalItems,
    totalPages: totalItems ? Math.max(1, Math.ceil(totalItems / perPage)) : 0,
    items,
  };
}

function positiveInt(value, fallback) {
  const parsed = Number.parseInt(String(value ?? ''), 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

/** PocketBase 风格排序：`-field` 降序，支持多字段。 */
function sortRecords(items, sort) {
  const specs = String(sort ?? '-published_at')
    .split(',')
    .map((spec) => spec.trim())
    .filter(Boolean);
  return [...items].sort((left, right) => {
    for (const spec of specs) {
      const desc = spec.startsWith('-');
      const key = desc ? spec.slice(1) : spec;
      const a = left[key] ?? '';
      const b = right[key] ?? '';
      if (a === b) continue;
      return (a < b ? -1 : 1) * (desc ? -1 : 1);
    }
    return 0;
  });
}

/** PocketBase `fields=a,b,c` 投影：没请求的字段绝不返回。 */
function projectFields(record, fields) {
  const names = String(fields ?? '')
    .split(',')
    .map((name) => name.trim())
    .filter(Boolean);
  if (names.length === 0) return record;
  const projected = {};
  for (const name of names) {
    if (Object.prototype.hasOwnProperty.call(record, name)) projected[name] = record[name];
  }
  return projected;
}

function readBody(req) {
  return new Promise((resolve) => {
    let raw = '';
    req.on('data', (chunk) => {
      raw += chunk;
    });
    req.on('end', () => resolve(raw));
  });
}

/** 浏览器（Playwright Chromium）与 SSR fetch（node）用 UA 区分。 */
function isBrowserRequest(req) {
  return /Mozilla\//i.test(String(req.headers['user-agent'] ?? ''));
}

function sseHandler(req, res) {
  res.writeHead(200, {
    ...CORS,
    'content-type': 'text/event-stream',
    'cache-control': 'no-cache, no-transform',
    connection: 'keep-alive',
    'x-accel-buffering': 'no',
  });
  res.socket?.setTimeout(0);
  res.socket?.setKeepAlive(true, 5000);

  const clientId = 'r8-fixture-client';
  res.write(`id: ${clientId}\nevent: PB_CONNECT\ndata: {"clientId":"${clientId}"}\n\n`);
  const heartbeat = setInterval(() => {
    try {
      res.write(': heartbeat\n\n');
    } catch {
      /* connection already gone */
    }
  }, 2000);
  sseClients.add(res);
  const cleanup = () => {
    clearInterval(heartbeat);
    sseClients.delete(res);
  };
  req.on('close', cleanup);
  res.on('close', cleanup);
}

function state() {
  return { featured: featuredAvailable, port: PORT };
}

async function handle(req, res) {
  const url = new URL(req.url ?? '/', `http://${HOST}:${PORT}`);
  const { pathname } = url;
  const method = req.method ?? 'GET';

  if (method === 'OPTIONS') {
    res.writeHead(204, CORS);
    res.end();
    return;
  }

  if (pathname === '/health') {
    sendJson(res, 200, { ok: true, mode: 'r8-home-featured-fixture', port: PORT });
    return;
  }

  if (pathname === '/__control') {
    if (method !== 'POST') {
      sendJson(res, 200, state());
      return;
    }
    const raw = await readBody(req);
    let payload;
    try {
      payload = raw ? JSON.parse(raw) : {};
    } catch {
      sendJson(res, 400, { error: 'invalid json body' });
      return;
    }
    if (typeof payload.featured === 'boolean') featuredAvailable = payload.featured;
    sendJson(res, 200, state());
    return;
  }

  if (pathname === '/__requests') {
    sendJson(res, 200, {
      count: requestLog.length,
      requests: requestLog,
      unmatched: unmatchedRequests,
      state: state(),
    });
    return;
  }

  const fields = url.searchParams.get('fields');
  const filter = url.searchParams.get('filter') ?? '';
  const sort = url.searchParams.get('sort');
  const page = positiveInt(url.searchParams.get('page'), 1);
  const perPage = positiveInt(url.searchParams.get('perPage'), 20);
  const entry = {
    at: new Date().toISOString(),
    method,
    url: `${pathname}${url.search}`,
    filter,
    sort,
    fields,
    page,
    perPage,
    ua: req.headers['user-agent'] ?? '',
    browser: isBrowserRequest(req),
  };
  requestLog.push(entry);

  if (pathname === '/api/collections/announcements/records') {
    sendJson(res, 200, listResponse([], page, perPage, 0));
    return;
  }

  // 标签/设置/评论等公共集合：只要不是 posts，统一空列表（避免无关请求 404 噪音）。
  if (/^\/api\/collections\/(?!posts\/)[^/]+\/records$/.test(pathname)) {
    sendJson(res, 200, listResponse([], page, perPage, 0));
    return;
  }

  if (pathname === '/api/collections/posts/records') {
    const slugMatch = filter.match(/\bslug\s*=\s*"([^"]*)"/);
    const publishedOnly = /status\s*=\s*"published"/.test(filter);
    const featuredOnly = /is_featured\s*=\s*true/.test(filter);

    // 与真实 PB 一致：没有 status 条件时草稿也会进入结果池。
    let pool = publishedOnly
      ? ALL_POSTS.filter((post) => post.status === 'published')
      : [...ALL_POSTS];

    // 与真实 PB 一致：精选过滤只保留 is_featured；关闭精选时池里没有精选。
    if (featuredOnly) {
      pool = featuredAvailable ? pool.filter((post) => post.is_featured === true) : [];
    }

    if (slugMatch) {
      const slug = decodeURIComponent(slugMatch[1]);
      const found = pool.find((post) => post.slug === slug);
      sendJson(res, 200, listResponse(found ? [projectFields(found, fields)] : [], 1, 1));
      return;
    }

    const sorted = sortRecords(pool, sort);
    const start = Math.max(0, (page - 1) * perPage);
    const items = sorted
      .slice(start, start + perPage)
      .map((post) => projectFields(post, fields));
    sendJson(res, 200, listResponse(items, page, perPage, sorted.length));
    return;
  }

  if (pathname === '/api/realtime' && method === 'GET') {
    sseHandler(req, res);
    return;
  }

  if (pathname === '/api/realtime' && method === 'POST') {
    res.writeHead(200, { ...CORS, 'content-type': 'application/json' });
    res.end('{}');
    return;
  }

  unmatchedRequests.push({
    at: new Date().toISOString(),
    url: `${method} ${pathname}${url.search}`,
    ua: entry.ua,
  });
  sendJson(res, 404, { code: 404, message: `R8 fixture has no route for ${method} ${pathname}` });
}

const server = createServer(handle);
server.keepAliveTimeout = 0;
server.headersTimeout = 0;

server.on('error', (err) => {
  if (err?.code === 'EADDRINUSE') {
    console.error(`[r8-fixture] port ${PORT} already in use; refusing to reuse it.`);
  } else {
    console.error('[r8-fixture] server error:', err);
  }
  process.exit(1);
});

server.listen(PORT, HOST, () => {
  console.log(`[r8-fixture] listening on http://${HOST}:${PORT}`);
  console.log(
    `[r8-fixture] featured=${dataset.featuredNewest.slug}; older=${dataset.featuredOlder.slug}; draft=${dataset.draftFeaturedNewer.slug}`,
  );
});

function shutdown() {
  for (const res of sseClients) {
    try {
      res.end();
    } catch {
      /* ignore */
    }
  }
  server.close(() => process.exit(0));
}
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
