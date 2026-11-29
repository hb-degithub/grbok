const CACHE_VERSION = '__CACHE_VERSION__';
const CACHE_NAME = 'huba-blog-' + CACHE_VERSION;
// NOTE: do NOT cache '/' or any HTML here. Caching HTML pages lets stale
// pages resurface forever (esp. via client-side router fetches).
const CORE_ASSETS = ['/offline/', '/favicon.svg', '/favicon.ico'];
const STATIC_EXT = /\.(css|js|mjs|woff2?|ttf|eot|png|jpe?g|gif|svg|ico|webp|avif)$/i;

self.addEventListener('install', e => {
  e.waitUntil(
    caches.open(CACHE_NAME)
      .then(c => c.addAll(CORE_ASSETS))
      .then(() => self.skipWaiting())
      .catch(() => {})
  );
});

self.addEventListener('activate', e => {
  e.waitUntil(
    caches.keys().then(keys =>
      Promise.all(keys.filter(k => k !== CACHE_NAME).map(k => caches.delete(k)))
    ).then(() => self.clients.claim())
  );
});

function isStaticAsset(url) {
  return url.pathname.startsWith('/_astro/') ||
         url.pathname.startsWith('/pagefind/') ||
         STATIC_EXT.test(url.pathname);
}

const OFFLINE_API_MESSAGE = '当前处于离线状态，请检查网络后重试';

function offlineResponse() {
  // caches.match may resolve to undefined (cache cleared / install incomplete);
  // respondWith MUST resolve to a real Response, otherwise the browser throws
  // "Failed to convert value to 'Response'" and the page dies with a network error.
  return caches.match('/offline/').then(r => r ||
    new Response('<!DOCTYPE html><html><body><h1>网络不可用，请稍后重试</h1></body></html>', {
      status: 503,
      headers: { 'Content-Type': 'text/html; charset=utf-8' },
    })
  );
}

// API 请求的网络失败必须是「明确的失败」，绝不能回放 /offline/ 的 200 HTML：
// 调用方（PocketBase SDK / 表单提交）会把 200 当成功，随后在 JSON 解析处
// 拿到空对象，最终误报「提交成功」并清空用户输入（O5 根因）。
// 契约：503 + application/json + no-store + { ok:false, error:'OFFLINE', message }。
function offlineApiResponse() {
  return new Response(JSON.stringify({
    ok: false,
    error: 'OFFLINE',
    message: OFFLINE_API_MESSAGE,
  }), {
    status: 503,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
    },
  });
}

self.addEventListener('fetch', e => {
  const url = new URL(e.request.url);

  // Do not intercept cross-origin requests - let the browser handle them directly
  if (url.origin !== self.location.origin) {
    return;
  }

  // Never cache API requests - always network.
  // 网络失败时返回明确的 503 离线 JSON（不是离线页 HTML），让调用方走失败分支。
  if (url.pathname.startsWith('/api/')) {
    e.respondWith(fetch(e.request).catch(() => offlineApiResponse()));
    return;
  }

  // Navigation requests: network-first with offline fallback
  if (e.request.mode === 'navigate') {
    e.respondWith(
      fetch(e.request).catch(offlineResponse)
    );
    return;
  }

  // Static assets only: stale-while-revalidate.
  // IMPORTANT: HTML/document requests (e.g. Astro ClientRouter page fetches)
  // must NEVER be served from cache - always go to network.
  if (e.request.destination === 'document') {
    return;
  }

  if (isStaticAsset(url)) {
    e.respondWith(
      caches.match(e.request).then(cached => {
        const fetchPromise = fetch(e.request).then(resp => {
          if (resp.ok) {
            const clone = resp.clone();
            caches.open(CACHE_NAME).then(c => c.put(e.request, clone));
          }
          return resp;
        }).catch(() => cached);
        return cached || fetchPromise;
      })
    );
    return;
  }

  // Everything else: plain network passthrough (no caching)
});
