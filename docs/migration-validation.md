# PocketBase 迁移验证

生产 PocketBase 运行在自建安全补丁镜像 `pocketbase:0.22.48-hlydwz`（由 `scripts/build-pb-image.sh` 构建，`docker-compose.yml` 引用；muchobien 镜像线止于 0.22.32，缺少 0.22.48 的 CVE-2026-82410 panic-DoS 修复），所以最终验证应在 Linux 服务器或等价 Docker 环境、并且用**同一个镜像**执行。

## 服务器验证命令

在项目根目录执行：

```bash
bash scripts/verify-pocketbase-migrations-linux.sh
```

脚本会：

1. 创建 `/tmp/blog-pb-migration-verify.*` 临时验证目录。
2. 先用空迁移目录启动一次 `POCKETBASE_IMAGE` 指定的镜像（必须与生产同源，见下），初始化 PocketBase 系统表。
3. 停止 bootstrap 容器后，用同一个临时 `pb_data` 挂载当前 `pb_migrations`。
4. 再次启动同版本 PocketBase，真实执行项目迁移。
5. 停止临时容器后读取临时 `pb_data/data.db` 的 `_collections` 表。
6. 断言以下安全边界：
   - `public_comments` 是 view collection。
   - `public_comments` 不暴露 `author_email` / `ip_address`。
   - `comments` 不再允许匿名读取 approved 记录。
   - `settings` 只公开白名单 key，写入仅限 `super_admin`。
   - `post_tags` 的 author 写入受 `post_id.author.id = @request.auth.id` 约束。
7. 清理临时容器和临时数据目录。

成功时会输出：

```text
OK PocketBase migrations verified against initialized data.db
```

## 指定验证镜像（必读）

`scripts/verify-pocketbase-migrations-linux.sh` 的 `POCKETBASE_IMAGE` 默认值仍指向旧的
muchobien 镜像线，因此**必须显式传入与生产同源的镜像**，否则验证的是旧版行为：

```bash
# 干净环境先构建一次（产出 pocketbase:0.22.48-hlydwz）
bash scripts/build-pb-image.sh 0.22.48

POCKETBASE_IMAGE=pocketbase:0.22.48-hlydwz \
  bash scripts/verify-pocketbase-migrations-linux.sh /path/to/repo
```

本地 compose 也默认使用同一镜像，可用 `docker compose -f docker-compose.local.yml config`
核对 `image:` 字段；本地需要显式测旧版时才用 `PB_LOCAL_IMAGE` 覆盖（见 README）。

## 不会修改生产数据

脚本只挂载当前 `pb_migrations` 为只读，并使用新的临时 `pb_data`。它不会连接或修改生产 `blog_pb_data` volume。

## 为什么要先 bootstrap

在全新空数据目录里，PocketBase 会先创建内部系统表，例如 `_collections`。如果直接把项目迁移挂到完全空的数据目录上，第一条 collection 迁移可能早于系统表初始化而失败。生产服务器已有数据目录，本验证脚本用两阶段方式模拟“已有 PocketBase 系统表后应用项目迁移”的真实升级路径。