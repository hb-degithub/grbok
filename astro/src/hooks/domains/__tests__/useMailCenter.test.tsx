import { describe, it, expect, vi, beforeEach } from 'vitest';
import { renderHook, act } from '@testing-library/react';
import { useMailCenter } from '../useMailCenter';
import { mailService, type MailOverviewData } from '../../../lib/services/mailService';

const sampleOverview: MailOverviewData = {
  gateway: { configured: true, providerLabel: 'SMTP', port: 465, fromDomain: 'example.com', tlsMode: 'auto' },
  summary: {
    sent_24h: 12,
    failed_24h: 1,
    success_rate: 92,
    pending: 3,
    processing: 0,
    retry: 0,
    failed_outbox: 0,
  },
  checked_at: '2026-12-12T12:00:00.000Z',
};

describe('useMailCenter', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  it('clears stale overview data when a refresh fails', async () => {
    const spy = vi
      .spyOn(mailService, 'getMailOverview')
      .mockResolvedValueOnce(sampleOverview)
      .mockRejectedValueOnce({
        status: 503,
        response: { data: { code: 'MAIL_OVERVIEW_UNAVAILABLE' }, message: '邮件统计暂时不可用，请稍后重试' },
      });

    const { result } = renderHook(() => useMailCenter());

    await act(async () => {
      await result.current.loadTabData('overview');
    });
    expect(result.current.overview).toEqual(sampleOverview);

    await act(async () => {
      await result.current.loadTabData('overview');
    });

    expect(spy).toHaveBeenCalledTimes(2);
    expect(result.current.overview).toBeNull();
    expect(result.current.error).toBeTruthy();
  });
});
