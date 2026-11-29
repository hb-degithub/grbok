import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';

/**
 * R5 · 邮箱验证码登录后的回跳落点（与密码登录共用同一套解析）。
 *
 * 契约：
 * 1. 读者带合法 `?redirect=` → 回到原文章 + 受控锚点；
 * 2. 开放重定向 → 默认落点 `/`；
 * 3. 管理员/作者带 redirect 仍回 `/admin`。
 */

const otp = vi.hoisted(() => ({
  requestOTP: vi.fn(),
  authWithOTP: vi.fn(),
}));

vi.mock('../../../hooks/usePocketBase', () => ({
  usePocketBase: () => ({
    requestOTP: otp.requestOTP,
    authWithOTP: otp.authWithOTP,
  }),
}));

// 人机验证组件在 jsdom 下没有真实挑战；本用例只关心登录后的回跳。
vi.mock('../AltchaField', () => ({
  __esModule: true,
  default: () => <div data-testid="altcha-stub" />,
}));

import MagicLinkForm from '../MagicLinkForm';

const POST_PATH = '/posts/orbital-reading-fixture';
const originalLocation = window.location;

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

async function loginWithOtp(role: string) {
  otp.requestOTP.mockResolvedValue({ data: { otpId: 'otp-1' }, error: null });
  otp.authWithOTP.mockResolvedValue({
    success: true,
    data: { record: { id: 'u1', email: 'reader@example.com', role } },
    error: null,
  });

  render(<MagicLinkForm />);

  fireEvent.change(screen.getByLabelText('邮箱地址', { exact: true }), {
    target: { value: 'reader@example.com' },
  });
  fireEvent.submit(document.querySelector('form') as HTMLFormElement);
  await screen.findByText('验证码已发送，请查看邮箱并输入收到的验证码。');

  fireEvent.change(screen.getByLabelText('验证码'), { target: { value: '123456' } });
  fireEvent.submit(document.querySelector('form') as HTMLFormElement);
  await screen.findByText('验证成功');
}

beforeEach(() => {
  otp.requestOTP.mockReset();
  otp.authWithOTP.mockReset();
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  Object.defineProperty(window, 'location', { configurable: true, writable: true, value: originalLocation });
});

describe('MagicLinkForm · redirect 回跳', () => {
  it('读者带合法 redirect 时回到文章 #comments', async () => {
    stubLocation(loginUrl(`${POST_PATH}#comments`));
    await loginWithOtp('reader');

    await waitFor(
      () => expect(window.location.href).toBe(`${POST_PATH}#comments`),
      { timeout: 3000 },
    );
  });

  it('读者带开放重定向参数时回退默认落点 /', async () => {
    stubLocation(loginUrl('https://evil.com/phish'));
    await loginWithOtp('reader');

    await waitFor(() => expect(window.location.href).toBe('/'), { timeout: 3000 });
  });

  it('管理员带 redirect 仍回 /admin', async () => {
    stubLocation(loginUrl(`${POST_PATH}#post-actions`));
    await loginWithOtp('admin');

    await waitFor(() => expect(window.location.href).toBe('/admin'), { timeout: 3000 });
  });
});
