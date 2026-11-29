# 历史排期迁移清单（A2 上线前必做）

- 对应变更：`pb_migrations/20261129130000_add_posts_scheduled_at.pb.js`（新增可空 `scheduled_at`）
- 对应钩子：`pb_hooks/scheduled_publish.pb.js`（只发布 `draft + scheduled_at <= now`）
- 适用：升级前依赖 `status=draft + published_at 在未来` 实现“定时发布”的存量文章。
- 原则：**新 cron 只看 `scheduled_at`，不再看 `published_at`**。未迁移的存量未来排期草稿会静默停止发布，必须在上线窗口内人工盘点并迁移。

## 1. 盘点（只读，先备份）

```bash
# 生产：先按 docs/pb-data-backup-restore.md 做一次加密备份，再执行盘点。
docker exec blog-pocketbase sh -lc \
  'sqlite3 /pb_data/data.db "SELECT id, slug, status, published_at, scheduled_at FROM posts WHERE status = \"draft\" AND published_at > datetime(\"now\") ORDER BY published_at;"'
```

记录输出并归档到发布单。没有未来 `published_at` 的草稿不受影响。

## 2. 分类处置

| 分组 | 判定 | 处置 |
|---|---|---|
| A. 明确要定时发布 | `draft` + 未来 `published_at`，运营确认保留 | 执行第 3 步迁移到 `scheduled_at` |
| B. 不应再发布 | 已放弃 / 已被取代 | 保持 `draft`；清空 `published_at`，避免误导后续盘点 |
| C. 历史时间已过 | `draft` + 过去 `published_at` | **不要**自动搬入 `scheduled_at`；按内容决定手工发布或放弃 |

## 3. 迁移到 scheduled_at（逐篇确认后执行）

```bash
# 示例：仅对发布单里确认的 id 执行；时间沿用原 published_at（UTC 存储）。
docker exec blog-pocketbase sh -lc \
  'sqlite3 /pb_data/data.db "UPDATE posts SET scheduled_at = published_at, published_at = \"\", updated = datetime(\"now\") WHERE id = \"<POST_ID>\" AND status = \"draft\";"'
```

迁移后无需重启：cron 下一分钟按 UTC 比较 `scheduled_at` 发布一次，发布时把
`scheduled_at` 写回 `published_at` 并清空 `scheduled_at`。

## 4. 验证

```bash
# 排期字段与状态分布
docker exec blog-pocketbase sh -lc \
  'sqlite3 /pb_data/data.db "SELECT status, COUNT(*) FROM posts WHERE scheduled_at != \"\" GROUP BY status;"'
# 到点后：GET /api/collections/posts/records?filter=(slug=\"<SLUG>\") 应返回 published，且 scheduled_at 为空。
# RSS / sitemap / 归档只应出现 published 文章。
```

## 5. 回滚

- 代码回滚：`git revert 4339926`（旧 cron 重新按 `published_at` 判定）。
- schema 回滚：迁移的 down 会删除字段与索引；**执行前必须导出 `scheduled_at` 清单**，否则该列的值随列丢失。
- 回滚窗口内不要同时回退前端与后端；按 `docs/RELEASE_CHECKLIST.md` 的 Expand-and-Contract 顺序执行。
