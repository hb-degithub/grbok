import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';

/**
 * 后台安全 CSV 导出（计划 Task 11 / 设计 §3.2、§6.2、§8）。
 *
 * 这里锁定的是导出面板的可验证行为，不是源码文本：
 * 1. **权限**：只有 admin / super_admin 的工作台渲染它（本文件只测面板本身，
 *    admin gate 在 InsightsDashboard.test.tsx）；
 * 2. **独立查询**：导出只使用当前 range / filters / dimension，不把页面上的
 *    overview / drilldown 分页数据当作全量；请求里不带 compare；
 * 3. **step-up 前置**：本地没有有效 step-up 会话时一个请求都不发，只通知重验；
 *    服务端 403 ADMIN_STEP_UP_REQUIRED 同样通知重验、保留筛选、绝不自动重试；
 * 4. **真实鉴权头**：不 mock service，用真实 analyticsService + 模拟 fetch，
 *    断言 Authorization / X-Admin-Session / X-Browser-Fingerprint /
 *    X-Auth-Client-Time / X-Requested-With / X-Admin-Step-Up / `_ts` 全部发出；
 * 5. **下载生命周期**：成功才创建并 revoke Object URL；失败 / 403 / 预览中
 *    筛选变化都不触发下载；
 * 6. **诚实计数**：rows 只来自响应头；缺失时显示「不可用」而不是 0；
 *    truncated 可见；1y/all 的受限原因按「有没有生效筛选」区分——
 *    带筛选是 CROSS_FILTER_REQUIRES_RAW（该筛选超出 90 天原始事件保留期），
 *    无筛选是 POLICY_LIMITED；证据不足/矛盾时只说中性「历史导出受限」，
 *    三种都不算成功导出，也都不建议「增加筛选」；
 * 7. **窗口归属**：coverage 与当前 query 范围不一致（概览还在 loading 旧数据）时，
 *    不把新 range 配旧窗口，只说明「窗口由服务端 CSV 定义」。
 */

const { pbState, stepUpState, fetchMock, downloadSpies } = vi.hoisted(() => ({
  pbState: { client: null as unknown },
  stepUpState: {
    value: null as { credential: string; expiresAt: string } | null,
  },
  fetchMock: vi.fn(),
  downloadSpies: {
    createObjectURL: vi.fn(() => 'blob:analytics'),
    revokeObjectURL: vi.fn(),
    click: vi.fn(),
  },
}));

vi.mock('../../../../lib/pocketbase', () => ({
  getPocketBase: () => pbState.client,
}));

vi.mock('../../../../lib/admin-step-up', () => ({
  getAdminClientSession: () => 'session-abc',
  readAdminStepUp: () => stepUpState.value,
  clearAdminStepUp: () => {
    stepUpState.value = null;
  },
}));

vi.mock('../../../../lib/security', () => ({
  getBrowserFingerprint: async () => 'fingerprint-abc',
}));

import ExportPanel, { limitedExportReason } from '../ExportPanel';
import { analyticsService } from '../../../../lib/services/analyticsService';
import type { AnalyticsCoverage, AnalyticsQueryState } from '../../../../lib/analytics/types';

const STEP_UP = { credential: 'stepup-cred-1', expiresAt: '2099-01-01T00:00:00.000Z' };

const coverage: AnalyticsCoverage = {
  mode: 'raw',
  timezone: 'Asia/Shanghai',
  sourceMinDay: '2026-01-01',
  rawFromDay: '2026-01-01',
  rawStartDay: '2026-01-01',
  lastFinalizedDay: '2026-11-26',
  windowStartDay: '2026-10-29',
  windowEndDay: '2026-11-27',
  metricEndDay: '2026-11-27',
  coveredDays: 30,
  missingDays: [],
  partial: false,
  detail: 'available',
};

function makeQuery(overrides: Partial<AnalyticsQueryState> = {}): AnalyticsQueryState {
  return {
    range: '30d',
    filters: {},
    dimension: 'post',
    page: 1,
    limit: 20,
    compare: true,
    ...overrides,
  };
}

interface CsvResponseOptions {
  status?: number;
  body?: string;
  headers?: Record<string, string>;
}

function csvResponse(options: CsvResponseOptions = {}): Response {
  const status = options.status ?? 200;
  const headers = new Map(
    Object.entries(options.headers ?? {}).map(([key, value]) => [key.toLowerCase(), value]),
  );
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: (name: string) => headers.get(name.toLowerCase()) ?? null },
    text: async () => options.body ?? '',
    blob: async () => new Blob([options.body ?? 'dimension,key\npost,p1\n'], { type: 'text/csv' }),
  } as unknown as Response;
}

function statusText(): string {
  return screen.getByTestId('export-status').textContent ?? '';
}

beforeEach(() => {
  pbState.client = {
    baseUrl: 'http://localhost:8090',
    authStore: { token: 'token-abc' },
  };
  stepUpState.value = { ...STEP_UP };
  fetchMock.mockReset();
  downloadSpies.createObjectURL.mockClear();
  downloadSpies.revokeObjectURL.mockClear();
  downloadSpies.click.mockClear();
  vi.stubGlobal('fetch', fetchMock);
  Object.defineProperty(URL, 'createObjectURL', {
    value: downloadSpies.createObjectURL,
    configurable: true,
    writable: true,
  });
  Object.defineProperty(URL, 'revokeObjectURL', {
    value: downloadSpies.revokeObjectURL,
    configurable: true,
    writable: true,
  });
  vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {
    downloadSpies.click();
  });
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  stepUpState.value = null;
});

describe('ExportPanel · 当前查询与真实鉴权头', () => {
  it('展示窗口 / 筛选 / 维度 / 上限，导出时只发当前查询且带全部管理头', async () => {
    fetchMock.mockResolvedValue(
      csvResponse({
        headers: {
          'content-disposition': 'attachment; filename="analytics-30d-20261127.csv"',
          'x-exported-rows': '4',
          'x-truncated': 'false',
        },
      }),
    );

    render(
      <ExportPanel
        query={makeQuery({ filters: { postId: 'post1' } })}
        coverage={coverage}
      />,
    );

    expect(screen.getByTestId('export-window').textContent).toContain('2026-10-29');
    expect(screen.getByTestId('export-window').textContent).toContain('2026-11-27');
    expect(screen.getByTestId('export-filters').textContent).toContain('文章');
    expect(screen.getByTestId('export-filters').textContent).toContain('post1');
    expect(screen.getByTestId('export-dimension').textContent).toContain('文章');
    expect(screen.getByTestId('export-cap').textContent).toContain('10,000');
    // 导出前没有真实 rows：绝不显示「0 行」或伪造总量。
    expect(screen.queryByTestId('export-rows')).toBeNull();

    fireEvent.click(screen.getByTestId('export-button'));

    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toContain('/api/analytics/export?');
    expect(url).toContain('range=30d');
    expect(url).toContain('postId=post1');
    expect(url).toContain('dimension=post');
    // 导出只取当前窗口，不额外计算上一周期。
    expect(url).not.toContain('compare=');
    expect(url).toContain('_ts=');

    const headers = init.headers as Record<string, string>;
    expect(headers.Authorization).toBe('token-abc');
    expect(headers['X-Admin-Session']).toBe('session-abc');
    expect(headers['X-Browser-Fingerprint']).toBe('fingerprint-abc');
    expect(headers['X-Admin-Step-Up']).toBe('stepup-cred-1');
    expect(headers['X-Requested-With']).toBe('XMLHttpRequest');
    expect(Number.isNaN(Date.parse(headers['X-Auth-Client-Time'] ?? ''))).toBe(false);
    expect(init.method).toBe('GET');

    expect(await screen.findByTestId('export-filename')).toBeTruthy();
    expect(screen.getByTestId('export-filename').textContent).toContain('analytics-30d-20261127.csv');
    expect(screen.getByTestId('export-rows').textContent).toContain('4');
    expect(screen.getByTestId('export-generated-at').textContent).not.toBe('');
    expect(screen.getByTestId('export-truncated').textContent).toContain('未截断');

    // 真实下载：Blob 用完即 revoke。
    expect(downloadSpies.createObjectURL).toHaveBeenCalledTimes(1);
    expect(downloadSpies.click).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(downloadSpies.revokeObjectURL).toHaveBeenCalledWith('blob:analytics'));
  });

  it('没有有效 step-up 会话时一个请求都不发，只通知重验；重验后可手动重试', async () => {
    stepUpState.value = null;
    const dispatch = vi.spyOn(window, 'dispatchEvent');
    fetchMock.mockResolvedValue(csvResponse({ headers: { 'x-exported-rows': '1' } }));

    render(<ExportPanel query={makeQuery()} coverage={coverage} />);
    fireEvent.click(screen.getByTestId('export-button'));

    await waitFor(() => expect(statusText()).toContain('管理验证'));
    expect(fetchMock).not.toHaveBeenCalled();
    expect(downloadSpies.createObjectURL).not.toHaveBeenCalled();
    expect(downloadSpies.click).not.toHaveBeenCalled();
    expect(
      dispatch.mock.calls.some(
        ([event]) => (event as Event).type === 'blog:admin-step-up-required',
      ),
    ).toBe(true);

    // 再点一次仍未验证：仍然不发请求（没有自动/循环重试）。
    fireEvent.click(screen.getByTestId('export-button'));
    expect(fetchMock).not.toHaveBeenCalled();

    // 用户完成重验后手动重试：这时才发请求并下载。
    stepUpState.value = { credential: 'new-cred', expiresAt: '2099-01-01T00:00:00.000Z' };
    fireEvent.click(screen.getByTestId('export-button'));

    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    expect(await screen.findByTestId('export-filename')).toBeTruthy();
    expect(downloadSpies.createObjectURL).toHaveBeenCalledTimes(1);
  });

  it('服务端 403 ADMIN_STEP_UP_REQUIRED：通知重验、保留筛选、不下载、不自动重试', async () => {
    const dispatch = vi.spyOn(window, 'dispatchEvent');
    fetchMock.mockResolvedValueOnce(
      csvResponse({
        status: 403,
        body: JSON.stringify({ code: 'ADMIN_STEP_UP_REQUIRED', detail: '' }),
      }),
    );

    render(
      <ExportPanel
        query={makeQuery({ range: '7d', filters: { device: 'mobile' }, dimension: 'device' })}
        coverage={coverage}
      />,
    );
    fireEvent.click(screen.getByTestId('export-button'));

    await waitFor(() => expect(statusText()).toContain('重新验证'));
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(downloadSpies.createObjectURL).not.toHaveBeenCalled();
    expect(downloadSpies.click).not.toHaveBeenCalled();
    expect(
      dispatch.mock.calls.some(
        ([event]) => (event as Event).type === 'blog:admin-step-up-required',
      ),
    ).toBe(true);

    // 当前查询保留，用户不会丢失筛选。
    expect(screen.getByTestId('export-filters').textContent).toContain('设备');
    expect(screen.getByTestId('export-window').textContent).toContain('2026-10-29');

    // 等待一段时间后仍然只有一次请求：没有自动循环重试。
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 10));
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // 重验后手动重试成功。
    stepUpState.value = { credential: 'new-cred', expiresAt: '2099-01-01T00:00:00.000Z' };
    fetchMock.mockResolvedValueOnce(
      csvResponse({
        headers: {
          'content-disposition': 'attachment; filename="analytics-7d-device.csv"',
          'x-exported-rows': '2',
        },
      }),
    );
    fireEvent.click(screen.getByTestId('export-button'));

    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
    expect(await screen.findByTestId('export-filename')).toBeTruthy();
    expect(downloadSpies.createObjectURL).toHaveBeenCalledTimes(1);
  });
});

describe('ExportPanel · 下载生命周期与诚实计数', () => {
  it('导出中禁用按钮并保持可读状态，完成后恢复', async () => {
    let resolveFetch!: (response: Response) => void;
    fetchMock.mockReturnValue(
      new Promise<Response>((resolve) => {
        resolveFetch = resolve;
      }),
    );

    render(<ExportPanel query={makeQuery()} coverage={coverage} />);
    const button = screen.getByTestId('export-button') as HTMLButtonElement;
    fireEvent.click(button);

    await waitFor(() => expect(button.disabled).toBe(true));
    expect(statusText()).toContain('正在导出');

    await act(async () => {
      resolveFetch(csvResponse({ headers: { 'x-exported-rows': '3' } }));
    });
    await waitFor(() => expect(button.disabled).toBe(false));
    expect(await screen.findByTestId('export-rows')).toBeTruthy();
  });

  it('truncated 时明确提示达到上限，并展示真实 10,000 行', async () => {
    fetchMock.mockResolvedValue(
      csvResponse({
        headers: {
          'content-disposition': 'attachment; filename="analytics-30d.csv"',
          'x-exported-rows': '10000',
          'x-truncated': 'true',
        },
      }),
    );

    render(<ExportPanel query={makeQuery()} coverage={coverage} />);
    fireEvent.click(screen.getByTestId('export-button'));

    await waitFor(() => expect(statusText()).toContain('上限'));
    expect(screen.getByTestId('export-rows').textContent).toContain('10,000');
    expect(screen.getByTestId('export-truncated').textContent).toContain('已截断');
    expect(screen.getByTestId('export-filename')).toBeTruthy();
  });

  it('跨源读不到响应头时显示行数不可用，而不是伪造 0 行', async () => {
    fetchMock.mockResolvedValue(csvResponse({ body: 'dimension,key\n' }));

    render(<ExportPanel query={makeQuery()} coverage={coverage} />);
    fireEvent.click(screen.getByTestId('export-button'));

    await waitFor(() => expect(screen.getByTestId('export-rows')).toBeTruthy());
    expect(screen.getByTestId('export-rows').textContent).toContain('不可用');
    expect(screen.getByTestId('export-truncated').textContent).toContain('不可用');
  });

  it.each(['1y', 'all'] as const)(
    '%s 的 POLICY_LIMITED 0 行：明确历史导出受限，不把空文件当成功',
    async (range) => {
      fetchMock.mockResolvedValue(
        csvResponse({
          headers: {
            'content-disposition': `attachment; filename="analytics-${range}.csv"`,
            'x-exported-rows': '0',
            'x-truncated': 'false',
          },
        }),
      );

      render(<ExportPanel query={makeQuery({ range })} coverage={coverage} />);
      // 导出前就知道该范围只提供汇总/单维度排行。
      expect(screen.getByTestId('export-range-warning').textContent).toContain('历史');

      fireEvent.click(screen.getByTestId('export-button'));

      await waitFor(() => expect(statusText()).toContain('历史导出受限'));
      expect(statusText()).not.toContain('已导出 0 行');
      expect(screen.getByTestId('export-rows').textContent).toContain('0 行');
      // 仍然展示真实文件信息，但状态不是成功。
      expect(screen.getByTestId('export-filename').textContent).toContain(`analytics-${range}.csv`);
    },
  );

  it('1y/all 行数响应头缺失时仍按历史导出受限处理，不伪装成功', async () => {
    fetchMock.mockResolvedValue(
      csvResponse({
        headers: { 'content-disposition': 'attachment; filename="analytics-all.csv"' },
      }),
    );

    render(<ExportPanel query={makeQuery({ range: 'all' })} coverage={coverage} />);
    fireEvent.click(screen.getByTestId('export-button'));

    await waitFor(() => expect(statusText()).toContain('历史导出受限'));
    expect(statusText()).toContain('不可验证');
    expect(screen.getByTestId('export-rows').textContent).toContain('不可用');
  });

  it('普通范围 0 行是真实空结果，不冒充成功也不冒充失败', async () => {
    fetchMock.mockResolvedValue(
      csvResponse({ headers: { 'x-exported-rows': '0', 'x-truncated': 'false' } }),
    );

    render(<ExportPanel query={makeQuery({ range: '30d' })} coverage={coverage} />);
    fireEvent.click(screen.getByTestId('export-button'));

    await waitFor(() => expect(screen.getByTestId('export-rows')).toBeTruthy());
    expect(screen.getByTestId('export-rows').textContent).toContain('0 行');
    expect(statusText()).toContain('没有可导出的聚合行');
    expect(statusText()).not.toContain('历史导出受限');
  });
});

describe('ExportPanel · 历史范围的受限原因必须说准', () => {
  it.each(['1y', 'all'] as const)(
    '%s + 生效筛选：是 CROSS_FILTER_REQUIRES_RAW（该筛选超出 90 天下钻保留），不是 POLICY_LIMITED，也不建议增加筛选',
    async (range) => {
      fetchMock.mockResolvedValue(
        csvResponse({
          headers: {
            'content-disposition': `attachment; filename="analytics-${range}-post1.csv"`,
            'x-exported-rows': '0',
            'x-truncated': 'false',
          },
        }),
      );

      render(
        <ExportPanel
          query={makeQuery({ range, filters: { postId: 'post1' } })}
          coverage={{ ...coverage, detail: 'CROSS_FILTER_REQUIRES_RAW' }}
          coverageRange={range}
        />,
      );

      // 导出前：历史范围横幅就按 CROSS_FILTER 说明，不写 POLICY_LIMITED。
      const warning = screen.getByTestId('export-range-warning');
      expect(warning.getAttribute('data-limit-reason')).toBe('CROSS_FILTER_REQUIRES_RAW');
      expect(warning.textContent).toContain('CROSS_FILTER_REQUIRES_RAW');
      expect(warning.textContent).toContain('90 天');
      expect(warning.textContent).not.toContain('POLICY_LIMITED');
      expect(warning.textContent).not.toContain('增加筛选');

      fireEvent.click(screen.getByTestId('export-button'));

      await waitFor(() => expect(statusText()).toContain('历史导出受限'));
      const status = screen.getByTestId('export-status');
      expect(status.getAttribute('data-limit-reason')).toBe('CROSS_FILTER_REQUIRES_RAW');
      expect(statusText()).toContain('CROSS_FILTER_REQUIRES_RAW');
      expect(statusText()).toContain('所选筛选');
      expect(statusText()).toContain('90 天');
      expect(statusText()).toContain('这不是成功导出');
      // 不能把带筛选的限制说成 POLICY_LIMITED，也不能建议「增加筛选」。
      expect(statusText()).not.toContain('POLICY_LIMITED');
      expect(statusText()).not.toContain('增加筛选');
      expect(statusText()).not.toContain('已导出');
      // 受限仍然展示真实文件信息，但状态不是成功。
      expect(screen.getByTestId('export-rows').textContent).toContain('0 行');
      expect(screen.getByTestId('export-filename').textContent).toContain(`analytics-${range}-post1.csv`);
    },
  );

  it('1y / all 没有生效筛选时才说 POLICY_LIMITED', async () => {
    fetchMock.mockResolvedValue(
      csvResponse({ headers: { 'x-exported-rows': '0', 'x-truncated': 'false' } }),
    );

    render(<ExportPanel query={makeQuery({ range: '1y' })} coverage={coverage} coverageRange="1y" />);

    expect(screen.getByTestId('export-range-warning').getAttribute('data-limit-reason')).toBe('POLICY_LIMITED');
    expect(screen.getByTestId('export-range-warning').textContent).toContain('POLICY_LIMITED');

    fireEvent.click(screen.getByTestId('export-button'));

    await waitFor(() => expect(statusText()).toContain('POLICY_LIMITED'));
    expect(statusText()).not.toContain('CROSS_FILTER_REQUIRES_RAW');
    expect(statusText()).not.toContain('增加筛选');
    expect(statusText()).toContain('这不是成功导出');
  });

  it('概览丢弃了筛选（detail=POLICY_LIMITED）时，带筛选的导出仍按 CROSS_FILTER 解释', async () => {
    // 1y/all 的 overview 只收公开筛选：country 这类筛选会被丢掉，于是 coverage
    // 报 POLICY_LIMITED，而真实导出请求（带 country）在服务端是 CROSS_FILTER。
    fetchMock.mockResolvedValue(
      csvResponse({ headers: { 'x-exported-rows': '0', 'x-truncated': 'false' } }),
    );

    render(
      <ExportPanel
        query={makeQuery({ range: 'all', filters: { country: 'CN' } })}
        coverage={{ ...coverage, detail: 'POLICY_LIMITED' }}
        coverageRange="all"
      />,
    );
    fireEvent.click(screen.getByTestId('export-button'));

    await waitFor(() => expect(statusText()).toContain('历史导出受限'));
    expect(screen.getByTestId('export-status').getAttribute('data-limit-reason')).toBe(
      'CROSS_FILTER_REQUIRES_RAW',
    );
    expect(statusText()).not.toContain('POLICY_LIMITED');
  });

  it('能力代码与筛选证据矛盾时只说中性「历史导出受限」，不编具体原因', async () => {
    fetchMock.mockResolvedValue(
      csvResponse({ headers: { 'x-exported-rows': '0', 'x-truncated': 'false' } }),
    );

    render(
      <ExportPanel
        query={makeQuery({ range: '30d' })}
        coverage={{ ...coverage, detail: 'CROSS_FILTER_REQUIRES_RAW' }}
        coverageRange="30d"
      />,
    );
    fireEvent.click(screen.getByTestId('export-button'));

    await waitFor(() => expect(statusText()).toContain('历史导出受限'));
    const status = screen.getByTestId('export-status');
    expect(status.getAttribute('data-limit-reason')).toBe('UNKNOWN');
    expect(statusText()).not.toContain('POLICY_LIMITED');
    expect(statusText()).not.toContain('CROSS_FILTER_REQUIRES_RAW');
    expect(statusText()).toContain('这不是成功导出');
  });

  it('limitedExportReason 只对可靠证据给出代码', () => {
    expect(limitedExportReason({ range: '1y', hasFilters: true })).toBe('CROSS_FILTER_REQUIRES_RAW');
    expect(limitedExportReason({ range: 'all', hasFilters: true })).toBe('CROSS_FILTER_REQUIRES_RAW');
    expect(limitedExportReason({ range: '1y', hasFilters: false })).toBe('POLICY_LIMITED');
    expect(limitedExportReason({ range: 'all', hasFilters: false })).toBe('POLICY_LIMITED');
    // 普通范围没有可靠原因：不猜。
    expect(limitedExportReason({ range: '30d', hasFilters: true })).toBeNull();
    expect(limitedExportReason({ range: '30d', hasFilters: false, coverageDetail: 'available' })).toBeNull();
    // coverage 的能力代码与当前筛选状态矛盾时也不猜。
    expect(
      limitedExportReason({ range: '30d', hasFilters: false, coverageDetail: 'CROSS_FILTER_REQUIRES_RAW' }),
    ).toBeNull();
    // 同范围 coverage 的能力代码是有效证据。
    expect(
      limitedExportReason({ range: '90d', hasFilters: true, coverageDetail: 'CROSS_FILTER_REQUIRES_RAW' }),
    ).toBe('CROSS_FILTER_REQUIRES_RAW');
    expect(
      limitedExportReason({ range: '90d', hasFilters: false, coverageDetail: 'POLICY_LIMITED' }),
    ).toBe('POLICY_LIMITED');
  });
});

describe('ExportPanel · 窗口归属（服务端 CSV 权威）', () => {
  it('概览仍在 loading 旧范围时，不把旧窗口日期配给新 range', () => {
    render(
      <ExportPanel
        query={makeQuery({ range: '7d' })}
        coverage={coverage}
        coverageRange="30d"
      />,
    );

    const window = screen.getByTestId('export-window');
    expect(window.getAttribute('data-window-source')).toBe('server-csv');
    expect(window.textContent).toContain('按当前筛选导出');
    expect(window.textContent).toContain('服务端 CSV');
    // 旧范围的日期不能出现在新范围的导出窗口里。
    expect(window.textContent).not.toContain('2026-10-29');
    expect(window.textContent).not.toContain('2026-11-27');
    // 但可以说明概览还在旧范围，避免用户误以为导出了旧窗口。
    expect(window.textContent).toContain('近 30 天');
  });

  it('coverage 与当前范围一致时才展示概览窗口日期', () => {
    render(
      <ExportPanel
        query={makeQuery({ range: '30d' })}
        coverage={coverage}
        coverageRange="30d"
      />,
    );

    const window = screen.getByTestId('export-window');
    expect(window.getAttribute('data-window-source')).toBe('overview');
    expect(window.textContent).toContain('2026-10-29');
    expect(window.textContent).toContain('2026-11-27');
  });

  it('没有 range 来源信息时不伪造成 mismatch，仍展示概览窗口', () => {
    render(<ExportPanel query={makeQuery({ range: '30d' })} coverage={coverage} />);
    const window = screen.getByTestId('export-window');
    expect(window.getAttribute('data-window-source')).toBe('overview');
    expect(window.textContent).toContain('2026-10-29');
  });
});

describe('ExportPanel · 失败与筛选变化不泄漏旧下载', () => {
  it('service 失败（网络）不触发下载，保留查询并提供手动重试', async () => {
    const exportSpy = vi.spyOn(analyticsService, 'exportCsv').mockRejectedValue(
      Object.assign(new Error('网络连接失败'), {
        code: 'NETWORK',
        status: 0,
        response: { data: { code: 'NETWORK' } },
      }),
    );

    render(
      <ExportPanel
        query={makeQuery({ filters: { referrerOrigin: 'https://example.com' } })}
        coverage={coverage}
      />,
    );
    fireEvent.click(screen.getByTestId('export-button'));

    await waitFor(() => expect(statusText()).toContain('网络连接失败'));
    expect(exportSpy).toHaveBeenCalledWith(
      {
        range: '30d',
        filters: { referrerOrigin: 'https://example.com' },
        dimension: 'post',
        compare: false,
      },
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );
    expect(downloadSpies.createObjectURL).not.toHaveBeenCalled();
    expect(downloadSpies.click).not.toHaveBeenCalled();
    // 查询保留
    expect(screen.getByTestId('export-filters').textContent).toContain('来源');
    expect(statusText()).toContain('筛选已保留');
  });

  it('真实 500 失败不下载，并可手动重试成功', async () => {
    fetchMock.mockResolvedValueOnce(
      csvResponse({
        status: 500,
        body: JSON.stringify({ code: 'QUERY_FAILED', detail: 'EXPORT_FAILED' }),
      }),
    );

    render(<ExportPanel query={makeQuery()} coverage={coverage} />);
    fireEvent.click(screen.getByTestId('export-button'));

    await waitFor(() => expect(statusText()).toContain('查询失败'));
    expect(downloadSpies.createObjectURL).not.toHaveBeenCalled();
    expect(downloadSpies.click).not.toHaveBeenCalled();

    fetchMock.mockResolvedValueOnce(csvResponse({ headers: { 'x-exported-rows': '1' } }));
    fireEvent.click(screen.getByTestId('export-button'));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
    expect(await screen.findByTestId('export-rows')).toBeTruthy();
    expect(downloadSpies.createObjectURL).toHaveBeenCalledTimes(1);
  });

  it('筛选 / 范围变化后清空旧导出摘要，不展示上一份下载信息', async () => {
    fetchMock.mockResolvedValue(
      csvResponse({
        headers: {
          'content-disposition': 'attachment; filename="analytics-30d.csv"',
          'x-exported-rows': '4',
        },
      }),
    );

    const { rerender } = render(<ExportPanel query={makeQuery()} coverage={coverage} />);
    fireEvent.click(screen.getByTestId('export-button'));
    expect(await screen.findByTestId('export-filename')).toBeTruthy();

    rerender(
      <ExportPanel
        query={makeQuery({ range: '7d', filters: { device: 'mobile' }, dimension: 'device' })}
        coverage={coverage}
      />,
    );

    await waitFor(() => expect(screen.queryByTestId('export-filename')).toBeNull());
    expect(screen.getByTestId('export-filters').textContent).toContain('设备');
    expect(statusText()).toContain('尚未导出');
  });

  it('导出进行中切换筛选会中止请求，不会下载旧窗口文件', async () => {
    fetchMock.mockImplementation((_url, init) => new Promise<Response>((_resolve, reject) => {
      const signal = (init as RequestInit).signal;
      signal?.addEventListener('abort', () => {
        reject(new DOMException('Aborted', 'AbortError'));
      });
    }));

    const { rerender } = render(<ExportPanel query={makeQuery()} coverage={coverage} />);
    fireEvent.click(screen.getByTestId('export-button'));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));

    rerender(
      <ExportPanel
        query={makeQuery({ range: '7d', filters: { postId: 'post1' } })}
        coverage={coverage}
      />,
    );

    await waitFor(() => expect(screen.queryByTestId('export-filename')).toBeNull());
    expect(downloadSpies.createObjectURL).not.toHaveBeenCalled();
    expect(downloadSpies.click).not.toHaveBeenCalled();
    // 取消不是错误：不会把 abort 显示成查询失败。
    expect(statusText()).not.toContain('查询失败');
    expect(statusText()).not.toContain('网络连接失败');
  });
});

describe('ExportPanel · 键盘与语义', () => {
  it('导出是原生 button，状态是可朗读的 status，且有说明关联', () => {
    render(<ExportPanel query={makeQuery()} coverage={coverage} />);

    const button = screen.getByTestId('export-button') as HTMLButtonElement;
    expect(button.tagName).toBe('BUTTON');
    expect(button.disabled).toBe(false);
    expect(button.getAttribute('aria-describedby')).toBeTruthy();

    const status = screen.getByTestId('export-status');
    expect(status.getAttribute('role')).toBe('status');
    expect(status.getAttribute('aria-live')).toBe('polite');
    expect(status.getAttribute('aria-atomic')).toBe('true');
  });
});
