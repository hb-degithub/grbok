// O5 回归测试 — Service Worker 离线行为契约（astro/public/sw.js）
// 计划依据：docs/superpowers/plans/2026-11-28-reader-experience-and-release.md 第 290-310 行（O5）。
//
// 覆盖：
//   1) 页面导航（request.mode === 'navigate'）网络失败时仍返回离线页（既有行为，防回归）；
//   2) /api/* 网络失败时绝不返回离线页 HTML（200 text/html），必须返回
//      503 + application/json; charset=utf-8 + Cache-Control: no-store +
//      { ok:false, error:'OFFLINE', message:'当前处于离线状态，请检查网络后重试' }；
//   3) /api/* 的成功响应与非网络错误响应（如真实 500）必须原样透传，不得被改写；
//   4) 静态资源 stale-while-revalidate（离线时回退缓存）保持不变。
//
// 说明：sw.js 是纯浏览器脚本，没有模块导出。这里用 node:vm 提供最小的
// self / caches / fetch / Response 替身，直接执行被修改的真实文件，
// 这样断言的是线上会跑的同一份代码，而不是测试里另写一份逻辑。
//
// 运行：
//   node --test tests/offline-cache/sw-offline-contract.test.mjs

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const SW_PATH = path.join(REPO_ROOT, 'astro', 'public', 'sw.js');
const BASE = 'https://blog.test/';
const SW_URL = `${BASE}sw.js`;

const OFFLINE_MESSAGE = '当前处于离线状态，请检查网络后重试';
const OFFLINE_PAGE_MARKER = '离线模式';
const OFFLINE_PAGE_HTML = `<!DOCTYPE html><html lang="zh-CN"><body><h1>${OFFLINE_PAGE_MARKER}</h1><p>网络连接已断开，请检查网络后重试。</p></body></html>`;

/** 读取真实的 sw.js（每次用例重新执行，避免跨用例共享 handler 状态）。 */
function loadServiceWorker({ network } = {}) {
  const handlers = {};
  const store = new Map();

  const cache = {
    async addAll(assets) {
      for (const asset of assets) {
        store.set(new URL(asset, SW_URL).href, htmlResponse(OFFLINE_PAGE_HTML));
      }
    },
    async put(request, response) {
      const key = typeof request === 'string' ? new URL(request, SW_URL).href : request.url;
      store.set(key, response);
    },
  };

  const caches = {
    async open() {
      return cache;
    },
    async match(key) {
      const url = typeof key === 'string' ? new URL(key, SW_URL).href : key.url;
      const hit = store.get(url);
      return hit ? hit.clone() : undefined;
    },
    async keys() {
      return [];
    },
    async delete() {
      return true;
    },
  };

  const self = {
    location: new URL(SW_URL),
    addEventListener(type, handler) {
      handlers[type] = handler;
    },
    skipWaiting: async () => {},
    clients: { claim: async () => {} },
  };

  // 默认离线页种子：真实 SW 安装时会缓存 /offline/，这里预置等价条目，
  // 让「导航失败 → 离线页」用例只关心请求编排本身。
  store.set(`${BASE}offline/`, htmlResponse(OFFLINE_PAGE_HTML));

  const sandbox = {
    self,
    caches,
    URL,
    Response,
    Request,
    Headers,
    Promise,
    console,
    fetch:
      network ??
      (async () => {
        throw new TypeError('Failed to fetch');
      }),
  };

  vm.createContext(sandbox);
  vm.runInContext(fs.readFileSync(SW_PATH, 'utf8'), sandbox, { filename: SW_PATH });

  return { handlers, store };
}

function htmlResponse(html, status = 200) {
  return new Response(html, {
    status,
    headers: { 'Content-Type': 'text/html; charset=utf-8' },
  });
}

function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function makeRequest(pathname, { mode = 'cors', destination = 'empty', method = 'GET' } = {}) {
  return {
    url: new URL(pathname, BASE).href,
    mode,
    destination,
    method,
  };
}

/**
 * 触发 fetch 事件。返回 respondWith 的 Promise；未调用 respondWith 时返回 undefined，
 * 表示该请求由浏览器直接接管（SW 不拦截）。
 */
function dispatchFetch(handlers, request) {
  assert.equal(typeof handlers.fetch, 'function', 'sw.js 必须注册 fetch 监听器');
  let responded;
  handlers.fetch({
    request,
    respondWith(promise) {
      responded = promise;
    },
  });
  return responded;
}

test('页面导航网络失败时仍返回离线页（既有行为不回退）', async () => {
  const { handlers } = loadServiceWorker();
  const response = await dispatchFetch(
    handlers,
    makeRequest('/posts/hello', { mode: 'navigate', destination: 'document' })
  );

  assert.ok(response, '导航请求必须由 SW 响应');
  assert.equal(response.status, 200);
  assert.match(response.headers.get('content-type') ?? '', /^text\/html/);
  assert.match(await response.text(), new RegExp(OFFLINE_PAGE_MARKER));
});

test('页面导航在离线页缓存缺失时仍返回可渲染的 HTML 503（不得抛 Response 转换错误）', async () => {
  const { handlers, store } = loadServiceWorker();
  store.clear();
  const response = await dispatchFetch(
    handlers,
    makeRequest('/posts/hello', { mode: 'navigate', destination: 'document' })
  );

  assert.ok(response, '缓存缺失时也必须给出 Response');
  assert.equal(response.status, 503);
  assert.match(response.headers.get('content-type') ?? '', /^text\/html/);
  assert.match(await response.text(), /网络不可用/);
});

test('/api/* 网络失败返回 503 离线 JSON（不是离线页 HTML）', async () => {
  const { handlers } = loadServiceWorker();
  const response = await dispatchFetch(
    handlers,
    makeRequest('/api/collections/posts/records', { mode: 'cors', destination: 'empty' })
  );

  assert.ok(response, '/api/* 请求必须由 SW 响应（不能把网络错误抛给页面）');
  assert.equal(response.status, 503, '离线 API 必须是 503，不能是离线页的 200');
  assert.equal(
    response.headers.get('content-type'),
    'application/json; charset=utf-8',
    '离线 API 必须声明 JSON 内容类型'
  );
  assert.equal(response.headers.get('cache-control'), 'no-store', '离线错误响应禁止缓存');

  const text = await response.text();
  assert.doesNotMatch(text, /<!DOCTYPE html|<html/i, '离线 API 绝不能返回 HTML');

  const body = JSON.parse(text);
  assert.deepEqual(body, {
    ok: false,
    error: 'OFFLINE',
    message: OFFLINE_MESSAGE,
  });
});

test('/api/* 的 POST 离线提交同样返回 503 离线 JSON', async () => {
  const { handlers } = loadServiceWorker();
  const response = await dispatchFetch(
    handlers,
    makeRequest('/api/collections/comments/records', {
      mode: 'cors',
      destination: 'empty',
      method: 'POST',
    })
  );

  assert.ok(response);
  assert.equal(response.status, 503);
  assert.equal(response.headers.get('content-type'), 'application/json; charset=utf-8');
  assert.equal(response.headers.get('cache-control'), 'no-store');
  assert.equal(JSON.parse(await response.text()).error, 'OFFLINE');
});

test('/api/* 网络成功时原样透传，不被离线响应改写', async () => {
  const upstream = jsonResponse({ ok: true, items: [] });
  const { handlers } = loadServiceWorker({ network: async () => upstream });
  const response = await dispatchFetch(handlers, makeRequest('/api/health'));

  assert.equal(response, upstream, '成功响应必须原样返回（同一个 Response 对象）');
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { ok: true, items: [] });
});

test('/api/* 的非网络错误（真实 500）原样透传，不被改写成 OFFLINE', async () => {
  const upstream = jsonResponse({ code: 500, message: 'server error' }, 500);
  const { handlers } = loadServiceWorker({ network: async () => upstream });
  const response = await dispatchFetch(handlers, makeRequest('/api/health'));

  assert.equal(response, upstream, '上游 500 必须原样返回');
  assert.equal(response.status, 500);
  assert.equal(JSON.parse(await response.text()).message, 'server error');
});

test('静态资源保持 stale-while-revalidate：离线时回退到缓存副本', async () => {
  const cached = new Response('cached-script', {
    status: 200,
    headers: { 'Content-Type': 'text/javascript; charset=utf-8' },
  });
  const { handlers, store } = loadServiceWorker();
  store.set(`${BASE}_astro/app.abc123.js`, cached);

  const response = await dispatchFetch(
    handlers,
    makeRequest('/_astro/app.abc123.js', { mode: 'no-cors', destination: 'script' })
  );

  assert.ok(response, '静态资源应被 SW 拦截');
  assert.equal(response.status, 200);
  assert.equal(await response.text(), 'cached-script');
});

test('HTML 文档型子资源（destination=document 且非 navigate）不被 SW 拦截', () => {
  const { handlers } = loadServiceWorker();
  const responded = dispatchFetch(
    handlers,
    makeRequest('/some/page', { mode: 'cors', destination: 'document' })
  );
  assert.equal(responded, undefined, 'HTML 文档请求必须交给浏览器/网络，禁止缓存');
});

test('跨源请求不被 SW 接管', () => {
  const { handlers } = loadServiceWorker();
  const responded = dispatchFetch(handlers, {
    url: 'https://cdn.example.com/asset.js',
    mode: 'cors',
    destination: 'script',
    method: 'GET',
  });
  assert.equal(responded, undefined);
});
