/**
 * 全站科幻简约改造 · 真实浏览器验收共享夹具（临时文件，仅本次验收使用）。
 *
 * 约束：
 * - 不修改产品代码；本目录与 tmp/ 下的文件均为新增临时资产。
 * - PB 只 mock PocketBase 源站（构建期内联的 localhost:8090 / 运行期 SSR 的 127.0.0.1:8199），
 *   不 mock 同源 /api/public/*、/api/blog-admin/*（那些是真实请求，用于鉴权/状态边界断言）。
 * - 溢出探针为三段式：文档 scrollWidth + clip/hidden 容器 scrollWidth + 元素 rect 越界。
 */
import { expect, type Page } from '@playwright/test';
import { createHash, randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';

export const ARTIFACTS = fileURLToPath(new URL('../../../tmp/sci-fi-visual/', import.meta.url));
export const SHOTS = fileURLToPath(new URL('../../../tmp/sci-fi-visual/shots/', import.meta.url));

/** 验收路由（/admin 单独在 authz 中断言，这里只列公开页）。 */
export const PUBLIC_ROUTES = ['/', '/posts', '/tags', '/archive', '/about', '/links', '/guestbook', '/gallery', '/login'] as const;

/**
 * 令牌名称契约（不是色值真值）。
 *
 * 色值真值只有 `astro/src/styles/global.css` 一处；E2E 只断言这些令牌在
 * 渲染后的根元素上存在且非空，具体颜色 / 对比度由 contrast.spec 在浏览器里算。
 */
export const REQUIRED_TOKENS = [
  '--sf-canvas',
  '--sf-surface',
  '--sf-ink',
  '--sf-ink-2',
  '--sf-ink-3',
  '--sf-line',
  '--sf-line-strong',
  '--sf-line-soft',
  '--sf-line-control',
  '--sf-accent',
  '--sf-accent-ink',
  '--sf-on-accent',
  '--sf-danger',
  '--sf-success',
  '--sf-warning',
  '--sf-info',
  '--sf-focus-ring',
  '--sf-scrim',
  '--sf-glow',
  '--sf-orbit',
] as const;

export function themeOf(projectName: string): 'light' | 'dark' {
  return projectName.endsWith('dark') ? 'dark' : 'light';
}

export function isMobileProject(projectName: string): boolean {
  return projectName.startsWith('mobile');
}

/* ------------------------------------------------------------------ */
/* 本地存储：跳过 Splash / Welcome 遮罩，并固定主题（仅当未设置时）      */
/* ------------------------------------------------------------------ */

export async function installStorage(page: Page, theme: 'light' | 'dark') {
  // 注意：addInitScript 会在同一 Page 的每次导航（含 reload）执行。
  // 用「未设置才写」的写法，主题切换 + 刷新持久化用例才不会被重置。
  await page.addInitScript(({ mode }) => {
    try {
      if (!localStorage.getItem('blog-theme-mode')) {
        localStorage.setItem('blog-theme-mode', mode);
      }
      localStorage.setItem('blog-welcomed', String(Date.now()));
      localStorage.setItem('blog-splash-seen', String(Date.now()));
    } catch {
      /* ignore */
    }
  }, { mode: theme });
}

export async function openRoute(page: Page, theme: 'light' | 'dark', path: string) {
  await installStorage(page, theme);
  const res = await page.goto(path, { waitUntil: 'domcontentloaded' });
  // 启动遮罩若出现必须退出；选择器必须精确带 aria-label，避免匹配 PostList 骨架的 role=status。
  await expect(page.locator('[role="status"][aria-label="页面加载中"]')).toBeHidden({ timeout: 20_000 });
  await page.waitForFunction(() => !!document.querySelector('main#main-content'));
  return res;
}

/* ------------------------------------------------------------------ */
/* PocketBase mock（只拦 PB 源站；不发真实网络）                        */
/* ------------------------------------------------------------------ */

// 只拦 PocketBase 源站（构建期内联的 8090，或验收配置注入的 8199）。
// 注意不能放宽成「任意 host 的 /api/」：那会把同源 /api/public/* 也接住，
// 让状态卡拿到错误的 JSON（夹具假阳性）。仓库无 astro/.env，构建默认即 8090。
const PB_ROUTE = /^https?:\/\/(localhost|127\.0\.0\.1):(8090|8199)\/api\//;

const CORS_HEADERS: Record<string, string> = {
  'access-control-allow-origin': '*',
  'access-control-allow-methods': 'GET,POST,PATCH,DELETE,OPTIONS',
  'access-control-allow-headers': '*',
};

function corsHeadersFor(origin?: string): Record<string, string> {
  if (!origin) return CORS_HEADERS;
  return {
    ...CORS_HEADERS,
    'access-control-allow-origin': origin,
    'access-control-allow-credentials': 'true',
    vary: 'Origin',
  };
}

const EMPTY_LIST = () => ({ page: 1, perPage: 20, totalItems: 0, totalPages: 0, items: [] });

/**
 * 本地没有 Caddy/PocketBase，/api/public/* 是真实 404。为了让「非预期 404」保持可检出，
 * 这里给这三个状态探针返回合法空结构（只隔离环境缺失，不代表产品真实数据）。
 * 注意：/api/blog-admin/* 不 mock —— 鉴权边界用真实请求断言。
 */
export async function mockLocalPublicApis(page: Page) {
  await page.route(/\/api\/public\/status(\?.*)?$/, (route) =>
    route.fulfill({
      status: 200,
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ overall: 'unknown', services: [] }),
    }));
  await page.route(/\/api\/public\/(ping|protection)(\?.*)?$/, (route) =>
    route.fulfill({ status: 200, headers: { 'content-type': 'application/json' }, body: '{}' }));
}

export async function mockPocketBase(page: Page) {
  await mockLocalPublicApis(page);
  await page.route(PB_ROUTE, async (route) => {
    const req = route.request();
    const headers = corsHeadersFor(req.headers()['origin']);
    if (req.method() === 'OPTIONS') {
      return route.fulfill({ status: 204, headers });
    }
    const url = new URL(req.url());
    if (url.pathname.startsWith('/api/files/')) {
      return route.fulfill({ status: 404, headers, body: '' });
    }
    return route.fulfill({
      status: 200,
      headers: { ...headers, 'content-type': 'application/json' },
      body: JSON.stringify(EMPTY_LIST()),
    });
  });
}

/* ------------------------------------------------------------------ */
/* ALTCHA 挑战夹具（真实可解的 PoW，不是屏蔽 console）                  */
/* ------------------------------------------------------------------ */

/**
 * ALTCHA 挑战接口夹具。
 *
 * 生产里同源 `/api/captcha/challenge` 由 PocketBase hook 提供（Caddy 转发）。
 * 主验收套件不启动 PocketBase，浏览器打到 Astro SSR 只会得到 404，真实
 * altcha widget 于是把 `ALTCHA … Error: Server responded with 404` 写进
 * console —— 这是**测试环境缺依赖**，不是产品缺陷；但也不能靠屏蔽 console
 * 或删掉交互断言来“修”。这里在测试环境提供协议完整、PoW 真实可解的挑战，
 * 让 widget 走完整条真实代码路径（取挑战 → Web Crypto 求解 → statechange）。
 *
 * 协议依据 `astro/src/lib/captcha.ts`：`{ algorithm, challenge, maxnumber,
 * salt, signature }`，其中 `challenge = SHA-256(salt + number)` 且
 * `number <= maxnumber`。签名只做结构占位（widget 只要求字段存在）；
 * 服务端 HMAC 校验与 `CAPTCHA_*` 拒绝路径由 Vitest 契约测试覆盖。
 */
export const ALTCHA_CHALLENGE_ROUTE = /\/api\/captcha\/challenge(\?.*)?$/;

export interface AltchaChallenge {
  algorithm: 'SHA-256';
  challenge: string;
  maxnumber: number;
  salt: string;
  signature: string;
}

/** 生成一个 number 很小、可被真实 widget 瞬间求解的合法挑战。 */
export function solvableAltchaChallenge(): AltchaChallenge {
  // salt 至少 10 字符（widget 的格式校验）；每次请求都换新，避免挑战复用语义。
  const salt = randomBytes(12).toString('hex');
  const number = 7;
  const challenge = createHash('sha256').update(`${salt}${number}`).digest('hex');
  return {
    algorithm: 'SHA-256',
    challenge,
    maxnumber: 64,
    salt,
    signature: createHash('sha256')
      .update(`e2e-altcha-fixture:${salt}:${challenge}`)
      .digest('hex'),
  };
}

/** 在页面里挂上同源挑战接口（模拟生产 Caddy → PocketBase 的响应）。 */
export async function mockAltchaChallenge(page: Page) {
  await page.route(ALTCHA_CHALLENGE_ROUTE, (route) =>
    route.fulfill({
      status: 200,
      headers: { 'content-type': 'application/json', 'cache-control': 'no-store' },
      body: JSON.stringify(solvableAltchaChallenge()),
    }));
}

/* ------------------------------------------------------------------ */
/* 控制台错误收集（区分预期 PB / network failure）                      */
/* ------------------------------------------------------------------ */

export interface ErrorBucket {
  pageErrors: string[];
  consoleErrors: string[];
}

export function collectErrors(page: Page): ErrorBucket {
  const bucket: ErrorBucket = { pageErrors: [], consoleErrors: [] };
  page.on('pageerror', (err) => bucket.pageErrors.push(err.stack || err.message));
  page.on('console', (msg) => {
    if (msg.type() === 'error') bucket.consoleErrors.push(msg.text());
  });
  return bucket;
}

/** 本地无 Caddy / 无 8090 PB 时的确定性预期错误；其余一律视为缺陷。 */
export const EXPECTED_CONSOLE_ERRORS: RegExp[] = [
  /ERR_CONNECTION_REFUSED/,
  /Failed to load resource:.*(8199|8090)/,
  /\/api\/public\/(status|ping|protection)/,
  /\/api\/blog-admin\//,
];

export function unexpectedConsoleErrors(bucket: ErrorBucket): string[] {
  return bucket.consoleErrors.filter((text) => !EXPECTED_CONSOLE_ERRORS.some((re) => re.test(text)));
}

export function expectCleanErrors(bucket: ErrorBucket, tag: string) {
  expect(bucket.pageErrors, `${tag} 出现 pageerror`).toEqual([]);
  expect(unexpectedConsoleErrors(bucket), `${tag} 出现非预期 console.error`).toEqual([]);
}

/**
 * 503 文档本身会被 Chromium 记成一条
 * `Failed to load resource: the server responded with a status of 503`。
 *
 * `/posts` 在 SSR PB 不可达时的**有意契约**就是 503（R2），这条网络错误是状态码
 * 的自然后果，不是脚本缺陷。只在该路由上放宽这一条，其余 console.error 仍然拦截。
 */
export function expectCleanErrorsAllowingDocument503(bucket: ErrorBucket, tag: string) {
  expectCleanErrors(
    {
      ...bucket,
      consoleErrors: bucket.consoleErrors.filter(
        (text) => !/Failed to load resource:.*status of 503/.test(text),
      ),
    },
    tag,
  );
}

/* ------------------------------------------------------------------ */
/* 溢出探针（三段式；main 的 overflow-x: clip 不得掩蔽真实溢出）        */
/* ------------------------------------------------------------------ */

export interface OverflowReport {
  vw: number;
  doc: number;
  clipped: string[];
  offenders: string[];
}

export function overflowReport(page: Page): Promise<OverflowReport> {
  return page.evaluate(() => {
    const vw = window.innerWidth;
    const label = (el: Element) => {
      const cls = (el.getAttribute('class') || '').trim().split(/\s+/).slice(0, 3).join('.');
      return `${el.tagName.toLowerCase()}${el.id ? '#' + el.id : ''}${cls ? '.' + cls : ''}`;
    };

    // 1) 文档级
    const doc = document.documentElement.scrollWidth;

    // 2) clip/hidden 容器（跳过 sr-only / 有意 ellipsis 截断，它们不产生页面级溢出）
    const clipped: string[] = [];
    for (const el of Array.from(document.querySelectorAll('body *'))) {
      const cs = getComputedStyle(el);
      if (cs.overflowX !== 'clip' && cs.overflowX !== 'hidden') continue;
      if (el.clientWidth <= 2 || el.clientHeight <= 2) continue;
      if (cs.textOverflow === 'ellipsis') continue;
      if (el.scrollWidth > el.clientWidth + 1) {
        clipped.push(`${label(el)} scroll=${el.scrollWidth} client=${el.clientWidth}`);
      }
    }

    // 3) 元素 rect 越界：排除 fixed 子树（含其祖先）、隐藏元素、合法横向滚动区
    const offenders: string[] = [];
    for (const el of Array.from(document.querySelectorAll('body *'))) {
      const rect = el.getBoundingClientRect();
      if (rect.width <= 2 && rect.height <= 2) continue;
      const cs = getComputedStyle(el);
      if (cs.visibility === 'hidden' || cs.display === 'none') continue;
      let skip = false;
      for (let p: Element | null = el; p; p = p.parentElement) {
        const pcs = getComputedStyle(p);
        if (pcs.position === 'fixed') { skip = true; break; }
        if (p !== el && (pcs.overflowX === 'auto' || pcs.overflowX === 'scroll')) { skip = true; break; }
      }
      if (skip) continue;
      if (rect.right > vw + 1 || rect.left < -1) {
        offenders.push(`${label(el)} [${Math.round(rect.left)}..${Math.round(rect.right)}]`);
        if (offenders.length >= 8) break;
      }
    }

    return { vw, doc, clipped, offenders };
  });
}

export async function expectNoHorizontalOverflow(page: Page, tag: string) {
  const report = await overflowReport(page);
  expect(report.doc, `${tag} 文档级横向溢出 scrollWidth=${report.doc} > vw=${report.vw}`).toBeLessThanOrEqual(report.vw + 1);
  expect(report.clipped, `${tag} 被 clip/hidden 容器裁切的内容`).toEqual([]);
  expect(report.offenders, `${tag} 元素 rect 越界`).toEqual([]);
}

/* ------------------------------------------------------------------ */
/* 滚动触发 client:visible 水合，并让动效收敛                          */
/* ------------------------------------------------------------------ */

export async function scrollThrough(page: Page) {
  await page.evaluate(async () => {
    const height = document.documentElement.scrollHeight;
    for (let y = 0; y < height; y += 500) {
      window.scrollTo(0, y);
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    window.scrollTo(0, height);
  });
  await page.waitForTimeout(300);
  await page.evaluate(() => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
}

/** 采样颜色前禁用过渡并结束有限动画，避免读到 0.3s 颜色过渡的中间帧。 */
export async function freezeTransitions(page: Page) {
  await page.addStyleTag({
    content: '*,*::before,*::after{transition:none !important;animation-play-state:paused !important}',
  });
  await page.evaluate(() => {
    document.getAnimations().forEach((animation) => {
      try { animation.finish(); } catch { /* 无限动画忽略 */ }
    });
  });
}

/* ------------------------------------------------------------------ */
/* 对比度                                                             */
/* ------------------------------------------------------------------ */

export interface ColorTokenSnapshot {
  tokens: Record<string, string>;
  bodyBackground: string;
  htmlClasses: string;
}

/**
 * 从渲染后的根元素采样令牌，不再比对仓库里另存的色值表。
 * 返回值结构（htmlClasses / tokens / bodyBackground）供 invariants 与 contrast 共用。
 */
export function tokenSnapshot(
  page: Page,
  names: readonly string[] = REQUIRED_TOKENS,
): Promise<ColorTokenSnapshot> {
  return page.evaluate((tokenNames) => {
    const styles = getComputedStyle(document.documentElement);
    const tokens: Record<string, string> = {};
    for (const name of tokenNames) tokens[name] = styles.getPropertyValue(name).trim();
    return {
      tokens,
      bodyBackground: getComputedStyle(document.body).backgroundColor,
      htmlClasses: document.documentElement.className,
    };
  }, names);
}

/* ------------------------------------------------------------------ */
/* 隔离后台会话：已登录 author（仅测试替身，不连接真实账号）             */
/* ------------------------------------------------------------------ */

/** 后台工作台采样的登录用户；只用于隔离的浏览器测试上下文。 */
export const ADMIN_SESSION_RECORD = {
  collectionId: 'pbc_users',
  collectionName: 'users',
  id: 'e2e-author-0001',
  email: 'e2e-author@example.invalid',
  name: 'E2E Author',
  role: 'author',
  verified: true,
  created: '2026-01-01 00:00:00.000Z',
  updated: '2026-01-01 00:00:00.000Z',
} as const;

function base64Url(value: object): string {
  return Buffer.from(JSON.stringify(value)).toString('base64url');
}

/** 生成仅供 PB SDK 解析 exp 的假 JWT；签名不参与本地 isValid 判定。 */
function fakeAuthToken(expiresInSeconds = 3600): string {
  const exp = Math.floor(Date.now() / 1000) + expiresInSeconds;
  return [
    base64Url({ alg: 'HS256', typ: 'JWT' }),
    base64Url({ exp, type: 'auth', id: ADMIN_SESSION_RECORD.id, collectionId: ADMIN_SESSION_RECORD.collectionId }),
    'e2e-signature',
  ].join('.');
}

/**
 * 写入隔离后台登录态（localStorage）并固定主题。
 * 与 `mockAdminSession` 搭配使用；导航前调用即可。
 */
export async function installAdminSession(page: Page, theme: 'light' | 'dark') {
  await installStorage(page, theme);
  const token = fakeAuthToken();
  await page.addInitScript(({ authToken, record }) => {
    try {
      localStorage.setItem('pocketbase_auth', JSON.stringify({ token: authToken, record }));
    } catch {
      /* ignore */
    }
  }, { authToken: token, record: ADMIN_SESSION_RECORD });
}

/**
 * mock 已登录后台的最小数据面：auth-refresh 返回 author 记录，step-up 状态返回已验证。
 *
 * 必须在 `mockPocketBase` 之后调用：Playwright 后注册的路由优先匹配，
 * 否则通用 PB mock 会把 auth-refresh 当普通集合请求返回空列表。
 */
export async function mockAdminSession(page: Page) {
  const token = fakeAuthToken();
  await page.route(/\/api\/collections\/users\/auth-refresh(\?.*)?$/, (route) =>
    route.fulfill({
      status: 200,
      headers: { ...CORS_HEADERS, 'content-type': 'application/json' },
      body: JSON.stringify({ token, record: ADMIN_SESSION_RECORD }),
    }));
  await page.route(/\/api\/blog-admin\/step-up\/status(\?.*)?$/, (route) =>
    route.fulfill({
      status: 200,
      headers: { ...CORS_HEADERS, 'content-type': 'application/json' },
      body: JSON.stringify({
        status: 'verified',
        verified: true,
        expiresAt: new Date(Date.now() + 3600_000).toISOString(),
      }),
    }));
}

/**
 * 打开隔离的后台工作台：已登录 author + mock 数据面。
 * 未登录时 AdminGuard 会跳回 /login，因此先断言后台壳真实出现，
 * 避免把「被重定向后的登录页」当成后台样式采样。
 */
export async function openAdminWorkPage(page: Page, theme: 'light' | 'dark', path = '/admin') {
  await installAdminSession(page, theme);
  const response = await page.goto(path, { waitUntil: 'domcontentloaded' });
  await expect(page.locator('.admin-shell')).toBeVisible({ timeout: 20_000 });
  await page.waitForFunction(() => !!document.querySelector('main#main-content'));
  return response;
}

export interface ContrastSample {
  selector: string;
  text: string;
  color: string;
  background: string;
  fontSize: number;
  fontWeight: number;
  ratio: number;
  need: number;
}

export interface ContrastAudit {
  samples: ContrastSample[];
  violations: ContrastSample[];
}

/**
 * 采样可见文本对比度。
 * - 有效背景：向上找首个 alpha≈1 的祖先，半透明时与页面 canvas 混合；
 * - 大字号门槛 3.0，其余 4.5（WCAG 2.x）。
 */
export function contrastAudit(page: Page, selectors: string[], maxPerSelector = 4): Promise<ContrastAudit> {
  return page.evaluate(({ sels, max }) => {
    interface RGBA { r: number; g: number; b: number; a: number }
    const parse = (value: string): RGBA | null => {
      const v = value.trim();
      const hex = v.match(/^#([0-9a-f]{3}|[0-9a-f]{6})$/i);
      if (hex) {
        const h = hex[1].length === 3 ? hex[1].split('').map((c) => c + c).join('') : hex[1];
        return { r: parseInt(h.slice(0, 2), 16), g: parseInt(h.slice(2, 4), 16), b: parseInt(h.slice(4, 6), 16), a: 1 };
      }
      const m = v.match(/rgba?\(([^)]+)\)/i);
      if (!m) return null;
      const parts = m[1].split(/[ ,/]+/).filter(Boolean).map(Number);
      return { r: parts[0], g: parts[1], b: parts[2], a: parts[3] ?? 1 };
    };
    const linear = (v: number) => {
      const n = v / 255;
      return n <= 0.03928 ? n / 12.92 : Math.pow((n + 0.055) / 1.055, 2.4);
    };
    const luminance = (c: RGBA) => 0.2126 * linear(c.r) + 0.7152 * linear(c.g) + 0.0722 * linear(c.b);
    const blend = (top: RGBA, bottom: RGBA): RGBA => ({
      r: top.r * top.a + bottom.r * (1 - top.a),
      g: top.g * top.a + bottom.g * (1 - top.a),
      b: top.b * top.a + bottom.b * (1 - top.a),
      a: 1,
    });
    const root = getComputedStyle(document.documentElement);
    const canvas = parse(root.getPropertyValue('--sf-canvas')) || { r: 255, g: 255, b: 255, a: 1 };
    // 文本的真实底色可能来自覆盖在元素背后的绝对定位子元素（例如 HomeSideNav 的
    // layoutId 高亮 pill：<a> 本身无底色，<span class="absolute inset-0 bg-accent"> 才是填充）。
    // 先检测「覆盖元素 ≥80% 面积的不透明绝对定位子元素」，否则再向上找祖先底色。
    const overlayBackground = (el: Element): RGBA | null => {
      const rect = el.getBoundingClientRect();
      for (const child of Array.from(el.querySelectorAll('*'))) {
        const cs = getComputedStyle(child);
        if (cs.position !== 'absolute' && cs.position !== 'fixed') continue;
        const r = child.getBoundingClientRect();
        if (r.width < rect.width * 0.8 || r.height < rect.height * 0.8) continue;
        const bg = parse(cs.backgroundColor);
        if (bg && bg.a >= 0.99) return bg;
      }
      return null;
    };
    const backgroundOf = (el: Element): RGBA => {
      const overlay = overlayBackground(el);
      if (overlay) return overlay;
      for (let node: Element | null = el; node; node = node.parentElement) {
        const bg = parse(getComputedStyle(node).backgroundColor);
        if (bg && bg.a >= 0.99) return bg;
        if (bg && bg.a > 0) return blend(bg, canvas);
      }
      return parse(getComputedStyle(document.body).backgroundColor) || canvas;
    };
    const ratioOf = (fg: RGBA, bg: RGBA): number => {
      const front = fg.a >= 0.99 ? fg : blend(fg, bg);
      const [hi, lo] = [luminance(front), luminance(bg)].sort((a, b) => b - a);
      return (hi + 0.05) / (lo + 0.05);
    };

    const samples: Array<{
      selector: string; text: string; color: string; background: string;
      fontSize: number; fontWeight: number; ratio: number; need: number;
    }> = [];

    for (const selector of sels) {
      let taken = 0;
      for (const el of Array.from(document.querySelectorAll(selector))) {
        if (taken >= max) break;
        const text = (el.textContent || '').replace(/\s+/g, ' ').trim();
        if (!text) continue;
        const rect = el.getBoundingClientRect();
        if (rect.width === 0 || rect.height === 0) continue;
        const cs = getComputedStyle(el);
        if (cs.visibility === 'hidden' || cs.display === 'none' || cs.opacity === '0') continue;
        const fg = parse(cs.color);
        if (!fg) continue;
        const bg = backgroundOf(el);
        const size = parseFloat(cs.fontSize);
        const weight = parseInt(cs.fontWeight, 10) || 400;
        const large = size >= 24 || (size >= 18.66 && weight >= 700);
        samples.push({
          selector,
          text: text.slice(0, 28),
          color: cs.color,
          background: `rgb(${Math.round(bg.r)}, ${Math.round(bg.g)}, ${Math.round(bg.b)})`,
          fontSize: size,
          fontWeight: weight,
          ratio: Number(ratioOf(fg, bg).toFixed(2)),
          need: large ? 3 : 4.5,
        });
        taken += 1;
      }
    }
    return { samples, violations: samples.filter((sample) => sample.ratio < sample.need) };
  }, { sels: selectors, max: maxPerSelector });
}

/** Node 侧颜色工具（用于令牌对断言）。 */
export function parseCssColor(value: string): { r: number; g: number; b: number; a: number } | null {
  const v = value.trim();
  const hex = v.match(/^#([0-9a-f]{3}|[0-9a-f]{6}|[0-9a-f]{8})$/i);
  if (hex) {
    const h = hex[1].length <= 4
      ? hex[1].split('').map((c) => c + c).join('')
      : hex[1];
    return {
      r: parseInt(h.slice(0, 2), 16),
      g: parseInt(h.slice(2, 4), 16),
      b: parseInt(h.slice(4, 6), 16),
      a: h.length === 8 ? parseInt(h.slice(6, 8), 16) / 255 : 1,
    };
  }
  const m = v.match(/rgba?\(([^)]+)\)/i);
  if (!m) return null;
  const parts = m[1].split(/[ ,/]+/).filter(Boolean).map(Number);
  return { r: parts[0], g: parts[1], b: parts[2], a: parts[3] ?? 1 };
}

export function contrastRatio(fg: { r: number; g: number; b: number; a: number }, bg: { r: number; g: number; b: number; a: number }): number {
  const linear = (v: number) => {
    const n = v / 255;
    return n <= 0.03928 ? n / 12.92 : Math.pow((n + 0.055) / 1.055, 2.4);
  };
  const lum = (c: { r: number; g: number; b: number }) => 0.2126 * linear(c.r) + 0.7152 * linear(c.g) + 0.0722 * linear(c.b);
  const blend = (top: typeof fg, bottom: typeof bg) => ({
    r: top.r * top.a + bottom.r * (1 - top.a),
    g: top.g * top.a + bottom.g * (1 - top.a),
    b: top.b * top.a + bottom.b * (1 - top.a),
    a: 1,
  });
  const front = fg.a >= 0.99 ? fg : blend(fg, bg);
  return (Math.max(lum(front), lum(bg)) + 0.05) / (Math.min(lum(front), lum(bg)) + 0.05);
}

export function normalizedHex(value: string): string {
  const color = parseCssColor(value);
  if (!color) return value.trim().toLowerCase();
  const hex = (n: number) => Math.round(n).toString(16).padStart(2, '0');
  return `#${hex(color.r)}${hex(color.g)}${hex(color.b)}`;
}

/* ------------------------------------------------------------------ */
/* 公开观测站 /stats 夹具（不连真实 PocketBase）                        */
/* ------------------------------------------------------------------ */

/**
 * 观测站只读夹具。
 *
 * - `/api/analytics/overview` 走 PocketBase SDK（跨源 8199），所以替身响应必须带
 *   CORS 头，否则浏览器把请求判为跨源失败，页面只会进错误态；
 * - `/world-zh.json` 用最小 GeoJSON 替身，避免每次验收都拉 1MB+ 真实地图；
 * - 夹具数字只用来证明「页面渲染的是服务端给的数」，不是产品口径。
 *
 * 必须在 `mockPocketBase` 之后注册：Playwright 后注册的路由优先匹配。
 */
export const ANALYTICS_OVERVIEW_ROUTE = /\/api\/analytics\/overview(\?.*)?$/;

const STATS_HEADERS: Record<string, string> = {
  'content-type': 'application/json',
  'access-control-allow-origin': '*',
};

const STATS_END_DAY = '2026-11-27';
const STATS_GENERATED_AT = '2026-11-27T05:30:00.000Z';
const STATS_DAY_MS = 86_400_000;

export type StatsRange = '7d' | '30d' | '90d' | '1y' | 'all';

function statsDayBuckets(days: number) {
  const end = Date.parse(`${STATS_END_DAY}T00:00:00Z`);
  return Array.from({ length: days }, (_, index) => {
    const bucket = new Date(end - (days - 1 - index) * STATS_DAY_MS).toISOString().slice(0, 10);
    return {
      bucket,
      pageViews: 40,
      visitorDays: 20,
      // 今天尚未日结；其余为终值。
      complete: bucket !== STATS_END_DAY,
    };
  });
}

/** 上一周期逐日序列：与当前窗口的完整日等长（服务端 `previousSeries` 口径）。 */
function statsPreviousBuckets(days: number) {
  const end = Date.parse(`${STATS_END_DAY}T00:00:00Z`);
  const count = days - 1;
  return Array.from({ length: count }, (_, index) => {
    const offset = days + (count - 1 - index);
    return {
      bucket: new Date(end - offset * STATS_DAY_MS).toISOString().slice(0, 10),
      pageViews: 36,
      visitorDays: 18,
      complete: true,
    };
  });
}

/** 与服务端 `buildPayload` 同形的公开 overview，窗口与环比资格随 range 真实变化。 */
export interface StatsOverviewOptions {
  /**
   * 请求是否带 compare（服务端 `meta.compare = query.compare === true`）。
   *
   * 后端只在 7 / 30 天产生环比：90d 与 1y/all 即使请求 compare 也返回
   * `available:false` + `previousSeries:[]`；`compare=false` 时 reason 为 null。
   */
  compare?: boolean;
}

export function statsOverview(
  range: StatsRange = '30d',
  options: StatsOverviewOptions = {},
): Record<string, unknown> {
  const compareRequested = options.compare !== false;
  const monthly = range === '1y' || range === 'all';
  const days = range === '7d' ? 7 : range === '90d' ? 90 : 30;
  const series = monthly
    ? [
        { bucket: '2026-10', pageViews: 400, visitorDays: 200, complete: true },
        { bucket: '2026-11', pageViews: 620, visitorDays: 310, complete: false },
      ]
    : statsDayBuckets(days);
  const comparable = compareRequested && !monthly && range !== '90d';
  // 上一周期逐日序列：只有真的产生 baseline 时才给，且与当前完整日等长。
  const previousSeries = comparable ? statsPreviousBuckets(days) : [];
  const compare = comparable
    ? { available: true, baseline: 39.9, delta: 1.3, reason: null }
    : {
        available: false,
        baseline: null,
        delta: null,
        reason: !compareRequested
          ? null
          : monthly
            ? 'RANGE_NOT_COMPARABLE'
            : range === '90d'
              ? 'RANGE_90D_NOT_COMPARABLE'
              : 'PREVIOUS_WINDOW_NOT_COVERED',
      };
  const windowStartDay = series[0]!.bucket;
  return {
    meta: {
      range,
      fromDay: windowStartDay,
      toDay: STATS_END_DAY,
      from: `${windowStartDay}T00:00:00.000Z`,
      toExclusive: `${STATS_END_DAY}T00:00:00.000Z`,
      compare: compareRequested,
      previous: previousSeries.length
        ? { fromDay: previousSeries[0]!.bucket, toDay: previousSeries[previousSeries.length - 1]!.bucket }
        : null,
      timezone: 'Asia/Shanghai',
      generatedAt: STATS_GENERATED_AT,
      filters: {},
      dimension: null,
      scope: 'public',
    },
    coverage: {
      mode: 'mixed-daily',
      timezone: 'Asia/Shanghai',
      sourceMinDay: '2026-01-01',
      rawFromDay: '2026-11-01',
      rawStartDay: '2026-11-01',
      lastFinalizedDay: '2026-11-26',
      windowStartDay,
      windowEndDay: STATS_END_DAY,
      metricEndDay: STATS_END_DAY,
      coveredDays: series.length,
      missingDays: [],
      partial: false,
      detail: 'available',
    },
    metrics: {
      pageViews: 1234,
      visitorDays: 321,
      averageDaily: 41.1,
      completeDayAverage: 41.2,
      coveredDayAverage: 41.1,
      todayPartial: 3,
      interactions: 12,
    },
    compare,
    series,
    previousSeries,
    countries: [
      { key: 'CN', level: 'high' },
      { key: 'US', level: 'medium' },
      { key: 'JP', level: 'low' },
    ],
    // 只提示「存在样本过小的国家」，不披露数量。
    smallCountryCount: 3,
    geo: { status: 'ready' },
    availability: { views: true, interactions: true, geo: true },
    topPosts: [
      { key: 'post-1', title: '把观测站做成一面镜子', slug: 'observatory-mirror', views: 120, visitorDays: 60 },
      { key: 'post-2', title: '按日匿名标识与聚合统计', slug: 'anonymous-rollup', views: 80, visitorDays: 40 },
    ],
    topReferrers: [
      { key: 'https://example.com', views: 30 },
      { key: 'https://search.example.org', views: 12 },
    ],
    topDevices: null,
  };
}

export async function mockAnalyticsOverview(
  page: Page,
  range: StatsRange = '30d',
  options: StatsOverviewOptions = {},
) {
  await page.route(ANALYTICS_OVERVIEW_ROUTE, (route) =>
    route.fulfill({
      status: 200,
      headers: STATS_HEADERS,
      body: JSON.stringify(statsOverview(range, options)),
    }),
  );
}

/** 最小世界地图替身：只保留排行里出现的三个国家要素。 */
const WORLD_MAP_FIXTURE = {
  type: 'FeatureCollection',
  features: [
    {
      type: 'Feature',
      properties: { name: '中国', iso_n3: '156' },
      geometry: { type: 'Polygon', coordinates: [[[73, 18], [135, 18], [135, 53], [73, 53], [73, 18]]] },
    },
    {
      type: 'Feature',
      properties: { name: '美国', iso_n3: '840' },
      geometry: { type: 'Polygon', coordinates: [[[-125, 24], [-66, 24], [-66, 49], [-125, 49], [-125, 24]]] },
    },
    {
      type: 'Feature',
      properties: { name: '日本', iso_n3: '392' },
      geometry: { type: 'Polygon', coordinates: [[[129, 31], [146, 31], [146, 46], [129, 46], [129, 31]]] },
    },
  ],
};

export async function mockWorldMap(page: Page) {
  await page.route(/\/world-zh\.json(\?.*)?$/, (route) =>
    route.fulfill({ status: 200, headers: { 'content-type': 'application/json' }, body: JSON.stringify(WORLD_MAP_FIXTURE) }));
}
