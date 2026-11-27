import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, renderHook } from '@testing-library/react';
import React from 'react';
import useBreakpoint from '../useBreakpoint';
import CursorGlow from '../../components/effects/CursorGlow';
import CursorAim from '../../components/effects/CursorAim';

function mockMatchMedia(matchesMap: Record<string, boolean>) {
  vi.stubGlobal(
    'matchMedia',
    vi.fn((query: string) => ({
      matches: Boolean(matchesMap[query]),
      media: query,
      onchange: null,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      addListener: vi.fn(),
      removeListener: vi.fn(),
      dispatchEvent: vi.fn(),
    })),
  );
}

describe('useBreakpoint · isCoarsePointer 与光标特效守卫', () => {
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it('大屏触控设备（>=1024px 且 hover:none / pointer:coarse）返回 isCoarsePointer=true 并禁用光标特效', () => {
    mockMatchMedia({
      '(min-width: 1024px)': true,
      '(hover: none), (pointer: coarse)': true,
    });

    const { result } = renderHook(() => useBreakpoint());
    expect(result.current.isDesktop).toBe(true);
    expect(result.current.isCoarsePointer).toBe(true);

    const glow = render(React.createElement(CursorGlow));
    expect(glow.container.firstChild).toBeNull();

    const aim = render(React.createElement(CursorAim));
    expect(aim.container.firstChild).toBeNull();
  });
});
