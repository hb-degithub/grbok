import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, render, screen, waitFor, within } from '@testing-library/react';

/**
 * 3D 地球 tooltip · 未知等级处理。
 *
 * 后端公开等级只应是 low / medium / high；若将来新增档位或出现脏数据，
 * tooltip 必须走 geoLevelLabel → 「未知」，不能输出 undefined 或空字符串。
 */

const { engineState } = vi.hoisted(() => ({
  engineState: { options: null as any },
}));

vi.mock('../../lib/globe-3d', () => ({
  Globe3DEngine: class {
    constructor(options: any) {
      engineState.options = options;
    }
    init() {
      return Promise.resolve();
    }
    destroy() {}
    updateData() {}
    setAutoRotate() {}
    resetView() {}
  },
}));

import Globe3D from './Globe3D';

const WORLD = {
  '364': { level: 'high' as const, weight: 3, name: '伊朗' },
};

/** 模拟引擎在悬停时回调；等级故意用类型外的值验证兜底文案。 */
function hover(data: { name: string; level: any; weight: number }) {
  act(() => {
    engineState.options.onHover(data, 0, 0);
  });
}

describe('Globe3D · tooltip 等级文案', () => {
  beforeEach(() => {
    engineState.options = null;
  });

  afterEach(() => {
    cleanup();
    engineState.options = null;
  });

  it('未知等级显示「热度：未知」，不输出 undefined', async () => {
    render(<Globe3D worldData={WORLD} />);
    await waitFor(() => expect(engineState.options).not.toBeNull());

    hover({ name: '伊朗', level: 'extreme', weight: 0 });

    expect(await screen.findByRole('tooltip')).toBeTruthy();
    expect(screen.getByText('未知')).toBeTruthy();
    expect(document.body.textContent).not.toMatch(/undefined|NaN/);
  });

  it('有等级数据时显示对应中文档位', async () => {
    render(<Globe3D worldData={WORLD} />);
    await waitFor(() => expect(engineState.options).not.toBeNull());

    hover({ name: '伊朗', level: 'high', weight: 3 });

    expect(await screen.findByRole('tooltip')).toBeTruthy();
    expect(screen.getByText('高')).toBeTruthy();
  });

  it('无等级数据（null）时显示暂无热度数据', async () => {
    render(<Globe3D worldData={{}} />);
    await waitFor(() => expect(engineState.options).not.toBeNull());

    hover({ name: '南极洲', level: null, weight: 0 });

    const tooltip = await screen.findByRole('tooltip');
    // 空数据时页面另有一个「暂无热度数据」空态，这里只断言 tooltip 内部文案。
    expect(within(tooltip).getByText('暂无热度数据')).toBeTruthy();
  });
});
