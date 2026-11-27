# UI 质量优化与组件重构实施计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 系统性修复全站 UI 审计发现的 10 项问题，以及截图实测暴露的首页 `RequestPath` 链路卡片与「全球足迹」地理地图/观测站视觉缺陷，并完成全量构建、单测与视觉巡检验收。

**Architecture:** 在现有 Astro 7 + React 19 + Tailwind CSS v4 + `--sf-*` 科幻简约设计令牌体系内渐进演进，不引入新依赖、不改变既有业务功能与路由契约。按低风险高收益顺序分三阶段推进：P1 先建立字号/层级/排版基础令牌并补齐无障碍交互；P2 完善图片防抖与缩略图、触屏指针守卫与后台弹窗一致性；P3 清理静态内联样式并拆分三个超大组件（`PostManager` / `MailCenter` / `CommentItem`）。

**Tech Stack:** Astro 7.2.1, React 19.2.8, Tailwind CSS 4.3.3 (`@theme`), Framer Motion 13.4, Vitest 4.1, Testing Library, Playwright 1.64.

## Global Constraints

- **React 组件导出约定（`AGENTS.md`）**：`astro/src/` 下所有 React 组件（`.tsx`）必须使用 `export default`，禁止命名导出组件；纯 TS 工具模块（`.ts`）可使用命名导出。
- **调色板约束（`sci-fi-*.test.ts`）**：所有改动仅使用 `--sf-*` 语义令牌，严禁引入 `zinc/slate/gray/teal/indigo/purple` 等旧调色板类名或玻璃/重阴影/大圆角样式。
- **E2E 契约保护**：`Header.tsx` 主题菜单必须保留 `role="menu"` 与 4 个 `role="menuitemradio"`（`e2e/sci-fi-site/interactions.spec.ts` 断言依赖）；`Header` 保留 `Dock` 参数接线与移动抽屉契约（`sci-fi-layout.test.ts`）。
- **PocketBase 缩略图白名单**：`media_assets.file` 与 `gallery_items.photo` 仅允许 `300x300`、`320x0`、`640x0`、`1024x0`、`1600x0`（见 `pb_migrations/20260912000000_add_image_thumbs_whitelist.pb.js`）。
- **核心路径验收硬门禁（`AGENTS.md`）**：全部任务完成后必须通过 `cd astro && npx vitest run`、`cd astro && npm run check`、`cd astro && ALLOW_LOCALHOST_SITE=1 npm run build`（或带真实 `PUBLIC_SITE_URL` 构建）。

---

## 文件变更总览（File Map）

| 阶段 | 任务 | 新建文件 | 修改文件 |
|---|---|---|---|
| P1 | Task 1：字号令牌、z-index 层级表与正文排版 | `astro/src/__tests__/ui-tokens-typography.test.ts` | `astro/src/styles/global.css`, `astro/src/components/stats/Globe3D.module.css`, `astro/src/components/effects/DebugProtection.tsx`, `astro/src/components/effects/ReadingProgress.tsx`, `astro/src/components/search/SearchModal.tsx`, `astro/src/components/effects/WelcomeOverlay.tsx`, `astro/src/components/ui/ConfirmDialog.tsx`, `astro/src/components/gallery/GalleryLightbox.tsx`, `astro/src/components/admin/StepUpRecoveryModal.tsx`, `astro/src/layouts/BaseLayout.astro`, `astro/src/components/ui/Toast.tsx`, `astro/src/__tests__/sci-fi-reading-helpers.test.ts`, 以及前台/后台含 `text-[9px]`/`text-[10px]`/`text-[11px]` 的组件与页面 |
| P1 | Task 2：Header 下拉菜单完整键盘交互与锚点定位 | `astro/src/components/layout/__tests__/Header.menu.test.tsx` | `astro/src/components/reactbits/Dock.jsx`, `astro/src/components/layout/Header.tsx` |
| P1 | Task 3：补齐缺失的键盘焦点可见样式 | `astro/src/components/stats/__tests__/StatsDashboard.a11y.test.tsx` | `astro/src/components/stats/StatsDashboard.tsx`, `astro/src/components/effects/WelcomeOverlay.tsx`, `astro/src/components/layout/SideNav.tsx`, `astro/src/components/admin/AdminSidebar.tsx` |
| P2 | Task 4：图片尺寸防 CLS、`decoding="async"` 与封面缩略图 | `astro/src/lib/__tests__/pocketbase-thumb.test.ts` | `astro/src/lib/pocketbase.ts`, `astro/src/components/posts/PostCard.tsx`, `astro/src/components/links/FriendLinksGrid.tsx`, `astro/src/components/layout/Footer.astro` |
| P2 | Task 5：触屏与粗指针设备禁用光标特效 | `astro/src/hooks/__tests__/useBreakpoint.test.ts` | `astro/src/hooks/useBreakpoint.ts`, `astro/src/components/effects/CursorGlow.tsx`, `astro/src/components/effects/CursorAim.tsx` |
| P2 | Task 6：后台 3 处 `window.confirm` 迁移至 `ConfirmDialog` | `astro/src/components/admin/__tests__/AdminConfirmDialog.migration.test.tsx` | `astro/src/components/admin/GuestbookModerator.tsx`, `astro/src/components/admin/GalleryManager.tsx`, `astro/src/components/admin/FeatureFlagsPanel.tsx` |
| P3 | Task 7：静态内联 `style={{}}` 清理 | `astro/src/__tests__/static-inline-styles.test.ts` | `astro/src/components/layout/Header.tsx`, `astro/src/components/effects/ParticleField.tsx`, `astro/src/components/effects/CursorAim.tsx`, `astro/src/components/ui/FeatureCard.tsx`, `astro/src/components/ui/TechCard.tsx`, `astro/src/components/stats/GeoMap.tsx` |
| P3 | Task 8：拆分 `PostManager.tsx`（1734 行） | `astro/src/components/admin/post-manager/postMarkdownHelpers.ts`, `astro/src/components/admin/post-manager/useAdminModalBehavior.ts`, `astro/src/components/admin/post-manager/PostFormatToolbar.tsx`, `astro/src/components/admin/post-manager/PostListTable.tsx`, `astro/src/components/admin/post-manager/PostEditorModal.tsx`, `astro/src/components/admin/post-manager/__tests__/postMarkdownHelpers.test.ts` | `astro/src/components/admin/PostManager.tsx` |
| P3 | Task 9：拆分 `MailCenter.tsx`（742 行） | `astro/src/components/admin/mail-center/MailCenterPrimitives.tsx`, `astro/src/components/admin/mail-center/MailSmtpSettingsPanel.tsx`, `astro/src/components/admin/mail-center/MailTemplatePanel.tsx`, `astro/src/components/admin/mail-center/MailRatePolicyEditor.tsx` | `astro/src/components/admin/MailCenter.tsx` |
| P3 | Task 10：拆分 `CommentItem.tsx`（644 行） | `astro/src/components/comments/commentFormat.ts`, `astro/src/components/comments/CommentActionDialogs.tsx`, `astro/src/components/comments/__tests__/commentFormat.test.ts` | `astro/src/components/comments/CommentItem.tsx`, `astro/src/__tests__/sci-fi-comments.test.ts` |
| 视觉专项 | Task 11：首页 `RequestPath` 卡片对齐与 `HomeHero` 注释排版优化（截图 1） | — | `astro/src/components/layout/RequestPath.tsx`, `astro/src/components/home/HomeHero.astro`, `astro/src/components/layout/RequestPath.test.tsx` |
| 视觉专项 | Task 12：「全球足迹」地图工具栏、画幅比例、单源图例与 Tooltip 优化（截图 2/3） | — | `analytics-observatory` 分支：`astro/src/components/stats/DualModeGeoMap.tsx`, `astro/src/components/stats/GeoObservatory.tsx`, `astro/src/components/stats/DualModeGeoMap.test.tsx`（以及 `main` 分支 `DualModeGeoMap.tsx` 同步收口） |
| 验证 | Task 13：全量构建、单测、类型/Lint 检查与浏览器视觉巡检 | — | — |

---

### Task 1: 字号令牌、z-index 层级表与正文排版升级

**覆盖审计项：** P1-1（字号过小与任意像素字号收口）、P2-5（`.prose` 行高与 `text-wrap` 孤字优化）、P3-8（统一 `--z-*` 层级令牌并消除 `z-[9999]`）。

**Files:**
- Modify: `astro/src/styles/global.css:9-40,321-355,468-492`
- Modify: `astro/src/components/stats/Globe3D.module.css:20-216`
- Modify: `astro/src/components/effects/DebugProtection.tsx:70`
- Modify: `astro/src/components/effects/ReadingProgress.tsx:24`
- Modify: `astro/src/components/search/SearchModal.tsx:206`
- Modify: `astro/src/components/effects/WelcomeOverlay.tsx:265`
- Modify: `astro/src/components/ui/ConfirmDialog.tsx:120`
- Modify: `astro/src/components/gallery/GalleryLightbox.tsx:177`
- Modify: `astro/src/components/admin/StepUpRecoveryModal.tsx:61`
- Modify: `astro/src/components/ui/Toast.tsx:43`
- Modify: `astro/src/layouts/BaseLayout.astro:230`
- Modify: `astro/src/__tests__/sci-fi-reading-helpers.test.ts:178`
- Modify: 前台与后台使用 `text-[9px]` / `text-[10px]` / `text-[11px]` 的 `.tsx` / `.astro` 文件（先统一替换为 `text-[length:var(--text-caption)]` 或 Tailwind v4 `@theme` 生成的 `text-caption` = `0.75rem` / `12px`）
- Test: `astro/src/__tests__/ui-tokens-typography.test.ts`

**Interfaces:**
- Produces CSS custom properties in `astro/src/styles/global.css`:
  - `@theme`: `--text-caption: 0.75rem`, `--text-label: 0.8125rem`, `--leading-prose: 1.8`
  - `:root`: `--z-cursor: 30`, `--z-nav: 50`, `--z-progress: 60`, `--z-skip: 70`, `--z-modal: 80`, `--z-search: 90`, `--z-dialog: 100`, `--z-toast: 200`, `--z-debug: 210`
- Produces Tailwind utilities automatically via `@theme`: `text-caption` (`12px`), `text-label` (`13px`).

- [ ] **Step 1: 编写失败的契约测试**

创建 `astro/src/__tests__/ui-tokens-typography.test.ts`：

```ts
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const SRC_ROOT = path.resolve(import.meta.dirname, '..');

function walkFiles(dir: string, exts: string[]): string[] {
  const results: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === '__tests__' || entry.name === 'node_modules') continue;
      results.push(...walkFiles(full, exts));
    } else if (exts.some((ext) => entry.name.endsWith(ext)) && !entry.name.includes('.test.')) {
      results.push(full);
    }
  }
  return results;
}

describe('UI 令牌 · 字号、层级与正文排版', () => {
  const globalCss = fs.readFileSync(path.join(SRC_ROOT, 'styles/global.css'), 'utf8');

  it('global.css 定义了字号与层级令牌，且 .prose 行高与标题换行已收口', () => {
    expect(globalCss).toContain('--text-caption: 0.75rem;');
    expect(globalCss).toContain('--text-label: 0.8125rem;');
    expect(globalCss).toContain('--leading-prose: 1.8;');

    for (const zToken of [
      '--z-cursor: 30;',
      '--z-nav: 50;',
      '--z-progress: 60;',
      '--z-skip: 70;',
      '--z-modal: 80;',
      '--z-search: 90;',
      '--z-dialog: 100;',
      '--z-toast: 200;',
      '--z-debug: 210;',
    ]) {
      expect(globalCss, `缺少层级令牌 ${zToken}`).toContain(zToken);
    }

    expect(globalCss).toMatch(/\.prose\s*\{[\s\S]*?line-height:\s*var\(--leading-prose\);/);
    expect(globalCss).toMatch(/\.prose h1,\s*\.prose h2,\s*\.prose h3,\s*\.prose h4\s*\{[\s\S]*?text-wrap:\s*balance;/);
    expect(globalCss).toMatch(/\.prose p\s*\{[\s\S]*?text-wrap:\s*pretty;/);
  });

  it('全站源码不再使用小于 12px 的任意字号（text-[8/9/10/11px]）', () => {
    const files = walkFiles(SRC_ROOT, ['.tsx', '.astro', '.jsx']);
    const offenders: string[] = [];
    for (const file of files) {
      const content = fs.readFileSync(file, 'utf8');
      if (/\btext-\[(?:8|9|10|11)px\]/.test(content)) {
        offenders.push(path.relative(SRC_ROOT, file));
      }
    }
    expect(offenders).toEqual([]);
  });

  it('Globe3D.module.css 不再包含小于 12px 的字体声明', () => {
    const globeCss = fs.readFileSync(path.join(SRC_ROOT, 'components/stats/Globe3D.module.css'), 'utf8');
    expect(globeCss).not.toMatch(/font-size:\s*(?:8|9|10|11)(?:\.\d+)?px/);
  });

  it('全站不再出现任意魔法值 z-[9999]', () => {
    const files = walkFiles(SRC_ROOT, ['.tsx', '.astro', '.css']);
    const offenders: string[] = [];
    for (const file of files) {
      const content = fs.readFileSync(file, 'utf8');
      if (content.includes('z-[9999]')) {
        offenders.push(path.relative(SRC_ROOT, file));
      }
    }
    expect(offenders).toEqual([]);
  });
});
```

- [ ] **Step 2: 运行测试确认失败**

Run: `cd astro && npx vitest run src/__tests__/ui-tokens-typography.test.ts`
Expected: FAIL（缺少 `--text-caption`、`--z-*` 令牌、存在 `text-[10px]`/`text-[11px]` 与 `z-[9999]`）。

- [ ] **Step 3: 更新 `astro/src/styles/global.css`**

1. 在 `:root` 末尾（`--sf-pad` 之后）新增语义层级令牌：
```css
  /* 全局层级表：单一事实来源，禁止组件再写 z-[9999] 等魔法数 */
  --z-cursor: 30;
  --z-nav: 50;
  --z-progress: 60;
  --z-skip: 70;
  --z-modal: 80;
  --z-search: 90;
  --z-dialog: 100;
  --z-toast: 200;
  --z-debug: 210;
```
2. 在 `@theme` 中追加字号与正文行高令牌：
```css
  /* Typography scale tokens (minimum readable Chinese size >= 12px) */
  --text-caption: 0.75rem;
  --text-label: 0.8125rem;
  --leading-prose: 1.8;
```
3. 在 `.prose` 块更新桌面端行高与换行规则：
```css
.prose {
  max-width: 68ch;
  margin: 0 auto;
  font-size: 1.0625rem;
  line-height: var(--leading-prose);
  color: var(--sf-ink);
}

.prose h1, .prose h2, .prose h3, .prose h4 {
  font-family: var(--font-display);
  font-weight: 700;
  line-height: var(--leading-tight);
  letter-spacing: -0.025em;
  text-wrap: balance;
  color: var(--sf-ink);
  margin-top: 2.5em;
  margin-bottom: 0.75em;
}
```
并在 `.prose p` 添加 `text-wrap: pretty;`：
```css
.prose p { margin-bottom: 1.5em; color: var(--sf-ink-2); text-wrap: pretty; }
```

- [ ] **Step 4: 批量替换小于 12px 的任意字号与 `Globe3D.module.css` 小字号**

1. 将全站 `.tsx` / `.astro` / `.jsx` 中的：
   - `text-[9px]`, `text-[10px]`, `text-[11px]` → `text-caption`（等价 `0.75rem` / `12px`）
   - `text-[12px]` → `text-caption`
   - `text-[13px]` → `text-label`（等价 `0.8125rem` / `13px`）
   执行精确替换脚本（仅替换完整类名 token，不碰注释外字符串或测试快照）：
```bash
node -e '
const fs = require("node:fs");
const path = require("node:path");
const root = "astro/src";
function walk(d) {
  for (const e of fs.readdirSync(d, { withFileTypes: true })) {
    const p = path.join(d, e.name);
    if (e.isDirectory()) { if (e.name !== "__tests__") walk(p); continue; }
    if (!/\.(tsx|astro|jsx)$/.test(e.name) || e.name.includes(".test.")) continue;
    const raw = fs.readFileSync(p, "utf8");
    const next = raw
      .replace(/(?<![\w-])text-\[(?:9|10|11|12)px\](?![\w-])/g, "text-caption")
      .replace(/(?<![\w-])text-\[13px\](?![\w-])/g, "text-label");
    if (next !== raw) fs.writeFileSync(p, next);
  }
}
walk(root);
'
```
2. 将 `astro/src/components/stats/Globe3D.module.css` 中的 `font-size: 9px;` / `font-size: 10px;` / `font-size: 11px;` 统一升级为 `font-size: 12px;`（保持微调间距不溢出）。

- [ ] **Step 5: 将所有高层级弹层迁移到 `--z-*` 令牌**

逐文件替换：
- `astro/src/components/effects/ReadingProgress.tsx:24`: `z-[60]` → `z-[var(--z-progress)]`
- `astro/src/layouts/BaseLayout.astro:230`: `focus:z-[70]` → `focus:z-[var(--z-skip)]`
- `astro/src/components/admin/StepUpRecoveryModal.tsx:61`: `z-[80]` → `z-[var(--z-modal)]`（注：`PostManager.tsx:390` 仅为注释引用，其编辑弹窗遮罩在 `:1251` 为 `z-50`，不冲突）
- `astro/src/components/search/SearchModal.tsx:206`: `z-[90]` → `z-[var(--z-search)]`
- `astro/src/components/effects/WelcomeOverlay.tsx:265`, `astro/src/components/ui/ConfirmDialog.tsx:120`, `astro/src/components/gallery/GalleryLightbox.tsx:177`: `z-[100]` → `z-[var(--z-dialog)]`
- `astro/src/components/ui/Toast.tsx:43`: `z-[200]` → `z-[var(--z-toast)]`
- `astro/src/components/effects/DebugProtection.tsx:70`: `z-[9999]` → `z-[var(--z-debug)]`
- 同步更新 `astro/src/__tests__/sci-fi-reading-helpers.test.ts:178`：将断言 `'z-[60]'` 更新为 `'z-[var(--z-progress)]'`。

- [ ] **Step 6: 运行测试验证**

Run: `cd astro && npx vitest run src/__tests__/ui-tokens-typography.test.ts src/__tests__/sci-fi-reading-helpers.test.ts src/components/admin/__tests__/PostManager.behavior.test.tsx`
Expected: PASS（全部通过）。

- [ ] **Step 7: Commit**

```bash
git add astro/src/styles/global.css astro/src/components astro/src/pages astro/src/layouts astro/src/__tests__/ui-tokens-typography.test.ts astro/src/__tests__/sci-fi-reading-helpers.test.ts
git commit -m "style(ui): add typography & z-index tokens, enforce >=12px text, refine prose wrapping"
```

---

### Task 2: Header 下拉菜单完整键盘交互与触发器锚点定位

**覆盖审计项：** P1-2（`Header.tsx` 下拉菜单补全 WAI-ARIA 键盘导航、焦点入场与归还，以及锚定到触发按钮而非固定屏幕正中）。

**Files:**
- Modify: `astro/src/components/reactbits/Dock.jsx:6-55`
- Modify: `astro/src/components/layout/Header.tsx:62-353`
- Test: `astro/src/components/layout/__tests__/Header.menu.test.tsx`

**Interfaces:**
- Modifies `Dock` item `onClick` callback signature (backward-compatible): `onClick?: (triggerEl?: HTMLElement | null) => void`。点击或按 `Enter`/`Space` 时把 `ref.current` 传给回调，已有无参调用方不受影响。
- Preserves WAI-ARIA contract: 主题菜单保留 `role="menu"` + 4 个 `role="menuitemradio"`；更多菜单保留 `role="menu"` + `role="menuitem"`。

- [ ] **Step 1: 编写失败测试覆盖菜单焦点、方向键、归还焦点与锚点定位**

创建 `astro/src/components/layout/__tests__/Header.menu.test.tsx`：

```tsx
import React from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import Header from '../Header';

vi.mock('../../../hooks/useAuthStatus', () => ({
  useAuthStatus: () => ({ user: null, isAuthenticated: false, isLoading: false }),
  getUserDisplayName: () => 'Tester',
  getUserInitial: () => 'T',
}));

describe('Header 下拉菜单 · 键盘交互与锚点定位', () => {
  afterEach(() => {
    cleanup();
  });

  it('打开主题菜单后焦点自动移入菜单项，支持 ArrowDown/ArrowUp/Home/End，按 Escape 关闭并把焦点归还触发按钮', () => {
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

    // 锚定定位：使用计算后的 left，而非写死居中 left-1/2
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
    expect(screen.queryByRole('menu')).toBeNull();
    expect(document.activeElement).toBe(themeBtn);
  });

  it('打开更多菜单后支持方向键遍历，按 Tab 关闭并归还焦点', () => {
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
    expect(screen.queryByRole('menu')).toBeNull();
    expect(document.activeElement).toBe(moreBtn);
  });
});
```

- [ ] **Step 2: 运行测试确认失败**

Run: `cd astro && npx vitest run src/components/layout/__tests__/Header.menu.test.tsx`
Expected: FAIL（焦点未移入菜单项、无方向键处理、`menu.className` 含 `left-1/2`）。

- [ ] **Step 3: 更新 `Dock.jsx` 把触发元素传给 `onClick`**

在 `astro/src/components/reactbits/Dock.jsx` 中修改 `DockItem`：
```jsx
  const handleKeyDown = e => {
    if (!href && (e.key === 'Enter' || e.key === ' ')) {
      e.preventDefault();
      onClick?.(ref.current);
    }
  };
```
并将 `<Component ... onClick={onClick ? () => onClick(ref.current) : undefined}`（对链接保留默认跳转，对按钮把 `ref.current` 传回）。同时检查 `Dock.interaction.test.tsx` 确保兼容。

- [ ] **Step 4: 更新 `Header.tsx` 实现菜单锚点计算、焦点入场、方向键导航与焦点归还**

在 `astro/src/components/layout/Header.tsx` 中：
1. 新增常量与辅助函数：
```ts
const MENU_WIDTH_PX = 224; // 14rem
const VIEWPORT_MARGIN_PX = 16;

function computeMenuLeft(trigger: HTMLElement | null): number {
  if (typeof window === 'undefined') return VIEWPORT_MARGIN_PX;
  const maxLeft = Math.max(VIEWPORT_MARGIN_PX, window.innerWidth - MENU_WIDTH_PX - VIEWPORT_MARGIN_PX);
  if (!trigger) {
    return Math.max(VIEWPORT_MARGIN_PX, Math.round((window.innerWidth - MENU_WIDTH_PX) / 2));
  }
  const rect = trigger.getBoundingClientRect();
  const centered = Math.round(rect.left + rect.width / 2 - MENU_WIDTH_PX / 2);
  return Math.min(maxLeft, Math.max(VIEWPORT_MARGIN_PX, centered));
}
```
2. 增加状态与 ref：
   - `const activeTriggerRef = useRef<HTMLElement | null>(null);`
   - `const [menuLeft, setMenuLeft] = useState<number>(VIEWPORT_MARGIN_PX);`
3. 编写统一关闭回调 `closeMenus(restoreFocus: boolean)`：
```ts
  const closeMenus = useCallback((restoreFocus: boolean) => {
    setThemeMenuOpen(false);
    setMoreMenuOpen(false);
    if (restoreFocus && activeTriggerRef.current && document.contains(activeTriggerRef.current)) {
      activeTriggerRef.current.focus();
    }
  }, []);
```
4. 打开主题/更多菜单时记录 `activeTriggerRef.current = triggerEl ?? null`，计算并 `setMenuLeft(computeMenuLeft(triggerEl ?? null))`；同时监听 `resize` 更新 `menuLeft`。
5. 在 `useEffect` 中监听菜单打开后立即把焦点移到当前激活项（主题菜单选中项 `[aria-checked="true"]`，否则第一个 `[role="menuitemradio"], [role="menuitem"]`）。
6. 为两个 `role="menu"` 容器绑定 `onKeyDown={handleMenuKeyDown}`：
```ts
  const handleMenuKeyDown = useCallback((event: React.KeyboardEvent<HTMLDivElement>) => {
    const items = Array.from(
      event.currentTarget.querySelectorAll<HTMLElement>('[role="menuitemradio"], [role="menuitem"]')
    );
    if (items.length === 0) return;
    const currentIndex = items.indexOf(document.activeElement as HTMLElement);

    if (event.key === 'ArrowDown') {
      event.preventDefault();
      items[(currentIndex + 1 + items.length) % items.length]?.focus();
    } else if (event.key === 'ArrowUp') {
      event.preventDefault();
      items[(currentIndex - 1 + items.length) % items.length]?.focus();
    } else if (event.key === 'Home') {
      event.preventDefault();
      items[0]?.focus();
    } else if (event.key === 'End') {
      event.preventDefault();
      items[items.length - 1]?.focus();
    } else if (event.key === 'Tab') {
      event.preventDefault();
      closeMenus(true);
    }
  }, [closeMenus]);
```
7. 在外部 `Escape` 监听中调用 `closeMenus(true)`；在外部 `pointerdown` 点击中调用 `closeMenus(false)`（鼠标点击外部不抢焦点）；在 `setMode` 选择主题后调用 `closeMenus(true)`。
8. 菜单容器移除 `left-1/2 -translate-x-1/2`，改为 `style={{ left: `${menuLeft}px` }}`，且每个菜单项补充 `focus-ring` 保证键盘焦点清晰可见。

- [ ] **Step 5: 运行测试验证**

Run: `cd astro && npx vitest run src/components/layout/__tests__/Header.menu.test.tsx src/components/reactbits/__tests__/Dock.interaction.test.tsx src/__tests__/sci-fi-layout.test.ts`
Expected: PASS。

- [ ] **Step 6: Commit**

```bash
git add astro/src/components/reactbits/Dock.jsx astro/src/components/layout/Header.tsx astro/src/components/layout/__tests__/Header.menu.test.tsx
git commit -m "feat(header): add full keyboard navigation, focus return, and trigger-anchored positioning for dropdown menus"
```

---

### Task 3: 补齐缺失的键盘焦点可见样式

**覆盖审计项：** P1-3（`StatsDashboard` SVG 柱状图、`WelcomeOverlay` 成功标题、`SideNav` / `AdminSidebar` 抽屉容器去除裸 `outline-none`，统一可见键盘焦点指示）。

**Files:**
- Modify: `astro/src/components/stats/StatsDashboard.tsx:160-170`
- Modify: `astro/src/components/effects/WelcomeOverlay.tsx:279,336`
- Modify: `astro/src/components/layout/SideNav.tsx:186`
- Modify: `astro/src/components/admin/AdminSidebar.tsx:288`
- Test: `astro/src/components/stats/__tests__/StatsDashboard.a11y.test.tsx`

- [ ] **Step 1: 编写失败测试验证焦点可见样式契约**

创建 `astro/src/components/stats/__tests__/StatsDashboard.a11y.test.tsx`：

```ts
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
```

- [ ] **Step 2: 运行测试确认失败**

Run: `cd astro && npx vitest run src/components/stats/__tests__/StatsDashboard.a11y.test.tsx`
Expected: FAIL。

- [ ] **Step 3: 替换焦点样式**

1. `astro/src/components/stats/StatsDashboard.tsx:167`：
```tsx
className="fill-[var(--sf-accent)] opacity-70 transition-opacity hover:opacity-100 focus-visible:opacity-100 focus-visible:stroke-[var(--sf-ink)] focus-visible:stroke-2 focus-visible:outline-2 focus-visible:outline-[var(--sf-accent)]"
```
2. `astro/src/components/effects/WelcomeOverlay.tsx:279,336`：把两处裸 `outline-none` 替换为 `focus-ring`（`.focus-ring` 本身在非 `:focus-visible` 时无轮廓，键盘聚焦时显示 `--sf-focus-ring` 并兼容 `forced-colors`；`:407/:428/:449` 的输入框已自带 `focus-visible:border` + `focus-visible:ring-1`，无需改动）。
3. `astro/src/components/layout/SideNav.tsx:186`：把 `outline-none` 替换为 `focus-ring`。
4. `astro/src/components/admin/AdminSidebar.tsx:288`：把 `outline-none` 替换为 `focus-ring`。

- [ ] **Step 4: 运行测试验证**

Run: `cd astro && npx vitest run src/components/stats/__tests__/StatsDashboard.a11y.test.tsx src/__tests__/sci-fi-layout.test.ts`
Expected: PASS。

- [ ] **Step 5: Commit**

```bash
git add astro/src/components/stats/StatsDashboard.tsx astro/src/components/effects/WelcomeOverlay.tsx astro/src/components/layout/SideNav.tsx astro/src/components/admin/AdminSidebar.tsx astro/src/components/stats/__tests__/StatsDashboard.a11y.test.tsx
git commit -m "fix(a11y): replace bare outline-none with visible focus-ring and SVG focus strokes"
```

---

### Task 4: 图片固有尺寸、`decoding="async"` 与文章封面 PocketBase 缩略图

**覆盖审计项：** P2-4（消除图片加载 CLS、补充 `decoding="async"`、文章卡片封面命中 PB 白名单缩略图 `320x0`；确认 `Footer.astro` 备案图标因紧邻文字保留 `alt=""` 并补齐 `width/height`）。

**Files:**
- Modify: `astro/src/lib/pocketbase.ts`
- Modify: `astro/src/components/posts/PostCard.tsx:85-92`
- Modify: `astro/src/components/links/FriendLinksGrid.tsx:78-84`
- Modify: `astro/src/components/layout/Footer.astro:55-62`
- Test: `astro/src/lib/__tests__/pocketbase-thumb.test.ts`

**Interfaces:**
- Produces in `astro/src/lib/pocketbase.ts`:
  - `export type AllowedImageThumb = '300x300' | '320x0' | '640x0' | '1024x0' | '1600x0';`
  - `export function withPocketBaseThumb(url: string, thumb: AllowedImageThumb): string`

- [ ] **Step 1: 编写失败测试**

创建 `astro/src/lib/__tests__/pocketbase-thumb.test.ts`：

```ts
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { withPocketBaseThumb } from '../pocketbase';

const SRC = path.resolve(import.meta.dirname, '..');

describe('withPocketBaseThumb', () => {
  it('对 PocketBase media_assets / gallery_items 文件 URL 追加白名单 thumb 参数', () => {
    expect(
      withPocketBaseThumb('https://img.hlydwz.com/api/files/media_assets/rec123/cover.webp', '320x0')
    ).toBe('https://img.hlydwz.com/api/files/media_assets/rec123/cover.webp?thumb=320x0');

    expect(
      withPocketBaseThumb('/api/files/gallery_items/rec456/photo.jpg?token=abc', '300x300')
    ).toBe('/api/files/gallery_items/rec456/photo.jpg?token=abc&thumb=300x300');
  });

  it('已有 thumb 参数或非 PB 媒体 URL 保持原样', () => {
    expect(
      withPocketBaseThumb('https://img.hlydwz.com/api/files/media_assets/rec123/cover.webp?thumb=640x0', '320x0')
    ).toBe('https://img.hlydwz.com/api/files/media_assets/rec123/cover.webp?thumb=640x0');

    expect(
      withPocketBaseThumb('https://cdn.example.com/cover.png', '320x0')
    ).toBe('https://cdn.example.com/cover.png');

    expect(withPocketBaseThumb('', '320x0')).toBe('');
  });
});

describe('前台图片固有尺寸与 decoding 契约', () => {
  it('PostCard / FriendLinksGrid / Footer 图片均声明 width、height 与 decoding="async"', () => {
    const postCard = fs.readFileSync(path.join(SRC, 'components/posts/PostCard.tsx'), 'utf8');
    expect(postCard).toContain('withPocketBaseThumb(post.cover');
    expect(postCard).toContain('width={112}');
    expect(postCard).toContain('height={80}');
    expect(postCard).toContain('decoding="async"');

    const links = fs.readFileSync(path.join(SRC, 'components/links/FriendLinksGrid.tsx'), 'utf8');
    expect(links).toContain('width={40}');
    expect(links).toContain('height={40}');
    expect(links).toContain('decoding="async"');

    const footer = fs.readFileSync(path.join(SRC, 'components/layout/Footer.astro'), 'utf8');
    expect(footer).toContain('width="16"');
    expect(footer).toContain('height="16"');
    expect(footer).toContain('alt=""');
  });
});
```

- [ ] **Step 2: 运行测试确认失败**

Run: `cd astro && npx vitest run src/lib/__tests__/pocketbase-thumb.test.ts`
Expected: FAIL（`withPocketBaseThumb` 未导出，图片缺少宽高属性）。

- [ ] **Step 3: 实现 `withPocketBaseThumb` 并更新 3 个组件**

1. 在 `astro/src/lib/pocketbase.ts` 中新增（紧跟 `buildFileUrl` 之后）：
```ts
export type AllowedImageThumb = '300x300' | '320x0' | '640x0' | '1024x0' | '1600x0';

const PB_THUMBABLE_PATH_RE = /\/api\/files\/(?:media_assets|gallery_items)\/[^/?#]+\/[^/?#]+$/;

/**
 * 若 URL 指向 PocketBase 白名单媒体文件且未指定 thumb，则追加 ?thumb= 参数；
 * 外部图床或已含 thumb 的地址保持不变。
 */
export function withPocketBaseThumb(url: string, thumb: AllowedImageThumb): string {
  if (!url) return url;
  const [withoutHash, hash = ''] = url.split('#');
  const [pathname, query = ''] = withoutHash.split('?');
  if (!PB_THUMBABLE_PATH_RE.test(pathname)) return url;
  const params = new URLSearchParams(query);
  if (params.has('thumb')) return url;
  params.set('thumb', thumb);
  return `${pathname}?${params.toString()}${hash ? `#${hash}` : ''}`;
}
```
2. `astro/src/components/posts/PostCard.tsx`：引入 `withPocketBaseThumb`，更新 `<img>`：
```tsx
                <img
                  src={withPocketBaseThumb(post.cover, '320x0')}
                  alt={post.title}
                  width={112}
                  height={80}
                  loading="lazy"
                  decoding="async"
                  className="h-full w-full object-cover transition-transform duration-300 ease-out group-hover:scale-[1.03]"
                />
```
3. `astro/src/components/links/FriendLinksGrid.tsx`：更新 `<img>` 增加 `width={40} height={40} decoding="async"`。
4. `astro/src/components/layout/Footer.astro`：更新 `/ghs.png` 增加 `width="16" height="16"`（紧邻 `{SITE_CONFIG.police.text}` 文本，保留 `alt=""` 避免屏幕阅读器重复播报）。

- [ ] **Step 4: 运行测试验证**

Run: `cd astro && npx vitest run src/lib/__tests__/pocketbase-thumb.test.ts src/components/posts/PostCard.test.tsx`
Expected: PASS。

- [ ] **Step 5: Commit**

```bash
git add astro/src/lib/pocketbase.ts astro/src/components/posts/PostCard.tsx astro/src/components/links/FriendLinksGrid.tsx astro/src/components/layout/Footer.astro astro/src/lib/__tests__/pocketbase-thumb.test.ts
git commit -m "perf(img): add intrinsic dimensions, async decoding, and PocketBase thumb param on post covers"
```

---

### Task 5: 触屏与粗指针设备禁用光标特效

**覆盖审计项：** P2-6（`CursorGlow` / `CursorAim` 目前只检查 `isMobile`（`<640px`），平板/触屏笔记本等 `>=640px` 粗指针设备仍会挂载指针监听；新增 `isCoarsePointer` 媒体查询守卫）。

**Files:**
- Modify: `astro/src/hooks/useBreakpoint.ts:3-49`
- Modify: `astro/src/components/effects/CursorGlow.tsx:24-76`
- Modify: `astro/src/components/effects/CursorAim.tsx:24-74`
- Test: `astro/src/hooks/__tests__/useBreakpoint.test.ts`

**Interfaces:**
- Extends `BreakpointState` in `astro/src/hooks/useBreakpoint.ts`: 新增 `isCoarsePointer: boolean`（匹配 `(hover: none), (pointer: coarse)`，SSR 默认 `false`）。

- [ ] **Step 1: 编写失败测试**

创建 `astro/src/hooks/__tests__/useBreakpoint.test.ts`：

```ts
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
    }))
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

    const glow = render(<CursorGlow />);
    expect(glow.container.firstChild).toBeNull();

    const aim = render(<CursorAim />);
    expect(aim.container.firstChild).toBeNull();
  });
});
```

- [ ] **Step 2: 运行测试确认失败**

Run: `cd astro && npx vitest run src/hooks/__tests__/useBreakpoint.test.ts`
Expected: FAIL（`result.current.isCoarsePointer` 为 `undefined`，且 `CursorGlow` / `CursorAim` 仍渲染了元素）。

- [ ] **Step 3: 升级 `useBreakpoint.ts` 与 `CursorGlow` / `CursorAim`**

1. 在 `astro/src/hooks/useBreakpoint.ts` 中：
   - 增加 `const COARSE_POINTER_MQ = '(hover: none), (pointer: coarse)';`
   - `BreakpointState` 增加 `isCoarsePointer: boolean;`
   - `SERVER_SNAPSHOT` 增加 `isCoarsePointer: false,`
   - `readRaw()` 读取 `const isCoarsePointer = window.matchMedia(COARSE_POINTER_MQ).matches;` 并返回
   - `snapshotKey()` 追加 `|${s.isCoarsePointer}`
   - `subscribe()` 订阅列表加入 `COARSE_POINTER_MQ`。
2. 在 `astro/src/components/effects/CursorGlow.tsx` 与 `astro/src/components/effects/CursorAim.tsx` 中：
   - 解构 `const { isMobile, isCoarsePointer, prefersReducedMotion } = useBreakpoint();`
   - 将守卫条件从 `if (isMobile || prefersReducedMotion)` 升级为 `if (isMobile || isCoarsePointer || prefersReducedMotion)`（`useEffect` 内与 `return null` 两处均更新，并同步依赖数组）。

- [ ] **Step 4: 运行测试验证**

Run: `cd astro && npx vitest run src/hooks/__tests__/useBreakpoint.test.ts`
Expected: PASS。

- [ ] **Step 5: Commit**

```bash
git add astro/src/hooks/useBreakpoint.ts astro/src/components/effects/CursorGlow.tsx astro/src/components/effects/CursorAim.tsx astro/src/hooks/__tests__/useBreakpoint.test.ts
git commit -m "perf(effects): disable CursorGlow and CursorAim on coarse-pointer/no-hover devices"
```

---

### Task 6: 后台 3 处 `window.confirm` 迁移至统一 `ConfirmDialog`

**覆盖审计项：** P2-7（`GuestbookModerator`、`GalleryManager`、`FeatureFlagsPanel` 移除浏览器原生 `window.confirm`/`confirm`，与其余 8 个后台组件统一复用 `ui/ConfirmDialog.tsx`）。

**Files:**
- Modify: `astro/src/components/admin/GuestbookModerator.tsx:1-90` 与 JSX 末尾
- Modify: `astro/src/components/admin/GalleryManager.tsx:1-95` 与 JSX 末尾
- Modify: `astro/src/components/admin/FeatureFlagsPanel.tsx:1-15,205-235` 与 JSX 末尾
- Test: `astro/src/components/admin/__tests__/AdminConfirmDialog.migration.test.tsx`

**Interfaces:**
- Consumes: `ConfirmDialog` from `astro/src/components/ui/ConfirmDialog.tsx`（props: `open`, `title`, `message`, `confirmLabel`, `danger`, `onConfirm`, `onCancel`）。

- [ ] **Step 1: 编写失败测试（静态契约 + 交互验证）**

创建 `astro/src/components/admin/__tests__/AdminConfirmDialog.migration.test.tsx`：

```ts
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
```

- [ ] **Step 2: 运行测试确认失败**

Run: `cd astro && npx vitest run src/components/admin/__tests__/AdminConfirmDialog.migration.test.tsx`
Expected: FAIL（3 个文件均存在 `confirm(` 调用且未引入 `ConfirmDialog`）。

- [ ] **Step 3: 按 `TagManager.tsx` 模式迁移 3 个组件**

1. `astro/src/components/admin/GuestbookModerator.tsx`：
   - 引入 `useState` 与 `ConfirmDialog`；新增 `const [pendingDelete, setPendingDelete] = useState<GuestbookItem | null>(null);`
   - `remove` 改为 `const requestRemove = (item: GuestbookItem) => setPendingDelete(item);`
   - 新增确认回调：
     ```tsx
     const confirmRemove = async () => {
       if (!pendingDelete) return;
       const target = pendingDelete;
       setPendingDelete(null);
       await removeService(target);
     };
     ```
   - JSX 末尾挂载：
     ```tsx
     <ConfirmDialog
       open={pendingDelete !== null}
       title="删除留言"
       message={pendingDelete ? `确定删除「${pendingDelete.nickname}」的留言？此操作不可逆。` : ''}
       confirmLabel="删除"
       danger
       onConfirm={confirmRemove}
       onCancel={() => setPendingDelete(null)}
     />
     ```
   - 同步更新顶部注释（`window.confirm` → `ConfirmDialog`）。
2. `astro/src/components/admin/GalleryManager.tsx`：
   - 引入 `ConfirmDialog`；新增 `const [pendingDelete, setPendingDelete] = useState<GalleryItem | null>(null);`
   - 删除按钮点击调用 `setPendingDelete(item)`；`ConfirmDialog` 的 `onConfirm` 调用 `removeService(target)`，文案保持 `确定删除${target.title ? `「${target.title}」` : '该相片'}？此操作不可逆。`。
3. `astro/src/components/admin/FeatureFlagsPanel.tsx`：
   - 引入 `ConfirmDialog`；新增 `const [pendingDeleteKey, setPendingDeleteKey] = useState<string | null>(null);`
   - `handleDelete(key)` 改为 `setPendingDeleteKey(key)`；确认后执行：
     ```tsx
     const confirmDelete = async () => {
       if (!pendingDeleteKey) return;
       const key = pendingDeleteKey;
       setPendingDeleteKey(null);
       setDeletingKey(key);
       await deleteFlag(key);
       setDeletingKey(null);
     };
     ```
   - JSX 末尾挂载 `<ConfirmDialog open={pendingDeleteKey !== null} title="删除功能开关" message="确定要删除这个功能开关吗？" confirmLabel="删除" danger onConfirm={confirmDelete} onCancel={() => setPendingDeleteKey(null)} />`，并同步更新文件顶部注释。

- [ ] **Step 4: 运行测试验证**

Run: `cd astro && npx vitest run src/components/admin/__tests__/AdminConfirmDialog.migration.test.tsx src/components/admin/__tests__/GalleryManager.upload.test.tsx src/components/admin/__tests__/GuestbookModerator.ai.test.tsx`
Expected: PASS。

- [ ] **Step 5: Commit**

```bash
git add astro/src/components/admin/GuestbookModerator.tsx astro/src/components/admin/GalleryManager.tsx astro/src/components/admin/FeatureFlagsPanel.tsx astro/src/components/admin/__tests__/AdminConfirmDialog.migration.test.tsx
git commit -m "refactor(admin): migrate remaining window.confirm prompts to ConfirmDialog"
```

---

### Task 7: 静态内联 `style={{}}` 清理

**覆盖审计项：** P3-10（仅清理纯静态内联样式；保留真正依赖运行时数值/坐标/百分比/CSS Grid `0fr`/`1fr` 动画/安全区 `env()` 的动态 `style`）。

**Files:**
- Modify: `astro/src/components/layout/Header.tsx:216,261`
- Modify: `astro/src/components/effects/ParticleField.tsx:115`
- Modify: `astro/src/components/effects/CursorAim.tsx:92,96`
- Modify: `astro/src/components/ui/FeatureCard.tsx:84`
- Modify: `astro/src/components/ui/TechCard.tsx:83`
- Modify: `astro/src/components/stats/GeoMap.tsx:228`
- Test: `astro/src/__tests__/static-inline-styles.test.ts`

- [ ] **Step 1: 编写失败测试锁定 6 个文件中的静态内联样式**

创建 `astro/src/__tests__/static-inline-styles.test.ts`：

```ts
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
```

- [ ] **Step 2: 运行测试确认失败**

Run: `cd astro && npx vitest run src/__tests__/static-inline-styles.test.ts`
Expected: FAIL（6 项全红）。

- [ ] **Step 3: 替换为 Tailwind 工具类**

- `Header.tsx:216`: 移除 `style={{ width: 22, height: 22 }}`，添加 `h-[22px] w-[22px]`
- `Header.tsx:261`: 移除 `style={{ willChange: 'transform' }}`，添加 `will-change-transform`
- `ParticleField.tsx:115`: 移除 `style={{ position: 'absolute', inset: 0 }}`，添加 `absolute inset-0`
- `CursorAim.tsx:92,96`: 分别移除 `style={{ borderColor: 'var(--sf-accent-ink)' }}` / `style={{ backgroundColor: 'var(--sf-accent-ink)' }}`，添加 `border-[var(--sf-accent-ink)]` / `bg-[var(--sf-accent-ink)]`
- `FeatureCard.tsx:84` & `TechCard.tsx:83`: 移除 `style={{ minHeight: 0, overflow: 'hidden' }}`，改为 `className="min-h-0 overflow-hidden"`（保留外层 `style={{ gridTemplateRows: open ? '1fr' : '0fr' }}`，与 `FeatureCard.test.tsx` 断言完全兼容）
- `GeoMap.tsx:228`: 移除 `style={{ maxHeight: mode === 'china' ? '500px' : '420px' }}`，改为 `className={`h-auto w-full ${mode === 'china' ? 'max-h-[500px]' : 'max-h-[420px]'}`}`。

- [ ] **Step 4: 运行测试验证**

Run: `cd astro && npx vitest run src/__tests__/static-inline-styles.test.ts src/components/ui/FeatureCard.test.tsx src/components/ui/TechCard.test.tsx src/__tests__/sci-fi-layout.test.ts`
Expected: PASS。

- [ ] **Step 5: Commit**

```bash
git add astro/src/components/layout/Header.tsx astro/src/components/effects/ParticleField.tsx astro/src/components/effects/CursorAim.tsx astro/src/components/ui/FeatureCard.tsx astro/src/components/ui/TechCard.tsx astro/src/components/stats/GeoMap.tsx astro/src/__tests__/static-inline-styles.test.ts
git commit -m "refactor(ui): replace static inline style props with Tailwind utilities"
```

---

### Task 8: 拆分 `PostManager.tsx`（1734 行 → 模块化子目录）

**覆盖审计项：** P3-9（拆分第一大组件 `PostManager.tsx`；严格保留现有行为、全部测试契约和 `export default` 规范）。

**Files:**
- Create: `astro/src/components/admin/post-manager/postMarkdownHelpers.ts`（纯 TS：`MarkdownAction`, `TextRange`, `MarkdownInsertion`, `MOD_SHORTCUTS`, `CODE_LANGUAGES`, `HEADING_LEVELS`, `clampIndex`, `buildMarkdownInsertion`, `imageAltFromUrl`, `formatDate`, `draftHasSubstance`）
- Create: `astro/src/components/admin/post-manager/useAdminModalBehavior.ts`（纯 TS Hook：`resolveModalKeyboardOwner`, `useModalBehavior`）
- Create: `astro/src/components/admin/post-manager/PostFormatToolbar.tsx`（`export default function PostFormatToolbar`：Markdown 格式按钮栏与语言/标题选择器）
- Create: `astro/src/components/admin/post-manager/PostListTable.tsx`（`export default function PostListTable`：筛选工具条、文章列表桌面表格 + 移动端卡片、错误重试与分页）
- Create: `astro/src/components/admin/post-manager/PostEditorModal.tsx`（`export default function PostEditorModal`：文章编辑/预览弹窗、表单字段、封面/正文图片上传、AI 辅助元数据区）
- Modify: `astro/src/components/admin/PostManager.tsx`（精简为状态编排与子组件组装层，目标 `<= 450` 行，保持 `export default function PostManager`）
- Test: `astro/src/components/admin/post-manager/__tests__/postMarkdownHelpers.test.ts`

**Interfaces:**
- `postMarkdownHelpers.ts` exports: `type MarkdownAction`, `type TextRange`, `type MarkdownInsertion`, `type PostDraft`, `type PostFilter`, `MOD_SHORTCUTS`, `CODE_LANGUAGES`, `HEADING_LEVELS`, `clampIndex`, `buildMarkdownInsertion`, `imageAltFromUrl`, `formatDate`, `draftHasSubstance`.
- `useAdminModalBehavior.ts` exports: `resolveModalKeyboardOwner`, `useModalBehavior`.
- React sub-components (`PostFormatToolbar.tsx`, `PostListTable.tsx`, `PostEditorModal.tsx`) each export ONLY `export default` (per `AGENTS.md`).

- [ ] **Step 1: 编写 `postMarkdownHelpers` 单元测试（TDD）**

创建 `astro/src/components/admin/post-manager/__tests__/postMarkdownHelpers.test.ts`：

```ts
import { describe, expect, it } from 'vitest';
import {
  buildMarkdownInsertion,
  clampIndex,
  draftHasSubstance,
  imageAltFromUrl,
} from '../postMarkdownHelpers';

describe('postMarkdownHelpers', () => {
  it('包裹加粗选区与无选区占位', () => {
    const wrapped = buildMarkdownInsertion('bold', 'hello world', { start: 6, end: 11 }, { language: 'text', headingLevel: 2 });
    expect(wrapped).toEqual({
      start: 6,
      end: 11,
      text: '**world**',
      selection: { start: 2, end: 7 },
    });

    const empty = buildMarkdownInsertion('bold', '', { start: 0, end: 0 }, { language: 'text', headingLevel: 2 });
    expect(empty?.text).toBe('**加粗文本**');
  });

  it('围栏代码块与多行列表前缀正确补空行与编号', () => {
    const code = buildMarkdownInsertion('codeBlock', 'intro', { start: 5, end: 5 }, { language: 'ts', headingLevel: 2 });
    expect(code?.text).toBe('\n\n```ts\n\n```');

    const ordered = buildMarkdownInsertion('orderedList', 'a\nb', { start: 0, end: 3 }, { language: 'text', headingLevel: 2 });
    expect(ordered?.text).toBe('1. a\n2. b');
  });

  it('imageAltFromUrl 剥离查询串与后缀，clampIndex 边界安全，draftHasSubstance 判空准确', () => {
    expect(imageAltFromUrl('https://img.hlydwz.com/api/files/x/y/my-photo.webp?thumb=320x0')).toBe('my-photo');
    expect(clampIndex(Number.NaN, 10)).toBe(10);
    expect(clampIndex(-3, 10)).toBe(0);
    expect(draftHasSubstance({ title: '', slug: '', excerpt: '', content: '', cover: '', status: 'draft', tags: [] })).toBe(false);
    expect(draftHasSubstance({ title: 'Hi', slug: '', excerpt: '', content: '', cover: '', status: 'draft', tags: [] })).toBe(true);
  });
});
```

- [ ] **Step 2: 运行测试确认失败**

Run: `cd astro && npx vitest run src/components/admin/post-manager/__tests__/postMarkdownHelpers.test.ts`
Expected: FAIL（模块不存在）。

- [ ] **Step 3: 按模块边界抽离纯函数与 Modal Hook**

1. 将 `PostManager.tsx` 第 24-285 行的类型/常量/Markdown 插入函数/日期与草稿判空函数原样迁入 `post-manager/postMarkdownHelpers.ts`。
2. 将 `PostManager.tsx` 第 327-513 行的 `getFocusableElements`、`trapTabKey`、`effectiveZIndex`、`resolveModalKeyboardOwner`、`lockBodyScroll`、`useModalBehavior` 原样迁入 `post-manager/useAdminModalBehavior.ts`。
3. 抽离 `PostFormatToolbar.tsx`、`PostListTable.tsx`、`PostEditorModal.tsx`，均使用 `export default`；保留所有 `aria-*`、`role="dialog"`、`data-*` 与 `--sf-*` 类名不变。
4. 更新 `PostManager.tsx` 引入上述模块并做状态编排。

- [ ] **Step 4: 运行所有文章管理与后台契约测试**

Run: `cd astro && npx vitest run src/components/admin/post-manager/__tests__/postMarkdownHelpers.test.ts src/components/admin/__tests__/PostManager.behavior.test.tsx src/components/admin/__tests__/sciFiAdminAuth.test.tsx`
Expected: PASS。同时确认 `wc -l astro/src/components/admin/PostManager.tsx` 降至 `<= 450` 行。

- [ ] **Step 5: Commit**

```bash
git add astro/src/components/admin/PostManager.tsx astro/src/components/admin/post-manager
git commit -m "refactor(admin): split PostManager into markdown helpers, modal hook, toolbar, list, and editor subcomponents"
```

---

### Task 9: 拆分 `MailCenter.tsx`（742 行 → 面板子模块）

**覆盖审计项：** P3-9（拆分第二大组件 `MailCenter.tsx`，该文件末尾 545-742 行已是 3 个独立子面板，加 71-160 行的共享小原语）。

**Files:**
- Create: `astro/src/components/admin/mail-center/mailStyles.ts`（纯 TS 常量与类型：`Tone`, `LABEL`, `TH`, `TD`, `NOTE`, `cx`）
- Create: `astro/src/components/admin/mail-center/MailSection.tsx`（`export default function MailSection`）
- Create: `astro/src/components/admin/mail-center/MailChip.tsx`（`export default function MailChip`）
- Create: `astro/src/components/admin/mail-center/MailMetric.tsx`（`export default function MailMetric`）
- Create: `astro/src/components/admin/mail-center/MailSmtpSettingsPanel.tsx`（`export default function MailSmtpSettingsPanel`，原 545-621 行）
- Create: `astro/src/components/admin/mail-center/MailTemplatePanel.tsx`（`export default function MailTemplatePanel`，原 622-702 行）
- Create: `astro/src/components/admin/mail-center/MailRatePolicyEditor.tsx`（`export default function MailRatePolicyEditor`，原 703-742 行）
- Modify: `astro/src/components/admin/MailCenter.tsx`（引入上述子组件，降至 `<= 390` 行，保持 `export default function MailCenter`）

- [ ] **Step 1: 检查现有 MailCenter 相关测试作为基线**

Run: `cd astro && npx vitest run $(find src -iname '*mail*' -name '*.test.*')`
Expected: PASS（记录基线测试数量）。

- [ ] **Step 2: 按边界抽离文件**

逐一将 `MailCenter.tsx` 内的样式常量与 6 个内部组件拆入 `astro/src/components/admin/mail-center/`，确保：
- 每个 `.tsx` 文件严格仅使用 `export default`（遵守 `AGENTS.md`）；
- 所有文案、表单字段、API 调用与 `--sf-*` 类名 100% 保持不变；
- `Datum`、`EmptyNote` 可保留在 `MailCenter.tsx` 内（仅该文件使用，避免过度碎片化）。

- [ ] **Step 3: 运行 MailCenter 与全局后台测试验证**

Run: `cd astro && npx vitest run $(find src -iname '*mail*' -name '*.test.*') src/components/admin/__tests__/sciFiAdminAuth.test.tsx`
Expected: PASS；`wc -l astro/src/components/admin/MailCenter.tsx` 降至 `<= 400` 行。

- [ ] **Step 4: Commit**

```bash
git add astro/src/components/admin/MailCenter.tsx astro/src/components/admin/mail-center
git commit -m "refactor(admin): extract SMTP, template, rate-policy, and primitive subcomponents from MailCenter"
```

---

### Task 10: 拆分 `CommentItem.tsx`（644 行 → 工具函数 + 弹窗子组件）

**覆盖审计项：** P3-9（拆分第三大组件 `CommentItem.tsx`，将时间格式化/头像辅助与举报/编辑/删除弹窗从主渲染树抽离）。

**Files:**
- Create: `astro/src/components/comments/commentFormat.ts`（纯 TS：`formatCommentTime`, `getCommentAvatarLetter`）
- Create: `astro/src/components/comments/CommentActionDialogs.tsx`（`export default function CommentActionDialogs`：举报弹窗、验证码编辑弹窗、验证码删除弹窗）
- Modify: `astro/src/components/comments/CommentItem.tsx`（降至 `<= 380` 行，保持 `export default function CommentItem`）
- Modify: `astro/src/__tests__/sci-fi-comments.test.ts`（将 `CommentActionDialogs.tsx` 纳入静态调色板检查，并让举报成功绿色语义断言覆盖 `CommentItem.tsx + CommentActionDialogs.tsx`）
- Test: `astro/src/components/comments/__tests__/commentFormat.test.ts`

- [ ] **Step 1: 编写 `commentFormat` 单元测试（TDD）**

创建 `astro/src/components/comments/__tests__/commentFormat.test.ts`：

```ts
import { describe, expect, it } from 'vitest';
import { formatCommentTime, getCommentAvatarLetter } from '../commentFormat';

describe('commentFormat', () => {
  it('getCommentAvatarLetter 返回大写首字符，空串安全兜底', () => {
    expect(getCommentAvatarLetter('alice')).toBe('A');
    expect(getCommentAvatarLetter('胡巴')).toBe('胡');
    expect(getCommentAvatarLetter('')).toBe('?');
  });

  it('formatCommentTime 格式化相对时间与历史日期', () => {
    const now = new Date('2026-11-27T12:00:00Z');
    expect(formatCommentTime('2026-11-27T11:59:40Z', now)).toBe('刚刚');
    expect(formatCommentTime('2026-11-27T11:50:00Z', now)).toBe('10 分钟前');
    expect(formatCommentTime('2026-11-27T09:00:00Z', now)).toBe('3 小时前');
  });
});
```

- [ ] **Step 2: 运行测试确认失败**

Run: `cd astro && npx vitest run src/components/comments/__tests__/commentFormat.test.ts`
Expected: FAIL（模块不存在）。

- [ ] **Step 3: 抽离 `commentFormat.ts` 与 `CommentActionDialogs.tsx`**

1. 实现 `commentFormat.ts`（支持可选 `now = new Date()` 参数以便纯函数单测，文案与原 `formatTime` 完全一致：`'刚刚'`、`` `${minutes} 分钟前` ``、`` `${hours} 小时前` ``、`` `${days} 天前` ``）。
2. 在 `CommentItem.tsx` 中引入 `formatCommentTime as formatTime`（保留 `formatTime(comment.created)` 调用，满足 `sci-fi-comments.test.ts:133` 契约）与 `getCommentAvatarLetter`；所有 `commentService.*` 业务调用继续留在 `CommentItem.tsx` 的 handler 中（满足 `sci-fi-comments.test.ts:104-123` 契约）。
3. 将 `CommentItem.tsx` 中的举报/编辑/删除弹窗 JSX 抽离到 `CommentActionDialogs.tsx`（严格 `export default`），通过明确 props 接收状态与回调。
4. 同步更新 `astro/src/__tests__/sci-fi-comments.test.ts`：把 `CommentActionDialogs.tsx` 加入 `COMMENT_FILES` 以接受调色板/暗色变体/禁用类巡检，并将第 290 行举报成功提示断言改为检查 `comments['CommentItem.tsx'] + comments['CommentActionDialogs.tsx']`。

- [ ] **Step 4: 运行评论模块与科幻契约测试**

Run: `cd astro && npx vitest run src/components/comments/__tests__/commentFormat.test.ts src/__tests__/sci-fi-comments.test.ts`
Expected: PASS；`wc -l astro/src/components/comments/CommentItem.tsx` 降至 `<= 380` 行。

- [ ] **Step 5: Commit**

```bash
git add astro/src/components/comments/CommentItem.tsx astro/src/components/comments/commentFormat.ts astro/src/components/comments/CommentActionDialogs.tsx astro/src/components/comments/__tests__/commentFormat.test.ts astro/src/__tests__/sci-fi-comments.test.ts
git commit -m "refactor(comments): extract CommentActionDialogs and commentFormat helpers from CommentItem"
```

---

### Task 11: 首页 `RequestPath` 链路卡片对齐与 `HomeHero` 注释排版优化（截图 1）

**截图问题根因定位：**
1. `RequestPath.tsx:325` 分叉卡片使用 `justify-center`，导致仅 1 行说明的 `05 PocketBase` 标题相对有 2 行说明的 `04 Astro SSR` 明显下沉，两列顶边基线错位。
2. `RequestPath.tsx:166` 给 Caddy `ready` 态附加了 `value: UNKNOWN`，渲染出末尾孤立破折号 `无逐跳探测 —`。
3. `RequestPath.tsx`（11 处 `text-[0.625rem]`）与 `HomeHero.astro:100,204`（`0.625rem`）均为 10px 极小字号，且 `HomeHero.astro:59-61` 的 `<figcaption>` 采用居中 3 行散文，把 `「未采集」` 拆成 `「未采\n集」`、把 `admin-auth` 拆成 `admin-\nauth`，并叠加在轨道圆弧背景上显得杂乱。
4. `VerticalLink` 箭头与竖线用 `--sf-line-strong` 对比度偏淡，且 `.orbital-hero__telemetry` `max-width: 23rem` 在字号提升到 12px 后略显局促。

**Files:**
- Modify: `astro/src/components/layout/RequestPath.tsx:68-75,162-167,232-248,325-451`
- Modify: `astro/src/components/home/HomeHero.astro:58-63,97-105,193-210`
- Test: `astro/src/components/layout/RequestPath.test.tsx`, `astro/src/__tests__/sci-fi-layout.test.ts`

**Interfaces:**
- Preserves all existing contracts in `RequestPath.test.tsx` & `sci-fi-layout.test.ts`:
  - 5 个 `<listitem>`（`ESA 边缘` / `雷池 SafeLine` / `Caddy` / `Astro SSR` / `PocketBase`）、序号 `01`–`05`、`aria-label="真实请求链路"`、`未采集`、`无逐跳探测`、`采集中`、`运行正常`/`部分异常`/`检测中`、独立 `gateway` sidecar、无硬编码毫秒数。
  - `HomeHero.astro` 保留 `<RequestPath client:visible />`、`真实请求链路`、`未采集`、`不显示估算值`。

- [ ] **Step 1: 在 `RequestPath.test.tsx` 中追加对齐与无冗余破折号失败测试**

在 `astro/src/components/layout/RequestPath.test.tsx` 末尾新增用例：

```tsx
  it('分叉节点 04/05 顶部对齐（justify-start），且 Caddy 就绪态不出现冗余「无逐跳探测 —」', () => {
    const container = renderWith(
      readySnapshot({
        status: {
          overall: 'operational',
          services: [
            { key: 'site', ok: true, avgLatency24h: 33, uptime24h: 100 },
            { key: 'api', ok: true, avgLatency24h: 1, uptime24h: null },
          ],
        },
      }),
    );

    const astroCard = hop(container, 'Astro SSR').querySelector('div');
    const pbCard = hop(container, 'PocketBase').querySelector('div');
    expect(astroCard?.className).toContain('justify-start');
    expect(pbCard?.className).toContain('justify-start');
    expect(astroCard?.className).not.toContain('justify-center');
    expect(pbCard?.className).not.toContain('justify-center');

    const caddyText = hop(container, 'Caddy').textContent ?? '';
    expect(caddyText).toContain('无逐跳探测');
    expect(caddyText).not.toContain('—');
  });
```

- [ ] **Step 2: 运行测试确认失败**

Run: `cd astro && npx vitest run src/components/layout/RequestPath.test.tsx`
Expected: FAIL（当前使用 `justify-center` 且 Caddy 包含 `—`）。

- [ ] **Step 3: 优化 `RequestPath.tsx` 布局、字号与连线**

1. `VerticalLink`（第 68-75 行）：高度 `h-[12px]`，竖线与箭头颜色改为 `bg-[var(--sf-line-control)]` / `border-[var(--sf-line-control)]`，让节点流向清晰可见。
2. `Caddy` 节点 `notes`（第 163-166 行）：
```ts
      notes:
        statusPhase === 'failed'
          ? [{ label: '状态接口失败', value: UNKNOWN }]
          : statusLoading
            ? [{ label: '无逐跳探测', value: null }]
            : [{ label: '无逐跳探测' }],
```
3. 分叉卡片容器（第 325 行）：将 `justify-center` 改为 `justify-start`，同时为 `04`/`05` 卡片内部顶部标题行保持固定 `min-h-[1.25rem]`，确保两列标题和右侧指标完全水平对齐。
4. 将 `RequestPath.tsx` 内所有 `text-[0.625rem]`（10px）统一升级为 `text-caption`（12px，来自 Task 1 `@theme` 令牌），并收紧过宽的 `tracking-[0.2em]` 到 `tracking-[0.12em]` 避免 12px 下换行挤压。

- [ ] **Step 4: 优化 `HomeHero.astro` 的遥测容器宽度与 `figcaption` 排版**

1. 将 `.orbital-hero__telemetry` 的 `max-width` 从 `23rem` 调整为 `25rem`。
2. 将 `.orbital-hero__meta-note` 与 `.orbital-hero__caption` 字号从 `0.625rem` 提升至 `0.75rem`（12px）。
3. 改造 `<figcaption class="orbital-hero__caption">` 结构与样式：
```astro
        <figcaption class="orbital-hero__caption">
          真实请求链路：公网 / ESA → 雷池 → Caddy 分叉至页面与接口。<span class="whitespace-nowrap">「未采集」</span>表示该跳无独立探测、不显示估算值；<span class="whitespace-nowrap">admin-auth</span> 为独立内网网关采集。
        </figcaption>
```
对应样式改为左对齐、与卡片左右对齐并加 `text-wrap: pretty`：
```css
  .orbital-hero__caption {
    margin-top: 0.75rem;
    padding: 0.5rem 0.75rem;
    border-left: 2px solid var(--sf-line);
    background-color: var(--sf-canvas);
    font-family: var(--font-mono);
    font-size: 0.75rem;
    line-height: 1.65;
    text-align: left;
    text-wrap: pretty;
    color: var(--sf-ink-3);
  }
```
（既不让 `「未采集」`/`admin-auth` 被折断，又在视觉上与背景轨道圆弧形成清晰分层。）

- [ ] **Step 5: 运行测试验证**

Run: `cd astro && npx vitest run src/components/layout/RequestPath.test.tsx src/components/sidebar/StatusMini.test.tsx src/__tests__/sci-fi-layout.test.ts`
Expected: PASS。

- [ ] **Step 6: Commit**

```bash
git add astro/src/components/layout/RequestPath.tsx astro/src/components/home/HomeHero.astro astro/src/components/layout/RequestPath.test.tsx
git commit -m "style(hero): align RequestPath branch baselines, bump 10px labels to 12px, and refine figcaption wrapping"
```

---

### Task 12: 「全球足迹」地图标准合规注明、工具栏、画幅比例、单源图例与 Tooltip 优化（截图 2 & 3 + 自然资源部标准地图要求）

**地图合规核查现状（`astro/public/world-zh.json` & `astro/src/lib/echarts-map.ts`）：**
- 实测 `world-zh.json` 中「中国」为 23 个多边形的 `MultiPolygon`：已合并台湾/香港/澳门，包含大陆、海南、台湾、钓鱼岛及其附属岛屿、南海诸岛及南海断续线（含台湾以东段与曾母暗沙 `3.4°N`）；`echarts-map.ts` 已过滤 `北塞浦路斯`、`索马里兰`、`锡亚琴冰川`、`南极洲`、`法属南部和南极领地`，数据中无独立 `科索沃`。
- **现存合规与视觉缺口**：
  1. 当前底图为 `world-geo-json-zh`（基于 Natural Earth 1:50m 按中国标准修正），**尚未**直接使用自然资源部标准地图服务网站（`bzdt.ch.mnr.gov.cn`）最新官方矢量底图；**合规红线：在未实际替换官方原图前，严禁虚标/冒用审图号**。
  2. `DualModeGeoMap.tsx` / `GeoObservatory.tsx` / `Globe3D.tsx` 底部**未向访客注明底图标准依据与声明**；
  3. 2D 地图中南海诸岛、钓鱼岛与南海十段线因 `borderWidth: 0.5` 在小画幅下辨识度不足；且需建立自动化单测防止后续替换 GeoJSON 时破坏中国领土完整性（台湾、钓鱼岛、南海诸岛/十段线、过滤未获承认实体）。

**分支说明（重要）：** 截图 2 与截图 3 展示的是 `analytics-observatory` 分支（worktree 位于 `.agents/worktrees/analytics-observatory`）中的 `GeoObservatory.tsx` + `DualModeGeoMap.tsx`；同时 `main` 分支的 `DualModeGeoMap.tsx` 也存在相同的双标签叠加、重阴影 Tooltip 与画幅留白问题。执行顺序建议：
- 若准备先将 `analytics-observatory` 合并进 `main`，则合并后直接执行本任务；
- 若暂时并行开发，则在 `.agents/worktrees/analytics-observatory` 中完成完整改造，并将 ECharts `tooltip` / `emphasis.label` / 画幅高度 / 地图标准注明同步到 `main` 的 `DualModeGeoMap.tsx`。

**截图问题根因定位：**
1. **双份反向图例冲突**：工具栏顶部渲染横向 `<ul aria-label="热度图例">`（低 → 中 → 高），ECharts `visualMap` 又在画布左下角渲染纵向图例（高 → 中 → 低）。
2. **工具栏控件过大、双层边框错位、图例被右边界截断**：`tabClass`（`min-h-11` + 外层 `border p-0.5` ≈ 48px）与 `controlClass`（`min-h-11` = 44px 大方块）高度不一且视觉笨重；右侧图例 `sm:ml-auto` 在窄容器内被右边界硬裁切（截图 3 `■ 低 ■` 截断一半）。
3. **2D 世界地图上下大面积白边**：地图容器高度 `h-[clamp(280px,60vw,520px)]` 在桌面端高达 520px，而无南极世界地图比例约 `2.1:1`，导致顶部和底部出现约 1/3 的空白留白。
4. **悬停国家名双标签重叠 + Tooltip 样式割裂**：`geo.emphasis.label.show: true` 在加拿大边界线上叠加粗体黑字「加拿大」，同时旁边弹出 ECharts 默认带大投影圆角的白色 Tooltip「加拿大 暂无数据」，视觉重复且破坏全站 `--sf-*` 细线扁平风格。
5. **右侧详情框文本溢截与纵高失衡**：`GeoObservatory.tsx:183` 栅格在中等宽屏或窄容器下右侧详情框 `在地图或排行中选择国...` 出现裁切，且右侧排行最大高度需与优化后的地图高度保持齐平。

**Files:**
- Create: `astro/src/lib/__tests__/world-map-compliance.test.ts`（校验 `astro/public/world-zh.json` 与 `echarts-map.ts` 符合中国自然资源部标准地图底线约束）
- Modify (`analytics-observatory` worktree 或合并后的 `main`):
  - `astro/src/lib/echarts-map.ts`（导出标准底图来源元数据常量 `WORLD_MAP_STANDARD_NOTICE`，支持后续接入自然资源部官方审图号配置）
  - `astro/src/components/stats/DualModeGeoMap.tsx:233-312,554-690`
  - `astro/src/components/stats/GeoObservatory.tsx:116-118,182-295`
  - `astro/src/components/stats/DualModeGeoMap.test.tsx`
- Modify (`main` 若未合并 `analytics-observatory`):
  - `astro/src/components/stats/DualModeGeoMap.tsx:167-220,338-396`

**Interfaces:**
- Produces in `astro/src/lib/echarts-map.ts`:
  - `export const WORLD_MAP_STANDARD_META = { approvalNo: '' as string, basis: '底图按中国自然资源部标准地图规范修正（含台湾、钓鱼岛及南海诸岛），仅作访客分布示意，不作为行政划界依据' } as const;`
  - 规则：当人工从自然资源部标准地图服务网站（`https://bzdt.ch.mnr.gov.cn`）下载并无修改替换 `astro/public/world-zh.json` 后，仅需将 `approvalNo` 填入该底图对应的**真实官方审图号（如 `GS(2023)2767号`）**，UI 会自动渲染「审图号：GS(xxxx)xxxx号 · 自然资源部标准地图服务」；未替换前 `approvalNo` 保持空串，杜绝冒用审图号。
- Preserves all existing test contracts in `DualModeGeoMap.test.tsx` & `GeoObservatory.test.tsx`:
  - `visualMap.type === 'piecewise'`, `calculable === false`, `pieces` = `[[1,'低'],[2,'中'],[3,'高']]`, `min`/`max` undefined；
  - `geo.zoom === 1.2`（`DEFAULT_GEO_ZOOM`）on initial / reset，`undefined` on runtime merge；
  - Tooltip formatter 不输出任何数字字符（含内联 CSS 数字）；
  - 按钮可访问名称保留 `放大`、`缩小`、`复位`，标签页保留 `3D` / `2D`，`<ul aria-label="热度图例">` 保留低/中/高三档。

- [ ] **Step 1: 编写世界地图自然资源部标准合规测试与画布视觉契约测试**

1. 创建 `astro/src/lib/__tests__/world-map-compliance.test.ts`：

```ts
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

  it('中国 MultiPolygon 包含台湾岛、钓鱼岛、台湾以东段及南海诸岛（至曾母暗沙 4°N 以南）', () => {
    const china = geo.features.find((f) => f.properties?.name === '中国');
    expect(china?.geometry.type).toBe('MultiPolygon');
    const boxes = china!.geometry.coordinates.map((poly: number[][][]) => {
      const ring = poly[0];
      let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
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
```

2. 在 `DualModeGeoMap.test.tsx` 中新增用例验证画布配置与标准注明展示：

```tsx
  it('画布不重复渲染内置 visualMap 图例、悬停不叠加 emphasis.label、Tooltip 扁平无阴影且限域 confine，并展示地图标准注明', async () => {
    const option = await waitForMap();
    expect(option.visualMap.show).toBe(false);
    expect(option.geo.emphasis.label.show).toBe(false);
    expect(option.geo.select.label.show).toBe(false);
    expect(option.geo.layoutCenter).toEqual(['50%', '52%']);
    expect(option.geo.layoutSize).toBe('104%');
    expect(option.tooltip.confine).toBe(true);
    expect(option.tooltip.extraCssText).toContain('box-shadow: none');
    expect(screen.getByText(/自然资源部标准地图/)).toBeTruthy();
  });
```

- [ ] **Step 2: 运行测试确认失败**

Run（在目标 worktree 下）: `cd astro && npx vitest run src/lib/__tests__/world-map-compliance.test.ts src/components/stats/DualModeGeoMap.test.tsx src/components/stats/__tests__/GeoObservatory.test.tsx`
Expected: FAIL（`WORLD_MAP_STANDARD_META` 未导出，`visualMap.show` 未设为 `false`、`emphasis.label.show` 仍为 `true`、缺少 `confine` / `extraCssText` / `layoutCenter` 与页面注明）。

- [ ] **Step 3: 更新 `echarts-map.ts` 与 `DualModeGeoMap.tsx`（含标准注明、ECharts 配置与工具栏样式）**

0. 在 `astro/src/lib/echarts-map.ts` 导出 `WORLD_MAP_STANDARD_META`，并确保 `EXCLUDED_REGIONS` 完整覆盖未获中国承认实体（`北塞浦路斯`、`索马里兰`、`锡亚琴冰川`、`科索沃`）；同时在 `DualModeGeoMap.tsx` 地图画布容器正下方渲染清晰、可读的 12px 注明条（2D 与 3D 模式统一展示）：
```tsx
      <p className="mt-2 flex flex-wrap items-center justify-between gap-x-3 gap-y-1 text-xs leading-relaxed text-[var(--sf-ink-3)]">
        <span>{WORLD_MAP_STANDARD_META.basis}</span>
        {WORLD_MAP_STANDARD_META.approvalNo ? (
          <span className="shrink-0 font-mono">审图号：{WORLD_MAP_STANDARD_META.approvalNo}</span>
        ) : null}
      </p>
```
> **运维/数据源升级说明**：如需最高级别审图号背书，请从自然资源部标准地图服务网站（`https://bzdt.ch.mnr.gov.cn`）下载最新官方世界标准地图并转为等价 GeoJSON 替换 `astro/public/world-zh.json`（不得修改国界线），再把对应审图号写入 `WORLD_MAP_STANDARD_META.approvalNo`，运行 `world-map-compliance.test.ts` 验证通过即可。

1. **ECharts `tooltip`（第 233-252 行）**：增加 `confine: true`、`borderColor: tokens.lineStrong`、`extraCssText: 'box-shadow: none; border-radius: 3px;'`，保持 `formatter` 中零数字，统一为扁平细线风：
```ts
      tooltip: {
        trigger: 'item',
        confine: true,
        backgroundColor: tokens.surface,
        borderColor: tokens.lineStrong,
        borderWidth: 1,
        padding: [8, 12],
        extraCssText: 'box-shadow: none; border-radius: 3px;',
        textStyle: { color: tokens.ink, fontSize: 12, lineHeight: 18 },
        formatter: (params: any) => {
          // 保留既有脱敏文案逻辑（不输出任何数字）
        },
      },
```
2. **ECharts `visualMap`（第 254-267 行）**：增加 `show: false`，保留 `type: 'piecewise'`、`pieces`、`calculable: false`，消除左下角重复纵向图例。
3. **ECharts `geo`（第 268-311 行）**：
   - 增加 `layoutCenter: ['50%', '52%']` 与 `layoutSize: '104%'`（保留 `resync` 下的 `zoom: DEFAULT_GEO_ZOOM` = `1.2`），让地图在容器内居中饱满铺展；
   - 将 `geo.emphasis.label.show` 与 `geo.select.label.show` 均设为 `false`，消除悬停/选中时国家边框上叠字与 Tooltip / 右侧详情栏冲突。
4. **画幅容器高度与工具栏排版（第 554-633 行）**：
   - `mapHeight` 从 `h-[clamp(280px,60vw,520px)]` 收敛为 `h-[clamp(260px,42vw,400px)]`；
   - 统一 `3D | 2D` 与 `放大 | 缩小 | 复位` 为高度一致的紧凑分段按钮组（桌面端 `sm:h-8` = 32px，移动端 `h-9` = 36px，字号用 Tailwind 内置 `text-xs` = 12px，跨分支零依赖）：
```tsx
  const tabClass = (active: boolean) =>
    `inline-flex h-9 sm:h-8 min-w-[2.5rem] items-center justify-center rounded-[2px] px-3 font-mono text-xs uppercase tracking-[0.12em] transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--sf-accent)] ${
      active
        ? 'bg-[var(--sf-accent)] text-[var(--sf-on-accent)]'
        : 'text-[var(--sf-ink-2)] hover:text-[var(--sf-ink)]'
    }`;

  const zoomBtnClass =
    'inline-flex h-9 sm:h-8 items-center justify-center px-2.5 font-mono text-xs text-[var(--sf-ink-2)] transition-colors hover:bg-[var(--sf-canvas)] hover:text-[var(--sf-accent-ink)] focus-visible:z-10 focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-[var(--sf-accent)]';
```
   - 缩放组改用统一单层外框分段容器：
```tsx
        <div
          className="inline-flex divide-x divide-[var(--sf-line)] overflow-hidden rounded-[3px] border border-[var(--sf-line-control)] bg-[var(--sf-surface)]"
          role="group"
          aria-label="地图缩放"
        >
          <button type="button" onClick={() => zoomBy(ZOOM_STEP)} className={zoomBtnClass}>放大</button>
          <button type="button" onClick={() => zoomBy(1 / ZOOM_STEP)} className={zoomBtnClass}>缩小</button>
          <button type="button" onClick={resetView} className={zoomBtnClass}>复位</button>
        </div>
```
   - 工具栏顶层改为 `className="mb-3 flex flex-wrap items-center justify-between gap-2"`：左侧一个 `flex flex-wrap items-center gap-2` 包裹 `3D/2D` 与缩放组，右侧 `<ul aria-label="热度图例" className="m-0 flex shrink-0 list-none flex-wrap items-center gap-3 p-0">`，每个图例项用 `text-xs`（12px），避免窄屏截断。

- [ ] **Step 4: 同步收口 `GeoObservatory.tsx` 右侧布局、防溢出与字号**

1. `GeoObservatory.tsx:183` 栅格改为 `className="grid min-w-0 gap-5 xl:grid-cols-[minmax(0,2fr)_minmax(240px,1fr)] lg:grid-cols-[minmax(0,1.75fr)_minmax(220px,1fr)]"`，确保 1024px–1280px 宽度下右侧栏既有空间又不发生横向溢截。
2. 右侧排行滚动区（第 214 行）最大高度同步地图新高度：`max-h-[clamp(260px,42vw,400px)]`。
3. 选中详情框（第 258-292 行）补充 `min-w-0 break-words`，并将详情框内按钮与错误重试按钮统一为紧凑 `min-h-9 px-3 py-1.5 text-xs`。
4. 将 `GeoObservatory.tsx` 中 `text-[9px]` / `text-[10px]` / `text-[11px]` 全部升级为 `text-xs`（12px）。

- [ ] **Step 5: 运行测试验证**

Run: `cd astro && npx vitest run src/components/stats/DualModeGeoMap.test.tsx src/components/stats/__tests__/GeoObservatory.test.tsx src/components/stats/__tests__/StatsDashboard.test.tsx`
Expected: PASS。

- [ ] **Step 6: Commit**

```bash
git add astro/src/components/stats/DualModeGeoMap.tsx astro/src/components/stats/GeoObservatory.tsx astro/src/components/stats/DualModeGeoMap.test.tsx
git commit -m "style(stats): unify GeoObservatory toolbar, remove duplicate legend and hover label overlap, fit 2D map aspect"
```

---

### Task 13: 全量验收（构建 + 单测 + 类型/Lint + 浏览器视觉与移动端巡检）

**Files:** 无源码修改（仅验证；如巡检发现移动端汉堡按钮遮挡、字号微调后的换行溢出或对比度回退，就地修复并补测试）。

- [ ] **Step 1: 全量单元测试、认证测试、类型检查与 Lint**

Run:
```bash
cd astro && npx vitest run && npm run test:admin-auth && npm run check && npm run lint
```
Expected: 全部退出码 0，0 错误。

- [ ] **Step 2: 生产模式构建与产物验证**

Run:
```bash
cd astro && ALLOW_LOCALHOST_SITE=1 npm run build
```
Expected: Astro SSR 构建 + `inject-sw-version.mjs` 成功完成，无报错；顺带检查 `dist/client/_astro/` 体积变化确认无意外包膨胀。

- [ ] **Step 3: 启动本地服务并执行移动端与视觉巡检 + E2E 交互回归**

Run（或通过浏览器子代理配合本地 preview）：
```bash
cd astro && npm run check:mobile -- --base-url http://127.0.0.1:4321
cd astro && npm run check:visual -- --base-url http://127.0.0.1:4321
cd astro && npm run test:e2e:site
```
重点人工/自动化核查：
1. 移动端（390px）左上角汉堡按钮是否与页面标题/首屏内容重叠；
2. 桌面端 Header「主题」「更多」菜单锚点是否贴合各自 Dock 图标且不超出视口边界；
3. 前台关键页面（首页、文章详情、状态页、统计页、项目页、评论区）升级到 `>= 12px` 后无文字截断或横向滚动条；
4. 亮色与暗色主题下 `.prose` 行高与标题换行效果正常。

- [ ] **Step 4: 最终 `git status` 与导出规范扫描**

Run:
```bash
git status -sb && grep -rnE "^export (function|const|class) [A-Z]" astro/src/components --include='*.tsx'
```
Expected: 无未提交临时文件，且所有 `.tsx` 组件零命名导出（仅 `export default`）。
