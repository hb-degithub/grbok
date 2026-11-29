/**
 * Task D 阅读路径验收 · SSR 侧 PocketBase 夹具（仅测试用，不进入生产）。
 *
 * 为什么需要它：
 *   `src/pages/posts/[slug].astro` 的正文、作者回退与 404 分支都来自 SSR 取数。
 *   如果 PB 不可达，详情页永远只能渲染「文章不存在」，那样的 404 不能证明
 *   「已发布文章可读 / 草稿不可读」。这里用一个只读的本地 HTTP 进程补齐
 *   SSR 依赖的两条 JSON 接口（+ 目录页的 tags），让 fixture 数据成为唯一数据源。
 *
 * 边界：
 * - 只服务 GET：posts（详情按 slug 过滤；列表按 status / page / perPage / sort /
 *   `id in` 过滤并真实分页）、public authors、tags、announcements（布局预取）、
 *   /api/realtime（真实 SSE 传输，避免 SDK 反复重连把 console.error 噪音带进断言）。
 * - B16：模拟 `pb_hooks/public_author.pb.js` 的 `onRecordsListRequest`——posts 响应
 *   在显式 `expand=author` 时给已发布文章补 `expand.author`（严格 id/name/avatar
 *   白名单；作者不存在时保持为空）。详情页因此一次取数就能渲染作者名片。
 * - 浏览器侧的数据面（settings / public_comments / posts 列表）由
 *   reading-populated.spec.ts 的 route mock 提供；本进程只负责 SSR 与 SSE 传输。
 * - `/__requests[?since=N]` 暴露请求日志（since 只返回基线后的新请求），供
 *   Playwright 证明 SSR 真的走了这些分支、且 B16 后不再请求 public authors。
 * - `/__control`（仅测试）用于注入故障/降级，供 R2 与 B16 用例验证真实分支：
 *     POST /__control {"failPostsList":1,"scope":"ssr"|"browser"|"any"}
 *     POST /__control {"failPostsList":0}   // 清零
 *     POST /__control {"mergeAuthorCard":false}          // 模拟 hook 未补作者
 *     POST /__control {"authorExists":false}             // 模拟作者记录不存在
 *     POST /__control {"publicAuthorStatus":503}         // 模拟公开作者回退不可用
 *     GET  /__control                        // 读当前状态
 *   `failPostsList` 的 `scope` 按请求 UA 区分 SSR（node）与浏览器（Mozilla/…），
 *   互不影响；作者相关开关只影响 posts 响应合并与 public authors 路由。
 * - 请求日志按端口分文件：多个套件各起一个夹具进程时不会互相截断。
 *
 * 启动：READING_FIXTURE_PORT=8199 node e2e/sci-fi-site/reading-populated-pb-fixture.mjs
 */
import { createServer } from 'node:http';
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';

const HOST = '127.0.0.1';
const LOG_DIR = path.join(import.meta.dirname, '..', '..', 'tmp', 'reading-populated');
const PORT = Number(process.env.READING_FIXTURE_PORT ?? 8199);
const LOG_FILE = path.join(LOG_DIR, `requests-${PORT}.ndjson`);
mkdirSync(LOG_DIR, { recursive: true });
writeFileSync(LOG_FILE, '');

const dataset = JSON.parse(
  readFileSync(path.join(import.meta.dirname, 'reading-populated-dataset.json'), 'utf8'),
);

/**
 * B16：模拟 PocketBase `users` 集合里的公开作者记录。
 *
 * 内部记录故意带有 email / role / username / level，用来证明夹具（以及生产 hook
 * 的同款白名单）只把 id/name/avatar 交出去；这些字段不会出现在任何响应里。
 */
const AUTHORS = new Map([
  [
    dataset.author.id,
    {
      id: dataset.author.id,
      name: dataset.author.name,
      username: 'huba-e2e-fixture',
      avatar: dataset.author.avatar || '',
      email: 'author-e2e-fixture@example.invalid',
      role: 'author',
      level: 9,
    },
  ],
]);

/** 作者名片相关的可注入状态；每个用例后由 spec 通过 `/__control` 复位。 */
const authorState = {
  /** false = 模拟旧 PB / hook 未生效，posts 响应不补 expand.author。 */
  mergeAuthorCard: true,
  /** false = 模拟 hook 找不到 users 记录（expand 保持为空）。 */
  authorExists: true,
  /** 非 200 时 public authors 路由返回该状态（用于「回退也不可用」）。 */
  publicAuthorStatus: 200,
};

/**
 * 生产 hook 的白名单投影：只产出 id / name / avatar。
 *
 * - 作者记录不存在（或开关模拟不存在）→ null，调用方保持 expand 为空；
 * - name 为空（生产会回退 username）→ null，不出半张名片；
 * - 不返回 email / role / level / username。
 */
function authorCardFor(authorId) {
  if (!authorState.authorExists) return null;
  const record = AUTHORS.get(String(authorId || '').trim());
  if (!record) return null;
  const name = String(record.name || record.username || '').trim().slice(0, 60);
  if (!name) return null;
  return { id: record.id, name, avatar: String(record.avatar || '') };
}

/**
 * 详情 slug 测试别名：`<publishedSlug>--<variant>-<project>`。
 *
 * 为什么需要：SSR 进程内 `cachedFetchJson` 会按完整 PB URL 缓存 30s，同一 slug 的
 * 第二次访问可能直接复用上一次响应，让「SSR 是否真的取数 / hook 是否补名片」的
 * 证据消失。B16 的两个场景（正常名片 / hook 未补）用不同别名，Playwright 每个
 * project 也各用一次，于是每次断言都对应一次真实取数；其它套件仍用原始 slug。
 */
const DETAIL_SLUG_ALIAS = new RegExp(
  `^${dataset.publishedPost.slug.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}--[a-z0-9-]+$`,
);

/** 与生产 hook 一致：只认显式的 `expand=author`，不扩展到其它 expand 值。 */
function wantsAuthorExpand(url) {
  return String(url.searchParams.get('expand') || '')
    .split(',')
    .some((token) => token.trim() === 'author');
}

/**
 * 模拟 `onRecordsListRequest` 为 posts 响应补 `expand.author`。
 *
 * 与生产 hook 对齐的边界：仅 posts、仅显式 expand=author、仅已发布文章；
 * 已有展开不覆盖；作者缺失静默跳过；异常绝不弄坏正文响应。
 */
function mergeAuthorCards(items, url) {
  if (!authorState.mergeAuthorCard || !wantsAuthorExpand(url)) return items;
  return items.map((record) => {
    if (!record || record.status !== 'published') return record;
    if (record.expand && record.expand.author) return record;
    const card = authorCardFor(record.author);
    if (!card) return record;
    return { ...record, expand: { ...(record.expand ?? {}), author: card } };
  });
}

/**
 * R2 列表夹具：`feedPosts` 定义在 dataset 里（≥13 篇已发布，用于真实分页）。
 * 缺失时退化为空列表，不影响只跑详情/阅读路径的既有套件。
 */
const FEED_POSTS = Array.isArray(dataset.feedPosts) ? dataset.feedPosts : [];
const DRAFT_RECORD = {
  collectionId: 'pbc_posts',
  collectionName: 'posts',
  ...dataset.draftPost,
  created: dataset.draftPost?.created ?? '2026-10-01 00:00:00.000Z',
  updated: dataset.draftPost?.updated ?? '2026-10-01 00:00:00.000Z',
  views: 0,
  likes: 0,
  expand: null,
};

/** 供 /__requests 读取；只记路径+查询，不记 body。 */
const requestLog = [];
/** 未被夹具覆盖的路径：测试据此证明没有「静默 404 的数据请求」。 */
const unmatchedRequests = [];
/** 被 /__control 注入失败的请求（证据链：证明 503 来自夹具而非别处）。 */
const injectedFailures = [];
const sseClients = new Set();

/** 一次性故障注入计划；scope 只对列表请求生效。 */
const failPlan = { remaining: 0, scope: 'any' };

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

function listResponse(items, page = 1, perPage = 20) {
  return {
    page,
    perPage,
    totalItems: items.length,
    totalPages: items.length ? Math.max(1, Math.ceil(items.length / perPage)) : 0,
    items,
  };
}

/**
 * PocketBase 风格的「先有全量、再切页」响应。
 *
 * 关键点：越界页不是错误，而是 `items: []` + 真实的 totalPages —— R2 要验证
 * 的是页面能否把「越界」和「无数据」区分开，所以夹具必须如实给出总页数。
 */
function pageResponse(pool, page, perPage) {
  const totalItems = pool.length;
  const totalPages = totalItems ? Math.max(1, Math.ceil(totalItems / perPage)) : 0;
  const start = Math.max(0, (page - 1) * perPage);
  return {
    page,
    perPage,
    totalItems,
    totalPages,
    items: pool.slice(start, start + perPage),
  };
}

/** 正整数解析；非法/缺失回落到 fallback（模拟 PB 对 page/perPage 的宽容度）。 */
function positiveInt(value, fallback) {
  const parsed = Number.parseInt(String(value ?? ''), 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

/** PocketBase `sort=-a,b` 排序：字符串升/降序比较即可覆盖夹具里的日期与 id。 */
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

function readBody(req) {
  return new Promise((resolve) => {
    let raw = '';
    req.on('data', (chunk) => {
      raw += chunk;
    });
    req.on('end', () => resolve(raw));
  });
}

/** 浏览器请求（Playwright Chromium）与 SSR fetch（node）用 UA 区分。 */
function isBrowserRequest(req) {
  return /Mozilla\//i.test(String(req.headers['user-agent'] ?? ''));
}

/** 命中即消耗一次注入计划；返回 true 表示本次列表请求应返回 503。 */
function consumeInjectedFailure(req) {
  if (failPlan.remaining <= 0) return false;
  const browser = isBrowserRequest(req);
  const matches =
    failPlan.scope === 'any' ||
    (failPlan.scope === 'browser' && browser) ||
    (failPlan.scope === 'ssr' && !browser);
  if (!matches) return false;
  failPlan.remaining -= 1;
  return true;
}

/** 从 PocketBase filter 里取 `key="value"`（夹具只接受这一种写法）。 */
function filterValue(filter, key) {
  const match = filter.match(new RegExp(`${key}\\s*=\\s*"([^"]*)"`));
  return match?.[1] ?? null;
}

function sseHandler(req, res) {
  res.writeHead(200, {
    ...CORS,
    'content-type': 'text/event-stream',
    'cache-control': 'no-cache, no-transform',
    connection: 'keep-alive',
    'x-accel-buffering': 'no',
  });
  // res.socket 在 SSE 期间不能因为 keep-alive 超时被 Node 关闭。
  res.socket?.setTimeout(0);
  res.socket?.setKeepAlive(true, 5000);

  const clientId = 'reading-fixture-client';
  // PB JS SDK 用 EventSource 的 lastEventId 作为 clientId，因此 id: 必须有。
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

function controlState() {
  return {
    failPostsList: failPlan.remaining,
    scope: failPlan.scope,
    port: PORT,
    mergeAuthorCard: authorState.mergeAuthorCard,
    authorExists: authorState.authorExists,
    publicAuthorStatus: authorState.publicAuthorStatus,
  };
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
    sendJson(res, 200, { ok: true, mode: 'reading-populated-fixture', port: PORT });
    return;
  }

  if (pathname === '/__control') {
    if (method !== 'POST') {
      sendJson(res, 200, controlState());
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
    if (typeof payload.failPostsList === 'number' && Number.isFinite(payload.failPostsList)) {
      failPlan.remaining = Math.max(0, Math.trunc(payload.failPostsList));
      failPlan.scope =
        payload.scope === 'browser' || payload.scope === 'ssr' || payload.scope === 'any'
          ? payload.scope
          : 'any';
    }
    // B16 降级开关：只接受布尔/白名单状态码，避免测试把夹具改成不可解释的状态。
    if (typeof payload.mergeAuthorCard === 'boolean') {
      authorState.mergeAuthorCard = payload.mergeAuthorCard;
    }
    if (typeof payload.authorExists === 'boolean') {
      authorState.authorExists = payload.authorExists;
    }
    if (
      typeof payload.publicAuthorStatus === 'number' &&
      [200, 404, 503].includes(payload.publicAuthorStatus)
    ) {
      authorState.publicAuthorStatus = payload.publicAuthorStatus;
    }
    sendJson(res, 200, controlState());
    return;
  }

  if (pathname === '/__requests') {
    // since=N 只返回基线之后的新请求：同一夹具进程跨项目/跨用例复用，
    // 不切片会把上一个用例的请求算进「本用例 0 次」断言。
    const sinceRaw = url.searchParams.get('since');
    const since = sinceRaw === null ? 0 : Math.max(0, Math.trunc(Number(sinceRaw) || 0));
    const start = Math.min(since, requestLog.length);
    sendJson(res, 200, {
      count: requestLog.length,
      since: start,
      requests: requestLog.slice(start),
      unmatched: unmatchedRequests,
      injected: injectedFailures,
    });
    return;
  }

  const entry = {
    at: new Date().toISOString(),
    method,
    url: `${pathname}${url.search}`,
    referer: req.headers.referer ?? '',
    ua: req.headers['user-agent'] ?? '',
  };
  requestLog.push(entry);
  appendFileSync(LOG_FILE, JSON.stringify(entry) + '\n');

  // 布局在 SSR 阶段预取公告；夹具没有公告。
  if (pathname === '/api/collections/announcements/records') {
    sendJson(res, 200, listResponse([], 1, 3));
    return;
  }

  // 标签关系查询：SSR 的 /tags/[slug] 与客户端 SDK 都依赖 post_tags。
  // 真实关系指向已有已发布文章；若缺 status 过滤，夹具会把草稿混入结果，
  // 从而让公开过滤回归直接失败，而不是被测试环境掩盖。
  if (pathname === '/api/collections/post_tags/records') {
    const filter = url.searchParams.get('filter') ?? '';
    const tagId = filterValue(filter, 'tag_id');
    const items = tagId === dataset.tag.id
      ? [{ id: 'post_tag-e2e-fixture', post_id: dataset.publishedPost.id, tag_id: dataset.tag.id }]
      : [];
    sendJson(res, 200, listResponse(items, 1, 500));
    return;
  }

  // SSR 详情页唯一的数据入口：filter = slug="..." && status="published"。
  // R2 列表走同一个集合路径，但没有 slug；两者在这里分流，详情行为保持不变。
  if (pathname === '/api/collections/posts/records') {
    const filter = url.searchParams.get('filter') ?? '';
    const slug = filterValue(filter, 'slug');
    const publishedOnly = /status\s*=\s*"published"/.test(filter);

    if (slug !== null) {
      // 原始 slug 与测试别名都映射到同一条已发布记录（别名只换 slug，方便
      // Playwright 用独立 PB URL 避开 SSR 30s 缓存）。
      const matched =
        slug === dataset.publishedPost.slug
          ? dataset.publishedPost
          : DETAIL_SLUG_ALIAS.test(slug)
            ? { ...dataset.publishedPost, slug }
            : null;
      const items = publishedOnly && matched ? [matched] : [];
      sendJson(res, 200, listResponse(mergeAuthorCards(items, url), 1, 1));
      return;
    }

    // R2：列表取数的一次性故障注入（用于验证「后端异常 → 503」）。
    if (consumeInjectedFailure(req)) {
      injectedFailures.push({
        at: new Date().toISOString(),
        url: `${pathname}${url.search}`,
        ua: entry.ua,
      });
      sendJson(res, 503, { code: 503, message: 'injected posts list failure (R2 fixture)' });
      return;
    }

    const page = positiveInt(url.searchParams.get('page'), 1);
    const perPage = positiveInt(url.searchParams.get('perPage'), 20);

    // 关键：没有 status="published" 的过滤时，夹具故意把草稿一起返回。
    // 取数漏掉公开过滤的缺陷会因此直接出现在断言里，而不是被夹具掩盖。
    let pool = publishedOnly ? [dataset.publishedPost, ...FEED_POSTS] : [dataset.publishedPost, ...FEED_POSTS, DRAFT_RECORD];

    // 真实 PocketBase 0.22.48 的 filter 解析器**没有** `in` 运算符（实测返回 400）。
    // 夹具如实拒绝这种写法，避免实现里的错误语法被「宽容的夹具」掩盖成通过。
    if (/\bid\s+in\s*"/.test(filter)) {
      sendJson(res, 400, {
        code: 400,
        message: 'invalid filter: unsupported `in` operator (fixture mirrors pocketbase 0.22.48)',
      });
      return;
    }

    // PB 0.22 的等价写法：括号 OR —— `(id="a" || id="b" || ...)`。
    const orIds = [...filter.matchAll(/\bid\s*=\s*"([^"]*)"/g)]
      .map((match) => match[1])
      .filter(Boolean);
    if (orIds.length > 0) {
      const allowed = new Set(orIds);
      pool = pool.filter((post) => allowed.has(post.id));
    }

    const mergedPool = mergeAuthorCards(pool, url);
    sendJson(
      res,
      200,
      pageResponse(sortRecords(mergedPool, url.searchParams.get('sort')), page, perPage),
    );
    return;
  }

  // 公开作者名片路由：保留与生产一致的 404/白名单语义；B16 后正常页面不再走这里，
  // 只有「hook 未补作者」的降级路径会请求。publicAuthorStatus 用于注入回退失败。
  const authorMatch = pathname.match(/^\/api\/public\/authors\/([^/]+)$/);
  if (authorMatch) {
    const id = decodeURIComponent(authorMatch[1]);
    if (authorState.publicAuthorStatus !== 200) {
      sendJson(res, authorState.publicAuthorStatus, {
        code: authorState.publicAuthorStatus,
        message:
          authorState.publicAuthorStatus === 503
            ? 'injected public author failure (B16 fallback test)'
            : 'The requested resource was not found.',
      });
      return;
    }
    const card = authorCardFor(id);
    if (card) {
      sendJson(res, 200, card);
    } else {
      sendJson(res, 404, { code: 404, message: 'The requested resource was not found.' });
    }
    return;
  }

  // 标签页 SSR：filter = slug="..."。
  if (pathname === '/api/collections/tags/records') {
    const slug = filterValue(url.searchParams.get('filter') ?? '', 'slug');
    sendJson(res, 200, listResponse(slug === dataset.tag.slug ? [dataset.tag] : [], 1, 20));
    return;
  }

  // 实时评论：只提供传输通道。浏览器侧 route mock 不拦这个路径，
  // 由本进程真实维持 SSE，避免 SDK 断线重连产生非预期 console.error。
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
    referer: req.headers.referer ?? '',
    ua: req.headers['user-agent'] ?? '',
  });
  sendJson(res, 404, {
    code: 404,
    message: `reading fixture has no route for ${method} ${pathname}`,
  });
}

const server = createServer(handle);
// SSE 长连接不应被 keep-alive 超时打断。
server.keepAliveTimeout = 0;
server.headersTimeout = 0;

server.on('error', (err) => {
  if (err?.code === 'EADDRINUSE') {
    console.error(`[reading-fixture] port ${PORT} already in use; refusing to reuse it.`);
  } else {
    console.error('[reading-fixture] server error:', err);
  }
  process.exit(1);
});

server.listen(PORT, HOST, () => {
  console.log(`[reading-fixture] listening on http://${HOST}:${PORT}`);
  console.log(`[reading-fixture] log file ${LOG_FILE}`);
  console.log(
    `[reading-fixture] detail ${dataset.publishedPost.slug}; feed ${FEED_POSTS.length} published; draft ${dataset.draftPost.slug}`,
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
