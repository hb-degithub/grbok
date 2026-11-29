# 胡巴的博客 — 本地开发 Makefile
# 用法：make <target>

.PHONY: dev build test lint check test-auth e2e health friend-check stop clean pre-deploy help

# 启动本地开发环境（PocketBase + Caddy via Docker + Astro dev）
dev:
	@echo "🚀 启动本地开发环境..."
	docker compose -f docker-compose.local.yml --env-file .env.local up -d
	@echo "⏳ 等待 PocketBase 就绪..."
	@sleep 3
	cd astro && npm run dev &
	@echo ""
	@echo "✅ 开发环境已启动："
	@echo "   前端:     http://localhost:4321"
	@echo "   后台:     http://localhost:80/_/admin"
	@echo "   PocketBase: http://localhost:8090"

# 构建生产版本
build:
	cd astro && npm run build
	@echo "✅ 构建完成 → astro/dist/"

# 运行单元测试
test:
	cd astro && npx vitest run

# 运行 E2E 测试
e2e:
	cd astro && npx playwright test

# 代码检查（与 CI `.github/workflows/test.yml` 的 Lint 步骤一致）
# 硬门禁：ESLint 失败必须让 make 返回非零。禁止再用 `|| echo` / `2>/dev/null`
# 吞掉退出码——那会让 `make lint` 永远返回 0（O4 根因）。
lint:
	cd astro && npm run lint

# 类型检查（astro check，覆盖 .astro 与 TS/TSX；CI 用 PUBLIC_SITE_URL 生产域名）
# 本地通常没有 PUBLIC_SITE_URL，用 ALLOW_LOCALHOST_SITE=1 跳过生产 site 护栏，
# 执行的仍是同一个 npm script，类型错误照常返回非零。
check:
	cd astro && ALLOW_LOCALHOST_SITE=1 npm run check

# 认证生命周期测试（对齐 CI 的两个步骤：前端契约测试 + admin-auth 服务测试）
# 逐行执行：任一步失败，make 立即返回非零并停止后续步骤。
test-auth:
	cd astro && npm run test:admin-auth
	cd admin-auth && npm test

# 内容健康度检查
health:
	cd astro && node scripts/content-health-check.mjs

# 友链存活检测
friend-check:
	cd astro && node scripts/check-friend-links.mjs

# 停止本地 Docker 服务
stop:
	docker compose -f docker-compose.local.yml down
	@echo "✅ 本地服务已停止"

# 清理构建产物
clean:
	rm -rf astro/dist astro/.astro
	@echo "✅ 已清理构建产物"

# 部署前安全检查（硬门禁：security-check.sh 失败时 make 必须返回非零）
# 之前 `|| echo "⚠️ security-check.sh 执行失败"` 会把失败吞成成功，现直接执行。
pre-deploy:
	bash security-check.sh

help:
	@echo "可用命令："
	@echo "  make dev          启动本地开发环境"
	@echo "  make build        构建生产版本"
	@echo "  make test         运行单元测试"
	@echo "  make e2e          运行 E2E 测试"
	@echo "  make lint         代码检查（ESLint，失败即非零）"
	@echo "  make check        类型检查（astro check，失败即非零）"
	@echo "  make test-auth    认证生命周期测试（前端 + admin-auth）"
	@echo "  make health       内容健康度检查"
	@echo "  make friend-check 友链存活检测"
	@echo "  make stop         停止本地服务"
	@echo "  make clean        清理构建产物"
	@echo "  make pre-deploy   部署前安全检查（失败即非零）"
