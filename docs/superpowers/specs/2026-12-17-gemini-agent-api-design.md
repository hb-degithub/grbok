# Gemini Agent 远程受限博客管理接口设计文档

- **日期**：2026-12-17
- **状态**：已确认设计方案（待最终文档审阅）
- **核心路径影响**：`pb_migrations/`、`pb_hooks/`、`pb_hooks/lib/`、`Caddyfile`、`Caddyfile.local`、`astro/src/pages/admin/`、`astro/src/components/admin/`

---

## 1. 背景与目标

需要为外部 Gemini Agent（通过 HTTPS REST API、脚本或 Tool Calling 接入）提供一套安全可控的远程管理接口，使其能够**以博主本人名义**完成日常博客内容运营，同时确保即使凭证泄露或 Agent 行为异常，也不会引发站点被接管、数据被永久破坏或高危后台功能被滥用。

### 功能范围
- **文章管理**：读取文章列表/正文（含草稿/归档），新建、编辑、发布、撤稿、归档、设置定时发布，管理文章关联标签。
- **评论管理**：读取评论列表（含评论者昵称、邮箱、等级及审核字段），审核评论状态（`approved` / `pending` / `spam`）与软隐藏/恢复，以博主名义回复或发表评论。
- **标签管理**：读取、新建、编辑标签（名称、slug、简介）。
- **后台管控**：在 `/admin/agent` 提供 TOTP 二次验证保护的 Token 签发、列表查看、单条吊销、全量应急吊销、全局总开关（一键熔断）以及面向 Gemini 的接入说明模板。

### 明确禁止的非目标（硬编码安全边界）
- **禁止任何永久删除操作**：全接口不提供任何 `DELETE` 路由，无法硬删除文章、评论、标签或历史版本。
- **禁止接触任何高危后台域**：无法读写 `users`、角色权限、密码、TOTP/Step-Up 会话、`settings`、`ai_settings`、邮件配置与外发队列、ESA 凭据、限流策略、友链、公告、相册、媒体库、审计日志或 Agent Token 本身。
- **禁止跨接口提权**：Agent Token 绝非 PocketBase JWT，无法调用 `/api/collections/*`、`/api/admins/*` 或 `/api/blog-admin/*`。
- **禁止触发对外 SMTP 发信**：Agent 发起的评论/回复不入队 `comment_mail_outbox`，防止令牌泄露后被滥用为邮件轰炸通道。

---

## 2. 总体架构（方案 A）

采用 **PocketBase 独立受限 Facade（`/api/agent/v1/*`）+ 独立加密作用域令牌 + 后台 TOTP 管控页** 的单仓无新增容器架构：

```text
Gemini Agent (HTTPS REST / Script / Tool Calling)
  |  Authorization: Bearer hba_v1.<selector>.<secret>
  v
Alibaba Cloud ESA -> SafeLine WAF -> Caddy (:80)
  |  - /api/agent/v1/posts* body <= 2MB; 其余 /api/agent/* <= 64KB
  |  - 拒绝压缩请求体 (Content-Encoding)
  |  - 强制 Cache-Control: no-store + X-Robots-Tag: noindex, nofollow, noarchive
  v
PocketBase 0.22.48 (:8090)
  |-- pb_hooks/agent_api.pb.js (薄壳路由 + /api/agent/* 防枚举守卫)
  |     |-- pb_hooks/lib/agent_auth.js      (令牌校验/总开关/IP白名单/Scope/限流/审计)
  |     |-- pb_hooks/lib/agent_posts.js     (文章读写 + 版本快照 + post_tags + ESA 刷缓存)
  |     |-- pb_hooks/lib/agent_comments.js  (评论读写 + 审核 + 博主名义回复)
  |     |-- pb_hooks/lib/agent_tags.js      (标签读写与聚合统计)
  |
  |-- pb_hooks/agent_tokens_admin.pb.js (/api/blog-admin/agent/*, 纳入 admin_prefix_guard)
        |-- pb_hooks/lib/agent_tokens_admin.js (TOTP Step-Up 签发/吊销/全局开关)

后台管理前端 (Astro SSR + React Island)
  |-- astro/src/pages/admin/agent/index.astro
  |-- astro/src/components/admin/AgentAccessManager.tsx (export default)
  |-- astro/src/components/admin/AdminSidebar.tsx (新增「Agent 接入」导航)
```

---

## 3. 安全模型与防恶意控制防线

### 3.1 凭证格式与存储
- **令牌格式**：`hba_v1.<selector>.<secret>`
  - `selector`：24 位 URL-safe 随机字符（`[A-Za-z0-9_-]{24}`），用于索引查询；
  - `secret`：43 位 URL-safe 随机字符（约 256-bit 熵），用于密码学鉴权。
- **摘要存储**：复用服务端环境变量 `ADMIN_AUTH_HASH_SECRET`（长度 < 32 时 Fail-Closed 拒绝全部请求），仅持久化：
  - `secret_hmac = $security.hs256('agent-token-secret:' + rawSecret, hashSecret)`
  - 校验时使用恒定时间比较 `$security.equal`。
- **单次可见**：明文 Token 仅在签发响应中返回一次，列表接口与数据库均不可找回。
- **集合封闭**：`agent_tokens` 的全部 PB 原生 Rule（`listRule`/`viewRule`/`createRule`/`updateRule`/`deleteRule`）均为 `null`，杜绝经原生 REST API 访问。

### 3.2 鉴权与防枚举执行顺序（严格 Fail-Closed）
对每个到达 `/api/agent/*` 的请求按以下固定顺序执行：
1. **前缀防枚举守卫**：提取 `Authorization: Bearer <token>`，格式不匹配或缺失直接返回 `401 AUTH_REQUIRED`（无论路径是否已注册，响应码与结构完全一致，防止端点枚举）。
2. **鉴权失败限流**：校验前检查 IP 级 `agent_auth_fail_ip` 桶是否已超限（超限返回 `429 AGENT_RATE_LIMITED`）；令牌不存在、摘要不匹配、已吊销或已过期时，扣减 `agent_auth_fail_ip` 并统一返回 `401 AUTH_REQUIRED`（不泄露“不存在 / 已过期 / 已吊销”的区分信息）。
3. **全局熔断开关**：校验 `settings.agent_api_enabled === true`。为 `false` 或读取失败时，Fail-Closed 返回 `503 AGENT_API_DISABLED`（不执行业务，不刷新 `last_used_at`）。
4. **归属人状态联动校验**：查询 `owner` 用户记录，必须存在、`role` ∈ `['admin', 'super_admin']` 且 `verified() === true`；若签发人被降权、删除或取消邮箱验证，名下 Token 立即失效（返回 `401 AUTH_REQUIRED`）。
5. **可选来源 IP / CIDR 白名单**：若 `allowed_ips` 非空，经 `pb_hooks/lib/client_ip.js` 解析真实客户端 IP，检查是否命中配置的单 IP 或 IPv4/IPv6 CIDR；未命中返回 `403 AGENT_IP_DENIED`。
6. **Scope 校验**：检查当前端点所需 Scope 是否在 `token.scopes` 内；缺失返回 `403 AGENT_SCOPE_DENIED`。
7. **Token 级读写限流**：按请求类型扣减 `agent_api_read`（GET）或 `agent_api_write`（POST/PATCH）持久化桶（subject = `token.id`），超限返回 `429 AGENT_RATE_LIMITED` 并附 `Retry-After`。
8. **最后使用留痕**：鉴权通过后节流更新 `last_used_at` 与脱敏 `last_used_ip`（写入失败不阻塞主请求）。

### 3.3 权限 Scope 定义（共 6 项）
| Scope | 覆盖能力 |
|---|---|
| `posts:read` | 分页列出与读取文章详情（含草稿、归档、定时发布信息与关联标签） |
| `posts:write` | 新建/编辑文章、切换发布/撤稿/归档/定时发布状态、更新文章关联标签 |
| `comments:read` | 分页查看评论（含评论者昵称、邮箱、等级、审核状态、AI 审核结论） |
| `comments:moderate` | 修改评论审核状态（`approved`/`pending`/`spam`）及软隐藏/恢复（`deleted`） |
| `comments:reply` | 以 Token 归属博主名义回复评论或在文章下发表顶层评论 |
| `tags:write` | 新建与编辑标签（名称、slug、简介） |

> 任意有效 Token 均允许调用 `GET /api/agent/v1/me` 与 `GET /api/agent/v1/tags`（只读基础元数据）。

### 3.4 生命周期与防失控硬上限
- **Token 有效期**：必填，服务端硬限制 `1 <= ttl_days <= 90`（后台提供 7 / 30 / 90 天快捷选项），禁止永不过期。
- **单账号数量上限**：每个归属人最多同时持有 10 个有效（未吊销且未过期）Token。
- **持久化限流策略**（同步注册到 `pb_hooks/lib/security_policy_store.js` 与迁移 `security_rate_policies`）：
  - `agent_auth_fail_ip`：默认 `10 次 / 900s`（范围 `5..30`，窗口固定 `900s`）
  - `agent_api_read`：默认 `60 次 / 60s`（范围 `10..180`，窗口 `60..300s`）
  - `agent_api_write`：默认 `20 次 / 60s`（范围 `5..60`，窗口 `60..300s`）
- **全量审计**：所有 Agent 写操作与后台 Token 管理操作均写入 `audit_logs`：
  - `actor` = 归属人 `users.id`
  - `action` = `agent_create_posts` / `agent_update_posts` / `agent_status_posts` / `agent_moderate_comments` / `agent_reply_comments` / `agent_create_tags` / `agent_update_tags` / `agent_settings_update` / `agent_token_create` / `agent_token_revoke` / `agent_token_revoke_all`
  - `summary` = `[agent:<label>] ...`（截断至 500 字符，绝不记录明文 Token）
  - `ip` = 沿用 `admin_step_up.js` 脱敏口径（IPv4 `a.b.*.*`，IPv6 `hmac:...`）

---

## 4. 接口契约设计

### 4.1 Agent 业务接口（`/api/agent/v1/*`）

#### 1) 身份自检
- **`GET /api/agent/v1/me`**（任意有效 Token）
  - 返回：`{ token: { id, label, scopes, expires_at }, author: { id, name }, capabilities: { can_delete: false, triggers_outbound_mail: false } }`

#### 2) 文章管理
- **`GET /api/agent/v1/posts`**（`posts:read`）
  - 查询参数：`status`（`draft|published|archived`）、`tag`（tag id 或 slug）、`q`（标题/摘要关键词）、`page`（默认 1）、`perPage`（1..50，默认 20）、`includeContent`（`1|true` 时返回完整 `content`，默认省略正文仅返回 `content_length`）。
  - 返回：`{ page, perPage, totalItems, totalPages, items: [...] }`，每项附 `tags: [{ id, name, slug }]`。
- **`GET /api/agent/v1/posts/:id`**（`posts:read`）
  - `:id` 支持记录 ID 或 `slug`；返回完整文章字段与 `tags`。
- **`POST /api/agent/v1/posts`**（`posts:write`，请求体上限 2MB）
  - 请求体：`title`（必填，1..160）、`content`（必填）、`slug`（可选，未传自动生成并规范化，重复返回 `409 SLUG_CONFLICT`）、`excerpt`（可选，≤500）、`status`（默认 `draft`，允许 `draft|published|archived`）、`scheduled_at`（可选 ISO 时间，仅 `status=draft` 有效）、`is_pinned`、`is_featured`、`seo_title`、`seo_description`、`seo_keywords`、`tag_ids`（可选 string[]）、`tag_slugs`（可选 string[]）。
  - 服务端护栏：
    - 强制 `author = owner.id`、`views = 0`、`likes = 0`，忽略客户端传入的 `author`/`views`/`likes`/`cover`；
    - `status === 'published'` 时若未提供 `published_at`，自动填充当前 ISO 时间；
    - `tag_ids`/`tag_slugs` 须已存在于 `tags` 集合，存在未知项时返回 `400 INVALID_TAG`；
    - 在同一数据库事务内写入 `posts` 与 `post_tags`；
    - 事务提交后，若为 `published`，非阻塞调用 `cache_auto_purge` 刷新 ESA 边缘缓存（`source: 'agent:post_create'`）。
- **`PATCH /api/agent/v1/posts/:id`**（`posts:write`，请求体上限 2MB）
  - 允许增量更新上述可写字段（不含 `author`/`views`/`likes`/`cover`）。
  - **自动版本快照**：当 `title`、`excerpt` 或 `content` 相对旧记录发生实际变化时，在同一事务内向 `post_versions` 写入旧版快照（`post_id`, `title`, `excerpt`, `content`, `editor = owner.id`），确保可在后台 `/admin/versions` 一键回滚。
  - 若提供 `tag_ids` 或 `tag_slugs`，在事务内全量替换该文章的 `post_tags` 关联。
  - 事务提交后，若变更前或变更后状态涉及 `published`，通过显式新旧状态快照调用 `cache_auto_purge.extractPurgeSlugs` + `purgePosts`（`source: 'agent:post_update'`）。
- **`POST /api/agent/v1/posts/:id/status`**（`posts:write`，请求体上限 32KB）
  - 请求体：`{ status: 'draft' | 'published' | 'archived', scheduled_at?: string | null }`。
  - 专用状态切换入口，不修改正文；首次发布自动补 `published_at`，离开 `draft` 自动清空 `scheduled_at`；涉及 `published` 边界时自动刷新 ESA 缓存。

#### 3) 评论管理
- **`GET /api/agent/v1/comments`**（`comments:read`）
  - 查询参数：`status`（`pending|approved|spam`）、`post_id`、`deleted`（`true|false`）、`page`（默认 1）、`perPage`（1..50，默认 20）。
  - 返回字段：`id`、`post_id`、`post_title`、`post_slug`、`parent_id`、`author_name`、`author_email`、`author_level`、`content`、`status`、`deleted`、`edited`、`edited_at`、`likes`、`is_ai`、`ai_verdict`、`ai_reason`、`created`、`updated`（不返回 `ip_address`）。
- **`PATCH /api/agent/v1/comments/:id/moderate`**（`comments:moderate`，请求体上限 32KB）
  - 请求体：`{ status?: 'approved' | 'pending' | 'spam', deleted?: boolean }`（至少提供一个字段）。
  - 仅允许更新 `status` 与 `deleted`，严禁篡改原评论正文及作者信息。
- **`POST /api/agent/v1/comments/:id/reply`**（`comments:reply`，请求体上限 32KB）
  - 回复指定评论。
- **`POST /api/agent/v1/posts/:id/comments`**（`comments:reply`，请求体上限 32KB）
  - 在指定文章下发表顶层评论。
  - 两条回复/评论入口共享护栏：
    - 校验目标文章存在；回复路径校验父评论存在且 `deleted !== true`、且回复后嵌套深度 ≤ 5（与 `validate_comment.pb.js` 同口径）；
    - 正文经 `comment_moderation.sanitizeContent` 做不动点 HTML 清洗，长度限制 1..2000 字符；
    - 强制写入 `author_user = owner.id`、`author_name = owner.name || owner.email`、`author_email = owner.email`、`status = 'approved'`、`deleted = false`、`is_ai = false`、`ip_address = ''`；
    - 直接通过 DAO 落库，不入队 `comment_mail_outbox`（零外发邮件副作用）。

#### 4) 标签管理
- **`GET /api/agent/v1/tags`**（任意有效 Token）
  - 返回全部标签列表，含 `id`、`name`、`slug`、`description`、`post_count`（已发布文章数）、`total_post_count`（含草稿/归档）。
- **`POST /api/agent/v1/tags`**（`tags:write`，请求体上限 32KB）
  - 请求体：`name`（必填，1..50）、`slug`（可选，1..64，未传自动规范化）、`description`（可选，≤300）。重名/重 slug 返回 `409 TAG_CONFLICT`。
- **`PATCH /api/agent/v1/tags/:id`**（`tags:write`，请求体上限 32KB）
  - 增量更新 `name`、`slug`、`description`，保留冲突校验。

### 4.2 后台管理接口（`/api/blog-admin/agent/*`）
全部纳入既有 `admin_prefix_guard.pb.js`（未登录统一返 401）与 `admin_step_up.requireAdminStepUp`（要求已验证邮箱 + TOTP 二次验证）：
- **`GET /api/blog-admin/agent/status`**（`admin` / `super_admin` + TOTP）
  - 返回全局开关 `enabled`、当前用户角色能力（`canToggleGlobal`）以及 Token 列表（`super_admin` 看全部，`admin` 仅看本人名下；绝不返回 `secret_hmac`）。
- **`PUT /api/blog-admin/agent/settings`**（仅 `super_admin` + TOTP）
  - 请求体：`{ enabled: boolean }`，切换 `settings.agent_api_enabled` 全局熔断开关并记录审计日志。
- **`POST /api/blog-admin/agent/tokens`**（`admin` / `super_admin` + 已验证邮箱 + TOTP）
  - 请求体：`{ label, scopes, ttl_days, allowed_ips? }`，签发 Token 并**仅在本次响应返回明文 `token`**。
- **`POST /api/blog-admin/agent/tokens/:id/revoke`**（`admin` 仅限本人 / `super_admin` 任意 + TOTP）
  - 写入 `revoked_at = now` 立即失效并记录审计日志。
- **`POST /api/blog-admin/agent/tokens/revoke-all`**（仅 `super_admin` + TOTP）
  - 紧急一次性吊销所有未吊销 Token，并可顺带关闭总开关（`disable_api?: boolean`）。

---

## 5. 数据模型与迁移

新增 `pb_migrations/20261217120000_create_agent_tokens_and_policies.pb.js`（遵守禁原生数组方法约束，含 `down` 回滚）：

### `agent_tokens` 集合结构
| 字段 | 类型 | 约束 | 说明 |
|---|---|---|---|
| `owner` | relation (`users`) | required, maxSelect=1, cascadeDelete=true | 归属博主账号 |
| `label` | text | required, min=1, max=64 | 人类可读名称（如 `Gemini 写作助手`） |
| `selector` | text | required, unique, min=24, max=24 | 令牌索引前缀 |
| `secret_hmac` | text | required, min=64, max=128 | HS256 摘要（永不回传前端） |
| `scopes` | json | required, maxSize=4096 | 授权 Scope 数组 |
| `allowed_ips` | json | optional, maxSize=8192 | 可选 IP/CIDR 白名单数组 |
| `expires_at` | text | required, max=64 | ISO 过期时间 |
| `revoked_at` | text | optional, max=64 | 吊销时间（非空即失效） |
| `last_used_at` | text | optional, max=64 | 最近成功调用时间 |
| `last_used_ip` | text | optional, max=64 | 最近调用脱敏 IP |

- **索引**：`idx_agent_tokens_selector`（UNIQUE）、`idx_agent_tokens_owner`、`idx_agent_tokens_revoked_at`。
- **初始化配置**：
  - `settings` 新增 `agent_api_enabled = false`（若不存在）；
  - `security_rate_policies` 新增 `agent_auth_fail_ip`、`agent_api_read`、`agent_api_write` 三条记录，与 `pb_hooks/lib/security_policy_store.js` 的 `DEFAULTS`/`BOUNDS` 严格一致。

---

## 6. Caddy 配置与后台界面

### 6.1 Caddy 同步更新（`Caddyfile` 与 `Caddyfile.local`）
- 新增路径匹配器：
  - `@agent_post_api path /api/agent/v1/posts /api/agent/v1/posts/*` → `request_body { max_size 2MB }`
  - `@agent_other_api`（`/api/agent/*` 排除上述路径）→ `request_body { max_size 64KB }`
- 在 `/api/*` 反向代理前对 `/api/agent/*` 统一注入 `Cache-Control: no-store`、`X-Robots-Tag: noindex, nofollow, noarchive`；同时更新 `@other_api` 排除项，保持 `Caddyfile` 与 `Caddyfile.local` 一致。

### 6.2 后台管理界面（`/admin/agent`）
- 新建 `astro/src/pages/admin/agent/index.astro`（`AdminLayout requiredRole="admin"`）与 `astro/src/components/admin/AgentAccessManager.tsx`（`export default`）；在 `AdminSidebar.tsx` 增加「Agent 接入」菜单项。
- 界面分区（沿用 Orbital Log `--sf-*` 风格与现有 `useAdminAuth` TOTP Step-Up 交互）：
  1. **状态与熔断栏**：展示全局开关状态（仅 `super_admin` 可切换）与「一键吊销全部 Token」应急按钮（带二次确认）；
  2. **签发新 Token**：名称输入、有效期选择（7 / 30 / 90 天）、6 个 Scope 勾选框（附快捷预设：全功能内容助手 / 仅审评与回复 / 只读分析）、可选 IP/CIDR 白名单多行输入；签发成功后在高亮一次性弹窗展示明文 Token 与复制按钮，并明确提示关闭后无法再次查看；
  3. **Token 列表**：展示名称、归属人、状态徽章（生效 / 已过期 / 已吊销）、Scopes 标签、创建/过期/最近使用时间与脱敏 IP、单条立即吊销按钮；
  4. **Gemini 接入说明卡（可折叠）**：展示面向 Gemini Agent 的精简接口清单与调用示例提示词（自动带入当前站点域名，**不含明文 Token**，引导将 Token 单独通过环境变量或安全参数传入）。

---

## 7. 测试、验收与回滚

### 7.1 新增测试覆盖
1. **PB Hook 单元测试**（`node --test`）：覆盖 `agent_auth.js`（格式解析、HS256 校验、过期/吊销/降权拒登、IPv4/IPv6 CIDR 匹配、Scope 判定、Fail-Closed 开关）及 slug 规范化、版本快照触发条件。
2. **真实 PocketBase 0.22.48 隔离集成测试**（基于 `tests/_shared/pb-harness.mjs`）：
   - 全流程正向验收：TOTP 签发 → 开启全局开关 → `GET /me` → 发文/改文（验证 `author` 钉死、`post_versions` 自动留存快照、`post_tags` 同步）→ 发布/撤稿/归档 → 读取评论（含 `author_email`、不含 `ip_address`）→ 审核/软隐藏 → 以博主名义回复（验证深度限制与 `comment_mail_outbox` 为 0）→ 增改标签 → 校验 `audit_logs` 记录；
   - 安全回归测试：Agent Token 调用 `/api/collections/posts/records` 与 `/api/blog-admin/*` 被拒；任意 `DELETE /api/agent/v1/*` 不可用；越权 Scope 返 403；未认证访问已知/未知 `/api/agent/*` 均返统一 401；IP 白名单拦截返 403；超频请求返 429；单条吊销/全局熔断后毫秒级阻断。
3. **前端组件测试**（Vitest）：验证 `AgentAccessManager.tsx` 渲染、一次性明文弹窗提示、Scope 预设切换与吊销交互。

### 7.2 既有硬门禁（遵循 `AGENTS.md`）
- `cd astro && npm run lint`
- `cd astro && ALLOW_LOCALHOST_SITE=1 npm run check`
- `cd astro && npx vitest run`
- `cd astro && npm run test:admin-auth`
- `cd admin-auth && npm test`
- `node --test tests/engineering/ops-config-gate.test.mjs tests/engineering/o4-local-parity.test.mjs tests/offline-cache/caddy-cache-policy.test.mjs`
- `docker compose config -q` 与 `caddy validate`
- `cd astro && PUBLIC_SITE_URL=https://hlydwz.com PUBLIC_POCKETBASE_URL=https://hlydwz.com npm run build`

### 7.3 回滚路径
- **应急止血（无需发版）**：后台点击关闭全局开关或「一键吊销全部 Token」。
- **代码回滚**：`git revert <commit>` 后按 `scripts/deploy-ssr.sh` 重建并重启 Astro SSR，重启 `blog-pocketbase` 与 `blog-caddy`。
- **数据库回滚**：上线前执行 `scripts/backup-pb-data.sh` 备份，必要时回放迁移 `down` 或恢复备份卷。
