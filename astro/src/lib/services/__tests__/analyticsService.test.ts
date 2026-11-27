import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * 统一分析接口的前端服务契约（Task 5）。
 *
 * 全部期望值来自后端真实实现 `pb_hooks/lib/analytics_query.js`
 * 与 `scripts/test-analytics-local.mjs` 的 `[api]` 套件：
 * - 非法 range 必须失败关闭（400 INVALID_RANGE），前端不得静默回落成 7d；
 * - 指标 null 原样返回（能力限制 / 覆盖不足），绝不转成 0；
 * - drilldown / export 必须显式 PB Authorization + step-up 头（raw fetch 不走 beforeSend）；
 * - 导出读取 X-Exported-Rows / X-Truncated / Content-Disposition，缺失时是 null 而不是 0/false。
 */

const { pbState, stepUpState } = vi.hoisted(() => ({
  pbState: { client: null as unknown },
  stepUpState: { value: null as { credential: string; expiresAt: string } | null },
}));

vi.mock('../../pocketbase', () => ({
  getPocketBase: () => pbState.client,
}));

vi.mock('../../admin-step-up', () => ({
  getAdminClientSession: () => 'session-abc',
  readAdminStepUp: () => stepUpState.value,
}));

vi.mock('../../security', () => ({
  getBrowserFingerprint: async () => 'fingerprint-abc',
}));

import { AnalyticsRequestError, analyticsService, parseRetryAfterSeconds } from '../analyticsService';
import { isStepUpRequired } from '../../pb-error';
import { notifyStepUpExpired } from '../../step-up-recovery';
import { isAnalyticsCancellation, type AnalyticsOverview } from '../../analytics/types';

interface FakePb {
  sent: string[];
  calls: { path: string; options: Record<string, unknown> }[];
  reply: unknown;
  fail: unknown;
  /** 覆盖 send 的返回（用于验证共享 promise / 延迟完成）。 */
  impl: ((path: string, options: Record<string, unknown>) => Promise<unknown>) | null;
  baseUrl: string;
  authStore: { token: string };
  send: (path: string, options?: Record<string, unknown>) => Promise<unknown>;
}

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason?: unknown) => void;
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeFakePb(): FakePb {
  const fake: FakePb = {
    sent: [],
    calls: [],
    reply: null,
    fail: null,
    impl: null,
    baseUrl: 'http://localhost:8090',
    authStore: { token: 'token-abc' },
    send: (path, options = {}) => {
      fake.sent.push(path);
      fake.calls.push({ path, options });
      if (fake.impl) return fake.impl(path, options);
      return fake.fail ? Promise.reject(fake.fail) : Promise.resolve(fake.reply);
    },
  };
  return fake;
}

const baseOverview: AnalyticsOverview = {
  meta: {
    range: '30d',
    fromDay: '2026-10-29',
    toDay: '2026-11-27',
    from: '2026-10-28 16:00:00.000Z',
    toExclusive: '2026-11-27 16:00:00.000Z',
    compare: true,
    previous: { fromDay: '2026-10-11', toDay: '2026-11-25' },
    timezone: 'Asia/Shanghai',
    generatedAt: '2026-11-27T01:00:00.000Z',
    filters: {},
    dimension: null,
    scope: 'public',
  },
  coverage: {
    mode: 'mixed-daily',
    timezone: 'Asia/Shanghai',
    sourceMinDay: '2026-06-30',
    rawFromDay: '2026-08-30',
    rawStartDay: '2026-08-30',
    lastFinalizedDay: '2026-11-26',
    windowStartDay: '2026-10-29',
    windowEndDay: '2026-11-27',
    metricEndDay: '2026-11-27',
    coveredDays: 30,
    missingDays: [],
    partial: false,
    detail: 'available',
  },
  metrics: {
    pageViews: 158,
    visitorDays: 157,
    averageDaily: 158 / 30,
    completeDayAverage: 153 / 29,
    coveredDayAverage: 158 / 30,
    todayPartial: 5,
    interactions: 3,
  },
  compare: { available: true, baseline: 5, delta: 0.275, reason: null },
  series: [{ bucket: '2026-11-27', pageViews: 5, visitorDays: 5, complete: false }],
  countries: [{ key: 'CN', level: 'medium' }],
  smallCountryCount: 1,
  geo: { status: 'ready' },
  availability: { views: true, interactions: true, geo: true },
  topPosts: [{ key: 'p1', title: 'Fixture One', slug: 'fixture-one', views: 124, visitorDays: 123 }],
  topReferrers: [{ key: 'https://ref-a.example', views: 90 }],
  topDevices: null,
};

const sentQuery = (fake: FakePb, index = 0): string => {
  const path = fake.sent[index] ?? '';
  const at = path.indexOf('?');
  return at === -1 ? '' : path.slice(at + 1);
};

describe('analyticsService · 请求编码与失败关闭', () => {
  beforeEach(() => {
    pbState.client = makeFakePb();
    stepUpState.value = null;
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('保留 90d 并编码/规范化交叉筛选（特殊字符不被手工拼接）', async () => {
    const fake = pbState.client as FakePb;
    fake.reply = baseOverview;

    await analyticsService.overview({
      range: '90d',
      filters: { postId: 'p_1', country: 'cn', referrerOrigin: 'HTTPS://Ref.Example.COM/x?y=1' },
      compare: true,
    });

    const query = sentQuery(fake);
    expect(fake.sent[0]).toContain('/api/analytics/overview?');
    expect(query).toContain('range=90d');
    expect(query).toContain('postId=p_1');
    expect(query).toContain('country=CN');
    // origin 只保留 scheme://host（丢弃 path/query），scheme 小写、host 原样
    expect(query).toContain('referrerOrigin=https%3A%2F%2FRef.Example.COM');
    expect(query).toContain('compare=previous');
    expect(fake.calls[0]?.options.method).toBe('GET');
  });

  it('缺省 range 是 30d，且默认开启环比', async () => {
    const fake = pbState.client as FakePb;
    fake.reply = baseOverview;

    await analyticsService.overview();

    expect(sentQuery(fake)).toContain('range=30d');
    expect(sentQuery(fake)).toContain('compare=previous');
  });

  it('非法 range 失败关闭，绝不静默回落成合法范围', async () => {
    const fake = pbState.client as FakePb;
    fake.reply = baseOverview;

    await expect(
      analyticsService.overview({ range: '180d' as unknown as '30d' }),
    ).rejects.toMatchObject({ code: 'INVALID_RANGE' });
    expect(fake.sent).toHaveLength(0);
  });

  it('未知筛选键与 postId+path 冲突都是 INVALID_FILTER', async () => {
    const fake = pbState.client as FakePb;
    fake.reply = baseOverview;

    await expect(
      analyticsService.overview({ filters: { visitor_hash: 'abc' } as never }),
    ).rejects.toMatchObject({ code: 'INVALID_FILTER' });
    await expect(
      analyticsService.overview({ filters: { postId: 'p1', path: '/about' } }),
    ).rejects.toMatchObject({ code: 'INVALID_FILTER' });
    expect(fake.sent).toHaveLength(0);
  });

  it('overview 不允许 dimension（服务端 400 DIMENSION_REQUIRES_DRILLDOWN）', async () => {
    const fake = pbState.client as FakePb;
    fake.reply = baseOverview;

    await expect(analyticsService.overview({ dimension: 'country' })).rejects.toMatchObject({
      code: 'INVALID_FILTER',
    });
    expect(fake.sent).toHaveLength(0);
  });

  it('drilldown 必须显式给 dimension，并编码分页', async () => {
    const fake = pbState.client as FakePb;
    fake.reply = { ...baseOverview, items: [], pagination: { total: 0, page: 1, limit: 20, totalPages: 0 } };

    await expect(analyticsService.drilldown({})).rejects.toMatchObject({ code: 'INVALID_FILTER' });

    await analyticsService.drilldown({ range: '30d', dimension: 'country', page: 2, limit: 100 });
    expect(fake.sent[0]).toContain('/api/analytics/drilldown?');
    expect(sentQuery(fake)).toContain('dimension=country');
    expect(sentQuery(fake)).toContain('page=2');
    expect(sentQuery(fake)).toContain('limit=100');
  });

  it('limit 超过上限按服务端口径截断到 100，非法页码失败关闭', async () => {
    const fake = pbState.client as FakePb;
    fake.reply = { ...baseOverview, items: [], pagination: { total: 0, page: 1, limit: 100, totalPages: 0 } };

    await analyticsService.drilldown({ dimension: 'post', limit: 500 });
    expect(sentQuery(fake)).toContain('limit=100');

    await expect(analyticsService.drilldown({ dimension: 'post', page: 0 })).rejects.toMatchObject({
      code: 'INVALID_FILTER',
    });
  });

  it('取消只作用于本次调用：signal 不下传共享请求，底层 promise 继续完成', async () => {
    const fake = pbState.client as FakePb;
    const shared = deferred<AnalyticsOverview>();
    fake.impl = () => shared.promise;

    const controller = new AbortController();
    const pending = analyticsService.overview({}, { signal: controller.signal });
    // pb-cache 的匿名 GET 是 single-flight：把 signal 传下去会连带拒绝别的 consumer。
    expect(fake.calls[0]?.options.signal).toBeUndefined();

    controller.abort();
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' });

    shared.resolve(baseOverview);
    await expect(shared.promise).resolves.toEqual(baseOverview);
  });

  it('共享 promise 场景：一个 consumer abort 不会伤害另一个 consumer', async () => {
    const fake = pbState.client as FakePb;
    const shared = deferred<AnalyticsOverview>();
    fake.impl = () => shared.promise;

    const first = new AbortController();
    const second = new AbortController();
    const a = analyticsService.overview({}, { signal: first.signal });
    const b = analyticsService.overview({}, { signal: second.signal });

    first.abort();
    await expect(a).rejects.toMatchObject({ name: 'AbortError' });
    shared.resolve(baseOverview);

    await expect(b).resolves.toEqual(baseOverview);
    expect(second.signal.aborted).toBe(false);
    expect(fake.calls.every((call) => call.options.signal === undefined)).toBe(true);
  });

  it('已经中止的 signal 在发请求前就失败关闭', async () => {
    const fake = pbState.client as FakePb;
    const controller = new AbortController();
    controller.abort();

    await expect(analyticsService.overview({}, { signal: controller.signal })).rejects.toMatchObject({
      name: 'AbortError',
    });
    expect(fake.sent).toHaveLength(0);
  });

  it.each([
    ['isAbort=true（ClientResponseError）', { isAbort: true, name: 'ClientResponseError 0', status: 0 }],
    ['name=AbortError（fetch / DOMException）', { name: 'AbortError' }],
    ['originalError.name=AbortError（SDK 包装）', { name: 'ClientResponseError 0', originalError: { name: 'AbortError' } }],
  ])('PB 取消形状 %s 识别为取消，而不是 NETWORK 错误', async (_label, shape) => {
    const fake = pbState.client as FakePb;
    fake.fail = shape;

    const error = await analyticsService.overview().catch((err) => err);

    expect(isAnalyticsCancellation(error)).toBe(true);
    expect(error).not.toBeInstanceOf(AnalyticsRequestError);
    expect(error.code).toBeUndefined();
  });

  it('null 指标原样返回，不转成 0', async () => {
    const fake = pbState.client as FakePb;
    const limited: AnalyticsOverview = {
      ...baseOverview,
      coverage: { ...baseOverview.coverage, detail: 'CROSS_FILTER_REQUIRES_RAW', partial: true },
      metrics: {
        pageViews: null,
        visitorDays: null,
        averageDaily: null,
        completeDayAverage: null,
        coveredDayAverage: null,
        todayPartial: null,
        interactions: null,
      },
      compare: { available: false, baseline: null, delta: null, reason: 'RANGE_90D_NOT_COMPARABLE' },
      series: [],
      countries: [],
      topPosts: [],
      topReferrers: [],
      topDevices: null,
      availability: { views: true, interactions: false, geo: false },
    };
    fake.reply = limited;

    const result = await analyticsService.overview({ range: '1y', filters: { postId: 'p1' } });

    expect(result).toEqual(limited);
    expect(result.metrics.pageViews).toBeNull();
    expect(result.metrics.todayPartial).toBeNull();
    expect(result.topDevices).toBeNull();
    expect(result.compare.available).toBe(false);
  });

  it('保留服务端错误码供 UI 解释能力边界', async () => {
    const fake = pbState.client as FakePb;
    fake.fail = Object.assign(new Error('Request failed'), {
      status: 403,
      response: { code: 'ADMIN_STEP_UP_REQUIRED', detail: '' },
      data: { code: 'ADMIN_STEP_UP_REQUIRED', detail: '' },
    });

    const error = await analyticsService.drilldown({ dimension: 'country' }).catch((err) => err);

    expect(error).toBeInstanceOf(AnalyticsRequestError);
    expect(error.code).toBe('ADMIN_STEP_UP_REQUIRED');
    expect(error.status).toBe(403);
    // 403 形状必须能被 notifyStepUpExpired 识别
    expect(isStepUpRequired(error)).toBe(true);
  });

  it('429 RATE_LIMITED 保留状态码并透传 retryAfterSeconds', async () => {
    const fake = pbState.client as FakePb;
    fake.fail = Object.assign(new Error('Request failed'), {
      status: 429,
      response: { code: 'RATE_LIMITED', detail: 'OVERVIEW_RATE_LIMITED', retryAfterSeconds: 9 },
      data: { code: 'RATE_LIMITED', detail: 'OVERVIEW_RATE_LIMITED', retryAfterSeconds: 9 },
    });

    const error = await analyticsService.overview().catch((err) => err);

    expect(error).toBeInstanceOf(AnalyticsRequestError);
    expect(error.code).toBe('RATE_LIMITED');
    expect(error.status).toBe(429);
    expect(error.detail).toBe('OVERVIEW_RATE_LIMITED');
    expect(error.retryAfterSeconds).toBe(9);
  });

  it('只有 429 状态码时也映射 RATE_LIMITED，不降级成 QUERY_FAILED', async () => {
    const fake = pbState.client as FakePb;
    fake.fail = { status: 429, response: {} };

    const error = await analyticsService.overview().catch((err) => err);

    expect(error.code).toBe('RATE_LIMITED');
    expect(error.status).toBe(429);
    expect(error.retryAfterSeconds).toBeNull();
  });

  it('503 映射 META_UNAVAILABLE（覆盖元数据不可读，不是空数据）', async () => {
    const fake = pbState.client as FakePb;
    fake.fail = {
      status: 503,
      response: { code: 'META_UNAVAILABLE', detail: 'RANGE_ALL_REQUIRES_SOURCE_MIN_DAY' },
    };

    const error = await analyticsService.overview({ range: 'all' }).catch((err) => err);

    expect(error.code).toBe('META_UNAVAILABLE');
    expect(error.status).toBe(503);
    expect(error.detail).toBe('RANGE_ALL_REQUIRES_SOURCE_MIN_DAY');
  });

  it('parseRetryAfterSeconds 支持秒数与 HTTP-date，不可解析时是 null', () => {
    expect(parseRetryAfterSeconds('17')).toBe(17);
    expect(parseRetryAfterSeconds('0')).toBe(0);
    expect(parseRetryAfterSeconds(null)).toBeNull();
    expect(parseRetryAfterSeconds('')).toBeNull();
    expect(parseRetryAfterSeconds('not-a-date')).toBeNull();
    const seconds = parseRetryAfterSeconds(new Date(Date.now() + 60_000).toUTCString());
    expect(seconds).not.toBeNull();
    expect(seconds as number).toBeGreaterThanOrEqual(50);
    expect(seconds as number).toBeLessThanOrEqual(61);
  });

  it('drilldown 在发请求前拒绝维度/筛选冲突（与后端同码）', async () => {
    const fake = pbState.client as FakePb;
    fake.reply = { ...baseOverview, items: [], pagination: { total: 0, page: 1, limit: 20, totalPages: 0 } };

    await expect(
      analyticsService.drilldown({ dimension: 'post', filters: { path: '/about' } }),
    ).rejects.toMatchObject({ code: 'INVALID_FILTER', detail: 'DIMENSION_FILTER_CONFLICT' });
    await expect(
      analyticsService.drilldown({ dimension: 'path', filters: { postId: 'p1' } }),
    ).rejects.toMatchObject({ code: 'INVALID_FILTER', detail: 'DIMENSION_FILTER_CONFLICT' });
    expect(fake.sent).toHaveLength(0);
  });
});

describe('analyticsService.exportCsv · raw fetch 鉴权与响应头', () => {
  interface FakeResponseInit {
    status?: number;
    body?: string;
    headers?: Record<string, string>;
  }

  function fakeResponse(init: FakeResponseInit = {}) {
    const status = init.status ?? 200;
    const headerMap = new Map(
      Object.entries(init.headers ?? {}).map(([key, value]) => [key.toLowerCase(), value]),
    );
    return {
      ok: status >= 200 && status < 300,
      status,
      headers: { get: (name: string) => headerMap.get(name.toLowerCase()) ?? null },
      text: async () => init.body ?? '',
      blob: async () => new Blob([init.body ?? ''], { type: 'text/csv' }),
    };
  }

  const fetchMock = vi.fn();
  const downloadSpies = {
    createObjectURL: vi.fn(() => 'blob:analytics'),
    revokeObjectURL: vi.fn(),
    click: vi.fn(),
  };

  beforeEach(() => {
    pbState.client = makeFakePb();
    stepUpState.value = { credential: 'stepup-cred-1', expiresAt: '2099-01-01T00:00:00.000Z' };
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
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it('显式补齐 beforeSend 才有的鉴权头，并追加 _ts', async () => {
    fetchMock.mockResolvedValue(
      fakeResponse({
        body: 'dimension,key,label,views,visitorDays\ncountry,CN,CN,124,123\n',
        headers: {
          'content-type': 'text/csv; charset=utf-8',
          'content-disposition': 'attachment; filename="analytics-30d-20261127.csv"',
          'x-exported-rows': '4',
          'x-truncated': 'false',
        },
      }),
    );

    const result = await analyticsService.exportCsv({ range: '30d', dimension: 'country' });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toContain('http://localhost:8090/api/analytics/export?');
    expect(url).toContain('range=30d');
    expect(url).toContain('dimension=country');
    expect(url).toContain('_ts=');

    const headers = init.headers as Record<string, string>;
    expect(headers.Authorization).toBe('token-abc');
    expect(headers['X-Admin-Session']).toBe('session-abc');
    expect(headers['X-Browser-Fingerprint']).toBe('fingerprint-abc');
    expect(headers['X-Admin-Step-Up']).toBe('stepup-cred-1');
    expect(headers['X-Requested-With']).toBe('XMLHttpRequest');
    expect(typeof headers['X-Auth-Client-Time']).toBe('string');
    expect(Number.isNaN(Date.parse(headers['X-Auth-Client-Time']))).toBe(false);
    expect(init.method).toBe('GET');

    expect(result.filename).toBe('analytics-30d-20261127.csv');
    expect(result.rows).toBe(4);
    expect(result.truncated).toBe(false);
    expect(downloadSpies.createObjectURL).toHaveBeenCalledTimes(1);
    expect(downloadSpies.click).toHaveBeenCalledTimes(1);
  });

  it('没有 step-up 时不发 X-Admin-Step-Up（403 可由服务端给出可恢复状态）', async () => {
    stepUpState.value = null;
    fetchMock.mockResolvedValue(fakeResponse({ headers: { 'x-exported-rows': '0' } }));

    await analyticsService.exportCsv({ dimension: 'post' });

    const init = fetchMock.mock.calls[0]?.[1] as RequestInit;
    const headers = init.headers as Record<string, string>;
    expect(headers['X-Admin-Step-Up']).toBeUndefined();
    expect(headers['X-Admin-Session']).toBe('session-abc');
  });

  it('截断导出暴露真实行数与 truncated 标记，而不是无限文件', async () => {
    fetchMock.mockResolvedValue(
      fakeResponse({
        headers: { 'x-exported-rows': '10000', 'x-truncated': 'true' },
      }),
    );

    const result = await analyticsService.exportCsv({ range: '30d', dimension: 'path' });

    expect(result.rows).toBe(10000);
    expect(result.truncated).toBe(true);
  });

  it('跨源拿不到响应头时是 null，不是 0 / false', async () => {
    fetchMock.mockResolvedValue(fakeResponse({ body: 'dimension,key\n' }));

    const result = await analyticsService.exportCsv({ range: '30d', dimension: 'post' });

    expect(result.rows).toBeNull();
    expect(result.truncated).toBeNull();
    expect(result.filename).toBe('analytics-30d.csv');
  });

  it('403 step-up 过期时不触发下载，且错误形状可通知重验', async () => {
    const dispatch = vi.spyOn(window, 'dispatchEvent');
    fetchMock.mockResolvedValue(
      fakeResponse({
        status: 403,
        body: JSON.stringify({ code: 'ADMIN_STEP_UP_REQUIRED', detail: '' }),
      }),
    );

    const error = await analyticsService.exportCsv({ dimension: 'country' }).catch((err) => err);

    expect(error).toBeInstanceOf(AnalyticsRequestError);
    expect(error.status).toBe(403);
    expect(error.code).toBe('ADMIN_STEP_UP_REQUIRED');
    expect(isStepUpRequired(error)).toBe(true);
    expect(notifyStepUpExpired(error)).toBe(true);
    expect(dispatch).toHaveBeenCalled();
    expect(downloadSpies.createObjectURL).not.toHaveBeenCalled();
    expect(downloadSpies.click).not.toHaveBeenCalled();
  });

  it('导出错误解析 JSON code（401 匿名 / 400 参数）', async () => {
    fetchMock.mockResolvedValueOnce(
      fakeResponse({ status: 401, body: JSON.stringify({ code: 'UNAUTHORIZED', detail: '' }) }),
    );
    const unauthorized = await analyticsService.exportCsv({ dimension: 'country' }).catch((err) => err);
    expect(unauthorized.code).toBe('UNAUTHORIZED');
    expect(unauthorized.status).toBe(401);

    fetchMock.mockResolvedValueOnce(
      fakeResponse({ status: 400, body: JSON.stringify({ code: 'INVALID_FILTER', detail: 'DIMENSION_REQUIRED' }) }),
    );
    const invalid = await analyticsService.exportCsv({ dimension: 'country' }).catch((err) => err);
    expect(invalid.code).toBe('INVALID_FILTER');
    expect(invalid.detail).toBe('DIMENSION_REQUIRED');
  });

  it('下载完成后 revoke object URL，避免内存泄漏', async () => {
    vi.useFakeTimers();
    fetchMock.mockResolvedValue(fakeResponse({ headers: { 'x-exported-rows': '4' } }));

    await analyticsService.exportCsv({ dimension: 'country' });
    expect(downloadSpies.revokeObjectURL).not.toHaveBeenCalled();
    vi.runAllTimers();
    expect(downloadSpies.revokeObjectURL).toHaveBeenCalledWith('blob:analytics');
  });

  it('导出参数非法时在发请求前失败关闭', async () => {
    await expect(analyticsService.exportCsv({ dimension: 'nope' as never })).rejects.toMatchObject({
      code: 'INVALID_FILTER',
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('导出 429 读取 Retry-After 头并映射 RATE_LIMITED', async () => {
    fetchMock.mockResolvedValue(
      fakeResponse({
        status: 429,
        body: JSON.stringify({ code: 'RATE_LIMITED', detail: 'OVERVIEW_RATE_LIMITED' }),
        headers: { 'retry-after': '17' },
      }),
    );

    const error = await analyticsService.exportCsv({ dimension: 'country' }).catch((err) => err);

    expect(error).toBeInstanceOf(AnalyticsRequestError);
    expect(error.code).toBe('RATE_LIMITED');
    expect(error.status).toBe(429);
    expect(error.retryAfterSeconds).toBe(17);
    expect(downloadSpies.createObjectURL).not.toHaveBeenCalled();
    expect(downloadSpies.click).not.toHaveBeenCalled();
  });

  it('导出 503 映射 META_UNAVAILABLE，而不是普通查询失败', async () => {
    fetchMock.mockResolvedValue(
      fakeResponse({
        status: 503,
        body: JSON.stringify({
          code: 'META_UNAVAILABLE',
          detail: 'RANGE_ALL_REQUIRES_SOURCE_MIN_DAY',
        }),
      }),
    );

    const error = await analyticsService.exportCsv({ range: 'all', dimension: 'country' }).catch((err) => err);

    expect(error.code).toBe('META_UNAVAILABLE');
    expect(error.status).toBe(503);
    expect(error.detail).toBe('RANGE_ALL_REQUIRES_SOURCE_MIN_DAY');
  });

  it('导出维度/筛选冲突在发请求前失败关闭（与 hook 规则一致）', async () => {
    await expect(
      analyticsService.exportCsv({ dimension: 'post', filters: { path: '/about' } }),
    ).rejects.toMatchObject({ code: 'INVALID_FILTER', detail: 'DIMENSION_FILTER_CONFLICT' });
    await expect(
      analyticsService.exportCsv({ dimension: 'path', filters: { postId: 'p1' } }),
    ).rejects.toMatchObject({ code: 'INVALID_FILTER', detail: 'DIMENSION_FILTER_CONFLICT' });
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe('analyticsService · 筛选值镜像后端校验（不发必然 400 的请求）', () => {
  beforeEach(() => {
    pbState.client = makeFakePb();
    stepUpState.value = null;
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it.each([
    ['postId 含空格', { postId: 'p 1' }],
    ['postId 超长', { postId: 'a'.repeat(65) }],
    ['postId 含非法字符', { postId: 'p/1' }],
    ['path 不以 / 开头', { path: 'about' }],
    ['path 以 // 开头', { path: '//evil.example' }],
    ['path 含 ..', { path: '/a/../b' }],
    ['path 含反斜杠', { path: '/a\\b' }],
    ['path 含空格', { path: '/a b' }],
    ['path 非法 %XX', { path: '/100%' }],
    ['path 超过 200 字符', { path: `/a${'b'.repeat(200)}` }],
    ['origin 带 userinfo', { referrerOrigin: 'https://user@example.com' }],
    ['origin 协议不支持', { referrerOrigin: 'ftp://example.com' }],
    ['origin 带控制字符', { referrerOrigin: 'https://exa\u0000mple.com' }],
    ['region 缺 country 前缀', { region: 'beijing' }],
    ['region 字符集非法', { region: 'CN|bei/jing' }],
    ['region 超过 32 字符', { region: `CN|${'a'.repeat(33)}` }],
    ['country/region 不一致', { country: 'US', region: 'CN|beijing' }],
    ['device 非白名单', { device: 'console' }],
  ] as const)('非法筛选（%s）失败关闭且不发请求', async (_label, filters) => {
    const fake = pbState.client as FakePb;

    const error = await analyticsService.overview({ filters }).catch((err) => err);

    expect(error).toBeInstanceOf(AnalyticsRequestError);
    expect(error.code).toBe('INVALID_FILTER');
    expect(fake.sent).toHaveLength(0);
  });

  it('合法筛选规范化：country/region 大写、device 小写、path 保留中文与合法 %XX', async () => {
    const fake = pbState.client as FakePb;
    fake.reply = baseOverview;

    await analyticsService.drilldown({
      dimension: 'path',
      filters: {
        country: 'cn',
        region: 'cn|beijing',
        device: 'MOBILE',
        path: '/posts/中文/a%20b',
      },
    });

    const query = sentQuery(fake);
    expect(query).toContain('country=CN');
    expect(query).toContain('region=CN%7Cbeijing');
    expect(query).toContain('device=mobile');
    expect(query).toContain('path=%2Fposts%2F%E4%B8%AD%E6%96%87%2Fa%2520b');
  });

  it('合法 origin 只保留 scheme://host（丢弃 path/query/fragment）', async () => {
    const fake = pbState.client as FakePb;
    fake.reply = baseOverview;

    await analyticsService.overview({ filters: { referrerOrigin: 'HTTPS://Ref.Example.COM/x?y=1#z' } });

    expect(sentQuery(fake)).toContain('referrerOrigin=https%3A%2F%2FRef.Example.COM');
  });
});

describe('analyticsService · 导出与下钻契约补充', () => {
  beforeEach(() => {
    pbState.client = makeFakePb();
    stepUpState.value = null;
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('导出默认不请求上一周期（compare 缺省 false），显式 true 才带 compare=previous', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    Object.defineProperty(URL, 'createObjectURL', { value: vi.fn(() => 'blob:x'), configurable: true });
    Object.defineProperty(URL, 'revokeObjectURL', { value: vi.fn(), configurable: true });
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
    fetchMock.mockResolvedValue({
      ok: true,
      status: 200,
      headers: { get: (name: string) => (name.toLowerCase() === 'x-exported-rows' ? '1' : null) },
      text: async () => '',
      blob: async () => new Blob(['a']),
    });

    await analyticsService.exportCsv({ dimension: 'country' });
    expect(String(fetchMock.mock.calls[0]?.[0])).not.toContain('compare=');

    await analyticsService.exportCsv({ dimension: 'country', compare: true });
    expect(String(fetchMock.mock.calls[1]?.[0])).toContain('compare=previous');
  });

  it('drilldown 保留 topDevices（非公开范围真实返回设备分布）', async () => {
    const fake = pbState.client as FakePb;
    const topDevices = [{ key: 'mobile', views: 12, visitorDays: 9 }];
    fake.reply = {
      ...baseOverview,
      topDevices,
      items: [],
      pagination: { total: 0, page: 1, limit: 20, totalPages: 0 },
    };

    const result = await analyticsService.drilldown({ dimension: 'device' });

    expect(result.topDevices).toEqual(topDevices);
  });
});
