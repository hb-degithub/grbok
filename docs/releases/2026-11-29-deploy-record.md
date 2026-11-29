# 发布记录 · 2026-11-29（读者体验 + 后端可靠性）

- 状态：**已部署并验收通过**
- 目标提交：`7d6d616`（`main`，包含运行手册 `7889412`、CI 门禁修复 `7d6d616`）
- 发布方式：**后端先行的手动发布**（CI 部署作业因 `DEPLOY_ENABLED` 未启用而跳过，改用手动路径）
- 发布人：AI agent（经用户明确授权“开始部署”）
- 运行手册：[2026-11-29-release-runbook.md](./2026-11-29-release-runbook.md)

---

## 1. CI 结果

| 项目 | 结果 |
|---|---|
| Test & Build（run `46254466408`，`7d6d616`） | ✅ success |
| security-regression × 7（baseline/relation/mail/login/comments/fields/abuse） | ✅ 全部 success |
| Deploy to production | ⏭️ skipped（仓库变量 `DEPLOY_ENABLED` 未设为 true） |

首次推送（`7889412`）暴露两个**早于本次分支**的 CI 门禁漂移（上次 CI 只测到 `e321df6`）：

1. Lint 5 个 `no-useless-assignment` 错误（R5 的 `auth-redirect.ts`）→ 修正为确定赋值。
2. security `fields` 套件两处断言与 2026-11-27 安全加固冲突：
   - 举报只允许“已通过且未删除”的评论 → 测试先由管理员批准目标；
   - `comment_reports.createRule` 已收紧为必须登录 → 匿名举报改为断言被拒绝；
   - 验证码发送改为“登录本人邮箱”的合法路径（旧用例无 comment_id 且匿名，落入反枚举分支）。

修复提交 `7d6d616` 后 CI 全绿。

## 2. 发布前保护措施

| 项目 | 值/位置 |
|---|---|
| 加密 pb_data 备份 | `/opt/hlydwz-blog/backups/predeploy-20261129-183717/pb_data/predeploy-20261129-1837.tar.gz.age` |
| 备份 sha256 | `74da775d308439e00c5bf6c18dae5519050718c812b7ee9c0cf93a5107f37fcd`（服务器与本机一致） |
| 备份验证 | age 解密成功、`PRAGMA integrity_check` = `ok` |
| 本机离线副本 | `~/.blog-backup/predeploy-20261129/`，私钥 `~/.blog-backup/predeploy-20261129.key`（权限 600） |
| 代码回滚快照 | `/opt/hlydwz-blog/backups/predeploy-20261129-183717/code-snapshot.tar.gz`（pb_hooks/pb_migrations/Caddyfile/deploy-ssr.sh） |
| 前端回滚快照 | `/opt/hlydwz-blog/current/dist.pre-20261129-185702` |
| Git 回滚引用 | `backup/main-pre-merge-20261129`（`dbf576a`） |

## 3. 后端先行

- 同步 22 个文件（20 个 hooks + 2 个迁移）+ Caddyfile + 新版 `deploy-ssr.sh`；
  逐文件 sha256 与本地一致（聚合 `c55799d85cf4167367fec07c894ae40658d127af1d9f414f85648fb74575a99c`）。
- 部署脚本规范化哈希与 CI 登记一致：`ec3c3b94…9ee9`。
- `docker restart blog-pocketbase` → health 200，无迁移错误；`_migrations` 从 109 → **111**（两条新迁移均记录）。
- 新公开评论视图已生效：SQL 含 `parent.status = "approved"` 条件。
- 新接口验证：`/api/public/tag-summary` 200；`/api/search` 返回 `query/results/total`；
  `/api/public/authors/<admin-id>` 200 且只含 `id/name/avatar`。
- 旧前端在同步后仍正常（SSR 首页 200）。
- 历史排期盘点：`draft + 未来 published_at` = **0 条**，`scheduled_at` 非空 = **0 条**，无需迁移。

## 4. 前端发布（手动、走加固脚本）

- 构建参数与 CI 一致：`PUBLIC_SITE_URL=https://hlydwz.com`、`PUBLIC_POCKETBASE_URL=https://hlydwz.com`；
  已校验 client bundle 不含 `localhost:8090`/`127.0.0.1:8090`。
- 制品：`dist-manual-20261129105650.tar.gz`（8.2M），sha256 `d94e47bf…9b06`。
- 执行：`RELEASE_ID=manual-20261129105650 DIST_PKG_TAR=… DIST_PKG_SHA256=… bash scripts/deploy-ssr.sh`
  - sha256 校验 → **flock 串行** → 解包 → rsync 原地更新 `/srv` 与 `dist` → 重启 `blog-astro-ssr`
  - 冒烟：首页 200、真实文章页 200 且含 `post-title`、`/api/search` 结构符合预期
  - ESA 缓存清理：15 条 URL，TaskId `1781037937983560`
- 新 `dist/server/entry.mjs` sha256：`34fba2c1eb4a7b0b34dcff91d3d7e2b476f14ffc52388305cc04853ce3da552a`。

## 5. Caddy 切换（含单文件挂载事故与修正）

- 新 Caddyfile 复制到 `/opt/hlydwz-blog/current/Caddyfile` 后：
  - `caddy validate`（**用宿主机文件**在一次性容器里执行）通过；
  - `docker exec blog-caddy` 内看到的仍是 **11-27 旧文件**（单文件 bind mount 换 inode 后不跟随）；
  - 因此首次 `caddy reload` 实际仍是旧配置（favicon/pagefind 仍 immutable）。
- 修正：`docker restart blog-caddy` 重新解析挂载；容器内与宿主机 Caddyfile sha256 一致
  （`4c5ededd4ac1939917e860a9054a2c4981a3a2278d5105ff2afce10c5aa036e1`）。
- 最终缓存头（源站直连实测）：
  - `/_astro/*.js` → `public, max-age=31536000, immutable`
  - `/favicon.svg`、`/pagefind/pagefind.js` → `public, max-age=3600, must-revalidate`
  - `/sw.js` → `no-cache, no-store, must-revalidate`
- 运行手册已补充该挂载坑与正确步骤。

## 6. 公网验收（https://hlydwz.com）

| 路径 | 状态 |
|---|---|
| `/` | 200 |
| `/posts` | 200 |
| `/posts/markdown-code-blocks-demo` | 200 |
| `/tags` | 200 |
| `/archive` | 200 |
| `/sitemap-index.xml` | 200 |
| `/sitemap-posts.xml` | 200，含真实已发布文章 URL（`/posts/markdown-code-blocks-demo` 等） |
| `/feed.xml` | 200 |
| `/api/search?q=缓存` | 200，返回 `query/results` |

- 生产 `deploy-ssr.sh --smoke-only`：**exit 0**，证据 `/tmp/blog-smoke-final`。
- 服务状态：`blog-astro-ssr` active、`blog-pocketbase`/`blog-caddy`/`blog-admin-auth` healthy。

## 7. 已知问题 / 后续

1. **生产备份仍是旧明文脚本**（`/opt/hlydwz-blog/scripts/backup-pb-data.sh`，8 月版，无 age）。
   新加密脚本要求服务器有 `age` 与公钥；本次未改（避免发布窗口内破坏每日备份）。
   后续单独完成：安装 age、配置公钥、切换到 `.tar.gz.age`、验证恢复。
2. `DEPLOY_ENABLED` 未启用：本次为手动发布；若后续改走 CI，需配置该变量与 SSH secrets，
   CI 会执行同一套哈希/锁/flock/冒烟门禁。
3. 生产已发布文章的 `author` 指向已被删除的用户 `m6wrhm085aqg3k4`：
   作者名片按设计不出（`/api/public/authors/<id>` 404），属既有数据问题，不是本次回归。
   需要运营决定是否清理/重新指派作者。
4. `Ops config gate` 的 `check-admin-routes.ps1` 因 O5 拆分 `@static` 失败；
   已更新为校验 `@hashed_static`/`@fixed_static` 并禁止旧 `@static` 复活；本地 8 项 Ops 检查全部 PASS。
5. 生产搜索 P95、ESA/雷池边缘缓存行为、真实 Docker 卷恢复仍需持续观察/演练。

## 8. 回滚（如需）

1. 前端：`rsync -a --delete /opt/hlydwz-blog/current/dist.pre-20261129-185702/ /opt/hlydwz-blog/current/dist/ && systemctl restart blog-astro-ssr`
2. Caddy：恢复 `predeploy-…/code-snapshot.tar.gz` 中 `Caddyfile` → `docker restart blog-caddy`
3. 后端：恢复快照中的 `pb_hooks`/`pb_migrations` → `docker restart blog-pocketbase`；
   如需撤销 schema，先导出 `scheduled_at` 清单再 `pocketbase migrate down`。
4. 数据：按 [pb-data-backup-restore.md](../pb-data-backup-restore.md) 使用本次加密备份恢复。
5. 代码：`git checkout backup/main-pre-merge-20261129`（或 revert 发布提交）。
