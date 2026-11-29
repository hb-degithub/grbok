import { defineConfig } from '@playwright/test';
import path from 'node:path';

/**
 * R8 · 首页首屏精选 —— 专属浏览器验收配置。
 *
 * 为什么需要独立配置：
 * - 主配置 `playwright.config.ts` 让 SSR 的 PB 指向不监听端口，首页只能走
 *   「精选取数失败 → 回退」分支，无法验证「精选选择 / 草稿排除 / 正文不请求」；
 * - 共享阅读夹具不认识 `is_featured` 条件，用它会让「漏写精选过滤」被宽容夹具掩盖；
 * - 本配置拉起 R8 专属夹具（真实 filter/sort/fields 语义），构建并启动一份专属
 *   dist 副本，只跑 `home-featured.spec.ts`。
 *
 * 与其它套件隔离：
 * - 端口 4346（SSR）/ 8195（夹具），与 4338/4340/4342/4344 等既有套件都不重叠；
 * - dist 副本固定 `tmp/r8-home-featured/dist`，不读写别的套件目录；
 * - 两个 webServer 都 `reuseExistingServer=false`：端口被占用即失败退出，
 *   绝不误连到别的服务、也不会把「连错数据源」当成通过。
 *
 * 运行：
 *   cd astro
 *   npx playwright test --config e2e/sci-fi-site/playwright.home-featured.config.ts
 */
const SITE_DIR = import.meta.dirname;
const ASTRO_DIR = path.join(SITE_DIR, '..', '..');
const PORT = Number(process.env.R8_HOME_FEATURED_PORT ?? 4346);
const PB_PORT = Number(process.env.R8_HOME_FEATURED_PB_PORT ?? 8195);
const BASE_URL = `http://127.0.0.1:${PORT}`;
const PB_URL = `http://127.0.0.1:${PB_PORT}`;

// 告诉 home-featured.spec.ts「本次由专属配置运行」（主套件下整文件跳过）。
process.env.R8_HOME_FEATURED = '1';
process.env.R8_HOME_FEATURED_PORT = String(PORT);
process.env.R8_HOME_FEATURED_PB_PORT = String(PB_PORT);

export default defineConfig({
  testDir: SITE_DIR,
  testMatch: /home-featured\.spec\.ts/,
  outputDir: path.join(ASTRO_DIR, 'test-results', 'home-featured'),
  timeout: 120_000,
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
      command: 'node e2e/sci-fi-site/home-featured-pb-fixture.mjs',
      cwd: ASTRO_DIR,
      url: `${PB_URL}/health`,
      reuseExistingServer: false,
      timeout: 30_000,
      env: {
        R8_FIXTURE_PORT: String(PB_PORT),
      },
    },
    {
      // 构建 → 校验 dist 新鲜度 → 复制到 R8 专属目录 → 从副本启动，
      // 避免其它 agent 并发 build 原地改写 dist 导致运行中的 SSR 读到半成品。
      command:
        `ALLOW_LOCALHOST_SITE=1 PUBLIC_POCKETBASE_URL=${PB_URL} npm run build && node scripts/assert-fresh-dist.mjs && rm -rf tmp/r8-home-featured && mkdir -p tmp/r8-home-featured && cp -r dist tmp/r8-home-featured/dist && node tmp/r8-home-featured/dist/server/entry.mjs`,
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
  projects: [{ name: 'desktop-1280', use: { viewport: { width: 1280, height: 900 }, colorScheme: 'light' } }],
});
