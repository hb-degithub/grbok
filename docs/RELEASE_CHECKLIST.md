# 跨版本发布检查清单（前后端分开发布）

> 适用：Astro SSR 前端由 CI 自动发布，而 `pb_hooks/`、`pb_migrations/` 需要人工上线。
> 关联：`docs/superpowers/plans/2026-11-28-reader-experience-and-release.md` 的 O3；
> 冒烟契约：`scripts/deploy-ssr.sh`（`--smoke-only`）与 `.github/workflows/test.yml` 的 deploy 步骤。
> 用法：每次发布复制一份到发布单/PR，逐项填写；不适用的项写「不适用 + 原因」，不要留空。

## 0. 发布元信息

| 项 | 值 |
|---|---|
| 发布版本 / 目标提交 | |
| RELEASE_ID（CI 输出 `${GITHUB_SHA:0:12}-${GITHUB_RUN_ID}-${GITHUB_RUN_ATTEMPT}`） | |
| 回滚目标提交（上一稳定版本） | |
| 发布人 / 时间窗 / 观察期 | |
| 本次是否含后端（hooks / migrations）变更 | 是 / 否 |

## 1. 前端依赖面清单（必填）

> 目的：前端发布前，先把「这份前端依赖后端提供什么」写清楚。任何一项填「是」，
> 都必须先完成后端的 Expand 并确认旧前端仍然可用。

| 类别 | 本次内容（文件/字段/变量） | 旧前端是否仍可用 | 上线批次 |
|---|---|---|---|
| `pb_migrations/` | | | |
| `pb_hooks/` | | | |
| 环境变量 | | | |
| 接口字段（读/写） | | | |

### 1.1 `pb_migrations/`

- [ ] 列出本次新增/依赖的迁移文件与字段/索引：
- [ ] 新增字段是否可空或有默认值（旧前端不认识该字段也不会坏）：
- [ ] 是否重命名/删除字段（若是，必须走 Expand-and-Contract，本次只能 Expand）：
- [ ] 大表回填/建索引的耗时与锁表风险，是否需要在低峰执行：
- [ ] 回滚方式（`pb_data` 备份路径 / 恢复步骤 / 是否需要重建索引）：
- [ ] 若包含 `scheduled_at` 迁移：已按 [历史排期迁移清单](./scheduled-at-cutover.md) 盘点并迁移
      `draft + 未来 published_at` 的存量文章（新 cron 不再看 `published_at`）；

### 1.2 `pb_hooks/`

- [ ] 列出本次变更的 hook 文件与路由（`/api/...`）：
- [ ] 鉴权/限流/CSRF 相关变更是否影响旧前端的既有请求：
- [ ] 是否需要重启 PocketBase 才生效（`docker compose restart pocketbase`）：
- [ ] 失败模式：hook 抛错时返回的状态码与 JSON 是否与旧前端约定一致：

### 1.3 环境变量

- [ ] 新增/变更变量名、默认值、影响面（`astro/.env.ssr`、`docker-compose.yml`、systemd unit）：
- [ ] 是否必须与本次前端同批上线（若是，先在生产环境配好再发前端）：
- [ ] 生产机校验：`systemctl show -p Environment blog-astro-ssr`、`docker compose config`：

### 1.4 接口字段

- [ ] 新增字段（只增不删，旧前端忽略即可）：
- [ ] 变更字段（语义/类型/必填性），旧前端读取时的降级行为：
- [ ] 计划废弃字段与清理条件（新前端稳定 N 天后再 contract）：
- [ ] 相关公开 API 的响应示例（用于对照冒烟断言）：如 `/api/search?q=` 返回
      `{"results":[],"total":0,"query":""}` 结构。

### 1.5 前端产物

- [ ] 本次前端依赖的 SSR 运行时变量：`PB_SERVER_URL` / `HOST` / `PORT`：
- [ ] 静态资源哈希变化与 Caddy `/srv` 挂载是否一致：
- [ ] 旧静态页面化石（`index.html` 等）是否已确认不会回到 `astro/dist`：

## 2. Expand-and-Contract 上线顺序（先后端后前端，默认路径）

1. 先部署向后兼容旧前端的 PocketBase 迁移与 hooks（Expand：只新增字段/路由/兼容分支）。
2. 在目标环境用旧前端验证核心页面与旧接口无回归（首页、文章详情、搜索、评论、统计）。
3. 再发布新前端（CI deploy：制品校验 → 原地 rsync → 重启 SSR → 冒烟）。
4. 待新前端稳定后再清理废弃字段/兼容分支（Contract），并记录清理条件与日期。

> 反例：先发新前端会在这个窗口里让旧后端缺字段/缺路由，接口不兼容直接暴露给读者。
> 如果确实需要「前端先发」，本次清单必须在 §1 明确每个字段的后端兼容保证，并走三条演练路径（§6）。

## 3. 发布前检查（本机/CI 可复现）

```bash
bash -n scripts/deploy-ssr.sh
node --test scripts/tests/release-smoke/release-smoke.test.mjs \
            scripts/tests/o1-release-path-alignment.test.mjs
python3 -c "import yaml; yaml.safe_load(open('.github/workflows/test.yml'))"
docker compose config >/dev/null
```

- [ ] CI 全绿（`test-and-build` + `security-regression`）：
- [ ] `scripts/deploy-ssr.sh` 的 `DEPLOY_SCRIPT_SHA256` 与 workflow 的
      `EXPECTED_DEPLOY_SCRIPT_SHA256` 一致，且生产机已按 `install -m0755` 安装同版本：
- [ ] `pb_data` 备份已完成（含 `age` 加密包与恢复演练记录）：
- [ ] ESA 缓存清理权限/容器可用（`admin-auth` 容器内 `ESA_ACCESS_KEY_ID`）：

## 4. 部署与冒烟（硬门禁）

部署由 CI `deploy` job 执行；同一次发布包含两处冒烟，任一失败即本次发布变红：

1. `scripts/deploy-ssr.sh` 内联冒烟（部署动作的一部分）：拿到真实 HTTP 响应但不符预期 → 立即非零。
2. CI 独立步骤 `Post-deploy smoke: article page and public API`：调用
   `bash /opt/hlydwz-blog/current/scripts/deploy-ssr.sh --smoke-only`，严格模式，
   没有真实响应或不符预期都失败。

| 检查项 | 目标（仅本机回环） | 期望 |
|---|---|---|
| 首页 | `http://${SSR_HOST}:4321/` | HTTP 200 |
| 文章列表 | `http://${SSR_HOST}:4321/posts/` | HTTP 200 且能发现 `/posts/<slug>` 链接 |
| 文章详情 | `http://${SSR_HOST}:4321/posts/<slug>` | HTTP 200 且含 `<h1 class="post-title ...">` |
| 核心公开 API | `http://127.0.0.1:18080/api/search?q=` | HTTP 200 JSON：`results` 数组、`total` 数字、`query` 字符串，且无 `error` 字段 |

- [ ] 冒烟只发 GET、目标全部是本机回环（SSR :4321 / Caddy :18080），不经过 ESA/SafeLine，
      不写任何生产数据（`/api/track-view` 等写接口一律不调用）：
- [ ] 冒烟证据：`$SMOKE_EVIDENCE_DIR`（默认 `/tmp/blog-smoke-${RELEASE_ID}`）包含
      `*.body` / `*.headers` / `*.meta`，失败时保留并打印响应体前 20 行：
- [ ] 冒烟失败后**不要**自动回滚后端：先按证据判断是前端产物问题还是后端接口问题，
      再按 §5 处理。

## 5. 失败与回滚

### 5.1 只回退前端（后端保持向后兼容）

前提：后端已按 Expand 部署且向后兼容旧前端（§2 第 1 步已完成）。此时只需回退前端。

1. 记录当前线上版本与故障证据：`$SMOKE_EVIDENCE_DIR`、SSR 日志
   （`journalctl -u blog-astro-ssr -n 200 --no-pager`）。
2. 回退代码：`git revert --no-edit <本次前端提交>`，或检出上一稳定提交
   `git checkout <上一稳定提交>`（不改后端文件）。
3. 重新构建前端：`cd astro && npm run build`（**不要**把旧静态页面恢复进 `astro/dist`）。
4. 用上一版本制品重跑部署（保持同一套哈希闸门与锁）：
   `RELEASE_ID=<rollback-id> DIST_PKG_TAR=<上一版 dist_pkg.tar.gz> DIST_PKG_SHA256=<...>.sha256 \
    bash scripts/deploy-ssr.sh`
5. 重新冒烟：`SMOKE_EVIDENCE_DIR=/tmp/blog-smoke-rollback bash scripts/deploy-ssr.sh --smoke-only`。
6. 清理边缘缓存（`admin-auth` 容器内 ESA purge）并观察至少一个发布观察期：
   首页、文章详情、搜索、后台登录与评论。

> 只回退前端不会回滚数据库：因为本次后端只做 Expand（只增不删），旧前端在新后端上仍然可用。
> 这也是必须坚持 §2 顺序的原因——否则「只回退前端」会变成「前后端一起回滚」。

### 5.2 何时不能只回退前端

- 后端做了 Contract（删除/重命名字段、改接口语义），或迁移不可逆且已写入新数据；
- 新前端写入的数据旧前端无法解析（例如新增必填字段）。

此时按 §5.3 走数据库回滚，并同时回退前后端到同一稳定提交。

### 5.3 数据库回滚（仅在前端回退不足时）

1. 停止写入：`docker compose stop pocketbase`（避免回滚期间产生新数据）。
2. 按 `docs/pb-data-backup-restore.md` 用加密备份恢复 `pb_data` 卷，校验 SQLite
   `PRAGMA integrity_check` 与文章/附件可读。
3. 启动并验证：`docker compose up -d pocketbase`，`/api/health` 200，核心页面冒烟通过。
4. 记录本次数据丢失窗口（备份时间点 → 停止写入时间）并通知相关人员。

## 6. 验收演练（三条路径，发布前在测试机各走一次）

- [ ] 路径 A：旧前端 + 新后端 —— 旧前端核心页面与旧接口无回归（Expand 生效）。
- [ ] 路径 B：新前端 + 新后端 —— 完整冒烟通过（首页/文章详情/公开 API）。
- [ ] 路径 C：仅回退前端 —— 按 §5.1 回退前端后冒烟仍通过，后端保持新版本。

每条路径记录：执行时间、冒烟输出、证据目录、结论（通过/失败原因）。
路径 A/C 是「后端向后兼容」的直接证据；缺失任一条，本次发布不允许进入 Contract 阶段。

## 7. 发布后记录

- [ ] 实际发布提交 / RELEASE_ID / 冒烟结论：
- [ ] 观察期内异常与处理：
- [ ] Contract 清理项的计划日期与负责人：
- [ ] 本清单需要修订的地方（下次发布前更新模板）：
