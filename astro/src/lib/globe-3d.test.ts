import { afterEach, describe, expect, it, vi } from 'vitest';
import { Globe3DEngine, normalizeHeatWeight } from './globe-3d';

afterEach(() => vi.unstubAllGlobals());

describe('Globe3DEngine lifecycle', () => {
  it('aborts map requests and does not create a renderer after being unmounted', async () => {
    const resolvers: Array<(value: unknown) => void> = [];
    const signals: AbortSignal[] = [];
    vi.stubGlobal('fetch', (_url: string, options: RequestInit) => {
      signals.push(options.signal as AbortSignal);
      return new Promise(resolve => resolvers.push(resolve));
    });
    const container = document.createElement('div');
    const onRotationChange = vi.fn();
    const engine = new Globe3DEngine({ container, worldData: {}, onRotationChange });
    const initializing = engine.init();
    engine.destroy();
    for (const resolve of resolvers) resolve({ ok: true, json: async () => ({ features: [] }) });
    await initializing;
    expect(signals).toHaveLength(1);
    expect(signals.every(signal => signal.aborted)).toBe(true);
    expect(container.querySelector('canvas')).toBeNull();
    expect(onRotationChange).not.toHaveBeenCalled();
    expect(() => engine.destroy()).not.toThrow();
  });

  it('updateData 接受公开热度等级权重（不是浏览量），初始化前/销毁后都不抛错', () => {
    const container = document.createElement('div');
    const engine = new Globe3DEngine({ container, worldData: {} });

    // 公开地理只有 level + 由等级映射的 weight：引擎不能要求 views / uv 字段。
    expect(() => engine.updateData({
      '156': { level: 'high', weight: 3, name: '中国' },
      '840': { level: 'medium', weight: 2, name: '美国' },
    })).not.toThrow();

    engine.destroy();
    expect(() => engine.updateData({ '392': { level: 'low', weight: 1, name: '日本' } })).not.toThrow();
  });
});

describe('normalizeHeatWeight · 非有限数兜底', () => {
  it('NaN / Infinity / 缺失 / 负数一律为 0，合法权重收敛到 0-3', () => {
    expect(normalizeHeatWeight(NaN)).toBe(0);
    expect(normalizeHeatWeight(Infinity)).toBe(0);
    expect(normalizeHeatWeight(-Infinity)).toBe(0);
    expect(normalizeHeatWeight(undefined)).toBe(0);
    expect(normalizeHeatWeight(null)).toBe(0);
    expect(normalizeHeatWeight('3')).toBe(0);
    expect(normalizeHeatWeight(-1)).toBe(0);
    expect(normalizeHeatWeight(0)).toBe(0);

    expect(normalizeHeatWeight(1)).toBe(1);
    expect(normalizeHeatWeight(2)).toBe(2);
    expect(normalizeHeatWeight(3)).toBe(3);
    // 超出等级上限按上限收敛，避免 3D 强度越界。
    expect(normalizeHeatWeight(5)).toBe(3);
  });

  it('脏 weight 不会让 updateData 抛错', () => {
    const container = document.createElement('div');
    const engine = new Globe3DEngine({ container, worldData: {} });
    expect(() => engine.updateData({
      '156': { level: 'high', weight: NaN, name: '中国' },
      '840': { level: 'medium', weight: Infinity, name: '美国' },
    })).not.toThrow();
    engine.destroy();
  });
});
