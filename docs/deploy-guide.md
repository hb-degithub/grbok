# 部署指南 - 胡巴的博客

## 前提条件
- 服务器 SSH 可连接
- 服务器已运行 Docker + Caddy + PocketBase
- 当前构建已通过 (pm run build\)

## 自动发布前置条件（O1）

生产主机必须先完成一次性准备；否则 CI 会在上传或执行前失败关闭，不会使用旧脚本继续发布。

1. 在目标提交的独立 checkout 准备脚本，再安装到生产当前目录。例如先从可信构建机把目标提交的 `scripts/deploy-ssr.sh` 安全复制到 `/tmp/deploy-ssr.sh.<release>`，核对它属于目标提交，再执行：

   ```bash
   install -m0755 /tmp/deploy-ssr.sh.<release> /opt/hlydwz-blog/current/scripts/deploy-ssr.sh
   ```

   也可以使用已切换到目标提交的独立 checkout 的绝对路径作为 `install` 源；不要让源与目标指向同一文件。CI 会用 `.github/workflows/test.yml` 中登记的规范化 SHA-256（忽略登记行）与生产机文件做只读比对；不一致时不会执行脚本。

2. 在可信管理机上获取并人工核对生产主机的 SSH host key，然后配置两个 secret：
   - `SSH_KNOWN_HOSTS`：与端口匹配的 known_hosts 条目，例如 `ssh-keyscan -H -p <SSH_PORT> <host>` 的输出；
   - `SSH_FINGERPRINT`：从同一可信来源取得 host key 后执行 `ssh-keygen -lf <host-key-file>` 得到的 `SHA256:...`，用于 `ssh-action` 的 `fingerprint` 输入。

   非 22 端口必须使用 `[host]:port` 对应的 known_hosts 条目。不要把未经人工核对的 `ssh-keyscan` 网络结果直接当作可信密钥。

3. 生产机需要 `bash`、`flock`（util-linux）、`sha256sum`、`tar`、`rsync`、`systemctl`，且 `/var/lock` 对部署用户可写。缺少完整性清单、版本内容不匹配、指纹未配置或锁不可用都会停止发布。

## 步骤 1: 推送代码到 GitHub
`ash
git push origin main
`

## 步骤 2: 在服务器拉取代码
`ash
# SSH 连接到服务器后：
cd /opt/hlydwz-blog
git pull origin main
`

## 步骤 3: 运行迁移
`ash
# 验证迁移
bash scripts/verify-pocketbase-migrations-linux.sh

# 迁移文件位于 pb_migrations/
# 重启 PocketBase 容器以应用新迁移
docker restart blog-pb  # 或你的 PocketBase 容器名
`

## 步骤 4: 构建前端
`ash
cd astro
export PUBLIC_SITE_URL=https://hlydwz.com
export PUBLIC_POCKETBASE_URL=https://hlydwz.com
npm run build
`

## 步骤 5: 部署静态文件
`ash
# 替换 dist 目录
rm -rf /opt/hlydwz-blog/current/astro/dist
cp -r astro/dist /opt/hlydwz-blog/current/astro/dist

# 重启 Caddy 使新文件生效
docker restart blog-caddy  # 或你的 Caddy 容器名
`

## 步骤 6: 验证
- https://hlydwz.com/ - 首页
- https://hlydwz.com/login/ - 登录页
- https://hlydwz.com/api/health - 健康检查
- https://hlydwz.com/archive/ - 归档页
- https://hlydwz.com/admin/ - 后台

## 注意事项
- 迁移前先备份生产数据: \docker exec blog-pb tar czf /backup/pb-.tar.gz /pb_data- \.env\ 和私钥不要提交到 git
- 迁移不可逆，请先在临时环境验证

## 新功能说明
- 8 个新 PocketBase 集合: audit_logs, media_assets, friend_links, announcements, post_versions, reactions, comment_reports
- posts 表新增字段: is_pinned, is_featured, seo_title, seo_description, seo_keywords, reading_time, archived_at
- tags 表新增字段: color, sort_order, is_featured
