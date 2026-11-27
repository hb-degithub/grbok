/**
 * ECharts 按需引入 + 地图数据注册
 * 使用 tree-shaking 避免引入完整 ECharts（~1MB → ~300KB）
 *
 * 世界地图数据源：world-geo-json-zh（基于 Natural Earth 1:50m，按中国标准修正）
 * - 台湾/香港/澳门已合并到中国要素中
 * - 含南海诸岛岛礁、钓鱼岛
 * - 藏南/黑瞎子岛边界已按中国立场修正
 * - 过滤北塞浦路斯、索马里兰等不被中国承认的条目
 */
import { echarts } from './echarts-core';
import { GeoComponent, TooltipComponent, VisualMapComponent } from 'echarts/components';
import { MapChart } from 'echarts/charts';
import { CanvasRenderer } from 'echarts/renderers';
import type { GeoJSON, FeatureCollection, Feature } from 'geojson';

// 与趋势图共享同一个 ECharts 核心；这里只补地图需要的组件。
// Tooltip / CanvasRenderer 已由 echarts-core 注册，重复 use 是幂等的。
echarts.use([GeoComponent, VisualMapComponent, MapChart, TooltipComponent, CanvasRenderer]);

// 地图注册状态（Promise 缓存防并发重复 fetch）
let worldPromise: Promise<void> | null = null;
let chinaPromise: Promise<void> | null = null;

/** 不被中国承认的条目（iso_n3 = -99），注册时过滤掉 */
const EXCLUDED_REGIONS = new Set(['北塞浦路斯', '索马里兰', '锡亚琴冰川', '科索沃']);

/**
 * 中国自然资源部标准地图合规声明元数据：
 * - approvalNo 留空表示当前使用按中国标准修正的开源 GeoJSON，绝不虚标官方审图号；
 * - 替换为从自然资源部标准地图服务网站（https://bzdt.ch.mnr.gov.cn）下载且未改动国界的官方底图后，
 *   填入该底图对应的真实审图号（如 GS(2023)2767号），前端自动展示审图号。
 */
export const WORLD_MAP_STANDARD_META = {
  approvalNo: '' as string,
  basis: '底图按中国自然资源部标准地图规范修正（含台湾、钓鱼岛及南海诸岛），仅作访客分布示意，不作为行政划界依据',
} as const;

/** 访客统计地图不需要显示的极地/无人区要素（避免横线等视觉干扰） */
const EXCLUDED_POLAR = new Set(['南极洲', '法属南部和南极领地']);

/**
 * 加载并注册世界地图（GeoJSON，已按中国标准修正）
 * Promise 缓存：并发调用只 fetch 一次，失败后可重试
 */
export function registerWorldMap(): Promise<void> {
  worldPromise ??= (async () => {
    const res = await fetch('/world-zh.json');
    if (!res.ok) throw new Error(`Failed to load world map: ${res.status}`);
    const geojson = (await res.json()) as FeatureCollection;

    // 过滤不被中国承认的条目和极地要素
    const filtered: FeatureCollection = {
      type: 'FeatureCollection',
      features: geojson.features.filter(
        (f: Feature) => {
          const name = f.properties?.name || '';
          return !EXCLUDED_REGIONS.has(name) && !EXCLUDED_POLAR.has(name);
        }
      ),
    };

    echarts.registerMap('world', filtered as unknown as Parameters<typeof echarts.registerMap>[1]);
  })().catch((err) => {
    worldPromise = null; // 失败时重置，允许重试
    throw err;
  });
  return worldPromise;
}

/**
 * 加载并注册中国地图（标准 GeoJSON，含南海诸岛）
 * 数据来源：DataV.GeoAtlas（符合自然资源部标准）
 * 审图号：GS(2024)0650号（需根据实际数据源确认）
 */
export function registerChinaMap(): Promise<void> {
  chinaPromise ??= (async () => {
    const res = await fetch('/china-provinces.json');
    if (!res.ok) throw new Error(`Failed to load china map: ${res.status}`);
    const geojson = (await res.json()) as GeoJSON;

    echarts.registerMap('china', geojson as Parameters<typeof echarts.registerMap>[1]);
  })().catch((err) => {
    chinaPromise = null; // 失败时重置，允许重试
    throw err;
  });
  return chinaPromise;
}

export { echarts };
export type EChartsInstance = ReturnType<typeof echarts.init>;
