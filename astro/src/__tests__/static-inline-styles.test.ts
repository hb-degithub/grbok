import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const SRC = path.resolve(import.meta.dirname, '..');

describe('静态内联样式收口为 Tailwind 工具类', () => {
  const cases: Array<[string, RegExp]> = [
    ['components/layout/Header.tsx', /style=\{\{\s*(?:width:\s*22|willChange:\s*'transform')/],
    ['components/effects/ParticleField.tsx', /style=\{\{\s*position:\s*'absolute',\s*inset:\s*0\s*\}\}/],
    ['components/effects/CursorAim.tsx', /style=\{\{\s*(?:borderColor|backgroundColor):\s*'var\(--sf-accent-ink\)'\s*\}\}/],
    ['components/ui/FeatureCard.tsx', /style=\{\{\s*minHeight:\s*0,\s*overflow:\s*'hidden'\s*\}\}/],
    ['components/ui/TechCard.tsx', /style=\{\{\s*minHeight:\s*0,\s*overflow:\s*'hidden'\s*\}\}/],
    ['components/stats/GeoMap.tsx', /style=\{\{\s*maxHeight:\s*mode\s*===/],
  ];

  for (const [rel, pattern] of cases) {
    it(`${rel} 不再包含可工具类化的静态 style`, () => {
      const src = fs.readFileSync(path.join(SRC, rel), 'utf8');
      expect(src).not.toMatch(pattern);
    });
  }
});
