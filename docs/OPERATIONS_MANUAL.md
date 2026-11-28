# 胡巴博客运维手册

**版本**: v1.2  
**更新日期**: 2026年11月28日  
**适用环境**: 生产服务器 (47.115.134.238)

---

## 一、日常运维任务

### 1.1 每日任务

#### 检查服务状态
```bash
# 检查所有服务状态
docker ps
systemctl status blog-astro-ssr

# 检查服务健康状态
curl -s http://127.0.0.1:8090/api/health
curl -s http://127.0.0.1:4321/
```

#### 检查系统资源
```bash
# 检查内存使用
free -h

# 检查磁盘使用
df -h

# 检查CPU负载
uptime
```

#### 检查日志
```bash
# 查看SSR错误日志
journalctl -u blog-astro-ssr --since today | grep -i error

# 查看PocketBase错误日志
docker logs blog-pocketbase --since today | grep -i error

# 查看Caddy错误日志
docker logs blog-caddy --since today | grep -i error
```

---

### 1.2 每周任务

#### 清理日志文件
```bash
# 清理Caddy访问日志（保留最近7天）
docker exec blog-caddy find /data -name "access.log" -mtime +7 -delete

# 清理系统日志（保留最近30天）
journalctl --vacuum-time=30d
```

#### 检查备份状态
```bash
# 检查备份文件（默认产物是 .tar.gz.age，age 加密）
ls -lh /opt/hlydwz-blog/backups/pb_data/

# 验证最新加密包：文件名、权限、体积、age 头部
PKG="$(ls -t /opt/hlydwz-blog/backups/pb_data/pb_data-*.tar.gz.age | head -1)"
stat -c '%n mode=%a size=%s bytes' "$PKG"
head -c 22 "$PKG" | grep -q 'age-encryption.org/v1' && echo AGE_HEADER_OK

# 只读可解密性抽查（私钥仅以文件路径传入，密钥内容绝不出现在命令行）
age -d -i /root/.age/pb-backup.key "$PKG" | tar -tzf - | grep -E '(^|/)data\.db$'
```

#### 更新系统补丁
```bash
# 检查系统更新
yum check-update

# 安装安全补丁（谨慎操作）
yum update -y --security
```

---

### 1.3 每月任务

#### 更新依赖包
```bash
# 进入项目目录
cd /opt/hlydwz-blog/current

# 检查过时的包
npm outdated

# 更新依赖（测试环境先验证）
npm update
```

#### 性能分析
```bash
# 分析SSR服务器性能
journalctl -u blog-astro-ssr --since "1 month ago" | grep "response time"

# 分析数据库性能
sqlite3 /var/lib/docker/volumes/blog_pb_data/_data/data.db "SELECT * FROM _logs WHERE level='error' ORDER BY created DESC LIMIT 50;"
```

#### 安全审计
```bash
# 检查失败的登录尝试
sqlite3 /var/lib/docker/volumes/blog_pb_data/_data/data.db "SELECT * FROM _logs WHERE message LIKE '%auth%' AND level='error' ORDER BY created DESC LIMIT 20;"

# 检查异常访问
docker exec blog-caddy grep "403\|404\|500" /data/access.log | tail -50
```

---

## 二、部署流程

### 2.1 前端代码部署

#### 步骤1: 本地构建
```bash
# 进入项目目录
cd h:\开发\个人博客\astro

# 安装依赖
npm install

# 运行测试
npm run test

# 构建生产版本
npm run build
```

#### 步骤2: 打包上传

> ⚠️ **不要用 PowerShell `Compress-Archive`**：它生成的 zip 使用反斜杠路径分隔符，Linux `unzip` 无法正确解压（2026-08-16 部署时实际踩坑）。在 Git Bash 中用 `tar` 打包。

```bash
# 复制 package.json 到构建产物（SSR 运行时需要）
cp package.json dist/

# 压缩构建产物（在 Git Bash 中执行，勿用 PowerShell Compress-Archive）
tar -czf dist-deploy.tar.gz -C dist .

# 上传到服务器
scp -o IdentitiesOnly=yes -i C:\tmp\blog-ssh\blog_deploy_ed25519 dist-deploy.tar.gz root@47.115.134.238:/tmp/
```

#### 步骤3: 服务器部署
```bash
# SSH到服务器
ssh -o IdentitiesOnly=yes -i C:\tmp\blog-ssh\blog_deploy_ed25519 root@47.115.134.238

# 备份当前版本
cd /opt/hlydwz-blog/current
mv dist dist.backup.$(date +%Y%m%d_%H%M%S)

# 解压新版本
mkdir -p dist
tar -xzf /tmp/dist-deploy.tar.gz -C dist

# 复制依赖（node_modules 不打入压缩包，从旧版本继承；
# 注意：若 package.json 依赖有变更，需在 dist 内执行 npm install --omit=dev）
cp -r dist.backup.*/node_modules dist/

# 重启SSR服务
systemctl restart blog-astro-ssr

# 验证服务
sleep 5
systemctl status blog-astro-ssr
curl -s http://127.0.0.1:4321/
```

---

### 2.2 后端Hooks部署

#### 步骤1: 上传Hooks文件
```bash
# 上传修改的hooks
scp -o IdentitiesOnly=yes -i C:\tmp\blog-ssh\blog_deploy_ed25519 pb_hooks/*.pb.js root@47.115.134.238:/opt/hlydwz-blog/current/pb_hooks/
```

#### 步骤2: 重启PocketBase
```bash
# SSH到服务器
ssh -o IdentitiesOnly=yes -i C:\tmp\blog-ssh\blog_deploy_ed25519 root@47.115.134.238

# 重启PocketBase
docker restart blog-pocketbase

# 验证服务
sleep 5
docker ps --filter name=blog-pocketbase
curl -s http://127.0.0.1:8090/api/health
```

---

### 2.3 配置文件部署

#### Caddyfile更新
```bash
# 上传新配置
scp -o IdentitiesOnly=yes -i C:\tmp\blog-ssh\blog_deploy_ed25519 Caddyfile root@47.115.134.238:/opt/hlydwz-blog/current/Caddyfile

# 重启Caddy
ssh -o IdentitiesOnly=yes -i C:\tmp\blog-ssh\blog_deploy_ed25519 root@47.115.134.238 "docker restart blog-caddy"

# 验证配置
curl -s https://hlydwz.com/
```

#### 环境变量更新
```bash
# 上传新的.env文件
scp -o IdentitiesOnly=yes -i C:\tmp\blog-ssh\blog_deploy_ed25519 .env root@47.115.134.238:/opt/hlydwz-blog/current/.env

# 重启相关服务
ssh -o IdentitiesOnly=yes -i C:\tmp\blog-ssh\blog_deploy_ed25519 root@47.115.134.238 "docker restart blog-pocketbase blog-admin-auth"
```

---

### 2.4 GeoLite2 地理库部署（2026-11-26）

> 仓库**不包含** `GeoLite2-City.mmdb`：数据库受 MaxMind 许可约束，禁止提交、打包进镜像或放进 `astro/public`。
> 本节只描述部署动作，不代表生产已经配置。没有真实文件时，地理状态必须保持 `unavailable`，
> 不得伪造位置或声称 "GeoLite2 已生效"。

#### 步骤1: 取得并放置数据库（在生产服务器上）

```bash
# 使用有 MaxMind 许可的账号自行下载 GeoLite2-City.tar.gz（或使用官方 geoipupdate）
tar -xzf GeoLite2-City.tar.gz
# 目录必须在 docker compose up 之前由人工创建（不要依赖 Docker 自动建目录），
# 否则目录会是 root 属主，后续替换数据库文件不方便。
GEO_MMDB_HOST_DIR=/opt/hlydwz-blog/current/data/geoip
mkdir -p "$GEO_MMDB_HOST_DIR"
cp GeoLite2-City_*/GeoLite2-City.mmdb "$GEO_MMDB_HOST_DIR/GeoLite2-City.mmdb"
chmod 0644 "$GEO_MMDB_HOST_DIR/GeoLite2-City.mmdb"
```

数据库放哪个目录都行；`docker-compose.yml` 通过宿主环境变量 `GEO_MMDB_HOST_DIR` 决定只读挂载的
**宿主机目录**（不是单个文件），容器内固定为 `/data/geoip/GeoLite2-City.mmdb`（`GEO_MMDB_PATH`）。
目录 bind 的意义：文件缺失时最多生成/保留一个空目录，不会在宿主机上凭空创建一个名为
`GeoLite2-City.mmdb` 的目录来顶替数据库文件。

#### 步骤2: 配置 `.env`

```bash
# /opt/hlydwz-blog/current/.env
GEO_MMDB_HOST_DIR=/opt/hlydwz-blog/current/data/geoip
```

留空时 compose 回退到 `./data/geoip`（相对 compose 项目目录）。注意该默认值**始终存在**，
删除 `.env` 中的这一行并不会移除挂载，见「降级与回滚」。

#### 步骤3: 部署前检查（必须执行）

**关键**：先创建目录、确认数据库是真实文件，再执行 `docker compose up`。Docker 短语法 bind mount
在宿主机源路径不存在时**不会报错，而是创建一个目录**；文件 bind 甚至会在该位置留下一个同名目录。

```bash
MMDB_DIR="${GEO_MMDB_HOST_DIR:-./data/geoip}"
mkdir -p "$MMDB_DIR"
test -f "$MMDB_DIR/GeoLite2-City.mmdb" && echo MMDB_FILE_OK || echo MMDB_MISSING
file "$MMDB_DIR/GeoLite2-City.mmdb"      # 期望 "MaxMind DB ..."
docker compose config | grep -A3 geoip   # 确认 source 是目录、target 是 /data/geoip、read_only: true
```

- `MMDB_MISSING` 或路径是目录时不要继续宣称地理已就绪：先放好文件。
- 文件存在但 `file` 显示不是 MaxMind DB（例如误存 HTML/压缩包）同样会在容器内解析失败。

##### 清理旧版遗留的错误嵌套目录（谨慎执行）

旧版本把宿主路径配成 `.../data/geoip/GeoLite2-City.mmdb` 并做**文件 bind**。当该文件不存在时，
Docker 会创建一个**同名目录** `.../data/geoip/GeoLite2-City.mmdb/`。切到目录 bind 后应清掉它，
避免它继续占用「数据库文件」这个路径：

```bash
MMDB_DIR=/opt/hlydwz-blog/current/data/geoip
# 1) 只针对明确的 GeoLite2-City.mmdb 路径判断，先确认它确实是目录（而不是真实数据库文件）：
test -d "$MMDB_DIR/GeoLite2-City.mmdb" && echo STALE_DIR || echo NOT_A_DIR
# 2) 再确认它为空；Docker 创建的占位目录应当为空：
ls -la "$MMDB_DIR/GeoLite2-City.mmdb"
# 3) 只有 STALE_DIR 且为空时用 rmdir（只删空目录，比 rm -rf 安全）：
rmdir "$MMDB_DIR/GeoLite2-City.mmdb"
```

非空目录、`NOT_A_DIR`、或对其它路径一律停下人工确认；**不要 `rm -rf`**，也不要删除
`data/geoip` 目录本身。真正的数据库文件必须保留并放回 `$MMDB_DIR/GeoLite2-City.mmdb`。

#### 步骤4: 启动/重启并验证

```bash
docker compose up -d admin-auth pocketbase      # 仅配置变化也可 restart 这两个服务

# 容器内确认挂载点是普通文件，而不是 Docker 创建的目录
docker compose exec admin-auth node -e "const fs=require('node:fs');const p=process.env.GEO_MMDB_PATH;const s=fs.statSync(p);if(!s.isFile()){console.error('GEO_MMDB_NOT_A_FILE',p);process.exit(2)};console.log('GEO_MMDB_FILE_OK',p,s.size)"

# 真实解析一次（GeoLite2 应能解析 8.8.8.8 → US）；失败退出码 2
docker compose exec admin-auth node --input-type=module -e "const {readFile}=await import('node:fs/promises');const maxmind=await import('maxmind');const reader=await maxmind.open(await readFile(process.env.GEO_MMDB_PATH));const rec=reader.get('8.8.8.8');if(!rec||!rec.country){console.error('GEO_MMDB_LOOKUP_FAILED');process.exit(2)}console.log('GEO_MMDB_AVAILABLE',rec.country.iso_code)"

# admin-auth 自身健康检查（容器内端口，不对外发布）
docker compose exec admin-auth node -e "fetch('http://127.0.0.1:8787/health').then(r=>r.json()).then(j=>{console.log(j);process.exit(j.status==='ok'?0:1)}).catch(()=>process.exit(1))"
```

> `/health` 只证明 admin-auth 进程存活，**不**包含 MMDB 状态；地理库是否可用以上面的
> `GEO_MMDB_FILE_OK` 与 `GEO_MMDB_AVAILABLE` 两条检查为准。缺库时进程仍健康、
> 返回 `degraded:true`，这是设计内的降级，不要把它当成"地理已配置"。

端到端确认：产生一次真实访问后，在 PocketBase 后台 `page_views` 集合查看最新记录——
`geo_status=resolved` 且 `country` 非空才说明通道 B 生效；`geo_status=unavailable` + 空 `country`
表示库未就绪（这是设计内降级，不是崩溃，也不会伪造地理位置）；`unresolved` 表示库可用但该 IP 解析失败。

#### 降级与回滚

- **缺文件/目录**：admin-auth 启动不会失败，`/internal/mail/geo/lookup` 返回
  `{ok:true,degraded:true}`；PocketBase 记 `geo_status=unavailable`，公开接口不输出国家等级。
- **回滚（停用采集 geo）**：`GEO_MMDB_HOST_DIR` 在 compose 里有默认值 `./data/geoip`，所以
  **不能靠删除 `.env` 里的这一行移除卷** —— compose 会回退到默认目录继续挂载。
  要真正停用地理解析，二选一：
  1. 把 `GEO_MMDB_HOST_DIR` 指向一个不含数据库的空目录（例如 `/var/lib/geoip-empty`），确保
     `${GEO_MMDB_HOST_DIR}/GeoLite2-City.mmdb` 不存在 → admin-auth `degraded`、PB 记 `unavailable`；
  2. 或从 `docker-compose.yml` 的 `admin-auth.volumes` 删除目录 bind 行，然后
     `docker compose up -d --force-recreate admin-auth`（这是显式配置变更，需评审与记录）。
  两种方式都不需要回滚数据库迁移，历史行保留原有 `geo_status`。
- **更新数据库**：MaxMind 每周更新；替换宿主机文件后 `docker compose restart admin-auth` 生效
  （读取器在首次查询时打开文件，重启可确保用上新文件）。
- 不要为了"让测试变绿"而创建空文件或伪造 MMDB；空/损坏文件同样只会得到 `degraded`。

---

## 三、监控告警

### 3.1 服务监控

#### 设置监控脚本
```bash
# 创建监控脚本
cat > /opt/hlydwz-blog/current/scripts/monitor.sh <<'EOF'
#!/bin/bash

# 检查SSR服务
if ! systemctl is-active --quiet blog-astro-ssr; then
  echo "ALERT: SSR service is down!"
  systemctl restart blog-astro-ssr
fi

# 检查PocketBase
if ! docker ps | grep -q blog-pocketbase; then
  echo "ALERT: PocketBase is down!"
  docker start blog-pocketbase
fi

# 检查Caddy
if ! docker ps | grep -q blog-caddy; then
  echo "ALERT: Caddy is down!"
  docker start blog-caddy
fi

# 检查磁盘空间
DISK_USAGE=$(df -h / | awk 'NR==2 {print $5}' | sed 's/%//')
if [ $DISK_USAGE -gt 80 ]; then
  echo "ALERT: Disk usage is ${DISK_USAGE}%"
fi

# 检查内存使用
MEM_USAGE=$(free | awk 'NR==2 {printf "%.0f", $3/$2*100}')
if [ $MEM_USAGE -gt 90 ]; then
  echo "ALERT: Memory usage is ${MEM_USAGE}%"
fi
EOF

chmod +x /opt/hlydwz-blog/current/scripts/monitor.sh
```

#### 设置定时任务
```bash
# 编辑crontab
crontab -e

# 添加监控任务（每5分钟执行一次）
*/5 * * * * /opt/hlydwz-blog/current/scripts/monitor.sh >> /var/log/blog-monitor.log 2>&1
```

---

### 3.2 日志监控

#### 实时监控错误日志
```bash
# 创建日志监控脚本
cat > /opt/hlydwz-blog/current/scripts/log-monitor.sh <<'EOF'
#!/bin/bash

# 监控SSR错误
journalctl -u blog-astro-ssr -f | grep --line-buffered "ERROR" | while read line; do
  echo "SSR ERROR: $line" | logger -t blog-monitor
done

# 监控PocketBase错误
docker logs blog-pocketbase -f | grep --line-buffered "error" | while read line; do
  echo "PB ERROR: $line" | logger -t blog-monitor
done
EOF

chmod +x /opt/hlydwz-blog/current/scripts/log-monitor.sh
```

---

## 四、备份恢复

### 4.1 数据库备份

> 备份产物默认是 **`pb_data-YYYYMMDD-HHMM.tar.gz.age`（age 加密）**，无公钥时脚本 fail-closed 拒绝明文。
> 本节的验收与恢复细节以 [pb_data 备份与恢复手册](pb-data-backup-restore.md) 为准。

#### 手动备份
```bash
# 备份PocketBase数据（默认生成 age 加密包）
cd /opt/hlydwz-blog/current
./scripts/backup-pb-data.sh
echo "exit=$?"          # 必须为 0 才继续

# 验证备份：日志尾部 + 最新 .tar.gz.age 的权限/体积/age 头部
tail -3 /opt/hlydwz-blog/backups/backup.log
PKG="$(ls -t /opt/hlydwz-blog/backups/pb_data/pb_data-*.tar.gz.age | head -1)"
stat -c '%n mode=%a size=%s bytes' "$PKG"
head -c 22 "$PKG" | grep -q 'age-encryption.org/v1' && echo AGE_HEADER_OK
```

#### 自动备份
```bash
# 查看备份定时任务（root，每日 03:30）
crontab -l | grep backup

# 备份日志
tail -f /opt/hlydwz-blog/backups/backup.log
```

---

### 4.2 数据恢复

> **完整步骤见 [pb_data 备份与恢复手册](pb-data-backup-restore.md) §3–§5**：先 `age -d` 解密并解包到
> **独立新目录**，核对 age/tar 退出码、`integrity_check`、无 `-wal`/`-shm`，**最后**才停库交换。
> 本节只保留与权威手册逐字一致的交换命令，避免两份文档漂移。

```bash
# 前置（权威手册 §4.1 已完成）：age 解密 → tar 解包到独立新目录 → integrity_check=ok
# 此时生产卷仍未改动；下面才停止容器并交换。
```

<!-- o2:canonical-swap:start -->
```bash
set -euo pipefail
trap 'exit 130' INT
trap 'exit 143' TERM HUP

VOL_DIR="${VOL_DIR:-/var/lib/docker/volumes/blog_pb_data}"
STAMP="${STAMP:-$(date +%Y%m%d-%H%M%S)}"
RESTORE_DIR="${RESTORE_DIR:?填权威手册 §4.1 解包出的独立新目录}"
TARGET_DIR="${VOL_DIR}/_data"
PRESERVED_DIR="${VOL_DIR}/_data.pre-restore.${STAMP}"
CONTAINER="${CONTAINER:-blog-pocketbase}"

PB_UID="$(stat -c %u "${TARGET_DIR}")"
PB_GID="$(stat -c %g "${TARGET_DIR}")"
# G1：保留目录必须尚不存在——在停库前判定，避免停机后才发现冲突把服务留在停止态
if [ -e "${PRESERVED_DIR}" ]; then echo "[ERROR] 保留目录已存在（可能上次恢复残留）: ${PRESERVED_DIR}" >&2; exit 1; fi
docker stop "${CONTAINER}"
mv "${TARGET_DIR}" "${PRESERVED_DIR}"
mkdir -p "${TARGET_DIR}"
# G3：cp 失败 → 自动回滚旧 _data 并尝试 docker start（退出码保留 cp 原码，不吞错误）
#      注意：回滚失败时绝不 start，避免 PB 在空目录重建空库；新 _data 删不净时同样不 start。
rollback_swap() {
    local cp_rc="$1"
    echo "[ERROR] 拷贝恢复数据失败（cp rc=${cp_rc}），自动回滚旧 _data" >&2
    # G3b：先删净半拷贝的新 _data；rm 失败或删后仍残留时，禁止启动并保留 cp 原码。
    #      否则 mv 会把保留目录嵌进残留的 _data（旧数据变成 _data/_data.pre-restore.*）。
    if ! rm -rf "${TARGET_DIR}" || [ -e "${TARGET_DIR}" ]; then
        echo "[ERROR] 无法清理半拷贝的 ${TARGET_DIR}，禁止启动容器；旧数据仍在 ${PRESERVED_DIR}，按权威手册 §4.5 手工回滚" >&2
        exit "${cp_rc}"
    fi
    if mv -T "${PRESERVED_DIR}" "${TARGET_DIR}"; then
        if docker start "${CONTAINER}"; then
            echo "[WARN] 已回滚旧 _data 并重启容器；按权威手册 §8 排查后重试（未发生任何数据替换）" >&2
        else
            echo "[ERROR] 自动回滚完成但 docker start 失败，立即按权威手册 §4.5/§8 手工处理" >&2
        fi
    else
        echo "[ERROR] 自动回滚失败：旧数据仍在 ${PRESERVED_DIR}，不要直接启动容器，按权威手册 §4.5 手工回滚" >&2
    fi
    exit "${cp_rc}"
}
if cp -a "${RESTORE_DIR}/." "${TARGET_DIR}/"; then
    :
else
    rollback_swap $?
fi
chown -R "${PB_UID}:${PB_GID}" "${TARGET_DIR}"
chmod --reference="${PRESERVED_DIR}" "${TARGET_DIR}"
docker start "${CONTAINER}"
```
<!-- o2:canonical-swap:end -->

恢复后验收见权威手册 §4.3，启动失败回滚见权威手册 §4.5。交换前必须确认独立恢复目录**无
`data.db-wal` / `data.db-shm`**，且 `PRAGMA integrity_check` 返回 `ok`。

> **整段脚本执行**：上面的交换块是一个完整脚本（首行 `set -euo pipefail`，内含 `rollback_swap()`），
> 必须整体保存为 `chmod 700` 的脚本再 `bash` 它；逐行粘贴会丢掉「失败即停」与回滚函数语义，
> 失败后继续往下敲会把服务留在交换中间态。中断（Ctrl-C / SSH 断连）时退出码为 `130` / `143`，
> 明文暂存与恢复目录的清理规则、以及中断后的检查清单见权威手册 §4.1.1。

交换块与权威手册 §4.1 逐字同步，并已内置异常路径加固：**保留目录存在检查在 `docker stop` 之前**（G1）、
**`cp` 失败自动回滚旧 `_data` 并尝试 `docker start`，退出码保留 cp 原码**（G3）、
**半拷贝的新 `_data` 删不净（`rm` 失败或删后仍残留）时禁止启动、旧数据留在保留目录**（G3b），
回位统一用 `mv -T`（目标存在即失败，不会把旧数据嵌进新目录）。
`chown`/`chmod`/`docker start` 失败不自动回滚，按权威手册 §4.5 手工处置；**回滚前不要直接 `docker start`**。
**禁止**再使用 `mv _data _data.old` 后直接 `tar -xzf ... -C .../_data/` 的旧写法（目录已不存在，且未解密）。

---

## 五、性能优化

### 5.1 数据库优化

#### 清理过期数据
```bash
# 清理过期的限流桶
sqlite3 /var/lib/docker/volumes/blog_pb_data/_data/data.db "DELETE FROM security_rate_buckets WHERE expires_at < datetime('now');"

# 清理过期的会话
sqlite3 /var/lib/docker/volumes/blog_pb_data/_data/data.db "DELETE FROM _sessions WHERE expires < datetime('now');"

# 优化数据库
sqlite3 /var/lib/docker/volumes/blog_pb_data/_data/data.db "VACUUM;"
```

#### 分析慢查询
```bash
# 启用慢查询日志
sqlite3 /var/lib/docker/volumes/blog_pb_data/_data/data.db "PRAGMA slow_query_log = ON;"

# 查看慢查询
sqlite3 /var/lib/docker/volumes/blog_pb_data/_data/logs.db "SELECT * FROM _logs WHERE duration_ms > 1000 ORDER BY created DESC LIMIT 20;"
```

---

### 5.2 缓存优化

#### 清理ESA缓存
```bash
# 登录阿里云控制台
# ESA -> 缓存管理 -> 刷新预热
# 提交URL刷新：https://hlydwz.com/
```

#### 清理本地缓存
```bash
# 清理Astro构建缓存
cd /opt/hlydwz-blog/current
rm -rf dist/.astro

# 清理npm缓存
npm cache clean --force
```

---

## 六、安全管理

### 6.1 定期检查

#### 检查安全更新
```bash
# 检查系统安全更新
yum updateinfo list security

# 检查Docker镜像安全更新
docker images | grep -E 'pocketbase|caddy'
```

#### 检查异常登录
```bash
# 查看最近的登录日志
last -20

# 查看失败的登录尝试
lastb -20

# 查看SSH登录日志
grep "Accepted password" /var/log/secure | tail -20
```

---

### 6.2 安全加固

#### 更新SSH配置
```bash
# 编辑SSH配置
vi /etc/ssh/sshd_config

# 推荐配置
PermitRootLogin prohibit-password
PasswordAuthentication no
Port 22  # 可改为其他端口
AllowUsers root  # 限制允许的用户

# 重启SSH服务
systemctl restart sshd
```

#### 配置防火墙
```bash
# 安装firewalld
yum install firewalld -y

# 启动防火墙
systemctl start firewalld
systemctl enable firewalld

# 开放必要端口
firewall-cmd --permanent --add-port=80/tcp
firewall-cmd --permanent --add-port=443/tcp
firewall-cmd --permanent --add-port=22/tcp

# 重载配置
firewall-cmd --reload
```

---

## 七、故障恢复

### 7.1 服务故障

#### SSR服务器故障
```bash
# 查看错误日志
journalctl -u blog-astro-ssr -n 100 --no-pager

# 检查依赖
cd /opt/hlydwz-blog/current/dist
npm install --production

# 重启服务
systemctl restart blog-astro-ssr
```

#### PocketBase故障
```bash
# 查看错误日志
docker logs blog-pocketbase --tail 100

# 检查数据文件
ls -lh /var/lib/docker/volumes/blog_pb_data/_data/

# 重启服务
docker restart blog-pocketbase
```

#### Caddy故障
```bash
# 查看错误日志
docker logs blog-caddy --tail 100

# 检查配置文件
docker exec blog-caddy cat /etc/caddy/Caddyfile

# 验证配置
docker exec blog-caddy caddy validate --config /etc/caddy/Caddyfile

# 重启服务
docker restart blog-caddy
```

---

### 7.2 数据恢复

#### 从加密备份恢复
加密备份的恢复步骤（解密 → 独立新目录校验 → 停库交换 → 回滚）**全部**在
[pb_data 备份与恢复手册](pb-data-backup-restore.md) §3–§5，本节不重复命令，避免版本漂移。

恢复后只需确认：

```bash
# 健康检查与日志（迁移/解密错误必须为空）
curl -fsS https://hlydwz.com/api/health && echo HEALTH_OK
docker logs --since 10m blog-pocketbase 2>&1 | grep -iE 'error|panic|migration|decrypt' || echo NO_ERROR_IN_LOG

# SSR 仍可用（PB 恢复通常无需重启 Astro；如页面缓存了旧数据再重启）
systemctl status blog-astro-ssr --no-pager | head -3
```

---

## 八、2026-11-08 安全修复部署

本轮应用与边缘修复的必填环境变量、源站安全组顺序、SafeLine 请求体检测边界和回滚验证见 [安全修复与部署验收](SECURITY_REMEDIATION_2026-11-08.md)。

上线前至少设置 `PB_TRUSTED_PROXY_IPS` 为实际 Caddy 容器地址/网段；启用 AI 时设置 `AI_ALLOWED_ORIGINS`。不要把本机测试夹具部署到生产。

---

## 九、分析数据运维（2026-11）

> 适用对象：`page_views`（原始事件）与 `analytics_daily` / `analytics_daily_dimensions` /
> `analytics_meta`（匿名日汇总），以及每天 03:17（Asia/Shanghai）的
> `analytics-daily-finalize` cron。
>
> **本轮变更尚未在生产部署**：以下命令是操作步骤，不代表已经在生产执行过。

### 9.1 生命周期总览

| 数据 | 保留 | 说明 |
|---|---|---|
| `page_views` 原始事件 | 最近 90 个自然日（D-89..D-0） | 只保留 `pageview`/`link_click` 的匿名行；无 IP |
| `analytics_daily` / `analytics_daily_dimensions` | 长期 | 日结派生数据；原始行清理后**不可重建** |
| `analytics_meta` | 长期 | 单例水位，`source_min_day` + `last_finalized_day` |

每天 cron 的处理顺序固定，不可交换：

1. `backfill()`：从水位（或 `source_min_day`）连续日结到**昨天**；任何一天失败立即停止并保留水位。
2. `retentionCleanup()`：只有在水位 ≥ `source_min_day`、且 `last_finalized_day` 确有汇总行时，才删除
   `created < 今天上海日界 - 89 天` 的原始事件。

一次查询的每个聚合项只有一个权威来源（rollup 或 raw），绝不把两套计数相加。

### 9.2 部署前：先备份 `pb_data`，再应用迁移

生产 `pb_data` 位于 Docker volume `blog_pb_data`（容器内 `/pb_data`）。**迁移前必须完成加密备份并验证可解密**：

```bash
cd /opt/hlydwz-blog/current
./scripts/backup-pb-data.sh
echo "exit=$?"          # 必须为 0

# 只读可解密性验证：能列出包内 data.db 才算 BACKUP_OK
PKG="$(ls -t /opt/hlydwz-blog/backups/pb_data/pb_data-*.tar.gz.age | head -1)"
age -d -i /root/.age/pb-backup.key "$PKG" | tar -tzf - | grep -E '(^|/)data\.db$' && echo BACKUP_OK
```

只有看到 `BACKUP_OK` 才继续发布。备份文件包含用户邮箱、评论等个人信息，按现有备份保留策略存放，不要提交到仓库。

若服务器缺 `age` 或未配置公钥，脚本会 fail-closed：**先补齐工具与公钥**，不要改用明文绕过。
仅当完全离线且已获批准时，才按下面方式临时明文备份，并**立即加密、删除明文**：

```bash
STAMP=$(date +%Y%m%d-%H%M%S)
mkdir -p /opt/hlydwz-blog/backups/pb_data
docker stop blog-pocketbase
docker run --rm -v blog_pb_data:/data -v /opt/hlydwz-blog/backups/pb_data:/backup alpine \
  tar -czf "/backup/pb_data-$STAMP.tar.gz" -C /data .
docker start blog-pocketbase

# 立即用公钥加密（recipient 从安全文件读取，不内联），再删除明文
age -r "$(cat /root/.age/pb-backup.pub)" \
  -o "/opt/hlydwz-blog/backups/pb_data/pb_data-$STAMP.tar.gz.age" \
  "/opt/hlydwz-blog/backups/pb_data/pb_data-$STAMP.tar.gz"
rm -f "/opt/hlydwz-blog/backups/pb_data/pb_data-$STAMP.tar.gz"
chmod 600 "/opt/hlydwz-blog/backups/pb_data/pb_data-$STAMP.tar.gz.age"
```

### 9.3 部署与迁移校验

发布新代码并重启 PocketBase 后，它会按文件名顺序应用两个新迁移：

- `20261126183000_create_analytics_rollups`：建三个汇总集合、给 `page_views` 加
  `post_id`（`cascadeDelete=false`）与 `geo_status`、补复合索引；
- `20261127120000_backfill_page_views_post_id`：回填历史 `/posts/<slug>` 行的 `post_id`，
  并重算受影响且已日结日期的 post 维度。

校验（只读）：

```bash
# 1) 迁移已应用（PB 日志里应有对应 migrat 记录；失败时 PB 启动会报错）
docker logs blog-pocketbase --since 30m | grep -i migrat

# 2) 三个集合存在、规则关闭、水位行存在
DB=/var/lib/docker/volumes/blog_pb_data/_data/data.db
sqlite3 "$DB" "SELECT name FROM _collections WHERE name LIKE 'analytics%';"
sqlite3 "$DB" "SELECT key, timezone, source_min_day, last_finalized_day FROM analytics_meta;"

# 3) 回填后仍为空的 /posts/ 行：只应剩「已删除 / 歧义 / 非单段 slug」，0 不是目标
sqlite3 "$DB" "SELECT COUNT(*) FROM page_views
  WHERE event='pageview' AND (post_id IS NULL OR post_id='') AND substr(path,1,7)='/posts/';"
```

首次部署后、第一次日结完成前，`source_min_day` 为空是正常状态：此时 `range=all` 会返回
`503 META_UNAVAILABLE`，`overview` 的环比也不可用。这属于「还没有可核验数据」，不是故障。

**清理前对账（必须）**：在确认 raw 与 rollup 一致之前，不要执行任何手工删除。下面的查询按
上海日界（+08:00）核对已日结日的日汇总与原始事件数：

```bash
sqlite3 "$DB" "
SELECT d.day AS day,
       d.page_views AS rollup_views,
       (SELECT COUNT(*) FROM page_views p
         WHERE p.event = 'pageview'
           AND julianday(p.created) >= julianday(d.day || 'T00:00:00+08:00')
           AND julianday(p.created) <  julianday(d.day || 'T00:00:00+08:00', '+1 day')) AS raw_views
FROM analytics_daily d
ORDER BY d.day DESC
LIMIT 14;"
```

两个数字不一致时先排查（水位是否停滞后恢复、原始行是否已被清理、是否有跨日界边界问题），
**不要**用 `DELETE` 或 `UPDATE` 把缺口抹平。

### 9.4 日结 cron、水位与失败处理

- 注册位置：`pb_hooks/stats_track.pb.js`，表达式 `17 3 * * *`，容器 `TZ=Asia/Shanghai`。
- 进程内重入锁：上一轮未结束时本轮直接 `SKIPPED_OVERLAP`，不并发、不排队。
- 日志标记：`[analytics-rollup] operation=daily-finalize result=OK|FAILED|SKIPPED_OVERLAP`，
  失败时只带固定安全 code，不含 SQL、IP、visitor hash 或原始行。

日结失败的安全码与含义：

| code | 含义 | 处理 |
|---|---|---|
| `INVALID_DAY` | 日期不是合法 `YYYY-MM-DD` | 内部错误，查调用参数 |
| `UNFINISHED_DAY` | 拒绝日结今天（自然日尚未结束） | 正常保护，不是故障 |
| `SOURCE_BEFORE_MIN_DAY` | 早于 `source_min_day` 的伪零日 | 不重试伪造日期 |
| `REBUILD_SOURCE_MISSING` | 该日已日结但原始行已被清理，拒绝重建 | **不要强推**；接受既有 rollup |
| `ROLLUP_TX_FAILED` | 事务/未知错误（含 SQLite 约束） | 查磁盘、锁、日志；本轮不推进水位 |

失败时的行为：当天原始事件全部保留（即使已超过 90 天），水位不前进，下一轮 cron 从失败日重试。
没有手工触发的 HTTP 入口（设计如此），不要为了「补一天」去调用内部函数改库。

### 9.5 backfill 与 cleanup 的失败边界

- **backfill 失败**：连续水位停在失败日前一天。cron 每天重试；磁盘满、数据库锁、文件权限是最常见原因。
- **cron 停摆超过 90 天**：恢复后 backfill 仍从水位继续；尚未日结的原始行不会被清理，
  超过 90 天的部分作为补账保护数据保留。从未采集过的日期会进入 `coverage.missingDays`，不补 0。
- **cleanup 被阻断**（不会删任何行，并记录日志）：
  - `NO_WATERMARK`：还没有水位（首次部署），跳过；
  - `RETENTION_SOURCE_MISSING`：找不到可核验的 `source_min_day`；
  - `RETENTION_WATERMARK_BEFORE_SOURCE`：水位早于数据起点，说明水位不可信；
  - `RETENTION_DAILY_MISSING`：`last_finalized_day` 没有对应汇总行。
  修复 `analytics_meta`/日结后再等下一轮，**不要手工跳过守卫**。

### 9.6 原始清理不可恢复

`retentionCleanup` 的删除是**不可逆**的：rollup 不能把已删除的原始事件重建出来。恢复途径只有
`pb_data` 备份（会同时回退备份之后的其它数据）。因此：

- 不在分析保留期内手工 `DELETE FROM page_views`；
- 不在未对账、未备份时执行「清理历史数据」类脚本；
- 需要保留证据时，先导出/备份再操作。

### 9.7 `missingDays` 诊断

接口的 `coverage` 是唯一权威诊断入口（`overview` / `drilldown` 都返回）：

```bash
curl -s "https://hlydwz.com/api/analytics/overview?range=30d" | head -c 2000
```

判读顺序：

1. `coverage.missingDays` 非空：水位内缺 `analytics_daily` 行 → 真实缺口，序列不会补 0；
2. `coverage.detail` 为 `CROSS_FILTER_REQUIRES_RAW` / `POLICY_LIMITED`：能力边界，不是缺数；
3. `coverage.metricEndDay < coverage.windowEndDay`：rollup 只到水位，之后的日子由 raw 回答；
4. `metrics.todayPartial` 为 `null`：本次没有真正查询今天；为 0 表示今天确实还没有浏览。

辅助只读检查：

```bash
sqlite3 "$DB" "SELECT COUNT(*) AS daily_rows, MIN(day), MAX(day) FROM analytics_daily;"
sqlite3 "$DB" "SELECT day FROM analytics_daily ORDER BY day DESC LIMIT 10;"
```

如果水位之后的日期长期没有 `analytics_daily` 行，先看 cron 日志有没有 `FAILED` 与安全码，
再按 §9.4 处理；不要用「按 0 补齐」掩盖缺口。

### 9.8 回滚

1. **代码回滚**：`git revert <部署提交>`（本轮文档提交无运行时影响），重新构建/重启；迁移不回滚也能运行
   （旧代码不读取新字段/新集合）。
2. **迁移 down**：
   - `20261127120000_backfill_page_views_post_id` 的 down **有意 no-op**：数据迁移不做反向写回，
     清空历史归属只会破坏正确数据；
   - `20261126183000_create_analytics_rollups` 的 down 只删除本迁移新增的三个集合、两个字段与三个索引，
     不删除 `page_views`/`posts` 历史行。
3. **数据回滚**：按 §4.2 / §9.2 恢复备份。注意备份之后写入的评论、文章、分析数据都会回退；
   若原始行已被清理，只有备份能恢复。
4. **验证**：`curl -s http://127.0.0.1:8090/api/health`、`/admin/insights` 打开正常、
   `node scripts/test-analytics-local.mjs`（本地）通过。

### 9.9 GeoLite2 与分析地理状态

GeoLite2 的放置、挂载与降级见 §2.4。分析侧的状态语义：

- `geo_status=resolved`：已解析，`country` 非空；
- `geo_status=unavailable`：**未配置数据库**（不是解析失败）；公开接口不输出国家等级；
- `geo_status=unresolved`：数据库可用但该 IP 解析失败/无匹配。

缺库时系统按设计降级，不伪造位置；不要把 `unavailable` 当成「地理已配置」。替换数据库后
`docker compose restart admin-auth` 生效。本仓库没有真实 MMDB，未做生产验证。

### 9.10 本地验收命令（开发机）

2026-11-27 在本仓库实际执行（Linux，Node v22.22.1）：

```bash
cd astro && NODE_ENV=test npx vitest run                  # 104 files / 1301 tests passed
cd astro && NODE_ENV=test npm run test:admin-auth          # 14/14 pass
cd astro && npx tsc --noEmit                               # exit 0
cd astro && ALLOW_LOCALHOST_SITE=1 NODE_ENV=production npm run build   # [build] Complete!
node scripts/test-analytics-local.mjs                      # ANALYTICS SCHEMA + ROLLUP SUITE PASSED
node scripts/test-pentest-remediation-local.mjs --suite abuse       # ABUSE SUITE PASSED
node scripts/test-pentest-remediation-local.mjs --suite baseline    # BASELINE SUITE PASSED
bash scripts/verify-pocketbase-migrations-linux.sh         # exit 1（既有 public_comments 陈旧断言）
cd astro && NODE_ENV=development npx playwright test \
  --config e2e/sci-fi-site/playwright.config.ts stats-observatory.spec.ts   # 12 passed
```

未执行：真实认证浏览器下的 admin 下钻/导出/step-up；真实 MMDB；PowerShell 套件；生产部署与生产迁移。

---

## 十、联系信息

**技术支持**:
- 阿里云技术支持: https://workorder.console.aliyun.com/
- 雷池技术支持: https://docs.waf-ce.chaitin.cn/

**紧急联系**:
- 服务器宕机: 阿里云控制台重启
- 数据丢失: 从备份恢复
- 安全事件: 立即断网并排查

---

**文档版本**: v1.1  
**最后更新**: 2026-11-27  
**下次审核**: 2026-12-27
