import { defineConfig } from '@playwright/test';
import path from 'node:path';

/**
 * O5 · 离线能力浏览器验收配置（唯一启用 Service Worker 的 Playwright 套件）。
 *
 * 背景（计划 2026-11-28-reader-experience-and-release.md 第 290-310 行 O5）：
 * 仓库里其它 e2e 配置一律 `serviceWorkers: 'block'`，否则 SW 的
 * stale-while-revalidate 会污染正常的页面断言。O5 需要真实验证「断网后
 * 导航回离线页 / /api/* 返回 503 JSON / 失败提交保留输入」，因此这里单独
 * 放行 SW，并让浏览器侧的 PocketBase 基地址与站点同源：
 *   - 构建期 PUBLIC_POCKETBASE_URL = http://127.0.0.1:4349（= 站点自身），
 *     浏览器请求才会落在同源 /api/*，被 SW 的 fetch 处理器接管；
 *   - SSR 运行时 PB_SERVER_URL 指向一个不监听的端口，页面按「PB 不可达」
 *     的既有回退渲染（与 playwright.config.ts 的策略一致），
 *     离线用例不需要真实数据集。
 *
 * 运行（webServer 会自己构建；约 1~2 分钟）：
 *   cd astro
 *   npx playwright test --config e2e/sci-fi-site/playwright.offline-cache.config.ts
 *
 * webServer 先把 dist 复制到 tmp/offline-cache/dist 再启动，避免运行期间
 * 其它并发 `npm run build` 原地改写 dist 造成 /_astro/* 瞬时报错；
 * 复制品仍在 astro/ 下，Node 能向上解析到 node_modules（同 reading-populated 配置）。
 */
const SITE_DIR = import.meta.dirname;
const ASTRO_DIR = path.join(SITE_DIR, '..', '..');
const PORT = Number(process.env.OFFLINE_E2E_PORT ?? 4349);
const BASE_URL = `http://127.0.0.1:${PORT}`;
// 故意不监听的端口：SSR 侧 PB 取数失败时按既有回退渲染。
const DEAD_PB_PORT = Number(process.env.OFFLINE_E2E_DEAD_PB_PORT ?? 8185);

export default defineConfig({
  testDir: SITE_DIR,
  // 只跑本任务新增的 spec，避免与主配置/其它任务的用例互相干扰。
  testMatch: /offline-cache\.spec\.ts/,
  outputDir: path.join(ASTRO_DIR, 'test-results', 'offline-cache'),
  timeout: 90_000,
  expect: { timeout: 10_000 },
  fullyParallel: false,
  workers: 1,
  retries: 0,
  forbidOnly: true,
  reporter: [['list']],
  use: {
    baseURL: BASE_URL,
    // O5 的核心开关：真实注册并接管页面（其它配置一律 block）。
    serviceWorkers: 'allow',
    locale: 'zh-CN',
    timezoneId: 'Asia/Shanghai',
    screenshot: 'only-on-failure',
    trace: 'retain-on-failure',
    video: 'off',
    launchOptions: { args: ['--force-color-profile=srgb'] },
  },
  webServer: {
    // 构建 → 新鲜度校验 → 复制到独立目录 → 从副本启动 SSR。
    // 浏览器 PB 地址与站点同源，SW 才能接管 /api/*（见文件头注释）。
    command: [
      `ALLOW_LOCALHOST_SITE=1 PUBLIC_POCKETBASE_URL=${BASE_URL} npm run build`,
      'node scripts/assert-fresh-dist.mjs',
      'rm -rf tmp/offline-cache',
      'mkdir -p tmp/offline-cache',
      'cp -r dist tmp/offline-cache/dist',
      'node tmp/offline-cache/dist/server/entry.mjs',
    ].join(' && '),
    cwd: ASTRO_DIR,
    url: `${BASE_URL}/login`,
    reuseExistingServer: false,
    timeout: 180_000,
    env: {
      NODE_ENV: 'production',
      HOST: '127.0.0.1',
      PORT: String(PORT),
      PB_SERVER_URL: `http://127.0.0.1:${DEAD_PB_PORT}`,
      PUBLIC_POCKETBASE_URL: BASE_URL,
      TZ: 'Asia/Shanghai',
    },
  },
});
