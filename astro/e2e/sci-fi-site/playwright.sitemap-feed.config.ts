import { defineConfig } from '@playwright/test';
import path from 'node:path';

/**
 * R4 · 动态 sitemap 与 RSS —— 专属浏览器验收配置。
 *
 * 为什么需要独立配置：
 * - 主配置 `playwright.config.ts` 的端口 4338 与 dist 被其它套件共用，工作树里多个任务
 *   并行构建时 `dist` 会被原地改写（实测启动瞬间报 ERR_MODULE_NOT_FOUND）；R4 需要
 *   一份稳定、可复现的「PB 停机」SSR 产物；
 * - 本配置只做三件事：构建 → 校验 dist 新鲜度 → 复制到 `tmp/sitemap-feed/dist`
 *   并从副本启动，避免运行中的服务被其它任务的下一次 `npm run build` 撕坏。
 *
 * 端口与其它套件隔离：
 * - SSR 4344（主套件 4338 / reading-populated 4339 / R1 4340 / R2 4342）；
 * - PB 8186（故意不监听，稳定复现 PB 停机 → 503）。
 *
 * 运行：
 *   cd astro
 *   npx playwright test --config e2e/sci-fi-site/playwright.sitemap-feed.config.ts
 */
const SITE_DIR = import.meta.dirname;
const ASTRO_DIR = path.join(SITE_DIR, '..', '..');
const PORT = Number(process.env.SITEMAP_FEED_E2E_PORT ?? 4344);
const PB_PORT = Number(process.env.SITEMAP_FEED_PB_PORT ?? 8186);
const BASE_URL = `http://127.0.0.1:${PORT}`;
const PB_URL = `http://127.0.0.1:${PB_PORT}`;

// sitemap-feed.spec.ts 用这两个变量计算规范域名与跳过条件。
process.env.SCI_FI_E2E_PORT = String(PORT);
process.env.SITEMAP_FEED_E2E = '1';

export default defineConfig({
  testDir: SITE_DIR,
  testMatch: /sitemap-feed\.spec\.ts/,
  outputDir: path.join(ASTRO_DIR, 'test-results', 'sitemap-feed'),
  timeout: 90_000,
  expect: { timeout: 10_000 },
  fullyParallel: false,
  workers: 1,
  retries: 0,
  forbidOnly: true,
  reporter: [['list']],
  use: {
    baseURL: BASE_URL,
    serviceWorkers: 'block',
    locale: 'zh-CN',
    timezoneId: 'Asia/Shanghai',
    screenshot: 'only-on-failure',
    trace: 'retain-on-failure',
    video: 'off',
    launchOptions: { args: ['--force-color-profile=srgb'] },
  },
  webServer: {
    // 构建 → 立即复制到 R4 专属目录 → 从副本启动。副本必须在 astro/ 下：
    // standalone entry 以裸包名 import react 等依赖，Node 从副本目录逐级向上找 node_modules。
    // PUBLIC_SITE_URL 必须与测试的 ORIGIN 一致：sitemap/feed 的规范 URL 取自构建期
    // `site`（Astro config），不是请求 Host；否则断言会因为 localhost:4321 兜底而失真。
    command:
      `ALLOW_LOCALHOST_SITE=1 PUBLIC_SITE_URL=${BASE_URL} npm run build && rm -rf tmp/sitemap-feed && mkdir -p tmp/sitemap-feed && cp -r dist tmp/sitemap-feed/dist && node tmp/sitemap-feed/dist/server/entry.mjs`,
    cwd: ASTRO_DIR,
    url: `${BASE_URL}/login`,
    reuseExistingServer: false,
    timeout: 240_000,
    env: {
      NODE_ENV: 'production',
      HOST: '127.0.0.1',
      PORT: String(PORT),
      PB_SERVER_URL: PB_URL,
      PUBLIC_POCKETBASE_URL: PB_URL,
      TZ: 'Asia/Shanghai',
    },
  },
  projects: [{ name: 'desktop-1280', use: { viewport: { width: 1280, height: 900 }, colorScheme: 'light' } }],
});
