import { BaseService } from './baseService';
import type { RecordModel } from 'pocketbase';

/**
 * 公开地理热度等级（设计 §8）。
 *
 * 公开 `/api/blog-stats` 只披露国家级「低 / 中 / 高」三档热度，
 * 不再返回任何国家的 page_views / uniqueVisitors，也不返回省份与城市。
 * 前端唯一被允许使用的数值是等级映射出的固定权重（见 GEO_LEVEL_WEIGHTS），
 * 它只用于地图色阶与 3D 视觉强度 —— **不是浏览量，不得作为数值展示**。
 */
export type GeoLevel = 'low' | 'medium' | 'high';

/** 公开地理国家条目：只有国家代码与热度等级。 */
export interface PublicGeoCountry {
  country: string;
  level: GeoLevel;
}

/** 等级 → 固定视觉权重（1/2/3），仅供地图色阶 / 3D 高度使用。 */
export const GEO_LEVEL_WEIGHTS: Record<GeoLevel, number> = { low: 1, medium: 2, high: 3 };

/** 等级 → 展示文案：tooltip / 国家列表统一显示「热度：低 / 中 / 高」。 */
export const GEO_LEVEL_LABELS: Record<GeoLevel, string> = { low: '低', medium: '中', high: '高' };

/**
 * 地图与 3D 地球共用的视觉数据。
 * `weight` 是等级映射权重（1/2/3），不是浏览量；界面只能展示 `level` 对应文案。
 */
export interface GeoMapDatum {
  level: GeoLevel;
  weight: number;
  name: string;
}

export function isGeoLevel(value: unknown): value is GeoLevel {
  return value === 'low' || value === 'medium' || value === 'high';
}

/** 未知等级返回 0：调用方据此跳过该国，而不是显示 NaN 或编造数值。 */
export function geoLevelWeight(level: unknown): number {
  return isGeoLevel(level) ? GEO_LEVEL_WEIGHTS[level] : 0;
}

/** 未知等级不猜测，统一显示「未知」。 */
export function geoLevelLabel(level: unknown): string {
  return isGeoLevel(level) ? GEO_LEVEL_LABELS[level] : '未知';
}

/**
 * 香港 / 台湾 / 澳门在 `world-zh.json` 里已并入中国要素，统计口径必须一致：
 * 合并成 `CN` 后取最高档，绝不把同一个地区拆成两行或画成两个区域。
 *
 * 这个集合与下面的 `normalizeGeoCountryCode` 是**唯一**的合并规则来源：
 * GeoObservatory / StatsDashboard / 后续分析视图都从这里取，不要各自复制一份。
 */
export const GEO_CN_REGION_CODES: ReadonlySet<string> = new Set(['HK', 'TW', 'MO']);

/** 统一国家代码大小写，并把 HK / TW / MO 收敛到 CN；非法输入返回空串。 */
export function normalizeGeoCountryCode(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  const code = raw.trim().toUpperCase();
  if (!code) return '';
  return GEO_CN_REGION_CODES.has(code) ? 'CN' : code;
}

/** 归一后的国家级热度：国家代码已合并（HK/TW/MO → CN），只保留合法等级。 */
export interface NormalizedGeoCountry {
  key: string;
  level: GeoLevel;
}

/**
 * 合并国家级热度列表：同一国家取**最高**档，键保持首次出现顺序。
 *
 * 接受公开 DTO 的两种真实形状（`{ key, level }` 与 `{ country, level }`）；
 * 未知等级 / 非法代码直接丢弃，不补默认档位，也不回退到较低档。
 * 这是 GeoObservatory 与 StatsDashboard 共用的归一化入口。
 */
export function mergeGeoCountryLevels(
  countries:
    | ReadonlyArray<{ key?: unknown; country?: unknown; level?: unknown } | null>
    | null
    | undefined,
): NormalizedGeoCountry[] {
  const merged = new Map<string, GeoLevel>();
  for (const item of countries ?? []) {
    const key = normalizeGeoCountryCode(item?.key ?? item?.country);
    const weight = geoLevelWeight(item?.level);
    if (!key || !weight) continue;
    const previous = merged.get(key);
    if (!previous || weight > GEO_LEVEL_WEIGHTS[previous]) {
      merged.set(key, item?.level as GeoLevel);
    }
  }
  return [...merged.entries()].map(([key, level]) => ({ key, level }));
}

/**
 * 把 `/api/blog-stats` 的 geo 负载收敛为「仅等级」的国家列表。
 *
 * 旧负载里的 views / uniqueVisitors / regions / city 一律丢弃：
 * 即使后端回滚到旧格式，前端也不会再渲染精确数字或城市。
 *
 * 同一国家重复出现时取**最高**等级：灰度期或分片聚合可能产生重复条目，
 * 取首条会把高热度国家降档，且结果依赖服务端返回顺序。
 */
export function normalizeGeoCountries(raw: unknown): PublicGeoCountry[] {
  const countries = (raw as { countries?: unknown } | null | undefined)?.countries;
  if (!Array.isArray(countries)) return [];

  const order: string[] = [];
  const levels = new Map<string, GeoLevel>();
  for (const item of countries) {
    const record = (item ?? {}) as { country?: unknown; level?: unknown };
    const country = typeof record.country === 'string' ? record.country.trim().toUpperCase() : '';
    // 只接受 ISO alpha-2 国家代码；未识别等级直接丢弃，不补默认档位。
    if (!/^[A-Z]{2}$/.test(country) || !isGeoLevel(record.level)) continue;
    const previous = levels.get(country);
    if (previous === undefined) order.push(country);
    if (previous === undefined || GEO_LEVEL_WEIGHTS[record.level] > GEO_LEVEL_WEIGHTS[previous]) {
      levels.set(country, record.level);
    }
  }
  return order.map((country) => ({ country, level: levels.get(country)! }));
}

/**
 * 统计数据接口
 *
 * 2026-11 变更：公开地理改为国家级热度等级（无 periods 精确数字、无省份与城市）。
 */
export interface StatsData {
  range: string;
  totalViews: number;
  todayViews: number;
  uniqueVisitors: number;
  daily: Array<{ date: string; views: number }>;
  topPages: Array<{ path: string; views: number }>;
  topReferrers: Array<{ referrer: string; views: number }>;
  detail?: { uaCategories: Array<{ category: string; views: number }> };
  /** 公开地理：仅国家级热度等级，不含 views / uniqueVisitors / regions。 */
  geo?: {
    countries: PublicGeoCountry[];
  };
}

interface StatsRecord extends RecordModel {
  [key: string]: unknown;
}

/**
 * 统计服务
 * 封装统计数据相关的 API 调用
 */
class StatsService extends BaseService<StatsRecord> {
  constructor() {
    super('stats');
  }

  /**
   * 获取博客统计数据
   * @param variant 变体类型：public（公开）或 admin（管理后台）
   */
  async getBlogStats(variant: 'public' | 'admin' = 'public'): Promise<StatsData> {
    const query = variant === 'admin'
      ? { range: '30d', detail: '1', geo: '1' }
      : { range: '30d', geo: '1' }; // 公开变体也请求地理数据

    const data = await this.send<StatsData>('/api/blog-stats', {
      method: 'GET',
      query,
    });

    if (!data || typeof data !== 'object') return data;
    // 收敛到「仅等级」：精确国家数字、省份与城市不进客户端数据结构。
    return data.geo ? { ...data, geo: { countries: normalizeGeoCountries(data.geo) } } : data;
  }
}

export const statsService = new StatsService();
