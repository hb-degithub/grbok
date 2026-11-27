import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const SRC = path.resolve(import.meta.dirname, '../..');

describe('键盘焦点可见性契约', () => {
  it('StatsDashboard SVG 柱子使用可见的 focus-visible 描边/轮廓而非裸 focus:outline-none', () => {
    const src = fs.readFileSync(path.join(SRC, 'stats/StatsDashboard.tsx'), 'utf8');
    expect(src).not.toContain('focus:outline-none');
    expect(src).toContain('focus-visible:stroke-[var(--sf-ink)]');
  });

  it('WelcomeOverlay / SideNav / AdminSidebar 不存在缺少可见焦点替代样式的裸 outline-none', () => {
    for (const rel of [
      'effects/WelcomeOverlay.tsx',
      'layout/SideNav.tsx',
      'admin/AdminSidebar.tsx',
    ]) {
      const lines = fs.readFileSync(path.join(SRC, rel), 'utf8').split('\n');
      const bareLines = lines.filter(
        (line) => /\boutline-none\b/.test(line) && !/(?:focus-visible:|focus:ring|focus:border|focus-ring)/.test(line),
      );
      expect(bareLines, `${rel} 仍存在裸 outline-none`).toEqual([]);
    }
  });
});
