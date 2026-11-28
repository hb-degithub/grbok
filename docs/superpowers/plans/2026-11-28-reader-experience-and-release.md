# 博客阅读体验与发布可靠性实施计划

> 执行时可使用 `executing-plans` 按批次推进。每节的复选框对应可单独验证、可独立回退的交付物；**本文件为完整实施计划与验收设计，实施阶段再逐项勾选。**

**目标**　让读者打开页面就能直接看到标题与文章列表、搜索不漏高相关旧文章、登录和章节分享后能准确回到原位置，同时补齐自动发布、加密备份恢复、跨版本上线、本地/CI 一致性、离线错误处理与静态缓存的发布可靠性闭环。

**与前一份计划的分工与协同顺序**
- [后端可靠性与响应速度计划](./2026-11-28-backend-reliability-and-performance.md) 负责数据正确性、数据库查询与服务端接口；本计划负责读者实际经过的页面路径、渲染吞吐与发布/恢复保障。
- **跨计划复用边界**：列表投影沿用原计划第 14 项，首页复用计数沿用第 15 项，详情作者读取沿用第 16 项，搜索全文索引决策沿用第 18 项。涉及同一接口或字段的改动合并交付一次。
- **建议总执行顺序**：
  1. **发布前置保障（上线原计划 A 批前必做）**：优先完成 **O1（自动发布制品路径校准）** 与 **O2（加密备份隔离恢复演练与手册统一）**，再上线原计划的“发文、撤稿、评论复审”（A1–A5）。
  2. **第一批读者体验（独立可交付）**：**R1 标题首帧可见**、**R2 列表首屏直出**、**R3 搜索先相关性排序再截取**。
  3. **第一批性能基线项（与原计划并发推进）**：**P1 热门文章 SSR 渲染缓存**（减少 Node 主线程同步 CPU 占用）与原计划第 11 项收藏计数优化（缩短 SQLite 写事务），两者均有可复测本地基线。
  4. **第二批阅读与回访闭环**：**R4 动态 sitemap 与 RSS**、**R5 登录后回跳原位置**、**R6 稳定章节链接与文末下一篇**、**R7 归档总数/分页/错误态**。
  5. **第三批编辑取舍与其余保障**：**R8 首页首屏精选（可衡量实验）**，以及随对应发布一并落地的 **O3 跨版本上线检查**、**O4 本地/CI 与 PB 版本对齐**、**O5 离线 API 与静态缓存分流**。

---

## 一、评审发现追踪矩阵与已知基线

### 1.1 问题映射总览

| 编号 | 优先级 | 来源审查发现 | 涉及核心文件与行号 |
|---|---|---|---|
| **O1** | 高 | CI 上传到远端 `/tmp/`，SSH 解包却用 runner 侧 `${{ runner.temp }}`，且并发发布共用 `/tmp/dist_pkg` | `.github/workflows/test.yml:164-216`、`scripts/deploy-ssr.sh` |
| **O2** | 高 | 备份脚本强制产出 `.tar.gz.age`，两份恢复手册仍按明文 `.tar.gz` 编写；运维手册先 `mv _data` 后再解压到不存在的 `_data/` | `scripts/backup-pb-data.sh:116`、`docs/OPERATIONS_MANUAL.md:440-460`、`docs/pb-data-backup-restore.md:12,43-78` |
| **P1** | 高 | 文章数据缓存命中后，SSR 仍每次同步执行 Markdown 解析、高亮与 DOMPurify 净化 | `astro/src/pages/posts/[slug].astro:109-129`、`astro/src/lib/markdown.ts:523` |
| **O3** | 中高 | CD 仅部署 Astro，PB hooks/迁移需人工发布，缺少跨版本兼容检查与变更 API 冒烟 | `.github/workflows/test.yml:147-156` |
| **O4** | 中 | `Makefile` 的 `lint`/`pre-deploy` 隐藏错误并吞掉失败退出码；本地 Compose 使用 PB `0.22.21` 而生产为 `0.22.48` | `Makefile:33-34,55-56`、`docker-compose.local.yml:55` |
| **O5** | 中 | SW 对离线 `/api/*` 返回 `200 text/html` 离线页；Caddy 将 1 年 `immutable` 缓存覆盖到了固定文件名 | `astro/public/sw.js:51-55`、`Caddyfile:251-260` |
| **R1** | 高 | 详情页标题与返回链接包在初始 `opacity: 0` 的 `ScrollReveal` 中，无 JS 或慢网时标题不可见 | `astro/src/pages/posts/[slug].astro:137-185,212`、`astro/src/components/ui/ScrollReveal.tsx:32-45` |
| **R2** | 高 | 文章列表首屏只有骨架，无 JS 时看不到任何文章链接，开启 JS 后还要等视口+水合再发请求 | `astro/src/pages/posts/index.astro:28-30`、`astro/src/pages/tags/[slug].astro`、`astro/src/pages/index.astro`、`astro/src/components/posts/PostList.tsx:92` |
| **R3** | 高 | 搜索先按 `-published_at` 截断前 `limit=10` 条，再算相关性分数，导致精确命中标题的旧文章被挤出候选集 | `pb_hooks/search_api.pb.js:57-126`、`astro/src/components/search/SearchModal.tsx` |
| **R4** | 中 | 本地 sitemap 仅 22 个静态 URL（无真实文章、却含 `/posts/demo/`、`/offline/`、`/reset-password/`）；无 RSS 发现链接；RSS 故障返回 `200` 空订阅且缺失 `content` 兜底字段 | `astro/astro.config.mjs:96`、`astro/src/layouts/BaseLayout.astro:99`、`astro/src/pages/feed.xml.ts:32-50`、`Caddyfile` |
| **R5** | 中 | 文章页登录入口仅跳 `/login`，普通读者登录后回首页，丢失当前文章与评论/互动位置 | `astro/src/components/comments/LoginRequiredNotice.tsx:38`、`astro/src/components/posts/PostActions.tsx`、`astro/src/components/auth/PasswordLoginForm.tsx:96`、`astro/src/components/auth/MagicLinkForm.tsx` |
| **R6** | 中 | 目录使用按序号生成的 `heading-N`，点击拦截默认行为不更新 URL 且忽视减少动态效果；文末缺少下一篇/相关文章 | `astro/src/components/posts/TableOfContents.tsx:79-123`、`astro/src/pages/posts/[slug].astro:119-129,222-231`、`astro/src/lib/related-posts.ts` |
| **R7** | 中 | 归档硬截断 `perPage=500` 却显示为全站总数，异常被 `catch {}` 吞掉并展示“暂无归档文章”，年份分组依赖运行时时区 | `astro/src/pages/archive.astro:20-50` |
| **R8** | 低（产品取舍） | 首页首屏最突出内容为请求链路而非文章阅读入口 | `astro/src/components/home/HomeHero.astro:28`、`astro/src/pages/index.astro` |

### 1.2 已知本地基线与测量口径纠正
- **分页口径纠正**：`usePosts` 默认 `perPage = 10`，但真实线上入口中 `/posts/` 显式使用 **`12` 篇/页**、首页显式使用 **`6` 篇/页**。后续所有列表传输字节、接口 P95 与首卡可见时间基准必须按真实入口（首页 6 篇、列表/标签页 12 篇）采集，不再按默认的 10 篇统计。
- **阅读路径基线**（本地构建 + 阅读夹具 + 390px Chromium）：关闭 JS 时 `/posts/` 仅展示骨架文案“正在加载文章”；详情页 `<h1>` 虽存在于 HTML，但父容器 `ScrollReveal` 为 `opacity: 0`；本地 sitemap 含 22 个 URL（含 `/posts/demo/`、`/offline/`、账号流程页，不含真实 PB 文章）。
- **渲染耗时基线**：含 30 个短代码块、5,730 字符的合成文章，调用 `renderMarkdown()` 预热后 15 次渲染中位数为 **16.08 ms**（单机同步函数耗时，线上首字节与并发收益需在 P1 压测时另行实测）。
- **离线 API 基线**：使用实际 `astro/public/sw.js` 处理器与缓存的 `/offline/` 复现，离线访问 `/api/*` 返回 `200 text/html`，导致前端在 JSON 解析阶段报错而非识别断网。

---

## 二、排期与阶段门禁

| 批次 | 交付内容 | 进入下一步的依据（硬门禁） |
|---|---|---|
| **发布前置** | **O1** 自动发布制品路径对齐、**O2** 加密备份隔离恢复演练与手册统一 | 测试机连续发布 A → B → 回退 A 均命中预期提交；独立新卷完成 `.tar.gz.age` 解密、SQLite 校验、PB 0.22.48 启动并验证文章+附件可读 |
| **第一批（读者核心）** | **R1** 标题首帧可见、**R2** 列表首屏直出、**R3** 搜索先排序再截取（各自独立提交） | 关闭 JS 可直接从 `/posts/?page=2` 进入文章且标题/正文立即可见；“1 篇旧文标题精确命中 + 12 篇新文正文命中”中旧文排进前列 |
| **第二批（收录与回访）** | **R4** 动态 sitemap 与 RSS、**R5** 登录回跳原操作位、**R6** 稳定章节锚点与文末下一篇、**R7** 归档分页与故障态 | 发现文章（sitemap/RSS）、长文分享章节、登录返回评论/收藏、超 500 篇归档与故障重试全部可复现验证 |
| **第三批（重点与吞吐）** | **P1** SSR 渲染结果缓存、**R8** 首页首屏精选 | P1 接在 R6 最终正文+目录处理之后，同文重复请求零重渲染、改文立即生效、并发 TTFB P95 与内存受控；R8 复用 R2/轻量投影并有对比基线 |
| **工程与缓存收口** | **O3** 跨版本上线清单与冒烟、**O4** Makefile 与本地 PB 0.22.48 对齐、**O5** 离线 API 503 JSON 与 Caddy 静态缓存分流 | 可随对应批次落地，涉及配置项均通过 `docker compose config` 与真实浏览器 SW/响应头验证 |

---

## 三、发布前置保障（O1–O2，优先于重大后端/迁移上线）

### O1　自动发布制品路径对齐与串行切换

- **根因定位**：`.github/workflows/test.yml:165-191` 中 `Package SSR dist` 在 runner 侧写入 `$RUNNER_TEMP/dist_pkg.tar.gz`，`scp-action` 上传到远端 `/tmp/`，但 `ssh-action` 仍以 `PKG=${{ runner.temp }}/dist_pkg.tar.gz`（runner 本地路径）解包，远端不存在该路径会直接中断；且固定使用 `/tmp/dist_pkg`，并发发布时互相覆盖；同时 `test.yml:204` 未兼容降权后 `.env.ssr` 中的 `HOST=` 读取。
- **修改范围**：`.github/workflows/test.yml`、`scripts/deploy-ssr.sh`。
- **实施步骤**：
  - [ ] 在 `deploy` job 增加 GitHub Actions 串行锁：`concurrency: { group: deploy-production, cancel-in-progress: false }`，禁止两次生产发布同时写远端目录。
  - [ ] 为每次运行生成唯一发布标识 `RELEASE_ID="${GITHUB_SHA:0:12}-${GITHUB_RUN_ID}-${GITHUB_RUN_ATTEMPT}"`，在 runner 侧打包为 `dist_pkg-${RELEASE_ID}.tar.gz` 并生成 `dist_pkg-${RELEASE_ID}.sha256`。
  - [ ] 上传前在远端创建专属临时目录 `/tmp/blog-deploy-${RELEASE_ID}`（权限 `700`），`scp-action` 使用 `strip_components` 或显式统一路径将 `.tar.gz` 与 `.sha256` 传至同一目录，消除 `${{ runner.temp }}` 跨主机路径漂移。
  - [ ] 远端解包前先校验 `sha256sum -c`，校验失败立刻中止且不触碰生产目录；校验通过后直接调用 `/opt/hlydwz-blog/current/scripts/deploy-ssr.sh`（通过 `DIST_PKG_TAR` 传入专属压缩包路径），复用其原地 `rsync`（保 Caddy bind mount inode）、`root:astro` 权限收敛、`.env.ssr` 监听地址读取与 ESA 缓存清理逻辑。
  - [ ] 远端脚本通过 `trap` 在退出时仅清理本次 `/tmp/blog-deploy-${RELEASE_ID}`，绝不删除其他运行的临时目录；若生产机存在未完成发布，用 `flock /var/lock/blog-deploy.lock` 兜底串行化。
- **验收与回滚**：
  - [ ] 在测试机连续触发两次发布（提交 A → 提交 B → 回退至 A），确认两次运行互不删临时文件，最终 SSR HTML 引用的 `/_astro/*` 哈希静态资源与目标提交完全一致且均返回 `200`。
  - [ ] 故意破坏压缩包或校验和，确认发布在解包/切换前中止，线上旧版本不受影响。
  - [ ] 回滚路径：重跑上一个稳定提交的制品，或 `git revert` 工作流提交；不影响宿主机现网已运行版本。

### O2　加密备份隔离恢复演练与手册统一

- **根因定位**：`scripts/backup-pb-data.sh:116-137` 已按安全加固（R4）默认生成 `age` 加密包 `pb_data-YYYYMMDD-HHMM.tar.gz.age`（无公钥时 fail-closed），但 `docs/pb-data-backup-restore.md:12,43,57,74` 与 `docs/OPERATIONS_MANUAL.md:443-460` 仍按明文 `.tar.gz` 编写；且 `OPERATIONS_MANUAL.md:449-453` 先 `mv _data _data.old` 再直接 `tar -xzf ... -C .../_data/`（目标目录已被移走，必报错）且未清理残留 `-wal`/`-shm` 与校正属主。
- **修改范围**：`docs/pb-data-backup-restore.md`、`docs/OPERATIONS_MANUAL.md`、`scripts/backup-pb-data.sh`（如有必要补充校验注释/提示）。
- **实施步骤**：
  - [ ] **执行一次完整隔离恢复演练**（不触碰生产现网卷）：
    1. 使用测试库或生产备份流程生成真实 `.tar.gz.age` 加密包（记录源库文章数、附件样本 SHA-256、备份体积与时间点）。
    2. 创建独立临时目录/新 Docker volume（严禁覆盖线上 `blog_pb_data`），在其中执行 `age -d -i <私钥> <备份>.tar.gz.age | tar xzf - -C <新目录>`。
    3. 确认无残留 `data.db-wal` / `data.db-shm`，运行 `sqlite3 <新目录>/data.db 'PRAGMA integrity_check;'` 验证返回 `ok`，检查文件属主权限。
    4. 用与生产完全一致的 **PocketBase `0.22.48`** 镜像挂载该新卷及对应 `PB_ENCRYPTION_KEY` 启动隔离容器。
    5. 通过 API 读取指定文章内容，并通过 `/api/files/...` 下载一份 `storage/` 附件与原样本比对 SHA-256；检查日志无迁移或解密错误。
  - [ ] **负向演练**：分别用错误私钥和截断损坏的 `.tar.gz.age` 执行解密解包，确认在切换到目标卷前即以非零状态失败，原卷分毫未动。
  - [ ] **统一两份运维手册**：
    - 以演练通过的精确命令重写 `docs/pb-data-backup-restore.md` 第 1–6 节（涵盖加密 `.tar.gz.age` 主流程、明文兜底说明、解密前校验、先在新目录解包校验再停库交换或清空原目录保留挂载点、删除 `-wal`/`-shm`、权限校正与启动后验收清单）。
    - 精简并对齐 `docs/OPERATIONS_MANUAL.md:441-460`，消除 `mv _data` 后直接向不存在目录解压的缺陷，改为指向权威恢复步骤并保持命令完全一致。
    - 在手册中记录本次演练的实际数据：演练日期、PB 版本、测试包体积、总恢复用时（RTO）。
- **验收与回滚**：
  - [ ] 两份手册均不再出现“先移走 `_data` 再直接解压到 `_data/`”的错误命令，且主流程统一为 `.tar.gz.age` 解密恢复。
  - [ ] 演练记录完整归档，作为后续任何涉及 `pb_migrations/` 变更上线的放行前提。

---

## 四、第一批：先让读者看到、选到、搜到文章（R1–R3）

### R1　文章标题和正文首帧可见

- **根因定位**：`astro/src/pages/posts/[slug].astro:139-185` 将“返回文章列表”链接与 `<header class="post-hero">`（含 `<h1>`、摘要、作者、发布日期、封面）包裹在 `<ScrollReveal client:visible>` 中；而 `astro/src/components/ui/ScrollReveal.tsx:32-45` 初始渲染为 `initial={{ opacity: 0, y: 40 }}`，导致无 JS、脚本加载慢或水合延迟时，标题与返回链接完全透明（同时检查第 212 行 `<footer>` 外层的 `<ScrollReveal>`，避免无 JS 时评论区和文末导航也透明）。
- **修改范围**：`astro/src/pages/posts/[slug].astro`、`astro/src/components/ui/ScrollReveal.tsx`（及对应单测/E2E）。
- **实施步骤**：
  - [ ] 先在 `astro/e2e/sci-fi-site/` 新增无 JS 回归用例（`javaScriptEnabled: false`）：打开已发布文章，断言 `<h1>`、作者/日期、返回链接与正文均有可见边界框，且**从元素自身到 `<body>` 整条祖先链的 `getComputedStyle(el).opacity` 均大于 `0`**（避免仅断言 DOM 存在漏检透明父容器）。
  - [ ] 从 `astro/src/pages/posts/[slug].astro` 的返回链接、`<header class="post-hero">` 及 `<footer>` 外层移除初始透明的 `ScrollReveal` 包装；保留正文净化、`<h1>` 语义、作者信息、封面与现有 `404`/`503` 分支。
  - [ ] 审查 `ScrollReveal.tsx` 在全站其他关键阅读页面的使用；如需保留装饰入场动效，改为仅在客户端水合后渐进增强或仅用于非关键装饰块，确保 SSR 首帧与无 JS 环境下可读内容永不 `opacity: 0`。
- **验收与回滚**：
  - [ ] 在 390px 移动端与 1280px 桌面端分别验证：① 关闭 JS、② 慢速网络（延迟加载 JS）、③ `prefers-reduced-motion: reduce` 三种场景：标题、元信息、正文与文末导航首帧立即可读，水合前后标题位置无跳动（CLS 无退化）。
  - [ ] 独立提交，无需等待查询或缓存改造；回滚仅需 `git revert` 该提交。

### R2　服务端直出当前页文章，水合复用同一批数据

- **根因定位**：`astro/src/pages/posts/index.astro:30`（`perPage={12}`）、`astro/src/pages/tags/[slug].astro`、`astro/src/pages/index.astro`（`perPage={6}`）均把文章列表完全交给 `<PostList client:visible />` 客户端水合后再请求 PocketBase；关闭 JS 或在组件未入视口前只显示“正在加载文章”骨架。
- **修改范围**：`astro/src/pages/posts/index.astro`、`astro/src/pages/tags/[slug].astro`、`astro/src/pages/index.astro`、`astro/src/components/posts/PostList.tsx`、`astro/src/hooks/usePocketBase.ts`（新建服务端列表取数 helper 如 `astro/src/lib/posts-feed.ts`）。
- **实施步骤**：
  - [ ] 抽出同构/SSR 列表数据契约 `InitialPostFeed`：`{ items, page, perPage, totalPages, totalItems, tagSlug?, queryKey, error? }`。SSR 侧复用 `pbBaseUrl()` + `cachedFetchJson`、公开过滤 `status="published"`、轻量字段（对齐原计划第 14 项，未交付前先使用兼容投影）、稳定排序 `-published_at,-id`；真实口径固定为**首页 6 条、`/posts/` 与 `/tags/[slug]` 各 12 条**。
  - [ ] 在 `posts/index.astro`、`tags/[slug].astro`、`index.astro` 中于 SSR 阶段拉取 URL 对应页（`?page=N`，非法页码收敛到 `1`，越界页明确区分展示并给回第 1 页链接），将 `initialFeed` 传给 `PostList`（保留 `export default` 约定）。
  - [ ] 改造 `PostList.tsx`：
    - 首次渲染直接用 `initialFeed` 渲染文章卡片与真实 `<a href="/posts/<slug>">` 链接，不再先渲染空骨架；
    - 客户端首次 `useEffect` 比对当前查询条件与 `initialFeed.queryKey`，一致时直接复用、**不发重复请求**；
    - 仅当用户主动翻页、切换标签或点击失败重试时才发客户端请求，继续用请求序号（request sequence）阻止过期慢响应覆盖新页；
    - 独立列表页（`/posts/`、`/tags/[slug]`）的上一页、下一页与有限页码窗口使用带真实 `href="?page=N"` 的 `<a>` 链接，确保无 JS 也可正常翻页，有 JS 时平滑接管并同步 URL；首页嵌入列表保持原有首页 URL 约定；空数据、后端异常（`503`/重试）与越界页分别明确展示。
  - [ ] 扩充 `astro/e2e/sci-fi-site/reading-populated-pb-fixture.mjs`：构造至少 **13 篇已发布文章 + 1 篇草稿**。
- **验收与回滚**：
  - [ ] 无 JS 直接访问 `/posts/?page=2`：首份 HTML 即含第 2 页文章标题、正确链接与有效翻页 `href`，且不含草稿。
  - [ ] 开启 JS 访问 `/posts/?page=2`：监听网络日志确认水合后**零重复请求同一页**；点击翻页才触发客户端请求。
  - [ ] 对比实测（首页 6 篇、列表页 12 篇）：首张卡片可见时间与首页 TTFB；若首页附加 SSR 取数明显拖慢首页 TTFB，先独立发布 `/posts/` 与 `/tags/[slug]`，首页改为按实测决定。

### R3　先确定相关性，再截取搜索结果

- **根因定位**：`pb_hooks/search_api.pb.js:57-66` 先执行 `findRecordsByFilter('posts', postsFilter, '-published_at', limit, 0, {})`（默认 `limit=10`），仅在这 10 篇最新文章里打分排序（第 74–120 行）。当存在 10 篇以上正文提及某词的新文章时，标题精确命中的旧教程会被提前截掉，根本进不了候选集。
- **修改范围**：`pb_hooks/search_api.pb.js`、`astro/src/components/search/SearchModal.tsx`（及 PB 集成测试）。
- **实施步骤**：
  - [ ] 建立固定测试语料（真实 PB `0.22.48`）：1 篇较早的标题精确命中文章、12 篇较新的仅正文命中文章、2 篇同分同发布时间的文章、1 个匹配标签、1 篇标题命中的草稿。记录改动前 `limit=10` 的结果集、响应结构与查询耗时。
  - [ ] 改造 `pb_hooks/search_api.pb.js`（严守 JSVM 回调作用域与安全转义规则，保留 2026-11-16 渗透测试 `#29` 对 `\ % _ "` 的字面量匹配语义）：
    - 在截取前 `limit` 条**之前**完成相关性分级：`标题精确命中 > 标题包含 > 摘要包含 > 正文包含`；同级按 `published_at DESC, id DESC` 稳定排序。
    - 优先实现参数化 SQLite 查询（`LIKE {:pattern} ESCAPE '\'` + `CASE` 分级排序 + `LIMIT {:limit}`）或等价的“标题精确 → 标题包含 → 摘要包含 → 正文包含”分批查、按 ID 去重补齐至 `limit`；两者均须验证中文两字子串、`%`/`_`/`\` 字面量及 `status = 'published'` 过滤完全正确。
    - 明确标签（`tags`）与文章在最终 `results.slice(0, limit)` 中的槽位规则（例如文章与标签统一按分值+稳定次序合并，或在文档与契约中固定标签名额上限），保持现有响应字段（`results`, `total`, `query`）与 URL 不变。
  - [ ] 检查并更新 `astro/src/components/search/SearchModal.tsx`：前端与服务端最短输入长度（2 字符）对齐，不足时给明确提示；关键词变更、清空或关闭弹窗时用请求序号 / `AbortController` 使旧慢请求失效；确认上下键、`Enter`、`Escape` 与关闭后焦点返回正常。
- **验收与回滚**：
  - [ ] 在真实 PB `0.22.48` 验证：旧的标题命中文章稳居前列、草稿不出现、同分排序稳定、字面 `%`/`_` 不触发全表通配。
  - [ ] 复测常见词、稀有词与未命中词的查询 P95；若全表 `CASE` 排序开销高于预期，切换为“标题优先分批查、去重补齐”方案；是否引入 FTS5 仍按原计划第 18 项以真实流量决定。

---

## 五、第二批：收录、回访和长文阅读（R4–R7）

### R4　让发布与撤稿实时反映到 sitemap 和 RSS

- **根因定位**：
  - `astro/astro.config.mjs:96` 使用构建期 `@astrojs/sitemap`，因 SSR 站点无预渲染文章页，产出仅 22 个 URL（文章路径只有 `/posts/` 与 `/posts/demo/`，且收录了 `/offline/`、`/reset-password/`、`/verify-email/` 等非内容页）；
  - `astro/src/layouts/BaseLayout.astro:99` 缺少 RSS `<link rel="alternate" type="application/rss+xml" ...>` 自动发现标签；
  - `astro/src/pages/feed.xml.ts:32-40` 请求 PB 无超时且异常时返回 HTTP `200` 空订阅；第 33 行 `fields` 未选 `content`，导致第 50 行摘要缺失时的 `post.content.slice(0, 200)` 兜底永远为空串。
- **修改范围**：`astro/astro.config.mjs`、`astro/public/robots.txt`、`Caddyfile`、`astro/src/layouts/BaseLayout.astro`、`astro/src/pages/feed.xml.ts`、新增动态 sitemap 路由（如 `astro/src/pages/sitemap-index.xml.ts`、`astro/src/pages/sitemap-posts.xml.ts`、`astro/src/pages/sitemap-pages.xml.ts`）。
- **实施步骤**：
  - [ ] 核对 `astro/astro.config.mjs`、`robots.txt`、`Caddyfile` 与 `astro/dist/client/` 静态产物：移除或收口构建期会遮蔽 SSR 动态路由的 `sitemap-*.xml` 静态文件，保留已公开的 `/sitemap-index.xml` 入口地址。
  - [ ] 实现动态 sitemap：
    - 静态内容子地图（`/sitemap-pages.xml`）采用**显式公开内容白名单**（首页、`/posts/`、`/tags/`、`/archive/`、`/about/`、`/links/`、`/gallery/`、`/guestbook/`、`/projects/`、`/subscribe/`、`/status/`、`/stats/`），彻底排除 `/posts/demo/`、`/offline/`、`/blocked/`、`/login/`、`/register/`、`/forgot-password/`、`/reset-password/`、`/verify-email/`、`/confirm-email-change/`、`/admin/*`。
    - 文章子地图（`/sitemap-posts.xml`）分页遍历 PocketBase 全部 `status="published"` 文章（突破单页上限；总量超协议 50,000 上限时再分片），输出规范绝对 URL（基于 `site`）、正确 XML 转义与可信 `lastmod`（取 `updated || published_at`）。
    - 设置有界短 TTL 缓存（如 60–300s），PB 不可用时返回 `503` + `Cache-Control: no-store`，绝不把空地图缓存为 `200`；部署同步确认旧 `dist/client/sitemap-*.xml` 不会在 Caddy `file_server` 中遮蔽新 SSR 路由。
  - [ ] 在 `astro/src/layouts/BaseLayout.astro` 公共 `<head>` 中加入 `<link rel="alternate" type="application/rss+xml" title="胡巴的博客 RSS" href="/feed.xml" />`。
  - [ ] 加固 `astro/src/pages/feed.xml.ts`：
    - 为 PB 请求加 `AbortSignal.timeout(3000)`；
    - 区分“成功返回 0 篇”与“PB 故障”：故障时返回 HTTP `503` + `Retry-After` + `Cache-Control: no-store`（或带短上限 TTL 且遵守撤稿可见性的最近一次成功缓存，初版优先直接返回 `503` 避免泄露已撤稿文章）；
    - 修复摘要缺失回退逻辑：仅基于实际返回的字段（或在无摘要时以标题/轻量截断替代，不引用未请求的 `content` 字段）。
- **验收与回滚**：
  - [ ] 用 XML 解析器验证 `/sitemap-index.xml`、子地图与 `/feed.xml` 的合法性、规范域名和 `<link rel="alternate">` 存在性。
  - [ ] 在隔离 PB 验证 5 种状态：新发布文章出现、修改 `slug` 后旧 URL 消失/新 URL 出现、撤稿立即消失、真实 0 篇合法返回、PB 停机返回 `503`。
  - [ ] 经由 Caddy 实际请求 `/sitemap-index.xml` 与 `/sitemap-posts.xml`，确认命中最新 SSR 产物而非旧静态残骸。

### R5　登录后回到文章中的原操作位置

- **根因定位**：`astro/src/components/comments/LoginRequiredNotice.tsx:38` 等文章页登录入口硬编码跳转 `/login`，`astro/src/components/auth/PasswordLoginForm.tsx:96` 登录后调用 `getPostLoginRedirect(postLoginRole)` 将普通读者送回 `/`，中断了读者的评论/点赞/收藏流程。
- **修改范围**：`astro/src/lib/auth-redirect.ts`（或复用现有登录跳转模块）、`astro/src/components/comments/LoginRequiredNotice.tsx`、`astro/src/components/posts/PostActions.tsx`、`astro/src/components/comments/CommentForm.tsx`、`astro/src/components/comments/ReplyForm.tsx`、`astro/src/components/auth/PasswordLoginForm.tsx`、`astro/src/components/auth/MagicLinkForm.tsx`、`astro/src/pages/posts/[slug].astro`。
- **实施步骤**：
  - [ ] 在 `astro/src/pages/posts/[slug].astro` 为互动区与评论区设置稳定锚点（如 `id="post-actions"`、`id="comments"`）。
  - [ ] 抽出纯函数 `buildLoginRedirectUrl(currentLocation, targetHash?)` 与 `resolveSafePostLoginRedirect(rawRedirect, role)`：
    - 严格校验仅允许**站内相对路径**（必须以单个 `/` 开头，拒绝 `//`、`\`、协议头、`http:`/`javascript:` 以及 `/login`、`/register` 死循环），保留合法 query（如 `?page=2`）与受控安全锚点（`#comments`、`#post-actions` 等）；非法值一律回退默认落点。
  - [ ] 统一更新 `LoginRequiredNotice.tsx`、`PostActions.tsx`、评论/回复表单的登录链接，带上 `?redirect=<encodedPathAndHash>`。
  - [ ] 在 `PasswordLoginForm.tsx` 与 `MagicLinkForm.tsx`（含魔法链接回跳参数透传校验）共用同一回跳解析函数：普通读者存在合法站内 `redirect` 时回到该地址；直接访问 `/login` 保持默认落点；管理员仍强制走既有 TOTP / 二次认证流程。
  - [ ] 回到文章后仅定位并展示评论框/互动按钮，**绝不自动重放或自动提交**登录前的写操作，避免刷新重复提交。
- **验收与回滚**：
  - [ ] 单测覆盖开放重定向防护（`https://evil.com`、`//evil.com`、`/\evil.com`、`/login?redirect=...`、正常 `/posts/foo#comments`）。
  - [ ] 浏览器分别从文章评论区与收藏按钮点登录，验证成功返回同文对应锚点、取消/失败重试、直接访问 `/login` 默认跳回、刷新不重复提交，并跑通 `cd astro && npm run test:admin-auth`。

### R6　稳定的章节链接与文末下一篇

- **根因定位**：`astro/src/pages/posts/[slug].astro:119-129` 按递增序号生成 `heading-0`、`heading-1`（前面插入新小节会导致旧分享链接偏移）；`astro/src/components/posts/TableOfContents.tsx:79-123` 在点击时 `e.preventDefault()` 后只做 `scrollIntoView({ behavior: 'smooth' })`，既不更新地址栏 hash，也没有尊重 `prefers-reduced-motion`；文末第 222–231 行只有“返回文章列表”和“返回首页”，读完缺少继续阅读入口。
- **修改范围**：`astro/src/lib/markdown.ts`（或新抽出 `astro/src/lib/post-headings.ts`）、`astro/src/pages/posts/[slug].astro`、`astro/src/components/posts/TableOfContents.tsx`、`astro/src/lib/related-posts.ts`。
- **实施步骤**：
  - [ ] 从 `posts/[slug].astro` 抽出共享的正文标题解析与 ID 注入函数（同时供 P1 缓存复用）：
    - 按纯文本标题生成可读稳定 ID（保留中文、英文、数字与连字符，剥离行内 HTML/标点，空串回退 `section`），重名追加 `-2`、`-3`；
    - 记录旧序号映射或客户端兼容旧 `#heading-N` 片段自动定位，保证既有旧链接不断裂，且前插无关新章节后新格式链接仍指向原章节。
  - [ ] 改造 `TableOfContents.tsx`：
    - 无 JS 时 `<a href="#<id>">` 原生跳转可用；
    - 有 JS 点击时通过 `history.pushState(null, '', '#' + id)` 同步地址栏（支持复制链接与浏览器后退），根据 `window.matchMedia('(prefers-reduced-motion: reduce)').matches` 切换 `auto` / `smooth` 滚动；
    - 完整保留移动端折叠目录在 `handleMobilePanelExitComplete` 后再滚动的既有修复逻辑。
  - [ ] 文末导航升级（`posts/[slug].astro:222-231`）：
    - 优先按明确的系列顺序取下一篇已发布文章；无系列元数据时复用 `astro/src/lib/related-posts.ts` 基于共享标签选取 1 篇（或 1–2 篇）已发布候选，仅查有限候选与必要轻量字段（`id,title,slug,published_at`），绝不指向当前文章、草稿或已撤稿文章；
    - 无候选时优雅回退到既有“返回文章列表 / 返回首页”；推荐查询失败静默降级，绝不阻塞或影响正文渲染。
- **验收与回滚**：
  - [ ] 单测覆盖中文标题、行内代码、标点符号、重名标题去重、前插章节后锚点稳定及旧 `#heading-N` 兼容。
  - [ ] 浏览器分别在手机与桌面端验证：键盘操作章节、地址栏 hash 更新、复制链接新标签打开/刷新、浏览器后退、`prefers-reduced-motion` 生效；记录详情页新增查询数与 TTFB。

### R7　归档总数、分页与错误状态

- **根因定位**：`astro/src/pages/archive.astro:20-50` 写死 `perPage=500`（超 500 篇后更早文章永远不可达），却将 `posts.length` 展示为全站总数；`catch {}` 吞掉全部网络/PB 错误并显示“暂无归档文章”；且 `new Date(post.published_at).getFullYear()` 依赖服务器默认时区，跨年边界可能错分年份。
- **修改范围**：`astro/src/pages/archive.astro`（可抽纯分组/分页工具模块供单测）。
- **实施步骤**：
  - [ ] 明确站点时区 `Asia/Shanghai` 解析文章年/月归属，消除跨年 UTC 与东八区偏移错位。
  - [ ] 单独获取全站已发布文章真实 `totalItems` 与可用年份列表；归档页支持按所选年份分页（可分享 URL 如 `/archive?year=2026&page=1`，默认展示最新有文章的年份或全览首页并提供年份导航），排序固定为 `-published_at,-id`。
  - [ ] 显式区分 3 种 SSR 结果：
    1. 后端取数失败 → 设置 `Astro.response.status = 503`，渲染 `role="alert"` 错误提示与可点击重试入口，绝不显示“共 0 篇已发布文章”或“暂无归档文章”；
    2. 全站确有 0 篇已发布文章 → 展示真实空归档；
    3. 指定年份无文章 / 页码越界 → 展示该年份无文章提示并提供返回有效年份/第 1 页链接。
- **验收与回滚**：
  - [ ] 夹具覆盖：**501 篇以上**已发布文章、跨年 UTC 边界（如 `2025-12-31 18:00:00Z` 应归属 2026 年 1 月）、同时间戳稳定排序、含草稿（不计入总数）、模拟 PB 超时/失败。
  - [ ] 核对全站总数准确、第 501 篇最早文章可达、相邻页无重复无遗漏、故障恢复后刷新正常展示。

---

## 六、第三批：首页重点与详情渲染吞吐（P1、R8）

### P1　SSR 缓存已净化的正文 HTML 与目录

- **根因定位**：`astro/src/pages/posts/[slug].astro:109-129` 在文章 JSON 命中 `cachedFetchJson` 后，每次请求仍同步运行 `renderMarkdown()`（marked + highlight.js + KaTeX + DOMPurify）+ `stripDuplicateTitleHeading()` + 正则提取标题/注入 ID。实测 30 短代码块、5,730 字符合成文章预热后中位数达 **16.08 ms**，高并发直接挤占 Node 单线程事件循环。
- **修改范围**：新建 `astro/src/lib/markdown-cache.ts`、`astro/src/pages/posts/[slug].astro`、`astro/src/lib/markdown.ts`（含单测与基准脚本）。
- **实施步骤**：
  - [ ] 设计 SSR 专用、双维有界的渲染缓存（按 **R6 落地后的最终正文+目录流水线** 缓存 `{ safeHtml, headings, hasMermaid }`）：
    - **缓存键**：`${post.id}:${RENDERER_VERSION}:${sha256(post.title + '\0' + post.content)}`。用内容哈希而非 `post.updated`，防止浏览量 `views` 递增或无关元数据改动引发缓存抖动；升级净化规则、高亮配置或标题锚点算法时只需递增 `RENDERER_VERSION` 即可自动全量失效。
    - **权限与安全红线**：必须先完成 `post` 获取与 `status === 'published'` 校验后才允许查缓存；Markdown 异常退化为 `<pre>` 的失败结果绝不写入缓存。
    - **容量与内存边界**：同时限制最大条数（如 `MAX_ENTRIES = 128`）与最大累计字节数（如 `MAX_TOTAL_BYTES = 16 MiB`），采用 LRU 淘汰；单篇渲染产物超过单条上限（如 `512 KiB`）时跳过缓存、单次现算，避免巨型文章冲垮常驻内存。
  - [ ] 在 `posts/[slug].astro` 接入 `renderPostWithCache(post)`，保持所有既有 HTML 净化回归契约不变。
- **验收与回滚**：
  - [ ] 单元测试覆盖：同文重复请求只调用一次底层渲染器、改正文/改标题立即命中新缓存键、撤稿后绝不因旧缓存放行、`RENDERER_VERSION` 变更自动失效、超条数/超字节 LRU 淘汰、超长单文不入缓存、异常结果不入缓存。
  - [ ] 性能基准对比（30 代码块 / 5,730 字符夹具）：记录冷渲染 vs 热命中函数中位数、并发请求 `/posts/<slug>` 的 TTFB P95 与 Node 进程 RSS 内存峰值。
  - [ ] 回滚路径：仅移除缓存层调用即可零风险回退。

### R8　首页首屏精选作为可衡量的编辑选择

- **根因定位**：`astro/src/components/home/HomeHero.astro:28` 当前首屏视觉中心是实时请求链路图（`RequestPath`），具体文章被推至首屏以下，可能延长读者首次进入文章的路径。
- **修改范围**：`astro/src/components/home/HomeHero.astro`、`astro/src/pages/index.astro`。
- **实施步骤**：
  - [ ] 保留“轨道日志”的整体视觉识别与紧凑的状态入口链接（完整请求链路继续在 `/status/` 完整展示）。
  - [ ] 从已发布文章中选取 1 篇标记为精选（`is_featured = true`，按 `-published_at` 取最新）的文章在首屏展示：仅展示标题、最多两行摘要与明确阅读入口；若当前无精选文章，平滑回退到原首屏展示。
  - [ ] 复用 R2 / 首页轻量投影数据，**绝不为此额外拉取文章全文 `content`**。
  - [ ] 在 390px 手机端验证首屏精选标题换行、阅读按钮点击热区（≥44px）及向下浏览最新文章列表的衔接。
- **验收与回滚**：
  - [ ] 改前/改后对比记录：首页访问 → 文章入口点击率、首次打开文章耗时、LCP 与 CLS（若现有统计归因粒度不足或流量较小，辅以固定任务可用性测试并客观报告观察值，不做夸大结论）。
  - [ ] 独立提交，可单独回滚恢复原 `HomeHero.astro`。

---

## 七、工程一致性与线上防护收口（O3–O5）

### O3　前后端跨版本发布检查与冒烟契约

- **根因定位**：`.github/workflows/test.yml:147-156` 的 CD 仅自动发布 Astro SSR 产物，`pb_hooks/` 与 `pb_migrations/` 需人工上线；原计划中的排期字段（`scheduled_at`）、公开计数与本计划 R2/R3/R4 均横跨前后端，缺少跨版本发布清单时易在切换窗口暴露接口不兼容，而仅检查首页 `200` 无法发现 API 异常。
- **修改范围**：`.github/workflows/test.yml`、`scripts/deploy-ssr.sh`、发布清单模板（`docs/RELEASE_CHECKLIST.md` 或并入 `docs/OPERATIONS_MANUAL.md`）。
- **实施步骤**：
  - [ ] 建立每次发布的跨版本检查清单：强制列出本次前端依赖的 `pb_migrations/`、`pb_hooks/`、环境变量与新增/变更接口字段。
  - [ ] 固化 **Expand-and-Contract（先后端后前端）** 上线顺序：
    1. 先部署**向后兼容旧前端**的 PocketBase 迁移与 hooks；
    2. 在目标环境用**旧前端**验证核心页面与旧接口无回归；
    3. 再发布新前端；
    4. 待新前端稳定后再清理废弃字段/兼容分支。
  - [ ] 升级部署后冒烟脚本（`scripts/deploy-ssr.sh` 与 `test.yml` deploy 末尾）：除首页 `200` 外，至少校验 **1 条真实已发布文章详情页**（HTTP `200` 且含标题元素）与 **1 个本次变更/核心公开 API**（如 `/api/health`、`/api/search?q=...` 或 `/api/blog-stats` 的预期 JSON 结构），发现异常立即标红。
- **验收与回滚**：
  - [ ] 演练并验证三条路径：旧前端＋新后端、新前端＋新后端、仅回退前端（后端保持向后兼容）。

### O4　本地验收命令与 PB 版本和 CI/生产完全一致

- **根因定位**：
  - `Makefile:34` 执行 `cd astro && npx eslint src/ --ext .ts,.tsx 2>/dev/null || echo "⚠️ ESLint 未配置，跳过"`（项目使用 ESLint 9 扁平配置，`--ext` 参数报错但 stderr 被重定向、退出码被 `|| echo` 吞掉，导致 `make lint` 永远返回 0）；
  - `Makefile:56` 执行 `@bash security-check.sh || echo "⚠️ security-check.sh 执行失败"`，同样吞掉失败退出码；
  - `docker-compose.local.yml:55` 仍使用 `ghcr.io/muchobien/pocketbase:0.22.21`，与生产及安全回归脚本的 **`0.22.48`** 存在版本漂移。
- **修改范围**：`Makefile`、`docker-compose.local.yml`（及 README/本地启动说明）。
- **实施步骤**：
  - [ ] 修复 `Makefile`：
    - `lint` 改为直接执行 `cd astro && npm run lint`（移除 `--ext`、`2>/dev/null` 和 `|| echo`）；
    - `pre-deploy` 改为直接执行 `bash security-check.sh`（真实传播退出码）；
    - 补充 `check`（`cd astro && ALLOW_LOCALHOST_SITE=1 npm run check`）与 `test-auth`（`cd astro && npm run test:admin-auth && cd ../admin-auth && npm test`）目标，与 CI 门禁对齐。
  - [ ] 对齐 `docker-compose.local.yml:55` 的 PocketBase 版本至 **`0.22.48`**（与生产 `Dockerfile.pocketbase` / `scripts/build-pb-image.sh` 保持同一版本源，支持环境变量 `PB_LOCAL_IMAGE` 覆盖以便必要时显式测旧版），并在文档中补齐干净环境的镜像准备命令。
- **验收与回滚**：
  - [ ] 故意引入一处 ESLint 错误或触发 `security-check.sh` 失败项，验证 `make lint` 与 `make pre-deploy` **均返回非零退出码**且打印清晰诊断信息。
  - [ ] 运行 `docker compose -f docker-compose.local.yml config` 校验通过；在干净环境启动后检查容器 PB 版本确为 `0.22.48`，验证登录、评论与迁移应用正常。

### O5　离线 API 明确失败与静态资源缓存策略分层

- **根因定位**：
  - `astro/public/sw.js:51-55` 对 `/api/*` 请求执行 `fetch(e.request).catch(offlineResponse)`，`offlineResponse()` 命中缓存的 `/offline/` 返回 **`200 text/html`**；调用方误以为请求成功、随后在 JSON 解析阶段报陌生错误，甚至可能误导表单提交反馈；
  - `Caddyfile:251-260` 将 `Cache-Control: public, max-age=31536000, immutable` 笼统套用到全部 `*.js *.css *.png *.svg *.ico ...`，导致 `/favicon.svg`、`/favicon.ico`、`/world-zh.json`、`/pagefind/*` 等固定文件名资源被浏览器强缓存一年，更新同名文件后老访客长期看不到新版。
- **修改范围**：`astro/public/sw.js`、`Caddyfile`、`Caddyfile.local`（及对应 SW/Caddy 单测与 Playwright 离线用例）。
- **实施步骤**：
  - [ ] 修复 `astro/public/sw.js`：
    - 页面导航（`e.request.mode === 'navigate'`）继续保留 `offlineResponse()` 返回离线页；
    - `/api/*` 网络失败时**绝不返回 `/offline/` HTML**，改为返回明确的非 2xx 离线 JSON 响应：`status: 503`、`Content-Type: application/json; charset=utf-8`、`Cache-Control: no-store`、`{ ok: false, error: 'OFFLINE', message: '当前处于离线状态，请检查网络后重试' }`（并核查前端 `actionRequest`/表单对 503 离线 JSON 的文案展示，确保失败提交绝不显示成功）。
  - [ ] 分层改造 `Caddyfile`（及同步检查 `Caddyfile.local`）：
    - `@hashed_static`：仅匹配带内容哈希的构建产物（`/_astro/*`），保留 `Cache-Control "public, max-age=31536000, immutable"`；
    - `@fixed_static`：匹配固定路径静态资源（`/pagefind/*` 及根目录图标、图片、地图 JSON 等，排除 `/sw.js`、`/api/*`、`/_astro/*`），改用可重新验证策略（如 `Cache-Control "public, max-age=3600, must-revalidate"` 或 `public, max-age=0, must-revalidate` 配合 ETag 304），确保同名更新可及时生效。
- **验收与回滚**：
  - [ ] 在独立启用 Service Worker 的 Playwright 上下文中（现有阅读套件默认屏蔽 SW，需单开上下文）分别测试离线场景：① 打开页面显示离线页；② 离线加载文章/评论列表展示网络不可用提示而非 JSON 解析崩溃；③ 离线提交留言/评论明确提示失败且保留表单输入。
  - [ ] 发布两版同名图标（如 `/favicon.svg`）与两版哈希脚本（`/_astro/*.js`），用 `curl -I` 与真实浏览器验证：哈希脚本命中 `max-age=31536000, immutable` 且未变化时复用缓存；同名图标返回可重新验证响应头且更新后及时生效。
  - [ ] 运行 `docker compose -p blog config -q` 与 `caddy validate`；`sw.js` 与 `Caddyfile` 可各自独立回滚。

---

## 八、通用验收门禁与交付记录规范

- **核心路径审查与约束**：严格遵守仓库 `AGENTS.md`——修改核心路径前说明原因与影响范围；`astro/src/` 下所有 React 组件仅使用 `export default`；`pb_migrations/` 仅新增 `.js` 文件、禁用受限原生数组方法、提供 `down` 回滚或在变更前执行经 O2 验证的备份。
- **每批必跑命令**：
  - `cd astro && npm run lint && ALLOW_LOCALHOST_SITE=1 npm run check && ALLOW_LOCALHOST_SITE=1 npm run build`（生产发版使用 `PUBLIC_SITE_URL=https://hlydwz.com PUBLIC_POCKETBASE_URL=https://hlydwz.com` 并校验 `dist/client` 无 `localhost:8090`）；
  - `cd astro && npx vitest run`；
  - 涉及认证/后台或 `pb_hooks/` 时运行 `cd astro && npm run test:admin-auth` 与 `cd admin-auth && npm test`；
  - 读者路径使用 `cd astro && npx playwright test --config e2e/sci-fi-site/playwright.reading-populated.config.ts` 扩充夹具与断言（O5 离线用例另用启用 SW 的上下文）；
  - 涉及部署/反代配置时运行 `docker compose -p blog config -q`、`docker compose -f docker-compose.local.yml config -q` 与 `caddy validate`；涉及限流/安全钩子时在本地 PB `0.22.48` 实测登录与评论流程。
- **交付记录模板（每批必填 4 项）**：
  1. 变更前用户/运维可见现象（复现步骤与基线）；
  2. 变更后复现结果与通过的测试命令；
  3. 性能样本与环境（明确本地夹具 vs 生产实测，禁止混写）；
  4. 对应回退提交（`git revert`）或备份/制品回滚路径。
