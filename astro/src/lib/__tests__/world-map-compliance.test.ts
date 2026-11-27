import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { WORLD_MAP_STANDARD_META } from '../echarts-map';

const WORLD_JSON_PATH = path.resolve(import.meta.dirname, '../../../public/world-zh.json');

describe('世界地图底图 · 自然资源部标准地图合规底线', () => {
  const geo = JSON.parse(fs.readFileSync(WORLD_JSON_PATH, 'utf8')) as {
    features: Array<{ properties?: { name?: string; iso_a2?: string }; geometry: { type: string; coordinates: any[] } }>;
  };
  const names = geo.features.map((f) => f.properties?.name || '');

  it('台湾/香港/澳门已并入中国，不存在独立国家条目（含科索沃）', () => {
    expect(names).toContain('中国');
    for (const forbidden of ['台湾', '香港', '澳门', '中华民国', '科索沃']) {
      expect(names, `不应出现独立国家条目：${forbidden}`).not.toContain(forbidden);
    }
  });

  it('中国 MultiPolygon 包含台湾岛、钓鱼岛及南海诸岛（至曾母暗沙 4°N 以南）', () => {
    const china = geo.features.find((f) => f.properties?.name === '中国');
    expect(china?.geometry.type).toBe('MultiPolygon');
    const boxes = china!.geometry.coordinates.map((poly: number[][][]) => {
      const ring = poly[0];
      let minX = Infinity;
      let maxX = -Infinity;
      let minY = Infinity;
      let maxY = -Infinity;
      for (const [x, y] of ring) {
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
      }
      return { minX, maxX, minY, maxY };
    });
    expect(boxes.some((b) => b.minX >= 119.5 && b.maxX <= 122.5 && b.minY >= 21.5 && b.maxY <= 25.5)).toBe(true);
    expect(boxes.some((b) => b.minX >= 123 && b.maxX <= 125 && b.minY >= 25.4 && b.maxY <= 26.2)).toBe(true);
    expect(boxes.some((b) => b.minY < 4.5)).toBe(true);
  });

  it('echarts-map 导出明确的自然资源部标准注明元数据', () => {
    expect(WORLD_MAP_STANDARD_META.basis).toContain('自然资源部');
    expect(WORLD_MAP_STANDARD_META.basis).toContain('南海诸岛');
  });
});
