import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import Header from '../Header';

vi.mock('../../../hooks/useAuthStatus', () => ({
  useAuthStatus: () => ({ user: null, isAuthenticated: false, isLoading: false }),
  getUserDisplayName: () => 'Tester',
  getUserInitial: () => 'T',
}));

describe('Header 下拉菜单 · 键盘交互与锚点定位', () => {
  beforeEach(() => {
    vi.stubGlobal(
      'matchMedia',
      vi.fn((query: string) => ({
        matches: query.includes('1024px'),
        media: query,
        onchange: null,
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        addListener: vi.fn(),
        removeListener: vi.fn(),
        dispatchEvent: vi.fn(),
      })),
    );
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it('打开主题菜单后焦点自动移入菜单项，支持 ArrowDown/ArrowUp/Home/End，按 Escape 关闭并把焦点归还触发按钮', async () => {
    render(<Header />);
    const themeBtn = screen.getByRole('button', { name: /主题：/ });
    vi.spyOn(themeBtn, 'getBoundingClientRect').mockReturnValue({
      left: 600,
      right: 646,
      top: 10,
      bottom: 56,
      width: 46,
      height: 46,
      x: 600,
      y: 10,
      toJSON: () => {},
    });

    fireEvent.click(themeBtn);
    const menu = screen.getByRole('menu');
    const items = screen.getAllByRole('menuitemradio');
    expect(items).toHaveLength(4);
    expect(document.activeElement).toBe(items[0]);

    expect(menu.className).not.toContain('left-1/2');
    expect(menu.style.left).toMatch(/^\d+px$/);

    fireEvent.keyDown(menu, { key: 'ArrowDown' });
    expect(document.activeElement).toBe(items[1]);

    fireEvent.keyDown(menu, { key: 'End' });
    expect(document.activeElement).toBe(items[3]);

    fireEvent.keyDown(menu, { key: 'Home' });
    expect(document.activeElement).toBe(items[0]);

    fireEvent.keyDown(menu, { key: 'ArrowUp' });
    expect(document.activeElement).toBe(items[3]);

    fireEvent.keyDown(document, { key: 'Escape' });
    expect(themeBtn.getAttribute('aria-expanded')).toBe('false');
    expect(document.activeElement).toBe(themeBtn);
    await waitFor(() => expect(screen.queryByRole('menu')).toBeNull());
  });

  it('打开更多菜单后支持方向键遍历，按 Tab 关闭并归还焦点', async () => {
    render(<Header />);
    const moreBtn = screen.getByRole('button', { name: '更多' });
    fireEvent.click(moreBtn);

    const menu = screen.getByRole('menu');
    const links = screen.getAllByRole('menuitem');
    expect(links.length).toBeGreaterThan(0);
    expect(document.activeElement).toBe(links[0]);

    fireEvent.keyDown(menu, { key: 'ArrowDown' });
    expect(document.activeElement).toBe(links[1]);

    fireEvent.keyDown(menu, { key: 'Tab' });
    expect(moreBtn.getAttribute('aria-expanded')).toBe('false');
    expect(document.activeElement).toBe(moreBtn);
    await waitFor(() => expect(screen.queryByRole('menu')).toBeNull());
  });
});
