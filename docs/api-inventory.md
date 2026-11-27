# API 接口清单

> 静态盘点日期：2026-08-21  
> 适用范围：Astro SSR、PocketBase hooks / 原生 REST、admin-auth 内部服务、Caddy 暴露边界。  
> 生产暴露面以 `Caddyfile` 与 `docker-compose.yml` 为准；集合访问规则以最新生效的 `pb_migrations/` 为准。

## 1. 总体架构

- Astro 没有 `astro/src/pages/api/` 目录，唯一自身 HTTP endpoint 是 `GET /feed.xml`。
- 业务 API 主要由 `pb_hooks/*.pb.js` 的 `routerAdd()` 提供。
- 生产 Caddy 将 `/api/*` 反向代理至 PocketBase `pocketbase:8090`。
- admin-auth 监听 `0.0.0.0:8787`，但 docker compose 仅使用 `expose`，没有宿主机端口映射，也没有 Caddy 转发，因此只在 docker 内网可达。
- `/api/blog-admin/*` 在网络层可达公网，安全边界由 PocketBase hook 内的角色、step-up 和可信管理 IP 校验承担。

## 2. 公网自定义 API

### 2.1 读者认证

| 方法 | 路径 | 访问要求 | 用途 | 实现 |
|---|---|---|---|---|
| POST | `/api/blog-auth/register` | 公网；注册模式与 IP 限流 | 读者注册 | `pb_hooks/blog_register.pb.js` |
| GET | `/api/blog-auth/registration/health` | 公网 | 注册链路健康检查 | `pb_hooks/blog_register.pb.js` |
| POST | `/api/blog-auth/password-reset/request` | 公网；统一 202 防枚举 | 请求密码重置邮件 | `pb_hooks/blog_auth.pb.js` |
| POST | `/api/blog-auth/verification/request` | 公网；5/IP/15min 等限流 | 重发邮箱验证邮件 | `pb_hooks/blog_auth.pb.js` |
| POST | `/api/blog-auth/email-change/request` | 预期为已登录用户 | 请求换绑邮箱邮件 | `pb_hooks/blog_auth.pb.js` |
| POST | `/api/blog-auth/otp/request` | 公网；限流 | 请求 OTP / 魔法链接 | `pb_hooks/blog_auth.pb.js` |
| POST | `/api/blog-auth/otp/verify` | challengeId + code | 验证 OTP 并签发登录态 | `pb_hooks/blog_auth.pb.js` |
| GET | `/api/blog-auth/mail/health` | 公网 | 邮件链路健康检查 | `pb_hooks/blog_auth.pb.js` |

### 2.2 评论、搜索与统计

| 方法 | 路径 | 访问要求 | 用途 | 实现 |
|---|---|---|---|---|
| POST | `/api/comments/:id/like` | 公网；IP 限流 + HMAC 访客指纹防重复 | 评论点赞 | `pb_hooks/comment_actions.pb.js` |
| POST | `/api/comments/:id/edit` | 登录用户本人；匿名用户邮箱 + 验证码 | 编辑评论 | `pb_hooks/comment_actions.pb.js` |
| POST | `/api/comments/:id/delete` | 同编辑评论 | 删除评论 | `pb_hooks/comment_actions.pb.js` |
| POST | `/api/comments/verification/send` | 公网；IP 限流 | 发送匿名评论操作验证码 | `pb_hooks/comment_actions.pb.js` |
| GET | `/api/search?q=<term>&limit=<n>` | 公网；只搜索 published 文章/标签 | 站内搜索 | `pb_hooks/search_api.pb.js` |
| GET | `/api/search/suggest` | 公网 | 搜索建议 | `pb_hooks/search_api.pb.js` |
| POST | `/api/track-view` | 公网；不保存原始 IP | 页面访问埋点 | `pb_hooks/stats_track.pb.js` |
| GET | `/api/blog-stats?range=<range>` | 公网；`detail=1` 需 admin/super_admin | 博客统计聚合 | `pb_hooks/stats_track.pb.js` |
| GET | `/api/friend-link-stats` | 公网 | 友链点击统计 | `pb_hooks/stats_track.pb.js` |
| GET | `/api/post-engagement?limit=<n>` | 公网；`Cache-Control: public, max-age=30` | 已发布文章的浏览/反应/评论聚合（服务端 dao 统计，替代匿名直读 `reactions` 的 403） | `pb_hooks/post_engagement.pb.js` |
| GET | `/api/analytics/overview` | 公网；overview 限流；只接受对象级筛选 | 统一分析概览：总量、趋势、排行、国家**等级**（无精确国家级数） | `pb_hooks/analytics_api.pb.js` → `pb_hooks/lib/analytics_query.js` |

## 3. 管理端自定义 API

### 3.1 管理员会话与安全状态

| 方法 | 路径 | 访问要求 | 用途 | 实现 |
|---|---|---|---|---|
| GET | `/api/blog-admin/email-verification-status` | author/admin/super_admin | 邮箱验证状态兼容接口 | `pb_hooks/admin_webauthn.pb.js` |
| GET | `/api/blog-admin/step-up/status` | 管理员角色 | 查询 step-up 状态 | `pb_hooks/admin_security.pb.js` |
| POST | `/api/blog-admin/step-up/revoke` | 管理员角色 | 撤销 step-up 会话 | `pb_hooks/admin_security.pb.js` |
| POST | `/api/blog-admin/totp/setup` | super_admin + step-up | 创建 TOTP 配置 | `pb_hooks/admin_security.pb.js` |
| POST | `/api/blog-admin/totp/confirm` | super_admin + step-up | 确认 TOTP 绑定 | `pb_hooks/admin_security.pb.js` |
| POST | `/api/blog-admin/totp/verify` | admin/super_admin + 已绑定 TOTP | 验证 TOTP 并签发 step-up | `pb_hooks/admin_security.pb.js` |
| POST | `/api/blog-admin/totp/revoke` | super_admin + step-up | 吊销 TOTP | `pb_hooks/admin_security.pb.js` |
| POST | `/api/blog-admin/local-recovery` | super_admin + 已验证邮箱 | 本地恢复码恢复 | `pb_hooks/admin_security.pb.js` |
| GET | `/api/blog-admin/security/status` | admin/super_admin | 安全状态总览 | `pb_hooks/security_status.pb.js` |
| GET | `/api/blog-admin/security/events` | admin/super_admin | 安全事件查询 | `pb_hooks/security_status.pb.js` |

### 3.2 ESA 缓存管理

| 方法 | 路径 | 访问要求 | 用途 | 实现 |
|---|---|---|---|---|
| GET | `/api/blog-admin/esa/config` | super_admin + step-up | 读取 ESA 配置 | `pb_hooks/cache_admin.pb.js` |
| PUT | `/api/blog-admin/esa/config` | super_admin + step-up | 更新 ESA 配置 | `pb_hooks/cache_admin.pb.js` |
| POST | `/api/blog-admin/esa/purge` | super_admin + step-up | 提交 ESA 缓存刷新 | `pb_hooks/cache_admin.pb.js` |
| GET | `/api/blog-admin/esa/tasks` | super_admin + step-up | 查询 ESA 刷新任务 | `pb_hooks/cache_admin.pb.js` |

### 3.3 邮件治理

以下接口均要求 super_admin + step-up，由 `pb_hooks/mail_admin.pb.js` 实现。

| 方法 | 路径 | 用途 |
|---|---|---|
| GET | `/api/blog-admin/mail/overview` | 邮件治理总览 |
| GET | `/api/blog-admin/mail/queue` | 邮件队列 |
| GET | `/api/blog-admin/mail/logs` | 邮件日志 |
| GET | `/api/blog-admin/mail/templates` | 查询模板 |
| GET | `/api/blog-admin/mail/rules` | 查询发送规则 |
| GET | `/api/blog-admin/mail/suppress` | 查询抑制名单 |
| GET | `/api/blog-admin/mail/smtp` | 查询 SMTP 配置 |
| POST | `/api/blog-admin/mail/verify` | 验证 SMTP 配置 |
| POST | `/api/blog-admin/mail/test` | 发送测试邮件 |
| PUT | `/api/blog-admin/mail/smtp` | 更新 SMTP 配置 |
| PUT | `/api/blog-admin/mail/templates` | 更新邮件模板 |

### 3.4 安全策略

以下接口要求 super_admin + step-up + 可信管理 IP，由 `pb_hooks/security_policy_admin.pb.js` 实现。

| 方法 | 路径 | 用途 |
|---|---|---|
| GET | `/api/blog-admin/security/rate-policy` | 读取限流策略 |
| PUT | `/api/blog-admin/security/rate-policy` | 更新限流策略 |
| GET | `/api/blog-admin/security/registration-mode` | 读取注册模式 |
| PUT | `/api/blog-admin/security/registration-mode` | 更新注册模式 |

### 3.5 AI 助手

以下接口由 `pb_hooks/ai_admin.pb.js`（薄壳）+ `pb_hooks/lib/ai_admin.js` 实现，全部要求可信管理 IP（`ADMIN_IP` 白名单，未配置时不启用）+ step-up。

| 方法 | 路径 | 访问要求 | 用途 | 限流 |
|---|---|---|---|---|
| GET | `/api/blog-admin/ai/settings` | super_admin | 读取 AI 配置（脱敏，绝不含 api_key 明文） | 无 |
| GET | `/api/blog-admin/ai/diagnostics` | super_admin | 用当前表单输入（无输入则库内配置）跑字段级校验：`{ ok, errors:[{field,reason}], effective }`；只读不写库 | 无 |
| PUT | `/api/blog-admin/ai/settings` | super_admin | 保存 AI 配置（api_key 加密存储，留空保留原值）；校验失败 400 + `data:{ code:'INVALID_AI_CONFIG', field, errors, effective }` | 无 |
| POST | `/api/blog-admin/ai/test` | super_admin | 连通性测试（200 + ok/error 结构回传） | `ai_assist` |
| POST | `/api/blog-admin/ai/article` | author/admin/super_admin | 一键成文（主题→HTML 全文，按 `article_publish_mode` 落库） | `ai_article`（5次/300s） |
| POST | `/api/blog-admin/ai/assist` | author/admin/super_admin | 写作辅助（meta 元信息 / polish 润色 / continue 续写） | `ai_assist`（10次/60s） |
| POST | `/api/blog-admin/ai/comments/moderate` | author/admin/super_admin | 单条评论立即 AI 审核 | `ai_assist` |
| POST | `/api/blog-admin/ai/comments/reply` | author/admin/super_admin | 单条评论立即生成 AI 回复 | `ai_assist` |
| POST | `/api/blog-admin/ai/guestbook/moderate` | author/admin/super_admin | 单条留言 AI 审核：`spam→hidden`、`approve→show`、`unsure/error` 保持原状态；回写 `ai_verdict/ai_reason/ai_moderated` 并写审计 | `ai_assist` |

配套：`pb_hooks/ai_comment_worker.pb.js` 每分钟 cron 驱动评论审核/回复管线（`pb_hooks/lib/ai_comment_worker.js`）；评论与留言的审核 prompt / 调用参数共用 `pb_hooks/lib/ai_moderation.js`；违禁词拦截在 `pb_hooks/validate_comment.pb.js` 提交路径内联执行。限流策略默认值见 `pb_hooks/lib/security_policy_store.js`（`ai_assist`/`ai_article`）。

### 3.6 分析下钻与导出（step-up）

| 方法 | 路径 | 访问要求 | 用途 |
|---|---|---|---|
| GET | `/api/analytics/drilldown` | 先登录（匿名 401），再 `requireAdminStepUp({ requireVerifiedEmail: true })`（403），角色必须恰好是 `admin`/`super_admin`；接受 `country`/`region`/`device` 交叉筛选 | 单维度对象下钻：分页、稳定排序、精确聚合 |
| GET | `/api/analytics/export` | 同 drilldown（同一套 step-up 与角色校验） | 当前筛选的有界 CSV 聚合（≤10000 行，公式注入防护） |

实现同 `pb_hooks/lib/analytics_query.js`；请求参数、能力矩阵、错误码与上限见 §10。旧的 `/api/blog-stats?detail=1` 仍保留兼容，但新页面统一使用上述三个端点。

## 4. PocketBase 原生 REST

### 4.1 标准路径模式

| 操作 | 方法与路径 |
|---|---|
| List | `GET /api/collections/<name>/records` |
| View | `GET /api/collections/<name>/records/<id>` |
| Create | `POST /api/collections/<name>/records` |
| Update | `PATCH /api/collections/<name>/records/<id>` |
| Delete | `DELETE /api/collections/<name>/records/<id>` |
| 文件下载 | `GET /api/files/<name>/<recordId>/<filename>` |

### 4.2 Auth 集合端点

| 方法 | 路径 | 状态 |
|---|---|---|
| POST | `/api/collections/users/auth-with-password` | 公网；受登录限流 hook 保护 |
| POST | `/api/collections/users/auth-refresh` | 需要有效 refresh 上下文 |
| POST | `/api/collections/users/request-verification` | Caddy 暴露策略需同时核对；项目优先走自定义 blog-auth 接口 |
| POST | `/api/collections/users/confirm-verification` | 验证 token |
| POST | `/api/collections/users/request-password-reset` | Caddy 层拦截；项目走自定义接口 |
| POST | `/api/collections/users/confirm-password-reset` | 验证 token |
| POST | `/api/collections/users/request-email-change` | Caddy 暴露策略需同时核对 |
| POST | `/api/collections/users/confirm-email-change` | 验证 token |
| POST | `/api/collections/users/auth-with-oauth2` | 仅在启用 OAuth2 provider 时有效 |
| POST | `/api/collections/users/records` | 已关闭，`users.createRule = null` |

### 4.3 集合规则摘要

| 集合 | List / View | Create | Update | Delete |
|---|---|---|---|---|
| `users` | 本人或 admin | 关闭 | 本人或 super_admin | super_admin |
| `posts` | published；或 admin；或 author 自己的文章 | admin；或 author 且 author 字段为本人 | admin；或 author 自己的文章 | 同 Update |
| `comments` | 仅 staff；匿名读使用 `public_comments` 视图 | 仅针对 published 文章 | admin | admin |
| `comment_likes` | 关闭 | 关闭 | 关闭 | 关闭 |
| `tags` | 公开 | author 及以上 | author 及以上 | admin |
| `post_tags` | 公开 | admin；或 author 自己文章 | 同 Create | 同 Create |
| `settings` | 8 个白名单 key；或 super_admin | super_admin | super_admin | super_admin |
| `public_comments` | 公开，仅 approved 且未删除，字段裁剪 | 关闭 | 关闭 | 关闭 |
| `page_views` | admin/super_admin | 关闭 | 关闭 | 关闭 |
| `analytics_daily` / `analytics_daily_dimensions` / `analytics_meta` | 关闭（五个规则全为 SQL NULL） | 关闭 | 关闭 | 关闭 |

当前 settings 公共白名单：`site_title`、`site_description`、`site_logo`、`posts_per_page`、`enable_comments`、`comment_moderation`、`debug_protection_enabled`、`feature_flags`。

## 5. Astro SSR endpoint

| 方法 | 路径 | 访问要求 | 用途 | 实现 |
|---|---|---|---|---|
| GET | `/feed.xml` | 公网 | RSS 2.0 订阅源 | `astro/src/pages/feed.xml.ts` |

`astro/src/config/feature-flags.ts` 中存在默认关闭的 `/api/chat` 占位配置，但当前没有服务端实现或调用方，因此不计入有效 API。

## 6. 仅内部 API

### 6.1 PocketBase 邮件归档

以下 9 条接口由 `pb_hooks/mail_archive.pb.js` 提供，使用 HMAC + nonce；生产 Caddy 对 `/api/blog-internal/mail-archive/*` 直接返回 404，因此不对公网开放。

```text
POST /api/blog-internal/mail-archive/status
POST /api/blog-internal/mail-archive/prepare
POST /api/blog-internal/mail-archive/export
POST /api/blog-internal/mail-archive/seal
POST /api/blog-internal/mail-archive/uploaded
POST /api/blog-internal/mail-archive/commit
POST /api/blog-internal/mail-archive/restore-descriptor
POST /api/blog-internal/mail-archive/retention-due
POST /api/blog-internal/mail-archive/retention-confirm
```

### 6.2 admin-auth 内部服务

| 方法 | 路径 | 鉴权 | 用途 | 实现 |
|---|---|---|---|---|
| GET | `/health` | 无；IP 限流 | docker healthcheck | `admin-auth/src/server.mjs` |
| POST | `/internal/mail/send` | `X-Mail-*` HMAC + timestamp + nonce | 发送邮件 | `admin-auth/src/mail/http.mjs` |
| POST | `/internal/mail/verify` | 同上 | 验证 SMTP | `admin-auth/src/mail/http.mjs` |
| GET | `/internal/mail/status` | 同上 | 邮件服务状态 | `admin-auth/src/mail/http.mjs` |
| POST | `/internal/mail/geo/lookup` | 同上 | GeoIP 查询 | `admin-auth/src/mail/http.mjs` |
| POST | `/internal/session/verify` | `X-Internal-Secret` | 验证内部会话 | `admin-auth/src/server.mjs` |
| POST | `/internal/step-up/issue` | `X-Internal-Secret` | 签发 step-up 凭证 | `admin-auth/src/server.mjs` |
| POST | `/internal/step-up/verify` | `X-Internal-Secret` | 验证 step-up 凭证 | `admin-auth/src/server.mjs` |
| POST | `/internal/esa/purge` | `X-Mail-*` HMAC + timestamp + nonce | ESA 缓存刷新 | `admin-auth/src/esa/http.mjs` |
| POST | `/internal/esa/tasks` | 同上 | ESA 任务查询 | `admin-auth/src/esa/http.mjs` |

`/internal/esa/*` 已由 `createServer()` 在旧 `X-Internal-Secret` 分支之前分发给 `esaHttpHandler`，与 `/internal/mail/*` 使用相同的 HMAC 验签边界；回归测试位于 `admin-auth/test/server.test.mjs`。

## 7. Caddy 暴露边界

| 路径 | 处理方式 | 公网状态 |
|---|---|---|
| `/api/blog-auth/*`、`/api/comments/*`、`/api/search*`、`/api/track-view`、`/api/blog-stats`、`/api/friend-link-stats`、`/api/analytics/*` | 反代 PocketBase | 可达；由 hook 鉴权/限流 |
| `/api/blog-admin/*` | 反代 PocketBase | 网络层可达；由 hook 鉴权 |
| `/api/collections/*` | 反代 PocketBase，部分敏感路径先被拦截 | 依赖 Caddy 路由与集合 rule |
| `/api/admins/*`、`/_/*` | 反代 PocketBase | 受 `ADMIN_IP` 白名单配置影响 |
| `/api/blog-internal/mail-archive/*` | 直接 404 | 不可达 |
| `admin-auth:8787` | compose 仅 `expose`，无 Caddy 路由 | 不可达，仅 docker 内网 |
| `/posts/*`、`/tags/*`、`/archive`、`/stats`、`/` | 反代 Astro SSR `10.255.0.1:4321` | 可达 |

生产 `docker-compose.yml` 当前为 `ADMIN_IP=${ADMIN_IP:-0.0.0.0/0}`，默认值等价于关闭 Caddy IP 白名单；生产安全依赖部署环境覆盖该变量或由外层 ESA / SafeLine 提供等效限制。

## 8. 非 HTTP 钩子

以下属于 PocketBase 生命周期或定时任务，不是 HTTP API：

- `onMailerBeforeRecordVerificationSend`、`onMailerBeforeRecordResetPasswordSend`、`onMailerBeforeRecordChangeEmailSend`
- `onRecordBeforeAuthWithPasswordRequest`、`onRecordAfterAuthWithPasswordRequest`
- 评论、留言、角色守卫、审计、通知等 record create/update/delete hooks
- `cronAdd` 注册的 OTP 清理、邮件出站、定时发布、限流桶清理、账号保留、邮件归档任务
- `analytics-daily-finalize`（`pb_hooks/stats_track.pb.js` 注册，`17 3 * * *`，容器 TZ 为 Asia/Shanghai）：
  先连续日结到昨天、再受保护清理 90 天前原始事件；没有手工触发的 HTTP 入口，运维见
  [OPERATIONS_MANUAL](OPERATIONS_MANUAL.md) §9
- `onBeforeApiError` 错误码归一化

## 9. 验证状态与待确认项

本地隔离环境全量验证（2026-08-22，PocketBase 0.22.21 隔离实例 + Mailpit 1.30.0，未触生产）：

- `scripts/test-api-surface-local.ps1 -Offline`：65/65。公开健康/搜索/统计/track-view、评论四动作负路径、OTP/注册/密码重置统一响应、全部 `/api/blog-admin/*` 匿名门禁统一 401（含未知管理路由，不再有 403/404 可枚举差异）、9 条 `/api/blog-internal/mail-archive/*` 未签名 401（ARCHIVE_AUTH_REJECTED）、原生 REST 规则抽查（posts/comments/public_comments/comment_likes/tags/settings/users）。
- `scripts/test-security-rate-local.ps1 -All -Offline`：8/8（policy、rate 含并发与重启持久化、account_mail、registration、outbox、admin_policy）。
- `scripts/test-stats-friend-local.ps1 -Offline`：PASS（track-view 哈希身份、可信 IP、referrer 白名单、friend-link-stats、Top10）。
- `scripts/test-gallery-local.ps1 -Offline`：PASS（gallery REST + step-up 边界 + 审计）。
- `scripts/test-mail-gateway-local.ps1`：Mailpit 集成 2/2 + admin-auth 逐文件回归全绿；唯一例外 `mail/cli.test.mjs` 两个用例需 spawn 子进程，本机 Windows 沙箱 EPERM 不可运行（环境限制，非代码缺陷）。
- 静态回归：`tests/security-rate/search_api_injection.test.js`、`comment_like_dedup.test.js`、`hook_log_safety.test.js` 均 PASS。

本轮修复的缺陷：admin-auth ESA 路由接管缺失；限流策略迁移缺口（新增 `20260821120000_add_comment_action_rate_policies.pb.js`）；TOTP 第 5 次失败才锁定的 off-by-one；pb_hooks 五处 JSVM API 误用（详见 git 变更：comment_actions_lib/comment_verification/security_policy_admin/cache_admin/stats_lib/login_security_lib）。

仍需部署环境或本地 PocketBase/Caddy 联调：

1. 逐条验证公网 Caddy 路由与 hook 鉴权行为（本机无 Docker，未覆盖 Caddy 层）。
2. 确认生产 `ADMIN_IP` 或外层 ESA/SafeLine 对 `/_/*`、`/api/admins/*` 的限制。
3. `/feed.xml`（Astro SSR endpoint）未做动态验证，需构建环境。
4. 确认无前端调用的 health、suggest、local-recovery、email-verification-status 是否为监控或兼容接口。
5. 检查 `docker-compose.local.yml` 的 PocketBase healthcheck URL 是否存在拼接错误。
6. `scripts/test-admin-step-up.ps1` 与 `tests/admin-security/step_up_fixture.pb.js` 仍针对已移除的 Passkey API，属过期资产，需按 TOTP 重写或删除。

### 9.1 2026-11 分析接口本地验证

以下均为本仓库当前 HEAD 上实际执行的命令（Linux，Node v22.22.1，PocketBase 0.22.48 临时实例）：

| 命令 | 结果 |
|---|---|
| `node scripts/test-analytics-local.mjs` | `ANALYTICS SCHEMA + ROLLUP SUITE PASSED`（schema/rules/索引、日结与水位、raw/rollup 对账、90d/1y/all 能力、跨维 raw、环比、限流、CSV 截断与公式转义、历史 post_id 回填） |
| `node scripts/test-pentest-remediation-local.mjs --suite abuse` | `ABUSE SUITE PASSED` |
| `node scripts/test-pentest-remediation-local.mjs --suite baseline` | `BASELINE SUITE PASSED` |
| `bash scripts/verify-pocketbase-migrations-linux.sh` | **exit 1**：`FAIL public_comments query is not the expected safe projection`（既有脚本陈旧断言，非本次回归；基线 `afa0dcc` 上同样失败） |

未执行项（不伪造）：真实认证浏览器下的 admin drilldown/export/step-up 证据；真实 GeoLite2 MMDB；PowerShell 套件；任何生产部署或生产迁移。原始日志在本地 `tmp/task12-verify/`（不入库），完整验证记录见 `.superpowers/sdd/final-verification.md`（本地留档，不入库）。

## 10. 分析 API 契约（`/api/analytics/*`）

三个端点只承担一种职责，鉴权矩阵与 `stats_lib` 的「只看 role」不同，绝不互相复用：

| 端点 | 匿名 | reader | author | admin / super_admin | step-up |
|---|---|---|---|---|---|
| `GET /api/analytics/overview` | ✅ | ✅ | ✅ | ✅ | 不需要 |
| `GET /api/analytics/drilldown` | 401 | 401 | 403 | ✅ | 必须（未验证邮箱也 403） |
| `GET /api/analytics/export` | 401 | 401 | 403 | ✅ | 必须 |

### 10.1 请求参数

| 参数 | 取值 | 默认 | 说明 |
|---|---|---|---|
| `range` | `7d` / `30d` / `90d` / `1y` / `all` | `30d` | 非法值 400 `INVALID_RANGE`，不静默回落 |
| `compare` | `previous` / `1` / `true` / `on`；`0` / `false` / `off` | 关闭 | 其他显式值 400 `INVALID_FILTER` |
| `dimension` | `post` / `path` / `referrer` / `country` / `region` / `device` | — | drilldown/export 必填；overview 传了即 400 |
| `page` | 1..10000 | `1` | 越界页返回空 `items` + 同一分页元数据 |
| `limit` | 1..100 | `20` | 超过 100 按 100 截断 |
| `postId` / `path` / `referrerOrigin` / `country` / `region` / `device` | 见下 | — | 可平铺，也可 `filters[postId]=...` 形式 |

规范化与互斥（失败一律 400 `INVALID_FILTER`，不静默丢弃）：

- `postId` ≤64 且 `[A-Za-z0-9_-]`；`path` 必须以 `/` 开头、≤200、无 `..`/反斜杠/坏转义；`referrerOrigin` 只保留 `scheme://host`（≤500）；`country` 两位字母并转大写；`region` 必须是 `country|region_code`（≤32），且与 `country` 前缀一致；`device` 属于四个白名单值。
- `postId` + `path` 互斥；`dimension=path` 不能配 `postId`、`dimension=post` 不能配 `path`（`DIMENSION_FILTER_CONFLICT`）。
- overview 只接受对象级筛选（`postId`/`path`/`referrerOrigin`）；`country`/`region`/`device` 需 admin step-up 下钻，否则 400 `FILTER_REQUIRES_ADMIN_DRILLDOWN`。
- 传输层参数 `_ts`、`_`、`cb`、`detail`、`geo` 允许但完全忽略（旧页面/防边缘缓存的 `detail=1` 不会改变权限或口径）；其他未知参数（如 `visitor_hash`、`ip`、`city`）400 `UNKNOWN_PARAMETER`。
- 路由 `$apis.bodyLimit(4096)`；所有 SQL 片段来自固定映射，值只用绑定参数。

### 10.2 数据来源与能力矩阵

| range | overview（无筛选） | overview（对象筛选） | drilldown / export | 环比 |
|---|---|---|---|---|
| `7d` / `30d` | `mixed-daily`：已日结日读 rollup，水位之后读 raw | `raw` | `raw` | 可（两侧等长完整日 + 覆盖起点证据） |
| `90d` | `mixed-daily` | `raw`（窗口起点早于 raw 覆盖时 `CROSS_FILTER_REQUIRES_RAW`） | `raw` | 不可，`RANGE_90D_NOT_COMPARABLE` |
| `1y` | `rollup` 月桶 | `CROSS_FILTER_REQUIRES_RAW` | `POLICY_LIMITED`（`items=[]`） | 不可，`RANGE_NOT_COMPARABLE` |
| `all` | `rollup` 月桶；缺 `analytics_meta.source_min_day` 时 503 | `CROSS_FILTER_REQUIRES_RAW` | `POLICY_LIMITED` | 不可，`RANGE_NOT_COMPARABLE` |

- `CROSS_FILTER_REQUIRES_RAW`：请求需要原始事件，但窗口起点早于可核验 raw 覆盖。`metrics` 保持 `null`，不伪造 0，也不拿未筛选 rollup 冒充筛选结果。
- `POLICY_LIMITED`：1y/all 只提供汇总趋势与单维度排行，不提供对象下钻；不是服务失败，前端应解释能力边界而不是把空表当「没有数据」。
- 一次请求的每个聚合项只有一个权威来源（rollup 或 raw），绝不把两套计数相加。

### 10.3 响应结构

`meta`（range/fromDay/toDay/from/toExclusive/compare/previous/timezone/generatedAt/filters/dimension/scope）、`coverage`（mode/timezone/sourceMinDay/rawFromDay/rawStartDay/lastFinalizedDay/windowStartDay/windowEndDay/metricEndDay/coveredDays/missingDays/partial/detail）、`metrics`、`compare`、`series`、`previousSeries`、`countries`、`smallCountryCount`、`geo`、`availability`、`topPosts`、`topReferrers`、`topDevices`；drilldown/export 额外返回 `items` 与 `pagination`。

- `metrics`：`pageViews`、`visitorDays`、`averageDaily`（含今天残日的窗口日均）、`completeDayAverage`（排除今天的完整日日均）、`coveredDayAverage`、`todayPartial`、`interactions`。指标不可用时为 `null`（不是 0）；真实 0 保留 0。
- `compare`：只有 `available=true` 才给 `baseline`/`delta`；否则两者为 `null`，`reason` 取 `CURRENT_WINDOW_NOT_COVERED` / `PREVIOUS_WINDOW_NOT_COVERED` / `RANGE_90D_NOT_COMPARABLE` / `RANGE_NOT_COMPARABLE`（请求未开启 `compare` 时 `reason` 为 `null`）。`previousSeries` 与 baseline 同源，不可用时统一为 `[]`。
- `series`：按日（7/30/90）或按月（1y/all）桶，含 `complete` 标记；缺口日不出现在序列里，由 `coverage.missingDays` 报告，绝不补 0。
- `countries`：只有 `{key, level}`，`smallCountryCount` 是被抑制的国家数（见 §10.6）。
- `availability.views/interactions/geo` 独立标记，局部失败不混成整体空数据。

### 10.4 错误码

错误体固定为 `{ code, detail }`，`detail` 可能是空串：

| HTTP | code | detail（常见） | 触发 |
|---|---|---|---|
| 400 | `INVALID_RANGE` | — | `range` 不在白名单 |
| 400 | `INVALID_FILTER` | — | 参数类型/上限/筛选值非法、`compare` 非法、页码越界 |
| 400 | `INVALID_FILTER` | `UNKNOWN_PARAMETER` | 出现未白名单的查询参数 |
| 400 | `INVALID_FILTER` | `DIMENSION_REQUIRES_DRILLDOWN` | overview 传了 `dimension` |
| 400 | `INVALID_FILTER` | `DIMENSION_REQUIRED` | drilldown/export 缺少 `dimension` |
| 400 | `INVALID_FILTER` | `FILTER_REQUIRES_ADMIN_DRILLDOWN` | overview 使用 country/region/device 筛选 |
| 400 | `INVALID_FILTER` | `DIMENSION_FILTER_CONFLICT` | post/path 维度与筛选互斥 |
| 401 | `UNAUTHORIZED` | — | drilldown/export 未登录 |
| 403 | `ADMIN_STEP_UP_REQUIRED` | — | 无有效 step-up、邮箱未验证、角色不是 admin/super_admin |
| 429 | `RATE_LIMITED` | `OVERVIEW_RATE_LIMITED` | overview 超出限流，附 `Retry-After` |
| 500 | `QUERY_FAILED` | — | 查询/聚合失败（导出失败同样 500，绝不返回只有表头的 CSV） |
| 503 | `META_UNAVAILABLE` | `RANGE_ALL_REQUIRES_SOURCE_MIN_DAY` | `range=all` 但 `analytics_meta` 不可用 |

### 10.5 限流与缓存

- overview 按主体分桶的进程内滑动窗口（60s）：匿名按可信客户端 IP 哈希 30 次/分钟；reader 及其他非 author 角色按用户 id 30 次/分钟；author 60 次/分钟；admin/super_admin 豁免。限流在缓存读取之前执行（命中缓存也计数），不同 scope 的桶互不共享。
- drilldown/export 除上述认证与 step-up 外没有额外限流；响应头统一 `Cache-Control: private, no-store`、`Vary: Authorization, X-Admin-Step-Up`、`X-Content-Type-Options: nosniff`，避免中间缓存把 admin 视角回给匿名用户。
- 服务端另有 30 秒 TTL 结果缓存，键包含完整查询、权限 scope、查询规划与数据版本；不同 scope 永不共享缓存。

### 10.6 隐私与公开可见性

- 公开国家热度只给离散等级：`max(views, visitorDays) < 5` 不披露；5–49 `low`、50–499 `medium`、≥500 `high`。不返回精确国家级计数、城市或无依据的「其他国家」数值桶。
- `topDevices` 只在非 public scope 返回（author 及以上）；public scope 为 `null`，不是 0 或空数组。
- 响应不含 `visitor_hash`、IP、UA、完整 referrer 或原始访问记录；`interactions` 仅在可按文章收敛时返回（带非 postId 的其他筛选时为 `null` 且 `availability.interactions=false`）。

### 10.7 CSV 导出

- 只导出当前查询的**聚合行**，列固定为 `dimension,key,label,views,visitorDays`，前置 `#` 注释行（range/timezone/filters/coverage/generatedAt/口径说明）。
- 每次最多 **10000 行**：超出时截断并返回 `X-Truncated: true`、`X-Exported-Rows: <实际行数>`；文件名 `analytics-<range>-<yyyymmdd>.csv`。
- 转义遵循 RFC 4180（逗号/引号/换行加引号、内部引号翻倍），并防公式注入：以 `= + - @ TAB CR` 开头的**字符串**单元格前置单引号（数字不加，避免破坏数值列）。
- 1y/all 的导出按 §10.2 受限（`POLICY_LIMITED` / `CROSS_FILTER_REQUIRES_RAW`），不生成对象行；调用方不能把它当成「无数据」，也不应绕过限制去请求原始记录。
- 导出失败必须 500 `QUERY_FAILED`，不允许返回「只有表头」的 CSV 让调用方误以为 0 行。
