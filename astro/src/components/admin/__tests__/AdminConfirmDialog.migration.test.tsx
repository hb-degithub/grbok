import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const ADMIN_DIR = path.resolve(import.meta.dirname, '..');

describe('后台删除确认统一走 ConfirmDialog', () => {
  for (const file of ['GuestbookModerator.tsx', 'GalleryManager.tsx', 'FeatureFlagsPanel.tsx']) {
    it(`${file} 不再调用原生 window.confirm / confirm，且接入 ConfirmDialog`, () => {
      const src = fs.readFileSync(path.join(ADMIN_DIR, file), 'utf8');
      expect(src).not.toMatch(/\b(?:window\.)?confirm\s*\(/);
      expect(src).toContain("import ConfirmDialog from '../ui/ConfirmDialog'");
      expect(src).toContain('<ConfirmDialog');
    });
  }
});
