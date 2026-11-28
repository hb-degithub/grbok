import { defineConfig } from '@playwright/test';
import path from 'node:path';

/**
 * R1 · 文章标题与正文首帧可见 —— 专属浏览器验收配置。
 *
 * 为什么需要独立配置：
 * - 主配置 `playwright.config.ts` 把 SSR 的 PB 指向不监听端口，只能覆盖「文章不存在」，
 *   无法渲染已发布文章，因而无法验证 R1 的标题/正文/文末导航可见性；
 * - `playwright.reading-populated.config.ts` 的 testMatch 只收 `reading-populated.spec.ts`，
 *   且属于其它任务文件，R1 不改它。
 *
 * 因此本配置只做一件事：拉起 reading-populated 的 SSR 夹具（不改夹具本身），
 * 构建并启动一份专属 dist 副本，只跑 `reading-first-paint.spec.ts`。
 * 端口与 dist 副本目录都与其它套件隔离，避免并发验收互相踩。
 *
 * 运行：
 *   cd astro
 *   npx playwright test --config e2e/sci-fi-site/playwright.reading-first-paint.config.ts
 */
const SITE_DIR = import.meta.dirname;
const ASTRO_DIR = path.join(SITE_DIR, '..', '..');
const PORT = Number(process.env.R1_E2E_PORT ?? 4340);
const PB_PORT = Number(process.env.R1_FIXTURE_PORT ?? 8198);
const BASE_URL = `http://127.0.0.1:${PORT}`;
const PB_URL = `http://127.0.0.1:${PB_PORT}`;

// 告诉 reading-first-paint.spec.ts「本次由专属配置运行」。
// 主套件不设置该变量，于是同一份 spec 在主套件下整体跳过，不会把
// 「主套件 PB 不可达」误报成 R1 回归。
process.env.R1_FIRST_PAINT = '1';

export default defineConfig({
  testDir: SITE_DIR,
  testMatch: /reading-first-paint\.spec\.ts/,
  outputDir: path.join(ASTRO_DIR, 'test-results', 'reading-first-paint'),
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
      // 构建 → 校验 dist 新鲜度 → 复制到 R1 专属目录 → 从副本启动，
      // 避免其它 agent 并发 build 原地改写 dist 导致运行中的 SSR 读到半成品。
      command:
        `ALLOW_LOCALHOST_SITE=1 PUBLIC_POCKETBASE_URL=${PB_URL} npm run build && node scripts/assert-fresh-dist.mjs && rm -rf tmp/r1-first-paint && mkdir -p tmp/r1-first-paint && cp -r dist tmp/r1-first-paint/dist && node tmp/r1-first-paint/dist/server/entry.mjs`,
      cwd: ASTRO_DIR,
      url: `${BASE_URL}/login`,
      reuseExistingServer: false,
      timeout: 180_000,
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
