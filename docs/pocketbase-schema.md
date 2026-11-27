# PocketBase 数据模型设计

## 📊 Collections 概览

| Collection | 用途 | 类型 |
|------------|------|------|
| `users` | 用户（博主 + 读者） | Auth |
| `posts` | 文章 | Base |
| `comments` | 评论 | Base |
| `comment_likes` | 评论点赞防重（服务端私有） | Base |
| `tags` | 标签 | Base |
| `post_tags` | 文章-标签关联 | Base |
| `settings` | 站点设置 | Base |

---

## 1. users (Auth Collection)

系统自带，扩展以下字段：

| 字段 | 类型 | 必填 | 说明 |
|------|------|------|------|
| `name` | text | ✅ | 显示名称 |
| `avatar` | file | ❌ | 头像 (512KB, jpg/png/webp) |
| `role` | select | ✅ | 角色: `admin` / `author` / `reader` |
| `bio` | text | ❌ | 个人简介 |

### 规则
- **List rule**: `id = @request.auth.id || role = "admin"`
- **View rule**: `id = @request.auth.id || role = "admin"`
- **Create rule**: 任何人可注册
- **Update rule**: `id = @request.auth.id`
- **Delete rule**: `id = @request.auth.id || role = "admin"`

---

## 2. posts (Base Collection)

| 字段 | 类型 | 必填 | 说明 |
|------|------|------|------|
| `title` | text | ✅ | 文章标题 |
| `slug` | text | ✅ | URL 友好的唯一标识 |
| `content` | editor | ✅ | 文章内容（富文本） |
| `excerpt` | text | ❌ | 摘要（用于列表展示） |
| `cover` | file | ❌ | 封面图 (2MB, jpg/png/webp) |
| `status` | select | ✅ | 状态: `draft` / `published` / `archived` |
| `author` | relation | ✅ | 作者 → users |
| `published_at` | datetime | ❌ | 发布时间 |
| `views` | number | ❌ | 浏览次数（默认 0） |

### 规则
- **List rule**: `status = "published" || author.id = @request.auth.id`
- **View rule**: `status = "published" || author.id = @request.auth.id`
- **Create rule**: `@request.auth.id != "" && author.id = @request.auth.id`
- **Update rule**: `author.id = @request.auth.id || @request.auth.role = "admin"`
- **Delete rule**: `author.id = @request.auth.id || @request.auth.role = "admin"`

### 索引
- `slug` (unique)
- `status` + `published_at` (复合索引)
- `author` (关联索引)

---

## 3. comments (Base Collection)

| 字段 | 类型 | 必填 | 说明 |
|------|------|------|------|
| `post_id` | relation | ✅ | 所属文章 → posts |
| `author_name` | text | ✅ | 评论者昵称 |
| `author_email` | email | ❌ | 评论者邮箱（2026-08-31 起非必填：schema 必填曾导致匿名评论 400，邮箱由 hook 层按可选处理） |
| `content` | text | ✅ | 评论内容 |
| `parent_id` | relation | ❌ | 父评论 → comments（支持嵌套） |
| `status` | select | ❌ | 状态: `pending` / `approved` / `spam`（2026-08-31 起非必填：hook 兜底写入，前端不发送该字段） |
| `ip_address` | text | ❌ | 评论者 IP（用于反垃圾） |

### 规则
- **List rule**: `status = "approved" || @request.auth.role = "admin"`
- **View rule**: `status = "approved" || @request.auth.role = "admin"`
- **Create rule**: 任何人可评论（昵称必填、邮箱可选；`status` 由 hook 默认写入 `pending`）
- **Update rule**: `@request.auth.role = "admin"`
- **Delete rule**: `@request.auth.role = "admin"`

### 隐私字段
- `author_email`、`ip_address` 只能给后台管理员使用；匿名公开接口不得返回这两个字段。
- 当前前端查询已使用 `fields` 只读取公开评论字段；生产环境仍应在 PocketBase 侧使用字段隐藏、公开只读 View collection 或服务端代理二次过滤，避免用户直接调用 API 读取敏感字段。

### 索引
- `post_id` + `status` (复合索引)
- `parent_id` (嵌套查询)
- `author_email` (反垃圾查询)

---

## 4. comment_likes (Base Collection)

由迁移 `20260820120000_create_comment_likes.pb.js` 创建，仅供服务端评论点赞 hook 使用。

| 字段 | 类型 | 必填 | 说明 |
|------|------|------|------|
| `comment` | relation | ✅ | 评论 → comments；删除评论时级联清理 |
| `visitor_hash` | text | ✅ | 服务端 HMAC(IP + User-Agent + commentId)，不保存原始访客信息 |

### 规则
- List/View/Create/Update/Delete rules 均为 `null`，公共 REST API 不可访问。
- `POST /api/comments/:id/like` 通过服务端 DAO 写入并执行幂等检查。

### 索引
- `comment` + `visitor_hash` (unique compound)

---

## 5. tags (Base Collection)

| 字段 | 类型 | 必填 | 说明 |
|------|------|------|------|
| `name` | text | ✅ | 标签名称 |
| `slug` | text | ✅ | URL 友好的唯一标识 |
| `description` | text | ❌ | 标签描述 |

### 规则
- **List rule**: 任何人可查看
- **View rule**: 任何人可查看
- **Create rule**: `@request.auth.role = "admin" || @request.auth.role = "author"`
- **Update rule**: `@request.auth.role = "admin"`
- **Delete rule**: `@request.auth.role = "admin"`

### 索引
- `slug` (unique)
- `name` (unique)

---

## 6. post_tags (Base Collection)

| 字段 | 类型 | 必填 | 说明 |
|------|------|------|------|
| `post_id` | relation | ✅ | 文章 → posts |
| `tag_id` | relation | ✅ | 标签 → tags |

### 规则
- **List rule**: 任何人可查看
- **View rule**: 任何人可查看
- **Create rule**: `@request.auth.role = "admin" || @request.auth.role = "author"`
- **Update rule**: `@request.auth.role = "admin"`
- **Delete rule**: `@request.auth.role = "admin"`

### 索引
- `post_id` + `tag_id` (unique compound)

---

## 7. settings (Base Collection)

| 字段 | 类型 | 必填 | 说明 |
|------|------|------|------|
| `key` | text | ✅ | 设置键名 |
| `value` | json | ✅ | 设置值（JSON 格式） |
| `description` | text | ❌ | 设置说明 |

### 预设配置项

```json
[
  { "key": "site_title", "value": "\"我的博客\"", "description": "站点标题" },
  { "key": "site_description", "value": "\"个人博客\"", "description": "站点描述" },
  { "key": "site_logo", "value": "\"\"", "description": "站点 Logo URL" },
  { "key": "posts_per_page", "value": "10", "description": "每页文章数" },
  { "key": "enable_comments", "value": "true", "description": "是否启用评论" },
  { "key": "comment_moderation", "value": "true", "description": "评论是否需要审核" },
  { "key": "analytics_id", "value": "\"\"", "description": "Google Analytics ID" }
]
```

### 规则
- **List rule**: 任何人可查看
- **View rule**: 任何人可查看
- **Create rule**: `@request.auth.role = "admin"`
- **Update rule**: `@request.auth.role = "admin"`
- **Delete rule**: `@request.auth.role = "admin"`

---

## 8. page_views（匿名访问原始事件）

由 `20260717120000_create_page_views` 建立，`20260726130000_add_page_views_geo` 补地理字段，`20261126183000_create_analytics_rollups` 补文章归属、地理解析状态与复合索引。

| 字段 | 类型 | 必填 | 说明 |
|------|------|------|------|
| `path` | text | ✅ | 规范化站内 pathname（去掉 query/fragment），≤200，以 `/` 开头 |
| `referrer` | text | ❌ | 只保留 origin（`scheme://host`），≤500；不含 query/fragment |
| `ua_category` | select | ✅ | `desktop` / `mobile` / `tablet` / `bot` |
| `visitor_hash` | text | ✅ | 服务端 HMAC（按日轮换），只用于同日去重；任何响应都不返回 |
| `event` | select | ✅ | `pageview` / `link_click`；分析口径只统计 `pageview` |
| `country` | text | ❌ | ISO 3166-1 alpha-2；空表示未识别 |
| `region_code` | text | ❌ | 省/州代码（国内 GB/T 2260 拼音码，国际 ISO 3166-2） |
| `city` | text | ❌ | 城市名；仅后台可见，不进入公开响应 |
| `post_id` | relation | ❌ | → `posts`，单值，`cascadeDelete=false`；历史行可空 |
| `geo_status` | select | ❌ | `resolved` / `unavailable` / `unresolved` |

### 规则与写入边界

- List/View：`admin || super_admin`；Create/Update/Delete：`null`。
- 唯一写入方是 `pb_hooks/lib/stats_lib.js` 的 `POST /api/track-view`（服务端 DAO）；公开 API 不能直读或直写原始行。
- 索引：`(created)`、`(path)`、`(visitor_hash)`、`(event, created)`、`(post_id, event, created)`、`(visitor_hash, path, created)`、`(country)`、`(country, region_code)`、`(event, target, created)`。

### post_id 回填（2026-11-27 新增迁移）

`20261126183000` 之前写入的 `/posts/<slug>` 历史行没有 `post_id`，会永久落在 `post/unavailable`。新增迁移 `20261127120000_backfill_page_views_post_id` 负责一次性回填：

| 规则 | 行为 |
|------|------|
| 处理范围 | 规范化后形如 `/posts/<slug>` 的单段 slug（剥离 `?`/`#`、去尾部 `/`） |
| slug 解析 | 先按原始 slug，再按 `decodeURIComponent` 后的 slug 查 `posts` |
| 文章状态 | 任意状态（published / draft / archived）都回填；可见性仍由查询层决定 |
| 已删除 / 不存在 / 同 slug 多篇 | 保持空值，不猜测 → 继续进 `post/unavailable` |
| 已有 `post_id` 的行 | 一律不改写（`cascadeDelete=false` 语义） |
| 幂等 | 只选 `post_id` 为空的行；重复执行 `updatedRows=0` |
| 受影响且已日结的日期 | 用与日结一致的 CASE/join 口径重算该日 `dimension=post` 行；原始行已被清理的日期跳过，不伪造 |
| down | **有意 no-op**：数据迁移不做反向写回，撤销只能恢复 `pb_data` 备份 |

迁移与 `pb_hooks/lib/analytics_post_identity.js` 是两份同规则实现（迁移上下文拿不到 `__hooks`），修改时必须同步。

## 9. analytics_daily（每日匿名汇总）

| 字段 | 类型 | 必填 | 说明 |
|------|------|------|------|
| `day` | text | ✅ | Asia/Shanghai 自然日 `YYYY-MM-DD`，唯一 |
| `page_views` | number | ❌ | 当天 pageview 事件数 |
| `visitor_days` | number | ❌ | 当天 distinct `visitor_hash` 数 |
| `geo_resolved_views` | number | ❌ | 成功解析地理的浏览数 |
| `geo_unavailable_views` | number | ❌ | GeoIP 未配置的浏览数 |
| `geo_unresolved_views` | number | ❌ | 已配置但解析失败 / 无匹配的浏览数 |
| `finalized_at` | date | ❌ | 本行日结时间 |

- 五个 API 规则全部 `null`：只有服务端 DAO / cron / hook 可读写。
- 每个已日结日必有一行；零浏览日写显式 0，用来区分「已确认零浏览」与「尚未日结」。
- 同一天重复日结 = 删除本日派生行后重写，绝不累加。

## 10. analytics_daily_dimensions（每日单维度汇总）

| 字段 | 类型 | 必填 | 说明 |
|------|------|------|------|
| `day` | text | ✅ | 同上 |
| `dimension` | select | ✅ | `post` / `path` / `referrer` / `country` / `region` / `device`（恰好六个） |
| `value_key` | text | ✅ | 维度键，含义见下表 |
| `page_views` | number | ❌ | 该键当天浏览数 |
| `visitor_days` | number | ❌ | 该键当天 distinct visitor 数之和 |
| `finalized_at` | date | ❌ | 日结时间 |

`(day, dimension, value_key)` 唯一。`value_key` 口径：

| dimension | value_key 取值 |
|-----------|----------------|
| `post` | `posts.id`，或固定桶 `unavailable`（已下架 / 已删除 / 无法归属） |
| `path` | 无法归属到文章的站内 pathname；每天只保留 top 100，其余并入 `other` |
| `referrer` | origin；空来源 → `unknown` |
| `country` | ISO alpha-2；未识别 → `unknown` |
| `region` | `country\|region_code` 统一键（大小写 / 空白 / 中文写法变体合并）；未识别 → `unknown` |
| `device` | `desktop` / `mobile` / `tablet` / `bot`；未识别 → `unknown` |

不变量：`post + path` 的合计等于当天 `page_views`；每个维度的合计也等于当天 `page_views`。文章页只进 `post`，不会同时出现在 `path`（不双计）；无法解析的 `/posts/<slug>` 进 `post/unavailable`，不泄进 path 列表。

## 11. analytics_meta（单例水位）

固定一行 `key='analytics'`：

| 字段 | 说明 |
|------|------|
| `key` | 固定 `analytics`，唯一索引 |
| `timezone` | 固定 `Asia/Shanghai` |
| `source_min_day` | 全局可核验的最早原始事件日；首次日结写入，之后不因清理而后退 |
| `last_finalized_day` | 连续成功日结的最后日期（水位）；失败日不推进 |
| `updated_at` | 状态更新时间 |

- 五个规则全部 `null`，只由日结 cron 维护。
- `range=all` 完全依赖 `source_min_day`；该行缺失时接口返回 `503 META_UNAVAILABLE`，不会退化成「今天 1 天」。

## 12. 所有权、留存与公开隐私

### 12.1 数据所有权

| 数据 | 唯一写入方 | 读取方 | 保留 |
|------|------------|--------|------|
| `page_views`（原始事件） | `track-view` hook（服务端 DAO） | 日结 cron；查询层 raw / mixed 分支 | 最近 90 个自然日 |
| `analytics_daily` | 日结 cron | 查询层 rollup / mixed 分支 | 长期（随 `pb_data`） |
| `analytics_daily_dimensions` | 日结 cron | 查询层排行 / 下钻 | 长期（随 `pb_data`） |
| `analytics_meta` | 日结 cron | 查询层能力判定、cron | 长期（随 `pb_data`） |

汇总表绝不保存 `visitor_hash`、IP、完整 referrer、UA、秒级访问时间或城市；只有 `COUNT(DISTINCT visitor_hash)` 的聚合数字。

### 12.2 留存与可重建性

- 原始事件：`D-89..D-0` 共 90 个自然日；清理只在「水位 ≥ `source_min_day`」且「`last_finalized_day` 确有汇总行」同时成立时执行。
- rollup：不设过期，用于回答长期趋势与排行；**原始行被清理后不能再从原始事件重建**，只能依赖已有 rollup 行或 `pb_data` 备份。
- 超过 90 天且尚未日结的数据属于保护性补账数据，不会被清理，由 `coverage.missingDays` 暴露为缺口，不能悄悄纳入下钻或删除。

### 12.3 地理等级与公开隐私

- 公开国家热度只返回离散等级，不返回任何国家级精确计数：
  - `max(page_views, visitor_days) < 5`：不披露（计入 `smallCountryCount`）；
  - 5–49：`low`；50–499：`medium`；≥500：`high`。
- 公开 DTO 只有 `{key, level}`；`unknown` 桶不计入国家列表；不返回城市、IP、visitor 标识。
- 精确国家 / 地区聚合只在 step-up 的 `GET /api/analytics/drilldown` 中提供（见 [api-inventory](api-inventory.md)）。
- `page_views.post_id` 的 `cascadeDelete=false`：删除文章不会级联删除历史原始事件；历史归属保留并以「已下架文章」聚合。

---

## 🔐 权限总结

| 角色 | 文章 | 评论 | 标签 | 设置 | 分析 |
|------|------|------|------|------|------|
| **匿名用户** | 查看已发布 | 创建/查看已审核 | 查看 | 查看 | 只读 overview（无精确国家级数） |
| **reader** | 查看已发布 | 创建/查看已审核 | 查看 | 查看 | 只读 overview |
| **author** | CRUD 自己的 | 管理 | CRUD | 查看 | overview（含设备分布，不含精确国家/地区） |
| **admin / super_admin** | 全部 | 全部 | 全部 | 全部 | overview + step-up 后的 drilldown / export |

---

## 📝 Admin UI 创建步骤

1. 本地访问 http://localhost:80/_/admin；生产环境必须通过 HTTPS 域名访问
2. 创建管理员账户
3. 进入 Collections 页面
4. 按上述结构依次创建每个 Collection
5. 配置字段、规则和索引
6. 在 settings Collection 中添加预设配置项
