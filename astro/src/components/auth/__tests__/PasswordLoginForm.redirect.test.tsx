import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';

/**
 * R5 · 密码登录后的回跳落点。
 *
 * 契约：
 * 1. 读者带合法 `?redirect=` → 回到原文章（含受控锚点）；
 * 2. 开放重定向（外站 / 协议相对 / `/login` 循环 / 带协议头）→ 默认落点 `/`；
 * 3. 管理员/作者即使带 redirect 仍回 `/admin`（后台落点不能被参数改写）；
 * 4. admin/super_admin 仍旧先进 TOTP 二次认证，绝不自动跳转。
 */

const auth = vi.hoisted(() => ({
  authWithPassword: vi.fn(),
}));

vi.mock('../../../lib/services/authService', () => ({
  authService: {
    getPocketBase: () => ({
      collection: () => ({ authWithPassword: auth.authWithPassword }),
    }),
  },
}));

vi.mock('../../../lib/admin-auth-lifecycle', () => ({
  runAfterAdminCredentialRevoked: async (
    _pb: unknown,
    _clear: () => void,
    operation: () => Promise<unknown>,
  ) => operation(),
}));

vi.mock('../../../lib/admin-step-up', () => ({
  clearAdminStepUp: vi.fn(),
}));

// 限流器是模块级单例（5 次 / 12 秒补一个令牌）：本文件要连续登录多次验证不同
// redirect 值，用可控替身隔离，避免用例之间互相耗尽令牌。其余安全工具保持真实实现。
vi.mock('../../../lib/security', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../lib/security')>();
  return {
    ...actual,
    RateLimiter: class {
      tryConsume() {
        return true;
      }
    },
  };
});

vi.mock('../TotpStepGate', () => ({
  default: () => <div data-testid="totp-step-gate">TOTP 二次验证</div>,
}));

import PasswordLoginForm from '../PasswordLoginForm';

const POST_PATH = '/posts/orbital-reading-fixture';

const originalLocation = window.location;

/** 模拟真实浏览器 location：href/pathname/search 三者一致。 */
function stubLocation(href: string) {
  const url = new URL(href, 'https://hlydwz.com');
  Object.defineProperty(window, 'location', {
    configurable: true,
    writable: true,
    value: { href, pathname: url.pathname, search: url.search, hash: url.hash },
  });
}

function loginUrl(redirect?: string) {
  return redirect === undefined ? '/login' : `/login?redirect=${encodeURIComponent(redirect)}`;
}

async function loginAs(role: string) {
  auth.authWithPassword.mockResolvedValue({
    token: 'token',
    record: { id: 'u1', email: 'reader@example.com', role },
  });
  render(<PasswordLoginForm />);
  fireEvent.change(screen.getByLabelText('邮箱'), { target: { value: 'reader@example.com' } });
  fireEvent.change(screen.getByLabelText('密码'), { target: { value: 'secret' } });
  fireEvent.click(screen.getByRole('button', { name: '登录' }));
}

beforeEach(() => {
  localStorage.clear();
  sessionStorage.clear();
  auth.authWithPassword.mockReset();
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  Object.defineProperty(window, 'location', { configurable: true, writable: true, value: originalLocation });
});

describe('PasswordLoginForm · redirect 回跳', () => {
  it('读者带合法 redirect 时回到文章原位置（保留 #comments 锚点）', async () => {
    stubLocation(loginUrl(`${POST_PATH}#comments`));
    await loginAs('reader');
    await screen.findByText('登录成功');

    await waitFor(
      () => expect(window.location.href).toBe(`${POST_PATH}#comments`),
      { timeout: 3000 },
    );
  });

  it('保留合法 query 与 #post-actions 锚点', async () => {
    stubLocation(loginUrl(`${POST_PATH}?page=2#post-actions`));
    await loginAs('reader');
    await screen.findByText('登录成功');

    await waitFor(
      () => expect(window.location.href).toBe(`${POST_PATH}?page=2#post-actions`),
      { timeout: 3000 },
    );
  });

  it.each([
    ['https://evil.com/phish', '绝对外站'],
    ['//evil.com', '协议相对'],
    ['/\\evil.com', '反斜杠伪造主机'],
    ['javascript:alert(1)', 'javascript 协议'],
    ['/login?redirect=%2Fposts%2Forbital-reading-fixture', '登录页循环'],
    ['/register', '注册页循环'],
  ])('拒绝开放重定向 %s（%s），回退默认落点 /', async (raw) => {
    stubLocation(loginUrl(raw));
    await loginAs('reader');
    await screen.findByText('登录成功');

    await waitFor(() => expect(window.location.href).toBe('/'), { timeout: 3000 });
  });

  it('author 带 redirect 仍然回 /admin，参数不能改写后台落点', async () => {
    stubLocation(loginUrl(`${POST_PATH}#comments`));
    await loginAs('author');
    await screen.findByText('登录成功');

    await waitFor(() => expect(window.location.href).toBe('/admin'), { timeout: 3000 });
  });

  it('admin 带 redirect 仍旧先走 TOTP，不自动跳到文章或后台', async () => {
    stubLocation(loginUrl(`${POST_PATH}#comments`));
    await loginAs('admin');

    expect(await screen.findByTestId('totp-step-gate')).toBeTruthy();
    expect(screen.queryByText('登录成功')).toBeNull();

    await new Promise((resolve) => setTimeout(resolve, 650));
    expect(window.location.href).toBe(loginUrl(`${POST_PATH}#comments`));
  });
});
