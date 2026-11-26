import { afterEach, describe, expect, it, vi } from 'vitest';
import { Globe3DEngine } from './globe-3d';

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
