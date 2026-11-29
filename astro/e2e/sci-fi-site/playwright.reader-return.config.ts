/**
 * R5 · 登录后回到文章原位置 —— 专属浏览器验收配置。
 *
 * 为什么需要独立配置：
 * - 主套件 `playwright.config.ts` 把 SSR 的 PB 指向不监听端口，详情页只会走 503，
 *   无法渲染真实互动区/评论区与回跳锚点；
 * - `playwright.reading-populated.config.ts` 只收 reading-populated.spec.ts，
 *   `playwright.reading-anchors.config.ts` 只收 R6 的 reading-anchors.spec.ts，
 *   它们属于其它任务的文件，R5 不改它们的 testMatch。
 *
 * 因此本配置只做一件事：复用 reading-populated 的只读 PB 夹具（不改夹具本身），
 * 构建并启动一份专属 dist 副本，只跑 `reader-return.spec.ts`。端口与 dist 副本
 * 目录都与其它套件隔离，避免并发验收互相踩。
 *
 * 运行：
 *   cd astro
 *   npx playwright test --config e2e/sci-fi-site/playwright.reader-return.config.ts
 */
import { defineConfig } from '@playwright/test';
import path from 'node:path';

const SITE_DIR = import.meta.dirname;
const ASTRO_DIR = path.join(SITE_DIR, '..', '..');
const PORT = Number(process.env.R5_E2E_PORT ?? 4343);
const PB_PORT = Number(process.env.R5_FIXTURE_PORT ?? 8196);
const BASE_URL = `http://127.0.0.1:${PORT}`;
const PB_URL = `http://127.0.0.1:${PB_PORT}`;

// 告诉 reader-return.spec.ts「本次由专属配置运行」。
// 主套件不设置该变量，于是同一份 spec 在主套件下整体跳过，不会把
// 「主套件 PB 不可达」误报成 R5 回归。
process.env.R5_READER_RETURN_E2E = '1';

export default defineConfig({
  testDir: SITE_DIR,
  testMatch: /reader-return\.spec\.ts/,
  outputDir: path.join(ASTRO_DIR, 'test-results', 'reader-return'),
  timeout: 120_000,
  expect: { timeout: 15_000 },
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
  webServer: [
    {
      command: 'node e2e/sci-fi-site/reading-populated-pb-fixture.mjs',
      cwd: ASTRO_DIR,
      url: `${PB_URL}/health`,
      reuseExistingServer: false,
      timeout: 30_000,
      env: {
        READING_FIXTURE_PORT: String(PB_PORT),
      },
    },
    {
      // 构建 → 校验 dist 新鲜度 → 复制到 R5 专属目录 → 从副本启动，
      // 避免其它 agent 并发 build 原地改写 dist 导致运行中的 SSR 读到半成品。
      command:
        `ALLOW_LOCALHOST_SITE=1 PUBLIC_POCKETBASE_URL=${PB_URL} npm run build && node scripts/assert-fresh-dist.mjs && rm -rf tmp/r5-reader-return && mkdir -p tmp/r5-reader-return && cp -r dist tmp/r5-reader-return/dist && node tmp/r5-reader-return/dist/server/entry.mjs`,
      cwd: ASTRO_DIR,
      url: `${BASE_URL}/login`,
      reuseExistingServer: false,
      timeout: 300_000,
      env: {
        NODE_ENV: 'production',
        HOST: '127.0.0.1',
        PORT: String(PORT),
        PB_SERVER_URL: PB_URL,
        PUBLIC_POCKETBASE_URL: PB_URL,
        TZ: 'Asia/Shanghai',
      },
    },
  ],
  projects: [
    { name: 'desktop-1280', use: { viewport: { width: 1280, height: 900 }, colorScheme: 'light' } },
    {
      name: 'mobile-390',
      use: { viewport: { width: 390, height: 844 }, colorScheme: 'light', isMobile: true, hasTouch: true },
    },
  ],
});
