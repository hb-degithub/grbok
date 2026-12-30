import React from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import EsaCacheManager from './EsaCacheManager';

const purgeAllMock = vi.fn().mockResolvedValue({ ok: true, tasks: [] });
const purgeUrlsMock = vi.fn().mockResolvedValue({ ok: true, tasks: [] });
const saveMock = vi.fn().mockResolvedValue(undefined);
const refreshTasksMock = vi.fn().mockResolvedValue(undefined);
const dismissMessagesMock = vi.fn();

vi.mock('../../../hooks/domains/useEsaCache', () => ({
  useEsaCache: () => ({
    config: {
      configured: false,
      enabled: false,
      accessKeyId: '',
      siteId: 0,
      hasSecret: false,
      updatedAt: '',
    },
    tasks: [],
    loading: false,
    saving: false,
    purging: false,
    error: '',
    notice: '',
    save: saveMock,
    purgeAll: purgeAllMock,
    purgeUrls: purgeUrlsMock,
    refreshTasks: refreshTasksMock,
    dismissMessages: dismissMessagesMock,
  }),
}));

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe('EsaCacheManager · 服务端默认凭证（.env / STS）兜底', () => {
  it('数据库未保存手动凭证时仍显示服务端默认凭证状态，且不禁用全站/路径刷新按钮', () => {
    render(<EsaCacheManager />);

    expect(screen.getByText('服务端默认凭证（.env / STS）')).toBeTruthy();

    const purgeAllBtn = screen.getByRole('button', { name: '全站刷新' });
    expect((purgeAllBtn as HTMLButtonElement).disabled).toBe(false);

    fireEvent.click(purgeAllBtn);
    const confirmBtn = screen.getByRole('button', { name: '确认全站刷新' });
    fireEvent.click(confirmBtn);
    expect(purgeAllMock).toHaveBeenCalledTimes(1);
  });
});
