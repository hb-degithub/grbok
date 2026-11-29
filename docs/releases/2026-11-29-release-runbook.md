# 发布运行手册 · 2026-11-29（读者体验 + 后端可靠性）

- 目标提交：`fee26e81b473938ed4ba8bed5e6db12168f8e96b`（`main`，本地；相对上次基线 `dbf576a` 共 59 个提交）
- 合并前安全引用：`backup/main-pre-merge-20261129`（`dbf576a`）
- 发布类型：**后端先行 + 前端后发**（Expand-and-Contract）。前端依赖本次新增的 hooks/迁移，顺序不可颠倒。
- 状态：**准备完成，等待执行**。本文件只描述步骤；未对生产执行任何写操作、未推送。

---

## 0. 本次发布的运行面变更

### 0.1 数据库迁移（2 个，均新增，可空且向后兼容）

| 迁移 | 内容 | 回滚 |
|---|---|---|
| `pb_migrations/20261129130000_add_posts_scheduled_at.pb.js` | `posts.scheduled_at`（可空）+ `(status, scheduled_at)` 索引 | down 删字段/索引；**会丢失排期值**，回滚前先导出清单 |
| `pb_migrations/20261129163000_public_comments_require_visible_parent.pb.js` | 公开评论视图要求父评论可见 | down 恢复旧视图 |

### 0.2 PocketBase hooks（20 个文件）

- 新增：`pb_hooks/lib/comment_moderation.js`、`pb_hooks/tag_summary.pb.js`
- 修改：`guard_post_fields`、`public_author`、`search_api`、`scheduled_publish`、`validate_comment`、`validate_guestbook`、`send_email_comment`、`lib/comment_actions_lib`、`lib/ai_comment_worker`、`lib/ai_admin`、`lib/comment_verification`、`lib/mail_outbox`、`lib/mail_archive`、`lib/mail_archive_auth`、`lib/account_retention`、`lib/analytics_query`、`lib/monitor_lib`、`lib/post_actions_lib`
- 行为影响：作者发文恢复、排期/撤稿分离、回复深度与父链、编辑复审、AI 并发一致性、验证码与邮件入队同事务、归档/保留事务化、收藏计数、状态摘要、统计聚合、标签汇总、搜索分级与失败语义、作者名片合并。

### 0.3 Caddy（1 个文件，**前端发布后再 reload**）

- 新增 `@ssr_sitemap_and_feed`：`/sitemap-index.xml`、`/sitemap-*.xml`、`/feed.xml` 显式走 SSR，旧静态残骸无法遮蔽。
- 静态缓存分层：`/_astro/*` 保持 immutable；固定路径资源（`/pagefind/*`、根图标/图片/地图 JSON 等）改 `max-age=3600, must-revalidate`；`/sw.js` 继续 no-store。
- **注意**：Caddyfile 由 git 更新后不会自动生效；必须显式 validate + reload。若在旧前端仍在服务时 reload，`/sitemap*.xml` 会短暂返回 404（旧前端没有这些 SSR 路由），因此 reload 放到前端发布之后。

### 0.4 前端（Astro SSR 产物，由 CI 发布）

- 首页/列表/标签 SSR 直出、登录回跳、稳定章节与下一篇、归档分页、sitemap/RSS、首页精选、作者名片、离线 API 503 JSON、缓存失效竞争等。
- 产物必须重新构建；不要复用旧 `dist`。

### 0.5 脚本 / CI

- `scripts/deploy-ssr.sh`：版本 `2026-11-29.1`，新增文章详情与 `/api/search` 冒烟、`--smoke-only`；CI 用规范化 SHA-256 只读比对。
- `.github/workflows/test.yml`：deploy 作业新增 post-deploy smoke；`DEPLOY_ENABLED=true` 才发布。
- 无新增环境变量（`.env`/`.env.ssr` 不需要改）。

---

## 1. 发布前本地证据（本次已实跑）

```bash
cd /home/hb/个人博客
git status --short --branch          # 干净；main = fee26e8
bash -n scripts/deploy-ssr.sh        # OK
node --test scripts/tests/o1-release-path-alignment.test.mjs   # 12/12
node --test scripts/tests/release-smoke/*.test.mjs             # 20/20
python3 -c "import yaml; yaml.safe_load(open('.github/workflows/test.yml'))"  # OK
docker run --rm -v "$PWD/Caddyfile:/etc/caddy/Caddyfile:ro" caddy:2.8.4-alpine \
  caddy validate --config /etc/caddy/Caddyfile --adapter caddyfile   # Valid
npm --prefix astro test             # 137 files / 1649 tests
npm --prefix admin-auth test        # 245 pass / 1 skip
ALLOW_LOCALHOST_SITE=1 npm --prefix astro run build                  # OK
# 部署脚本规范化哈希必须等于 CI 登记值：
sed '/^DEPLOY_SCRIPT_SHA256="[a-f0-9]\{64\}"$/d' scripts/deploy-ssr.sh | sha256sum
# → ec3c3b94eb88bcfbc2eb4c071b80dee042d75df13d3de866171117689d7d9ee9
```

Playwright（合并前同树）：主套件 214 通过 / 242 设计性跳过 / 0 失败；R2 18、阅读有数据 33+3、sitemap/RSS 4、登录回跳 10+2、归档 10、首页精选 5、离线 5、章节 7+1。

---

## 2. 生产前置检查（只读）

```bash
ssh <deploy-user>@<host>
cd /opt/hlydwz-blog/current

# 2.1 目录与版本：必须是预期代码目录（是否为 git checkout 决定 3.1 用哪种方式）
git rev-parse --is-inside-work-tree 2>/dev/null && git rev-parse HEAD || echo 'NOT_A_GIT_CHECKOUT'
docker ps --format '{{.Names}}\t{{.Status}}' | grep -E 'blog-(pocketbase|caddy|admin-auth)'
systemctl is-active blog-astro-ssr
command -v bash flock sha256sum rsync tar curl
test -w /var/lock && echo 'lock writable'
df -h /opt /var/lib/docker
```

- CI secrets 必须已配置：`SSH_HOST`、`SSH_USER`、`SSH_PRIVATE_KEY`（可选 `SSH_PORT`）、`SSH_KNOWN_HOSTS`、`SSH_FINGERPRINT`。
- 仓库变量：发布前 `DEPLOY_ENABLED` 必须为 **false**（避免推 main 时 CI 抢在后端之前发前端）；后端验证通过后再改为 true 并触发前端。
- 生产机需已安装本次 `scripts/deploy-ssr.sh`（哈希与 CI 登记一致），否则 CI 会在触碰生产前 fail-closed。

---

## 3. 备份（必须先做）

```bash
# 3.1 记录当前线上版本
cd /opt/hlydwz-blog/current
git rev-parse HEAD 2>/dev/null | tee /tmp/blog-release-prev.txt || echo 'no-git' | tee /tmp/blog-release-prev.txt

# 3.2 加密备份 pb_data（权威流程：docs/pb-data-backup-restore.md）
sudo bash scripts/backup-pb-data.sh        # 产物与日志按手册记录；确认包大小与 sha256
# 记录：备份文件名、大小、sha256、私钥位置（私钥不得放生产机同一目录）

# 3.3 前端产物快照（用于快速回滚）
cp -a dist "dist.pre-$(date +%Y%m%d-%H%M%S)" && ls -d dist.pre-*

# 3.4 记录当前 Caddy 配置哈希
sha256sum Caddyfile | tee /tmp/blog-caddy-prev.sha256
```

**不在备份完成前执行任何部署步骤。**

---

## 4. 阶段一：后端先行（旧前端继续服务）

### 4.1 同步后端文件到生产

若 `/opt/hlydwz-blog/current` 是 git checkout：

```bash
cd /opt/hlydwz-blog/current
git fetch origin main
git checkout fee26e81b473938ed4ba8bed5e6db12168f8e96b
git status --short   # 只允许 .env / data 等未跟踪文件
```

若不是 git checkout，用可信构建机 rsync/scp 本次变更文件（保持目录结构）：

```
pb_migrations/20261129130000_add_posts_scheduled_at.pb.js
pb_migrations/20261129163000_public_comments_require_visible_parent.pb.js
pb_hooks/（0.2 列出的 20 个文件）
scripts/deploy-ssr.sh      # 若尚未安装本次版本
Caddyfile                  # 先复制但不 reload
```

**不要**在本阶段更新 `dist/`、不要重启 SSR、不要 reload Caddy。

### 4.2 重启 PocketBase 并确认迁移

```bash
docker restart blog-pocketbase
sleep 5
docker ps --filter name=blog-pocketbase
curl -s http://127.0.0.1:8090/api/health
docker logs --tail 50 blog-pocketbase | grep -iE 'migrat|error' || true
```

预期：容器 healthy；日志无迁移错误；旧前端页面仍 200。

### 4.3 后端验证（旧前端 + 新后端）

```bash
# 新 hooks 已生效
curl -s -o /dev/null -w 'tag-summary=%{http_code}\n' 'http://127.0.0.1:18080/api/public/tag-summary?page=1'
curl -s 'http://127.0.0.1:18080/api/collections/posts/records?perPage=1&filter=status%3D%22published%22&expand=author' \
  | head -c 600        # 期望 expand.author 含 id/name/avatar，且无 email/role
curl -s 'http://127.0.0.1:18080/api/search?q=%E7%BC%93%E5%AD%98&limit=5' \
  | head -c 600        # 期望 results[] / total / query，无 error
# 旧前端仍可用
curl -s -o /dev/null -w 'home=%{http_code}\n' http://127.0.0.1:4321/
```

### 4.4 历史排期盘点（依赖 `published_at` 的存量草稿）

按 [docs/scheduled-at-cutover.md](../scheduled-at-cutover.md) 第 1–3 节盘点并分类；只迁移运营确认的 A 组。**未盘点就依赖新排期，存量未来草稿会静默停止发布。**

---

## 5. 阶段二：前端发布 + Caddy 切换

### 5.1 推送 main 并确认 CI

```bash
# 本地（确保阶段一已通过）
git push origin main
# 等待 GitHub Actions：
#   - test-and-build 通过
#   - security-regression 7 个 suite 全绿
# 此时 DEPLOY_ENABLED=false，deploy 作业应处于 skipped。
```

### 5.2 触发前端发布

把仓库变量 `DEPLOY_ENABLED` 设为 `true`，然后二选一触发：

- **推荐**：推送一个空提交触发流水线（部署作业随 push 运行）

  ```bash
  git commit --allow-empty -m "chore(release): deploy 2026-11-29" && git push origin main
  ```

- 或按 `docs/deploy-guide.md` 在本机/可信构建机手动执行 `scripts/deploy-ssr.sh`（需要 `DIST_PKG_TAR`、`DIST_PKG_SHA256`、`RELEASE_ID`）。

部署作业会：唯一 RELEASE_ID → 上传+校验制品 → 生产机安装脚本哈希校验 → flock 串行 → 解包校验 → rsync 原地更新 dist → 重启 `blog-astro-ssr` → ESA purge → 首页/文章/API 冒烟。

**失败即停**：不要绕过哈希/flock/冒烟；按 CI 输出定位，生产目录不会被回滚，必要时按第 7 节处理。

### 5.3 前端验证（Caddy 仍为旧配置）

```bash
curl -s -o /dev/null -w 'home=%{http_code}\n' http://127.0.0.1:4321/
curl -s http://127.0.0.1:4321/posts | grep -o 'post-title' | head -1
# 选一条真实已发布文章验证作者名片 SSR（应含作者名，且浏览器不请求 /api/public/authors）
```

### 5.4 Caddy 切换（前端就绪后再做）

**重要（单文件 bind mount）**：`./Caddyfile` 是单文件挂载。用 `install`/`scp` 覆盖文件会
换掉 inode，容器仍读到旧文件（`docker exec blog-caddy sha256sum /etc/caddy/Caddyfile`
与宿主机不一致），此时 `caddy reload` 也是旧配置。必须**重启 Caddy 容器**重新解析挂载：

```bash
cd /opt/hlydwz-blog/current
# 1) 用新文件本身校验（docker exec 读的是容器内旧 inode，不能用来校验新文件）
docker run --rm -v "$PWD/Caddyfile:/etc/caddy/Caddyfile:ro" caddy:2.8.4-alpine \
  caddy validate --config /etc/caddy/Caddyfile --adapter caddyfile
# 2) 重启让单文件挂载重新指向新 inode
docker restart blog-caddy
# 3) 确认容器内与宿主机一致后再验收
sha256sum Caddyfile
docker exec blog-caddy sha256sum /etc/caddy/Caddyfile
curl -s -o /dev/null -w 'sitemap-index=%{http_code}\n' http://127.0.0.1:18080/sitemap-index.xml
curl -s -o /dev/null -w 'sitemap-posts=%{http_code}\n' http://127.0.0.1:18080/sitemap-posts.xml
curl -s -o /dev/null -w 'feed=%{http_code}\n'          http://127.0.0.1:18080/feed.xml
curl -sD - -o /dev/null http://127.0.0.1:18080/favicon.svg | grep -i '^cache-control'
```

预期：三份 200；`/sitemap-posts.xml` 含已发布文章；`favicon.svg` 为
`public, max-age=3600, must-revalidate`（不再是 immutable）。

---

## 6. 阶段三：发布后验收

```bash
cd /opt/hlydwz-blog/current
# 内置冒烟（只读、回环、GET）：首页 + 真实文章 + /api/search 结构
bash scripts/deploy-ssr.sh --smoke-only
echo "smoke exit=$?"
```

补充人工核对：

- [ ] 首页 200，精选文章标题可见，最新列表 SSR 直出
- [ ] `/posts` 200，翻页链接可点，卡片阅读时长非全 1 分钟
- [ ] 文章详情 200：作者名/头像、目录锚点（新 slug + 旧 `#heading-N` 均可用）、文末相关文章
- [ ] `/tags` 200：总数、前三篇、零篇标签、分页
- [ ] `/archive` 200：真实总数、年份分页、跨年分组正确
- [ ] 评论回复 2–5 层成功，第 6 层拒绝；编辑评论后回到待审
- [ ] 留言提交显示「已提交，等待审核」，管理员可直接发布
- [ ] 搜索：2 字中文、标题精确优先、`% _ \ "` 字面量不报错、`total` 为完整匹配数
- [ ] sitemap/RSS：发布/撤稿 60s 内反映；PB 故障返回 503（不是 200 空地图）
- [ ] 离线：断网后 `/api/*` 返回 503 JSON，页面仍可读离线页；表单失败保留输入
- [ ] 旧客户端（缓存中的旧 SW）刷新后拿到新 `sw.js`（no-store）
- [ ] 日志：`docker logs blog-pocketbase` 无 hook 报错；`journalctl -u blog-astro-ssr` 无 500 峰值
- [ ] 监控：搜索 P95、SSR 5xx、PB 错误率 30 分钟观察窗

---

## 7. 回滚

按阶段回退，不要一次性全退。

### 7.1 前端回滚（最快）

```bash
cd /opt/hlydwz-blog/current
rsync -a --delete dist.pre-<时间戳>/ dist/
systemctl restart blog-astro-ssr
curl -s -o /dev/null -w '%{http_code}\n' http://127.0.0.1:4321/
```

或用同一 deploy 作业重新发布上一个提交的产物（将 `DEPLOY_ENABLED` 保持 true，revert 或推送空提交指向旧版本不可行时，走本机 `deploy-ssr.sh`）。

### 7.2 Caddy 回滚

```bash
git checkout <prev-commit> -- Caddyfile   # 或从备份恢复
docker exec blog-caddy caddy validate --config /etc/caddy/Caddyfile --adapter caddyfile
docker exec blog-caddy caddy reload  --config /etc/caddy/Caddyfile --adapter caddyfile
```

旧前端 + 旧 Caddy 保持一致；不 reload 即沿用内存中的旧配置。

### 7.3 后端回滚

```bash
cd /opt/hlydwz-blog/current
git checkout <prev-commit> -- pb_hooks pb_migrations Caddyfile
docker restart blog-pocketbase
# 仅在确认要撤销 schema 时（会丢 scheduled_at 值，先导出清单）：
docker exec blog-pocketbase /usr/local/bin/pocketbase migrate down 1 --dir /pb_data --migrationsDir /pb_migrations
docker exec blog-pocketbase /usr/local/bin/pocketbase migrate down 1 --dir /pb_data --migrationsDir /pb_migrations
```

- 视图迁移 down 后，父评论隐藏时其子回复会重新成为可见孤儿（旧行为）；优先保留视图迁移，只回退 hooks。
- 数据损坏/迁移失败：按 [docs/pb-data-backup-restore.md](../pb-data-backup-restore.md) 用第 3.2 节备份恢复，恢复前先停库、按手册校验。

### 7.4 全量回退

```bash
# 代码
git checkout backup/main-pre-merge-20261129   # 或 revert 发布提交
# 数据
# 按 docs/pb-data-backup-restore.md 恢复第 3.2 节备份
```

---

## 8. 已知风险与观察项

| 风险 | 说明 | 缓解 |
|---|---|---|
| 搜索 P95 | B18 在 5000 篇合成语料实测未命中 p95 193–205ms（开发机）；生产规模/流量未知 | 发布后观察 `/api/search` P95；超阈值按 [docs/search-index-decision.md](../search-index-decision.md) 触发条件评估 |
| 存量未来排期 | 新 cron 只看 `scheduled_at`；旧 `draft + 未来 published_at` 不再自动发布 | 第 4.4 节盘点迁移；未迁移前不要依赖排期 |
| sitemap/RSS 503 | PB 故障时返回 503 而非空地图（有意契约） | 监控 5xx；恢复后 60s 内自动恢复 |
| 固定资源 1h 缓存 | `/favicon.*`、`/pagefind/*` 等同名更新最多 1h 生效 | 强刷或等待；`/_astro/*` 不受影响 |
| 评论视图收紧 | 父评论退回待审时，其子回复一并不可见 | 审核通过父评论即恢复；不是数据删除 |
| PB 版本 | 本次 hooks 绑定 PB 0.22.x（`requestInfo` 语义） | 本次窗口内不要升级 PB；升级前复核 R5/A1 相关 hook |
| 离线 503 | 老客户端仍可能缓存旧 `sw.js` | `sw.js` no-store + 刷新一次即可接管；观察 24h |
| 部署脚本哈希 | 生产机脚本与 CI 登记不一致会 fail-closed | 第 2 节先安装并核对哈希 |
| 数据库/卷 | 未在真实 Docker volume 演练恢复 | 第 3.2 节备份 + O2 手册；发布窗口外单独演练 |

---

## 9. 发布完成判定

- CI `test-and-build`、`security-regression` 全绿，deploy 作业成功，`deploy-ssr.sh --smoke-only` exit 0。
- 第 6 节人工清单全部勾选，30 分钟观察窗无新增 5xx/hook 报错。
- 记录：发布提交、RELEASE_ID、备份文件 sha256、排期迁移清单、冒烟证据目录。
- 若任一硬门禁失败：停止后续阶段，按第 7 节分阶段回滚并记录原因。
