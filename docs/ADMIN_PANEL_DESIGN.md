# 超级管理员后台设计方案

> 基于项目深度读取后的真实架构设计。所有模块复用现有 AdminLayout + AdminGuard + PocketBase 认证体系。

## 一、后台→前端数据流图

```
┌─────────────────────────────────────────────────────────────┐
│                      超管后台 (/admin/*)                      │
│   AdminLayout.astro (SSR token 校验) → AdminGuard (client)   │
│   → 角色校验（author 起）；下钻/导出另加 step-up（TOTP）       │
├─────────────────────────────────────────────────────────────┤
│                                                              │
│  ┌──────────────┐  ┌──────────────┐  ┌───────────────────┐  │
│  │ FeatureFlags │  │ VersionHistory│  │ InsightsDashboard │  │
│  │    Panel     │  │              │  │                   │  │
│  │ (新增)       │  │ (新增)       │  │ (新增)            │  │
│  └──────┬───────┘  └──────┬───────┘  └────────┬──────────┘  │
│         │                  │                    │             │
│         ▼                  ▼                    ▼             │
│  settings 表          post_versions 表    /api/analytics/*    │
│  key=feature_flags    (已有迁移)          page_views(原始 90d)│
│         │                  │              + 日结汇总表        │
│         │                  │                    │             │
└─────────┼──────────────────┼────────────────────┼────────────┘
          │                  │                    │
          ▼                  │                    │ ❌ 不暴露到前端
   useSiteSettings           │                    │   (仅后台展示)
   hook 读取                  │
          │                  ▼
          ▼            恢复版本 → posts.content 更新
   前端组件根据                │
   flag 决定渲染               ▼
                              重新构建 (SSG) → 前端更新
```

### 安全暴露字段标注

| 数据 | 后台写入 | 前端读取 | 暴露字段 | 安全评估 |
|------|---------|---------|---------|---------|
| feature_flags | settings 表 | useSiteSettings | enabled, endpoint, frequency | ✅ 仅配置项，无密钥 |
| post_versions | post_versions 表 | ❌ 不暴露 | — | ✅ 仅后台可见 |
| page_views（原始） | `track-view` hook | ❌ 不暴露 | — | ✅ 仅后台/服务端可见；公开接口只出聚合 |
| 日结汇总（analytics_*） | 日结 cron | ❌ 不暴露原生行 | — | ✅ 五个规则全关闭，只经 `/api/analytics/*` 输出裁剪 DTO |
| scheduled_publish | posts.status | 构建期读取 | status, published_at | ✅ 公开字段 |

## 二、新增后台模块清单

### 模块 1：智能功能开关（`/admin/features/`）

| 项 | 内容 |
|---|---|
| 路由 | `/admin/features/` |
| 组件 | `src/components/admin/FeatureFlagsPanel.tsx` |
| 配置 | `src/config/feature-flags.ts` |
| 存储 | PocketBase `settings` 表，key=`feature_flags` |
| 权限 | `admin+`（AdminGuard requiredRole） |
| 管控功能 | RAG Chatbot / 隐私埋点 / Newsletter / A/B 测试 |
| 前端联动 | `useSiteSettings` hook 读取 → 组件条件渲染 |
| 依赖文件 | `lib/pocketbase.ts`, `hooks/useSiteSettings.ts`, `ui/Toast.tsx` |

### 模块 2：版本历史对比（`/admin/versions/`）

| 项 | 内容 |
|---|---|
| 路由 | `/admin/versions/` |
| 组件 | `src/components/admin/VersionHistory.tsx` |
| 存储 | PocketBase `post_versions` 表（迁移 20260629005000） |
| 权限 | `admin+` |
| 功能 | 选择文章 → 查看版本列表 → 双版本对比（L/R）→ 恢复旧版本 |
| 前端联动 | 恢复操作更新 `posts.content` → 需重新构建生效 |
| 依赖文件 | `lib/pocketbase.ts`, `ui/Toast.tsx` |

### 模块 3：数据洞察工作台（`/admin/insights/`）

| 项 | 内容 |
|---|---|
| 路由 | `/admin/insights/`（唯一入口）；`/admin/stats/` 只做服务端 308 跳转 |
| 组件 | `src/components/admin/InsightsDashboard.tsx` + `components/admin/analytics/*` |
| 数据 | `/api/analytics/overview`（所有角色）；`/api/analytics/drilldown`、`/api/analytics/export`（仅 admin/super_admin + step-up） |
| 权限 | 页面 `requiredRole="author"`；author 只走 public scope；admin/super_admin 才具备下钻/导出 |
| 时间范围 | `7d` / `30d` / `90d` / `1y` / `all`；URL 是唯一事实来源（range/compare/dimension/filters/page） |
| 功能 | 概览指标卡、趋势（含等价数据表）、内容/来源/国家排行、维度下钻、CSV 导出 |
| 能力边界 | 1y/all 只给汇总趋势与单维度排行，对象下钻/导出为 `POLICY_LIMITED`；90d 与 1y/all 不提供环比 |
| 前端联动 | ❌ **不暴露到公开站点**（展示层判定：📊 开发者洞察层） |

#### 3.1 `/admin/stats` → `/admin/insights` 的 308 跳转

- `astro/src/pages/admin/stats/index.astro` 只做服务端 `308` 重定向到 `canonicalInsightsUrl(...)`，**query 原样保留**
  （range / postId / path / referrerOrigin / country / region / device / dimension / page / limit / compare），
  旧书签和分享链接不会丢筛选。
- 目标页的 `AdminGuard` 仍逐次鉴权：分享链接不会绕过管理员认证。
- 不再保留两套独立取数看板；侧栏只保留 `/admin/insights` 一个数据入口。

#### 3.2 首屏不自动 step-up

- 打开 `/admin/insights` 只请求 `GET /api/analytics/overview`（匿名/author/admin 均可读），**绝不自动请求需要 step-up 的
  drilldown**，避免一进页面就弹二次验证。
- 只有用户显式点击「进入分析 / 维度项」后，下钻才被激活；未完成 step-up 时服务端返回
  `403 ADMIN_STEP_UP_REQUIRED`，前端展示对应提示，而不是把空表当成「没有数据」。
- 导出同样由用户显式点击 `<ExportPanel>` 触发，使用当前 URL 的维度与筛选，不复用 overview/drilldown 的分页数据。

#### 3.3 显式下钻与 URL 状态

- 激活下钻后把 `dimension` 与筛选写回 URL；刷新、后退、复制链接都能恢复同一视图。
- 「退出维度分析 / 清除全部筛选」回到 idle 并停止请求。
- author 使用 `scope: 'public'`：请求里不会出现 `country`/`region`/`device`/`dimension`/`page`，也不会打 drilldown；
  admin/super_admin 使用 `scope: 'admin'`，交叉筛选、对象下钻与导出均可用（服务端仍强制 step-up）。
- 设备分布只在 author 及以上返回；公开站点永远看不到国家级精确数（只有等级）。

### 模块 4：定时发布（PocketBase cron）

| 项 | 内容 |
|---|---|
| Hook | `pb_hooks/scheduled_publish.pb.js` |
| 触发 | 每分钟 cron 检查 |
| 逻辑 | 找 `status != "published" && published_at <= now` 的文章 → 切换为 published → 写审计日志 |
| 前端联动 | 文章状态变更后，下次构建自动包含 |
| 依赖文件 | `pb_migrations/001_init_blog_collections.pb.js`（posts 表 published_at 字段） |

## 三、现有后台模块

> 2026-11 Task 9 起 `/admin/stats` 已并入 `/admin/insights`（旧入口仅保留 308 跳转），
> 因此下面的数据入口由 `/admin/insights` 取代 `/admin/stats`，总数不变。

| 路由 | 组件 | 状态 |
|---|---|---|
| `/admin/` | AdminDashboard | ✅ 已有 |
| `/admin/posts/` | PostManager（含 SEO 字段） | ✅ 已有 |
| `/admin/comments/` | CommentModerator | ✅ 已有 |
| `/admin/tags/` | TagManager | ✅ 已有 |
| `/admin/users/` | UserManager | ✅ 已有 |
| `/admin/settings/` | SettingsForm | ✅ 已有 |
| `/admin/security/` | SecurityAudit | ✅ 已有 |
| `/admin/audit/` | AuditLogViewer | ✅ 已有 |
| `/admin/media/` | MediaLibrary | ✅ 已有 |
| `/admin/friend-links/` | FriendLinksManager | ✅ 已有 |
| `/admin/announcements/` | AnnouncementsManager | ✅ 已有 |
| `/admin/insights/` | InsightsDashboard（原 `/admin/stats` 合并至此） | ✅ 已有 |

## 四、资产保护合规声明

- ✅ **除 Task 9 的入口合并外零现有模块修改**：`/admin/stats` → `/admin/insights` 是唯一被合并的入口
- ✅ **零 DOM/CSS/动画改动**：新模块用 `client:only="react"` 独立渲染
- ✅ **复用现有认证**：AdminLayout + AdminGuard（角色）+ step-up（TOTP）三层守卫；step-up 只用于下钻/导出
- ✅ **复用现有数据结构**：settings 表、post_versions 表、page_views 表均为已有迁移；日结汇总由新增迁移建立
- ✅ **审计日志**：定时发布 hook 自动写 audit_logs；功能开关保存经 PocketBase 规则触发审计

## 五、AdminSidebar 集成说明

`AdminSidebar.tsx` 已包含 `/admin/features`、`/admin/versions`、`/admin/insights` 三个入口；
Task 9 之后 `/admin/stats` 已从侧栏移除，数据洞察只有一个入口（`/admin/insights`，`requiredRole: 'author'`）。

```ts
{ href: '/admin/insights', label: '数据洞察', section: '主控台', requiredRole: 'author', hint: '洞察' }
```

角色可见性由 `requiredRole` 决定：`author` 及以上可见数据洞察，但只有 `admin/super_admin` 才有下钻与导出能力。

## 六、相关文件清单

| 文件 | 类型 | 用途 |
|---|---|---|
| `astro/src/config/feature-flags.ts` | 配置 | 功能开关类型定义与默认值 |
| `astro/src/components/admin/FeatureFlagsPanel.tsx` | 组件 | 智能功能开关面板 |
| `astro/src/components/admin/VersionHistory.tsx` | 组件 | 版本历史对比 |
| `astro/src/components/admin/InsightsDashboard.tsx` | 组件 | 数据洞察工作台（Task 9） |
| `astro/src/components/admin/analytics/*` | 组件 | 筛选、维度下钻、导出面板 |
| `astro/src/pages/admin/insights/index.astro` | 路由 | 数据洞察页 |
| `astro/src/pages/admin/stats/index.astro` | 路由 | 旧入口，仅 308 跳转到 `/admin/insights` |
| `pb_hooks/scheduled_publish.pb.js` | Hook | 定时发布 cron |
| `pb_migrations/20261126183000_create_analytics_rollups.pb.js` | 迁移 | 分析汇总集合 + `page_views` 归属/geo 字段 |
| `pb_migrations/20261127120000_backfill_page_views_post_id.pb.js` | 迁移 | 历史 `post_id` 回填（down 有意 no-op） |
