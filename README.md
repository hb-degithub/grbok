# 胡巴的博客

基于 Astro 7 SSR + PocketBase 0.22.48 + Caddy 的个人技术博客与观测站系统（域名：`hlydwz.com`）。

## 技术栈

- **前端框架**: Astro 7 (`@astrojs/node` standalone SSR) + React 19 + TailwindCSS 4（「轨道日志」明暗双主题）
- **后端/数据**: PocketBase `0.22.48`（自建补丁镜像 `pocketbase:0.22.48-hlydwz`，SQLite + Auth + API + JSVM Hooks）
- **内部网关**: `admin-auth`（Node.js >=22 ESM，Docker 内网 `:8787`，负责 Nodemailer SMTP 发信、MaxMind GeoLite2 查询与 ESA 缓存刷新）
- **反向代理**: Caddy 2.8.4-alpine（公网 `:80` + 宿主机回环 `:8080` 管理隧道）
- **边缘防护**: 阿里云 ESA + SafeLine WAF
- **部署架构**: systemd (`blog-astro-ssr`) + Docker Compose

## 目录结构

```text
个人博客/
├── docker-compose.yml       # 生产环境 Docker 编排 (caddy / admin-auth / pocketbase)
├── docker-compose.local.yml # 本地开发 Docker 编排
├── Caddyfile                # 生产 Caddy 配置 (:80 公网 / :8080 管理隧道 / img 域)
├── Caddyfile.local          # 本地 Caddy 配置
├── astro/                   # Astro 7 SSR 前端项目
│   ├── src/                 # 源码 (components / layouts / hooks / lib / pages / styles / types)
│   └── package.json
├── admin-auth/              # 内部 Node 网关服务 (SMTP / GeoLite2 / ESA)
├── pb_hooks/                # PocketBase 服务端 Hooks (.pb.js + lib/*.js)
├── pb_migrations/           # PocketBase 数据库迁移脚本 (*.pb.js)
├── tests/                   # 跨平台配置门禁、共享 PB 测试装置与集成测试
├── scripts/                 # 部署 (deploy-ssr.sh)、加密备份 (backup-pb-data.sh) 与校验脚本
└── docs/                    # 运维手册、架构与发布记录
```

## 本地开发

```bash
# Linux/macOS
chmod +x start-local.sh && ./start-local.sh

# Windows
start-local.bat

# 手动控制 Docker
docker compose -f docker-compose.local.yml --env-file .env.local up -d

# 启动前端开发服务器
cd astro && npm run dev
```

本地 PocketBase 后台地址: `http://localhost:8090/_/`（生产环境必须通过 SSH 隧道 `ssh -L 18081:127.0.0.1:18081 root@<server>` 访问 `http://127.0.0.1:18081/_/`）。

### 本地 PocketBase 镜像（与生产同源）

本地 compose 默认使用与生产一致的自建安全补丁镜像 `pocketbase:0.22.48-hlydwz`
（生产见 `docker-compose.yml`，构建脚本 `scripts/build-pb-image.sh`）。该 tag 不在任何公共
registry 上，干净环境必须先构建一次：

```bash
bash scripts/build-pb-image.sh 0.22.48                    # 产出 pocketbase:0.22.48-hlydwz
docker compose -f docker-compose.local.yml --env-file .env.local up -d
```

#### 干净环境首次启动：先 bootstrap 系统表

PocketBase 0.22.x 在**全新数据目录**上会先执行迁移、再创建系统表 `_collections`，因此空卷直接
`up` 会让 PB 容器退出（0.22.21 与 0.22.48 行为相同，属既有行为）：

```text
Error: Failed to apply migration 001_init_blog_collections.pb.js: SQL logic error: no such table: _collections (1)
```

首次启动先做一次两阶段 bootstrap（只初始化系统表，不挂载 `pb_migrations`）：

```bash
# 1) 初始化系统表：看到 "Server started at http://0.0.0.0:8090" 后 Ctrl-C
docker run --rm -v blog_pb_data_local:/pb_data pocketbase:0.22.48-hlydwz

# 2) 再启动本地栈，迁移会正常应用
docker compose -f docker-compose.local.yml --env-file .env.local up -d
```

校验镜像与运行版本：

```bash
docker inspect -f '{{.Config.Image}}' blog-pocketbase-local          # pocketbase:0.22.48-hlydwz
docker exec blog-pocketbase-local /bin/pocketbase --version          # pocketbase version 0.22.48
docker inspect -f '{{.State.Health.Status}}' blog-pocketbase-local   # healthy
```

需要显式验证旧版行为时，用 `PB_LOCAL_IMAGE` 覆盖镜像（不改默认值，也不影响生产）：

```bash
PB_LOCAL_IMAGE=ghcr.io/muchobien/pocketbase:0.22.21 \
  docker compose -f docker-compose.local.yml --env-file .env.local up -d
```

校验本地编排与镜像版本（O4 回归也覆盖这两条）：

```bash
docker compose -f docker-compose.local.yml config -q
docker compose -f docker-compose.local.yml config | grep 'image:'
```

### 本地校验命令（与 CI 硬门禁一致）

| 命令 | 实际执行 | 对应 CI 步骤（`.github/workflows/test.yml`） |
| --- | --- | --- |
| `make lint` | `cd astro && npm run lint` | Lint |
| `make check` | `cd astro && ALLOW_LOCALHOST_SITE=1 npm run check` | Check（CI 用 `PUBLIC_SITE_URL` 生产域名） |
| `make test` | `cd astro && npx vitest run` | Run unit tests |
| `make test-auth` | `cd astro && npm run test:admin-auth` + `cd admin-auth && npm test` | Admin auth lifecycle tests / Admin-auth tests |
| `node --test tests/engineering/ops-config-gate.test.mjs` | 跨平台安全配置门禁 | Ops config security gate |
| `make e2e` | `cd astro && npx playwright test` | 按需本地执行 |
| `make pre-deploy` | `bash security-check.sh` | 部署前安全检查（失败即阻断） |

以上目标都真实传播退出码：任一依赖失败时 `make` 返回非零，不再打印“跳过”后返回 0。
可用 `make -n <target>` 预演实际命令。

O4 与跨平台配置门禁回归：

```bash
node --test tests/engineering/o4-local-parity.test.mjs tests/engineering/ops-config-gate.test.mjs tests/offline-cache/caddy-cache-policy.test.mjs
# 若本机 make 不在 PATH：MAKE=/path/to/make O4_REQUIRE_MAKE=1 node --test tests/engineering/o4-local-parity.test.mjs
```

## 生产部署

### 标准化 SSR 部署脚本（`scripts/deploy-ssr.sh`）

生产环境运行 Astro SSR（`blog-astro-ssr` systemd 服务监听 `:4321`），构建产物仅含 `dist/client`（静态资产）与 `dist/server`（服务端入口），**不包含预渲染 HTML 页面**。

**重要红线**：
1. **严禁删除重建挂载目录（如 `rm -rf dist`）**：Docker bind mount 依赖宿主机目录 inode，删除重建会导致 Caddy `/srv` 悬空全站 404；必须通过 `deploy-ssr.sh` 内部的 `rsync -a --delete` 原地更新。
2. **更新 `Caddyfile` 后需 `docker restart blog-caddy`**：单文件 bind mount 换 inode 后仅 `caddy reload` 不会读到新文件。
3. **涉及数据库迁移前必须先执行 `scripts/backup-pb-data.sh`**：生成 `age` 加密备份（`.tar.gz.age`）并确认恢复路径可用。

#### 标准发布步骤

```bash
# 1. 本地构建生产 SSR 制品（确认 client bundle 不含 localhost:8090）
cd astro && PUBLIC_SITE_URL=https://hlydwz.com PUBLIC_POCKETBASE_URL=https://hlydwz.com npm run build && cd ..

# 2. 打包 client + server 并生成 sha256 校验文件
tar -czf dist_pkg.tar.gz -C astro/dist client server
sha256sum dist_pkg.tar.gz > dist_pkg.tar.gz.sha256

# 3. 上传至生产机专属临时目录并执行加固部署脚本（含 sha256 校验、flock 串行、原地 rsync、重启 SSR 与冒烟校验）
RELEASE_ID="<release-id>" DIST_PKG_TAR="/tmp/blog-deploy-<id>/dist_pkg.tar.gz" \
  DIST_PKG_SHA256="/tmp/blog-deploy-<id>/dist_pkg.tar.gz.sha256" \
  bash /opt/hlydwz-blog/current/scripts/deploy-ssr.sh
```

详见 [docs/OPERATIONS_MANUAL.md](docs/OPERATIONS_MANUAL.md) 与 [docs/releases/2026-11-29-release-runbook.md](docs/releases/2026-11-29-release-runbook.md)。

## 功能特性

### 前台
- 文章列表、详情（Markdown / highlight.js / KaTeX / 按需 Mermaid）、归档、标签筛选
- 服务端相关性全文搜索（`/api/search`）
- 响应式布局与明暗双主题（「轨道日志」设计系统）
- 登录与邮箱验证后的嵌套评论系统（审核、编辑复审、举报、点赞）、文章点赞与收藏
- 留言板、相册、友链、项目展示、公开访问统计观测站（2D/3D 地理视图）与系统运行状态页
- 动态 RSS（`/feed.xml`）与动态 Sitemap（`/sitemap-index.xml`）

### 后台
- 仪表盘、文章管理（含定时发布 `scheduled_at`、版本历史、AI 辅助写作）
- 评论/留言审核（含 AI 辅助审核）、标签、媒体库、相册、友链、公告、用户管理
- 分析下钻与 CSV 导出、站点监控、邮件管理中心、ESA 缓存管理、安全审计日志

### 安全
- 公网 `:80` 封死 `/_`、`/api/admins`、`/_image*` 及残余 `%xx` 编码；PB 后台仅走 `:8080` SSH 隧道
- 管理员 TOTP 二次验证（Step-up 凭证签发与校验单一收口于 `pb_hooks/lib/admin_step_up.js`）
- 持久化登录/评论/接口限流、可信代理真实 IP 解析与 ALTCHA PoW 防刷
- SSR + CSR 双端 DOMPurify XSS 净化与强制 `age` 加密数据库备份

## 文档

- [运维手册](docs/OPERATIONS_MANUAL.md) — 生产拓扑、备份恢复与故障处理
- [发布手册](docs/releases/2026-11-29-release-runbook.md) — 跨版本发布与验收流程
- [PocketBase 数据结构](docs/pocketbase-schema.md) — 数据库集合说明
- [迁移验证](docs/migration-validation.md) — 数据库迁移验证步骤
- [管理员认证加固运维手册](docs/admin-auth-hardening-runbook.md) — TOTP 绑定、恢复与回滚

## 许可

私有项目
