import { defineConfig } from '@playwright/test';
import path from 'node:path';

/**
 * R7 · 归档真实总数 / 时区分组 / 按年份分页 / 故障态 —— 专属浏览器验收配置。
 *
 * 为什么需要独立配置：
 * - 主配置 `playwright.config.ts` 把 SSR 的 PB 指向不监听端口，归档页只能渲染
 *   503 故障态，无法验证「501 篇真实总数、第 501 篇可达、跨年按上海时区归属」；
 * - 其它专属配置（reading-first-paint / reading-populated / reading-ssr-feed）
 *   的 testMatch 只收各自的 spec，且属于其它任务文件，R7 不改它们。
 *
 * 本配置只做一件事：拉起 R7 的只读 PB 夹具（501 篇已发布 + 2 篇草稿 + 故障
 * 注入），构建并启动一份专属 dist 副本，只跑 `archive.spec.ts`。
 *
 * 与其它套件隔离：
 * - 端口 4344（SSR）/ 8196（夹具），与 4338/8199、4340/8198、4342/8197 都不重叠；
 * - dist 副本固定 `tmp/archive-e2e/dist`，不读也不写别的套件目录；
 * - 两个 webServer 都 reuseExistingServer=false：端口被占用即失败退出，
 *   绝不误连到别的服务、也不会把「连错数据源」当成通过。
 *
 * 运行：
 *   cd astro
 *   npx playwright test --config e2e/sci-fi-site/playwright.archive.config.ts
 */
const SITE_DIR = import.meta.dirname;
const ASTRO_DIR = path.join(SITE_DIR, '..', '..');
const PORT = Number(process.env.ARCHIVE_E2E_PORT ?? 4344);
const PB_PORT = Number(process.env.ARCHIVE_E2E_PB_PORT ?? 8196);
const BASE_URL = `http://127.0.0.1:${PORT}`;
const PB_URL = `http://127.0.0.1:${PB_PORT}`;

// 告诉 archive.spec.ts 「本次由专属配置运行」；主套件不设置该变量，
// 同一份 spec 在主套件下整体跳过，不会把「主套件 PB 不可达」误报成 R7 回归。
process.env.ARCHIVE_E2E = '1';
process.env.ARCHIVE_E2E_PORT = String(PORT);
process.env.ARCHIVE_E2E_PB_BASE = PB_URL;

export default defineConfig({
  testDir: SITE_DIR,
  testMatch: /archive\.spec\.ts/,
  outputDir: path.join(ASTRO_DIR, 'test-results', 'archive'),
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
      command: 'node e2e/sci-fi-site/archive-pb-fixture.mjs',
      cwd: ASTRO_DIR,
      url: `${PB_URL}/health`,
      reuseExistingServer: false,
      timeout: 30_000,
      env: {
        ARCHIVE_FIXTURE_PORT: String(PB_PORT),
      },
    },
    {
      // 构建 → 校验 dist 新鲜度 → 复制到 R7 专属目录 → 从副本启动。
      // 副本必须在 astro/ 下：standalone entry 以裸包名 import react 等依赖，
      // Node 会从副本所在目录逐级向上找 node_modules。
      command:
        `ALLOW_LOCALHOST_SITE=1 PUBLIC_POCKETBASE_URL=${PB_URL} npm run build && node scripts/assert-fresh-dist.mjs && rm -rf tmp/archive-e2e && mkdir -p tmp/archive-e2e && cp -r dist tmp/archive-e2e/dist && node tmp/archive-e2e/dist/server/entry.mjs`,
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
  // 单 project：归档页无交互岛、无移动端专属交互；单进程也保证「故障注入发生在
  // SSR 缓存已存有 501 篇数据之前」这一顺序前提成立。
  projects: [
    { name: 'desktop-1280', use: { viewport: { width: 1280, height: 900 }, colorScheme: 'light' } },
  ],
});
