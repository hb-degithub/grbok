import { afterEach, describe, expect, it, vi } from 'vitest';

/**
 * 公开地理契约（设计 §8）。
 *
 * 后端公开 `/api/blog-stats` 已改为：
 *   geo: { countries: [{ country: 'CN', level: 'low' | 'medium' | 'high' }] }
 * 不再返回 views / uniqueVisitors / regions / city；全站总量字段保持不变。
 *
 * 这里锁定前端服务层的行为：DTO 只有国家等级，旧格式的精确数字与城市
 * 即使被服务端误发，也不会进入客户端数据结构。
 */

const { pbState } = vi.hoisted(() => ({
  pbState: { client: null as unknown },
}));

vi.mock('../../pocketbase', () => ({
  getPocketBase: () => pbState.client,
}));

import {
  geoLevelLabel,
  geoLevelWeight,
  normalizeGeoCountries,
  statsService,
} from '../statsService';

interface SentCall {
  path: string;
  options: Record<string, any>;
}

/** 只实现 statsService 用到的 send；任何集合调用都会直接失败。 */
function makeFakePb(payload: unknown) {
  const sent: SentCall[] = [];
  const client = {
    sent,
    send: (path: string, options: Record<string, any>) => {
      sent.push({ path, options });
      return Promise.resolve(payload);
    },
  };
  pbState.client = client;
  return client;
}

const PUBLIC_GEO_DTO = {
  range: '30d',
  totalViews: 1234,
  todayViews: 7,
  uniqueVisitors: 321,
  daily: [{ date: '2026-11-25', views: 40 }],
  topPages: [{ path: '/posts/hello', views: 40 }],
  topReferrers: [{ referrer: 'https://example.com', views: 12 }],
  geo: {
    countries: [
      { country: 'CN', level: 'high' },
      { country: 'US', level: 'medium' },
      { country: 'JP', level: 'low' },
    ],
  },
};

afterEach(() => {
  pbState.client = null;
  vi.restoreAllMocks();
});

describe('statsService · 公开地理只有等级', () => {
  it('公开 DTO 不含国家精确数字也能解析，只保留 country + level', async () => {
    const fake = makeFakePb(PUBLIC_GEO_DTO);

    const data = await statsService.getBlogStats('public');

    expect(fake.sent).toHaveLength(1);
    expect(fake.sent[0].path).toBe('/api/blog-stats');
    expect(fake.sent[0].options.query).toEqual({ range: '30d', geo: '1' });

    expect(data.geo?.countries).toEqual([
      { country: 'CN', level: 'high' },
      { country: 'US', level: 'medium' },
      { country: 'JP', level: 'low' },
    ]);
    expect(Object.keys(data.geo!.countries[0])).toEqual(['country', 'level']);
    // 全站总量字段保持原口径，不受地理等级影响。
    expect(data.totalViews).toBe(1234);
    expect(data.uniqueVisitors).toBe(321);
  });

  it('旧格式（views / uniqueVisitors / regions / city）被收敛，不泄漏精确数字与城市', async () => {
    makeFakePb({
      ...PUBLIC_GEO_DTO,
      geo: {
        countries: [
          { country: 'CN', level: 'medium', views: 9999, uniqueVisitors: 8888 },
          { country: 'US', level: 'high', views: 123, uniqueVisitors: 45 },
        ],
        regions: [
          { country: 'CN', region: 'GD', city: '深圳', views: 500, uniqueVisitors: 400 },
        ],
      },
    });

    const data = await statsService.getBlogStats('public');
    const serialized = JSON.stringify(data.geo);

    expect(data.geo?.countries).toEqual([
      { country: 'CN', level: 'medium' },
      { country: 'US', level: 'high' },
    ]);
    expect((data.geo as any).regions).toBeUndefined();
    expect(serialized).not.toContain('深圳');
    expect(serialized).not.toContain('9999');
    expect(serialized).not.toContain('views');
    expect(serialized).not.toContain('uniqueVisitors');
  });

  it('geo 缺失时不构造函数，也不崩溃', async () => {
    makeFakePb({ ...PUBLIC_GEO_DTO, geo: undefined });

    const data = await statsService.getBlogStats('public');

    expect(data.geo).toBeUndefined();
    expect(data.totalViews).toBe(1234);
  });
});

describe('normalizeGeoCountries · 脏数据收敛', () => {
  it('丢弃未识别等级 / 非法国家代码，重复国家取最高等级', () => {
    const normalized = normalizeGeoCountries({
      countries: [
        { country: 'cn', level: 'low' },
        { country: 'CN', level: 'high' },
        { country: 'US', level: 'unknown' },
        { country: '', level: 'low' },
        { country: 'CHN', level: 'medium' },
        { country: 'JP' },
        null,
        { country: 'JP', level: 'low' },
      ],
    });

    expect(normalized).toEqual([
      { country: 'CN', level: 'high' },
      { country: 'JP', level: 'low' },
    ]);
    expect(normalized.every((item) => typeof item.level === 'string')).toBe(true);
    expect(normalized.every((item) => Number.isFinite(geoLevelWeight(item.level)))).toBe(true);
  });

  it('重复国家无论出现顺序都取最高等级，且只保留一条', () => {
    expect(normalizeGeoCountries({
      countries: [
        { country: 'CN', level: 'high' },
        { country: 'CN', level: 'low' },
      ],
    })).toEqual([{ country: 'CN', level: 'high' }]);

    expect(normalizeGeoCountries({
      countries: [
        { country: 'CN', level: 'low' },
        { country: 'CN', level: 'medium' },
        { country: 'CN', level: 'high' },
      ],
    })).toEqual([{ country: 'CN', level: 'high' }]);
  });

  it('非对象 / 非数组输入返回空数组', () => {
    expect(normalizeGeoCountries(undefined)).toEqual([]);
    expect(normalizeGeoCountries(null)).toEqual([]);
    expect(normalizeGeoCountries({ countries: 'CN' })).toEqual([]);
    expect(normalizeGeoCountries({ countries: [] })).toEqual([]);
  });
});

describe('等级映射 · 固定权重与文案', () => {
  it('low/medium/high 映射为 1/2/3，未知等级为 0 且文案为「未知」', () => {
    expect(geoLevelWeight('low')).toBe(1);
    expect(geoLevelWeight('medium')).toBe(2);
    expect(geoLevelWeight('high')).toBe(3);
    expect(geoLevelWeight('high ')).toBe(0);
    expect(geoLevelWeight(undefined)).toBe(0);

    expect(geoLevelLabel('low')).toBe('低');
    expect(geoLevelLabel('medium')).toBe('中');
    expect(geoLevelLabel('high')).toBe('高');
    expect(geoLevelLabel(undefined)).toBe('未知');
  });
});
