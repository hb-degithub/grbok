import { expect, test, type Page } from '@playwright/test';

/**
 * O5 · 离线能力浏览器验收（唯一启用 Service Worker 的套件）。
 *
 * 计划依据：docs/superpowers/plans/2026-11-28-reader-experience-and-release.md
 * 第 290-310 行（O5）。修复前的回归现象（RED）：
 *   1) /api/* 断网时 SW 把缓存的 /offline/ 当作响应返回 → 页面拿到
 *      `200 text/html`，调用方在 JSON.parse 时报陌生错误，表单可能误判成功；
 *   2) 静态资源缓存策略未分层（由 Caddy 用例覆盖，见
 *      tests/offline-cache/verify-cache-headers.mjs）。
 *
 * 本文件只覆盖浏览器行为：导航离线回退、/api/* 离线 JSON 契约、
 * 失败提交的提示与输入保留。缓存响应头用独立脚本 + caddy 容器实测。
 *
 * 运行：
 *   cd astro
 *   npx playwright test --config e2e/sci-fi-site/playwright.offline-cache.config.ts
 *
 * 注意：主配置 playwright.config.ts 用 `serviceWorkers: 'block'`；若本文件被
 * 主配置扫到，beforeEach 的接管检查会 skip 并提示正确的配置，不会红。
 */

const OFFLINE_MESSAGE = '当前处于离线状态，请检查网络后重试';
const OFFLINE_PAGE_HEADING = '离线模式';

interface ServiceWorkerState {
  supported: boolean;
  registered: boolean;
  controlled: boolean;
}

async function readServiceWorkerState(page: Page): Promise<ServiceWorkerState> {
  return page.evaluate(async () => {
    if (!('serviceWorker' in navigator)) {
      return { supported: false, registered: false, controlled: false };
    }
    let registered: boolean;
    try {
      registered = Boolean(await navigator.serviceWorker.getRegistration());
    } catch {
      registered = false;
    }
    return {
      supported: true,
      registered,
      controlled: Boolean(navigator.serviceWorker.controller),
    };
  });
}

/**
 * 等待页面被 Service Worker 接管（controller 存在）。
 *
 * 注册脚本在 <head> 内联执行，install/activate 是异步的；clients.claim()
 * 之后当前页面才会变成 controlled。若首次等待超时，重载一次再等——
 * 这是 SW 首次安装的常规行为，不是用例失败。
 */
async function ensureServiceWorkerControl(page: Page): Promise<boolean> {
  const registeredDeadline = Date.now() + 2_500;
  let state = await readServiceWorkerState(page);
  while (Date.now() < registeredDeadline && !state.registered) {
    await page.waitForTimeout(100);
    state = await readServiceWorkerState(page);
  }
  if (!state.supported || !state.registered) {
    return false;
  }

  for (let attempt = 0; attempt < 2; attempt += 1) {
    const deadline = Date.now() + 12_000;
    while (Date.now() < deadline) {
      state = await readServiceWorkerState(page);
      if (state.controlled) return true;
      await page.waitForTimeout(150);
    }
    await page.reload({ waitUntil: 'domcontentloaded' });
  }
  return false;
}

/** 打开页面并确保 SW 已接管；未启用 SW 的环境直接 skip，避免主配置误红。 */
async function openWithServiceWorker(page: Page, path: string): Promise<void> {
  await page.goto(path);
  const controlled = await ensureServiceWorkerControl(page);
  test.skip(
    !controlled,
    '该用例需要启用 Service Worker 的配置：npx playwright test --config e2e/sci-fi-site/playwright.offline-cache.config.ts'
  );
}

test.describe('O5 · Service Worker 离线契约', () => {
  test('SW 安装后接管页面并预缓存 /offline/', async ({ page }) => {
    await openWithServiceWorker(page, '/login');

    const cacheState = await page.evaluate(async () => {
      const keys = await caches.keys();
      const offline = await caches.match('/offline/');
      const html = offline ? await offline.text() : '';
      return { keys, offlineStatus: offline?.status ?? null, html };
    });

    expect(
      cacheState.keys.some((key) => key.startsWith('huba-blog-')),
      `必须存在 huba-blog-* 缓存，实际：${cacheState.keys.join(', ') || '(空)'}`
    ).toBe(true);
    expect(cacheState.offlineStatus, '/offline/ 必须在安装阶段被预缓存').toBe(200);
    expect(cacheState.html).toContain(OFFLINE_PAGE_HEADING);
  });

  test('断网后导航请求回退到离线页（地址保持不变）', async ({ page, context }) => {
    await openWithServiceWorker(page, '/login');

    await context.setOffline(true);
    await page.goto('/posts/offline-probe', { waitUntil: 'domcontentloaded' });

    await expect(
      page.getByRole('heading', { level: 1, name: OFFLINE_PAGE_HEADING })
    ).toBeVisible();
    // 离线页是在原 URL 下由 SW 返回的，不能把用户跳到 /offline/。
    await expect(page).toHaveURL(/\/posts\/offline-probe$/);
  });

  test('断网后 /api/* 返回 503 离线 JSON，而不是离线页 HTML', async ({ page, context }) => {
    await openWithServiceWorker(page, '/login');

    await context.setOffline(true);
    const result = await page.evaluate(async () => {
      const response = await fetch('/api/collections/posts/records?perPage=1', {
        headers: { Accept: 'application/json' },
      });
      return {
        status: response.status,
        contentType: response.headers.get('content-type'),
        cacheControl: response.headers.get('cache-control'),
        body: await response.text(),
      };
    });

    expect(result.status, '离线 API 必须是 503，不能伪装成离线页的 200').toBe(503);
    expect(result.contentType).toBe('application/json; charset=utf-8');
    expect(result.cacheControl).toBe('no-store');
    expect(result.body).not.toMatch(/<!DOCTYPE html|<html[\s>]/i);

    expect(JSON.parse(result.body)).toEqual({
      ok: false,
      error: 'OFFLINE',
      message: OFFLINE_MESSAGE,
    });
  });

  test('断网后留言提交显示失败提示并保留输入', async ({ page, context }) => {
    await openWithServiceWorker(page, '/guestbook');

    const nickname = '离线访客';
    const content = '断网时写下的留言，必须在重试前保留。';
    await page.getByLabel('昵称').fill(nickname);
    await page.getByLabel('留言内容').fill(content);
    // 表单已水合（React 状态驱动按钮可用），此时点击才会真正发请求。
    await expect(page.getByRole('button', { name: '发布留言' })).toBeEnabled();

    await context.setOffline(true);
    await page.getByRole('button', { name: '发布留言' }).click();

    await expect(page.getByText('提交失败，请确认已登录且未触发频控后重试')).toBeVisible();
    await expect(page.getByLabel('昵称')).toHaveValue(nickname);
    await expect(page.getByLabel('留言内容')).toHaveValue(content);
    // 失败绝不能清空/插入「已发布」的本地假数据。
    await expect(page.getByText('留言已提交，审核通过后公开展示')).toHaveCount(0);
  });

  test('恢复网络后 /api/* 不再返回离线响应', async ({ page, context }) => {
    await openWithServiceWorker(page, '/login');

    await context.setOffline(true);
    const offlineStatus = await page.evaluate(async () => (await fetch('/api/health')).status);
    expect(offlineStatus).toBe(503);

    await context.setOffline(false);
    const online = await page.evaluate(async () => {
      const response = await fetch('/api/offline-cache-probe');
      return { status: response.status, contentType: response.headers.get('content-type') };
    });
    // 页面服务没有 /api 路由：联网后请求必须真的到达网络（404 而不是 SW 合成的 503 JSON）。
    expect(online.status).not.toBe(503);
    expect(online.contentType ?? '').not.toContain('application/json; charset=utf-8');
  });
});
