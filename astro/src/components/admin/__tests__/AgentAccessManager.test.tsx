import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';

const serviceMocks = vi.hoisted(() => ({
  fetchAgentAccessStatus: vi.fn(),
  updateAgentApiEnabled: vi.fn(),
  createAgentToken: vi.fn(),
  revokeAgentToken: vi.fn(),
  revokeAllAgentTokens: vi.fn(),
}));

vi.mock('../../../lib/services/agentAccessService', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../lib/services/agentAccessService')>();
  return { ...actual, ...serviceMocks };
});

import AgentAccessManager from '../AgentAccessManager';

const BASE_STATUS = {
  enabled: false,
  can_toggle_global: true,
  can_revoke_all: true,
  max_ttl_days: 90,
  max_active_tokens: 10,
  active_count: 1,
  allowed_scopes: ['posts:read', 'posts:write', 'comments:read', 'comments:moderate', 'comments:reply', 'tags:write'] as const,
  tokens: [
    {
      id: 'tok_1',
      owner: 'u1',
      owner_name: 'HB',
      label: '现有 Gemini 助手',
      selector_prefix: 'hba_v1.ABCDEFGH...',
      scopes: ['posts:read', 'comments:read'] as const,
      allowed_ips: [],
      status: 'active' as const,
      expires_at: '2027-01-15T00:00:00.000Z',
      revoked_at: null,
      last_used_at: null,
      last_used_ip: null,
      created: '2026-12-17T00:00:00.000Z',
    },
  ],
};

beforeEach(() => {
  serviceMocks.fetchAgentAccessStatus.mockReset();
  serviceMocks.updateAgentApiEnabled.mockReset();
  serviceMocks.createAgentToken.mockReset();
  serviceMocks.revokeAgentToken.mockReset();
  serviceMocks.revokeAllAgentTokens.mockReset();
  serviceMocks.fetchAgentAccessStatus.mockResolvedValue(BASE_STATUS);
});

afterEach(cleanup);

describe('AgentAccessManager', () => {
  it('渲染状态、已有令牌并支持切换全局总开关', async () => {
    serviceMocks.updateAgentApiEnabled.mockResolvedValue({ enabled: true });

    render(<AgentAccessManager />);

    expect(await screen.findByText('现有 Gemini 助手')).toBeTruthy();
    expect(screen.getByText('已熔断关闭')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: '启用 Agent 接口' }));

    await waitFor(() => {
      expect(serviceMocks.updateAgentApiEnabled).toHaveBeenCalledWith(true);
    });
    expect(await screen.findByText('已启用')).toBeTruthy();
  });

  it('签发新令牌后仅展示一次明文，且快捷模板不含任何明文令牌', async () => {
    const fakePlaintext = `hba_v1.${'A'.repeat(24)}.${'B'.repeat(43)}`;
    serviceMocks.createAgentToken.mockResolvedValue({
      token: fakePlaintext,
      record: {
        ...BASE_STATUS.tokens[0],
        id: 'tok_2',
        label: '新写作助手',
      },
    });

    render(<AgentAccessManager />);
    await screen.findByText('现有 Gemini 助手');

    fireEvent.change(screen.getByLabelText('令牌名称'), { target: { value: '新写作助手' } });
    fireEvent.click(screen.getByRole('button', { name: '只读分析' }));
    fireEvent.click(screen.getByRole('button', { name: '签发新 Token' }));

    await waitFor(() => {
      expect(serviceMocks.createAgentToken).toHaveBeenCalledWith({
        label: '新写作助手',
        scopes: ['posts:read', 'comments:read'],
        ttl_days: 30,
        allowed_ips: [],
      });
    });

    const tokenEl = await screen.findByTestId('issued-plaintext-token') as HTMLTextAreaElement;
    expect(tokenEl.value).toBe(fakePlaintext);

    // 验证当 navigator.clipboard 不可用时自动降级到 execCommand('copy')
    const execMock = vi.fn(() => true);
    Object.defineProperty(document, 'execCommand', { value: execMock, configurable: true });
    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText: vi.fn().mockRejectedValue(new Error('denied')) },
      configurable: true,
    });
    fireEvent.click(screen.getByRole('button', { name: '复制明文 Token' }));
    await waitFor(() => {
      expect(execMock).toHaveBeenCalledWith('copy');
    });
    expect(await screen.findByRole('button', { name: '已复制到剪贴板' })).toBeTruthy();

    // 展开接入模板，确认绝不泄露明文 Token
    fireEvent.click(screen.getByRole('button', { name: '展开预览' }));
    const pre = screen.getByText(/API 基础地址/);
    expect(pre.textContent).not.toContain(fakePlaintext);
  });

  it('单条吊销走 ConfirmDialog 二次确认', async () => {
    serviceMocks.revokeAgentToken.mockResolvedValue({
      revoked: true,
      id: 'tok_1',
      revoked_at: '2026-12-17T12:00:00.000Z',
    });

    render(<AgentAccessManager />);
    await screen.findByText('现有 Gemini 助手');

    fireEvent.click(screen.getByRole('button', { name: '立即吊销' }));
    expect(screen.getByText('吊销 Agent 令牌')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: '确认吊销' }));
    await waitFor(() => {
      expect(serviceMocks.revokeAgentToken).toHaveBeenCalledWith('tok_1');
    });
  });
});
