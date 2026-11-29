/**
 * A 组：全站不变量（每条公开路由 × 4 project）。
 * A1 响应 / A2 可见 h1 / A3 控制台 / A4 三段溢出 / A6 令牌存在 / A8 真实 body 画布。
 *
 * 令牌只断言「存在且非空」，色值与对比度真值由 global.css 单一来源 +
 * contrast.spec 在浏览器里计算，不再维护第二份色值常量。
 */
import { test, expect } from '@playwright/test';
import {
  PUBLIC_ROUTES,
  REQUIRED_TOKENS,
  collectErrors,
  expectCleanErrors,
  expectCleanErrorsAllowingDocument503,
  expectNoHorizontalOverflow,
  mockPocketBase,
  normalizedHex,
  openRoute,
  scrollThrough,
  themeOf,
  tokenSnapshot,
} from './fixtures';

/**
 * 主配置把 SSR 的 PocketBase 指向不监听端口，于是 `/posts/` 与 `/archive` 的
 * 取数契约是「HTTP 503 + 可读错误区」，其余公开路由仍应 200。
 *
 * R2 审查阻塞项 I2（列表）与 R7（归档）：这条契约必须被断言而不是被删除——
 * 删掉会掩盖「故障被伪装成 200 空列表/空归档」的回归。这里既锁定状态码，
 * 也锁定错误区的可访问性与重试入口。
 */
const EXPECTED_STATUS: Record<(typeof PUBLIC_ROUTES)[number], number> = {
  '/': 200,
  '/posts': 503,
  '/tags': 503,
  '/archive': 503,
  '/about': 200,
  '/links': 200,
  '/guestbook': 200,
  '/gallery': 200,
  '/login': 200,
};

for (const route of PUBLIC_ROUTES) {
  test(`@invariant ${route} 响应/可见 h1/控制台/溢出/令牌/画布`, async ({ page }, testInfo) => {
    const theme = themeOf(testInfo.project.name);
    const tag = `${route} @ ${testInfo.project.name}`;
    const errors = collectErrors(page);
    await mockPocketBase(page);

    const response = await openRoute(page, theme, route);
    expect(response?.status(), `${tag} HTTP 状态`).toBe(EXPECTED_STATUS[route]);

    // A2：恰好 1 个可见 h1
    await expect(page.locator('h1:visible'), `${tag} 可见 h1 数量`).toHaveCount(1);

    // 滚动一遍，触发 client:visible 水合后再做布局/错误断言（避免漏掉水合后溢出）
    await scrollThrough(page);

    // 503 路由：错误区必须可见、文案要点明故障、且带可点击的重试/返回入口。
    if (EXPECTED_STATUS[route] !== 200) {
      const alert = page.locator('main [role="alert"]').first();
      await expect(alert, `${tag} SSR 取数故障必须给出可见错误区`).toBeVisible();
      await expect(alert, `${tag} 错误区要点明取数失败`).toContainText(/503|不可用|失败/);
      expect(
        await alert.locator('a[href], button').count(),
        `${tag} 错误区至少要有 1 个可点击的重试或返回入口`,
      ).toBeGreaterThan(0);
    }

    const snapshot = await tokenSnapshot(page);

    // A8：body 画布是真实不透明色，且与 --sf-canvas 令牌一致（不比对硬编码 RGB）
    expect(snapshot.bodyBackground, `${tag} body 画布色`).not.toBe('rgba(0, 0, 0, 0)');
    expect(normalizedHex(snapshot.bodyBackground), `${tag} body 画布应等于 --sf-canvas`)
      .toBe(normalizedHex(snapshot.tokens['--sf-canvas'] ?? ''));

    // 主题 class 与当前 project 一致
    expect(snapshot.htmlClasses.includes('dark'), `${tag} html.dark 与主题`).toBe(theme === 'dark');

    // A6：所需令牌存在且非空（含新增 success/warning/info/glow/orbit）
    for (const name of REQUIRED_TOKENS) {
      expect(snapshot.tokens[name] ?? '', `${tag} 令牌 ${name} 缺失或为空`).not.toBe('');
    }

    // A4 三段溢出
    await expectNoHorizontalOverflow(page, tag);

    // A3 控制台：pageerror 必须为空；console.error 只允许预期 PB/network 失败。
    // 503 路由额外允许「文档本身 503」这一条网络错误（有意契约的自然后果）。
    if (EXPECTED_STATUS[route] === 200) {
      expectCleanErrors(errors, tag);
    } else {
      expectCleanErrorsAllowingDocument503(errors, tag);
    }
  });
}
