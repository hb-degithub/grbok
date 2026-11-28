import { defineConfig } from '@playwright/test';
import path from 'node:path';

/**
 * R2 · 文章列表服务端直出 + 水合复用 —— 专属浏览器验收配置。
 *
 * 为什么需要独立配置：
 * - 主配置 `playwright.config.ts` 把 SSR 的 PB 指向不监听端口，列表页永远只能
 *   渲染骨架/错误态，无法验证「首份 HTML 就含第 2 页文章」；
 * - `playwright.reading-populated.config.ts` 与 `playwright.reading-first-paint.config.ts`
 *   的 testMatch 只收各自的 spec，且属于其它任务文件，R2 不改它们。
 *
 * 本配置只做一件事：拉起 reading-populated 的只读 PB 夹具（新增了列表分页语义
 * 与 `/__control` 一次性故障注入）、构建并启动一份**专属 dist 副本**、
 * 只跑 `reading-ssr-feed.spec.ts`。
 *
 * 与其它套件隔离：
 * - 端口 4342（SSR）/ 8197（夹具），与 4338/8199（reading-populated）、
 *   4340/8198（R1 首帧）都不重叠；
 * - dist 副本固定 `tmp/reading-ssr-feed/dist`，不读也不写别的套件目录；
 * - 两个 webServer 都 reuseExistingServer=false：端口被占用即失败退出，
 *   绝不误连到别的服务、也不会把「连错数据源」当成通过。
 *
 * 运行：
 *   cd astro
 *   npx playwright test --config e2e/sci-fi-site/playwright.reading-ssr-feed.config.ts
 */
const SITE_DIR = import.meta.dirname;
const ASTRO_DIR = path.join(SITE_DIR, '..', '..');
const PORT = Number(process.env.READING_SSR_FEED_PORT ?? 4342);
const PB_PORT = Number(process.env.READING_SSR_FEED_PB_PORT ?? 8197);
const BASE_URL = `http://127.0.0.1:${PORT}`;
const PB_URL = `http://127.0.0.1:${PB_PORT}`;

// 告诉 reading-ssr-feed.spec.ts「本次由专属配置运行」。
// 主套件不设置该变量，于是同一份 spec 在主套件下整体跳过，不会把
// 「主套件 PB 不可达」误报成 R2 回归。
process.env.READING_SSR_FEED = '1';
process.env.READING_SSR_FEED_PORT = String(PORT);
process.env.READING_SSR_FEED_PB_PORT = String(PB_PORT);

export default defineConfig({
  testDir: SITE_DIR,
  testMatch: /reading-ssr-feed\.spec\.ts/,
  outputDir: path.join(ASTRO_DIR, 'test-results', 'reading-ssr-feed'),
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
      // 构建 → 校验 dist 新鲜度（不得旧于 src）→ 复制到 R2 专属目录 → 从副本启动。
      // 副本必须在 astro/ 下：standalone entry 以裸包名 import react 等依赖，
      // Node 会从副本所在目录逐级向上找 node_modules。
      // 用副本启动也避免其它 agent 并发 `npm run build` 原地改写 dist 时，
      // 运行中的 SSR 把 /_astro/* 读成 500。
      command:
        `ALLOW_LOCALHOST_SITE=1 PUBLIC_POCKETBASE_URL=${PB_URL} npm run build && node scripts/assert-fresh-dist.mjs && rm -rf tmp/reading-ssr-feed && mkdir -p tmp/reading-ssr-feed && cp -r dist tmp/reading-ssr-feed/dist && node tmp/reading-ssr-feed/dist/server/entry.mjs`,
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
  ],
  projects: [
    { name: 'desktop-1280', use: { viewport: { width: 1280, height: 900 }, colorScheme: 'light' } },
    {
      name: 'mobile-390',
      use: { viewport: { width: 390, height: 844 }, colorScheme: 'light', isMobile: true, hasTouch: true },
    },
  ],
});
