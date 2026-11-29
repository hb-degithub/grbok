import { defineConfig } from '@playwright/test';
import path from 'node:path';

/**
 * 全站科幻简约改造 · 浏览器验收套件配置。
 *
 * 运行方式：
 *   cd astro
 *   ALLOW_LOCALHOST_SITE=1 npm run build
 *   npx playwright test --config e2e/sci-fi-site/playwright.config.ts
 *
 * 设计说明：
 * - 不连真实 PocketBase。浏览器侧的 PB 请求由 fixtures 的 route mock 拦截；
 *   SSR 侧的 PB_SERVER_URL 指向一个「不监听」的本地端口（默认 8199），
 *   从而稳定复现「空数据」与「PB 不可达」两种状态。
 * - 由 Playwright 独占拉起/回收 dist/server/entry.mjs，reuseExistingServer=false，
 *   端口被占用即失败退出，不会影响其它正在运行的服务。
 * - 4 个 project 覆盖 桌面/移动 × 浅色/深色，与设计规格的验收矩阵一致。
 *
 * 注意：astro/package.json 为 type=module，本文件按 ESM 加载，
 * 因此用 import.meta.dirname（Node >= 22）而不是 __dirname。
 */
const SITE_DIR = import.meta.dirname;
const ASTRO_DIR = path.join(SITE_DIR, '..', '..');
const PORT = Number(process.env.SCI_FI_E2E_PORT ?? 4338);
const BASE_URL = `http://127.0.0.1:${PORT}`;

export default defineConfig({
  testDir: SITE_DIR,
  // 有数据的阅读夹具需要独立的 PB webServer 与构建参数，只能由
  // playwright.reading-populated.config.ts 启动；主配置故意让 PB 不可达。
  testIgnore: /reading-populated\.spec\.ts/,
  outputDir: path.join(ASTRO_DIR, 'test-results', 'sci-fi-site'),
  timeout: 90_000,
  expect: { timeout: 10_000 },
  fullyParallel: false,
  workers: 1,
  retries: 1,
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
    // 主套件必须自建产物：专属套件（reading-ssr-feed / reading-populated /
    // archive / reader-return…）会用各自的 PUBLIC_POCKETBASE_URL 重建共享 dist。
    // 若直接复用它们的产物，浏览器会打到 8197/8198 等端口，而本套件的 PB mock
    // 只匹配 8090/8199，导致「取数失败」而不是空态。构建后再校验新鲜度。
    command:
      'ALLOW_LOCALHOST_SITE=1 PUBLIC_POCKETBASE_URL=http://localhost:8090 npm run build && node scripts/assert-fresh-dist.mjs && node dist/server/entry.mjs',
    cwd: ASTRO_DIR,
    url: `${BASE_URL}/login`,
    reuseExistingServer: false,
    timeout: 240_000,
    env: {
      NODE_ENV: 'production',
      HOST: '127.0.0.1',
      PORT: String(PORT),
      PB_SERVER_URL: 'http://127.0.0.1:8199',
      PUBLIC_POCKETBASE_URL: 'http://localhost:8090',
    },
  },
  // 固定 4 个 project（桌面/移动 × 浅/深色），保持各 spec 的用例矩阵稳定。
  // 320/768/1024 等截图证据视口只在 screenshots.spec.ts 内用
  // test.describe('@shots') + test.use({ viewport }) 局部覆盖，不在这里新增 project，
  // 避免所有功能/对比度 spec 的用例数成倍膨胀。
  projects: [
    { name: 'desktop-light', use: { viewport: { width: 1440, height: 900 }, colorScheme: 'light' } },
    { name: 'desktop-dark', use: { viewport: { width: 1440, height: 900 }, colorScheme: 'dark' } },
    { name: 'mobile-light', use: { viewport: { width: 390, height: 844 }, colorScheme: 'light', isMobile: true, hasTouch: true } },
    { name: 'mobile-dark', use: { viewport: { width: 390, height: 844 }, colorScheme: 'dark', isMobile: true, hasTouch: true } },
  ],
});
