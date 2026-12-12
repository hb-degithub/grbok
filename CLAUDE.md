<!--
  SYNC: Every agent turn starts by reading this file.
  PURPOSE: Architecture, conventions, and domain knowledge for "胡巴的博客".
  KEEP SHORT: Link to docs/ for deep dives.
-->

# 胡巴的博客 — AI Agent Context

## Identity
- **Site**: 胡巴的博客 (Huba's Blog)
- **Author**: HB
- **Since**: 2022
- **Domain**: hlydwz.com (production)

## Tech Stack
| Layer | Technology | Role |
|-------|-----------|------|
| Frontend (SSR) | Astro 7 (`@astrojs/node` standalone) + React 19 + TailwindCSS 4 | SSR pages and React islands (zero prerendered HTML) |
| Motion & Visuals | Framer Motion 13 + Three.js + ECharts 6 | Orbital Log UI, 2D/3D geo observatory, native rAF scroll motion |
| Search | PocketBase `/api/search` (`pb_hooks/search_api.pb.js`) | Server-side relevance-ranked search (Pagefind retired) |
| Backend | PocketBase 0.22.48 (`pocketbase:0.22.48-hlydwz`, SQLite) | Auth, DB, API, file storage, JSVM hooks |
| Internal Gateway | `admin-auth` (Node.js >=22 ESM, `:8787` Docker internal) | Nodemailer SMTP gateway, MaxMind GeoLite2 lookup, ESA purge |
| Reverse Proxy | Caddy 2.8.4-alpine | Reverse proxy (`:80` public, `:8080` loopback admin tunnel), static assets, security headers |
| Edge Protection | Alibaba Cloud ESA + SafeLine WAF | CDN/WAF and public ingress |
| Deployment | systemd (`blog-astro-ssr`) + Docker Compose | Astro SSR process + `caddy` / `pocketbase` / `admin-auth` containers |

## Architecture

```
Browser
  |
  v
Alibaba Cloud ESA (CDN + WAF)
  |
  v
SafeLine WAF (:80/:9443)
  |
  v
Caddy (127.0.0.1:18080 -> :80 public; 127.0.0.1:18081 -> :8080 SSH tunnel admin)
  |
  | +-- all pages, /sitemap-*.xml, /feed.xml ---> Astro SSR (systemd, :4321)
  | +-- /api/* (except blocked native auth) ----> PocketBase (Docker, :8090)
  | +-- real files only (/srv = dist/client) ---> Caddy file_server
```

Production uses Astro SSR. The `blog-astro-ssr` systemd service runs `dist/server/entry.mjs` on port `4321`. The SSR build emits **no prerendered pages** — `dist/client` contains only static assets — so Caddy proxies every page route (plus dynamic `sitemap-*.xml` and `feed.xml`) to SSR and only serves files that actually exist in `/srv`.

## Directory Structure

```
astro/                    # Astro SSR frontend (Node >=22.12.0)
  src/
    components/           # React islands: admin/ auth/ comments/ effects/ gallery/ guestbook/ home/ layout/ links/ posts/ search/ sidebar/ stats/ status/ ui/
    config/site.ts        # SITE_CONFIG (name, slogan, icp, social links...)
    hooks/                # Domain hooks & shared hooks (useAdminAuth, useComments, useSiteSettings...)
    layouts/              # BaseLayout, AdminLayout, AuthLayout, PostLayout
    lib/                  # pocketbase.ts, security.ts, markdown.ts, posts-feed.ts, services/, analytics/
    pages/                # Astro SSR pages + dynamic sitemap-*.xml.ts + feed.xml.ts
    styles/               # global.css + orbital.ts ("轨道日志" design tokens --sf-*)
    types/pocketbase.ts   # TS type definitions
  astro.config.mjs        # Object-form config with explicit loadEnv & passthroughImageService()

pb_hooks/                 # PocketBase server-side hooks (.pb.js entries + lib/*.js modules)
  admin_security.pb.js    # TOTP step-up & local recovery routes
  blog_auth.pb.js         # Custom auth facade (OTP, password reset, email verification)
  login_security.pb.js    # DB-backed per-IP & per-email password-login rate limiting
  search_api.pb.js        # Server-side relevance-ranked search (/api/search)
  scheduled_publish.pb.js # Due scheduled_at publishing cron (never revives withdrawals)
  validate_comment.pb.js  # Comment validation, depth limit (5), moderation & auth gate
  lib/admin_step_up.js    # Single source of truth for step-up credential issuance & verification
  lib/client_ip.js        # Trusted-proxy real IP resolution (PB_TRUSTED_PROXY_IPS)

pb_migrations/            # PocketBase schema migrations (*.pb.js, additive only)

admin-auth/               # Internal service (Node.js >=22 ESM, Docker-internal :8787)
  src/
    server.mjs            # /health, /internal/mail/*, /internal/esa/*
    mail/                 # Nodemailer SMTP gateway + MaxMind GeoLite2 lookup
    esa/                  # Alibaba Cloud ESA cache purge client
  test/                   # node --test unit & contract suites

tests/                    # Cross-platform integration tests & shared PocketBase harness
  _shared/pb-harness.mjs  # Shared PB 0.22.48 isolated test bootstrapper
  engineering/            # ops-config-gate.test.mjs, o4-local-parity.test.mjs
  offline-cache/          # Caddy cache layering & SW offline JSON contract tests
  security-rate/          # Pentest remediation & rate-limit fixtures

scripts/                  # Deployment, backup, verification, and benchmark scripts
  deploy-ssr.sh           # Standardized SSR deployment (sha256 + flock + in-place rsync + smoke)
  backup-pb-data.sh       # Mandatory age-encrypted pb_data backup
  build-pb-image.sh       # Builds pocketbase:0.22.48-hlydwz image
```

## Key Conventions

### Components & Styling
- React components are `.tsx` and **MUST use `export default`** (never named exports for React islands).
- Astro pages/layouts are `.astro`; use `client:visible` / `client:idle` / `client:load` intentionally.
- TailwindCSS 4 with Orbital Log `--sf-*` light/dark tokens in `astro/src/styles/global.css`.
- Use `clsx` and `tailwind-merge` (`cn`) for conditional classes.

### Security & Access Boundaries
- **PocketBase Admin UI (`/_/*`, `/api/admins/*`)**: Unconditionally blocked (`404` + `Cache-Control: no-store`) on public Caddy `:80`. Access ONLY via SSH tunnel to the dedicated `:8080` listener (`ssh -L 18081:127.0.0.1:18081 root@<server>` → `http://127.0.0.1:18081/_/`).
- **Admin MFA (TOTP Step-Up)**: Passkey/WebAuthn is retired and replaced by TOTP (`admin_security.pb.js` + `admin_totp_security.js`). Step-up credential issuance and verification live together in `pb_hooks/lib/admin_step_up.js` (single source of truth; no cross-container call required).
- **Comments & Email Verification**: Commenting requires an authenticated account with verified email (`20261123160000_require_auth_for_comments.pb.js`); edited comments are re-reviewed; replies whose parent is hidden/deleted are excluded from `public_comments`.
- **XSS & SSR Safety**: `astro/src/lib/security.ts` uses DOMPurify in browser and `isomorphic-dompurify` in SSR (fail-closed to escaped text if unavailable). `/_image*` and multi-encoded `%xx` paths are blocked at both Caddy and `astro/src/middleware.ts`.
- **Rate Limiting & Anti-Abuse**: Persistent SQLite buckets (`security_rate_buckets`) with trusted-proxy IP resolution (`client_ip.js`), plus ALTCHA proof-of-work captcha (`pb_hooks/lib/altcha.js`).
- **Headers**: Caddy handles HSTS, CSP, COOP/CORP, and directory/UA blocking; `X-Frame-Options` / `X-Content-Type-Options` / `Referrer-Policy` are owned by the ESA edge to prevent duplicate conflicting headers.

## Verification & Development

```bash
# Start local backend (PocketBase 0.22.48-hlydwz + Caddy + admin-auth)
docker compose -f docker-compose.local.yml --env-file .env.local up -d

# Start Astro dev server
cd astro && npm run dev            # http://localhost:4321

# Hard gates (aligned with .github/workflows/test.yml)
cd astro && npm run lint
cd astro && ALLOW_LOCALHOST_SITE=1 npm run check
cd astro && npx vitest run
cd astro && npm run test:admin-auth
cd admin-auth && npm test
node --test tests/engineering/ops-config-gate.test.mjs tests/engineering/o4-local-parity.test.mjs tests/offline-cache/caddy-cache-policy.test.mjs
cd astro && PUBLIC_SITE_URL=https://hlydwz.com PUBLIC_POCKETBASE_URL=https://hlydwz.com npm run build
```

## Deployment
- Use [scripts/deploy-ssr.sh](scripts/deploy-ssr.sh) (enforces `sha256sum`, `flock` serialization, in-place `rsync` preserving Caddy bind-mount inode, `blog-astro-ssr` restart, and smoke checks).
- Never delete and recreate `/opt/hlydwz-blog/current/astro/dist` (causes stale Docker bind mount inode 404).
- When updating `Caddyfile` (single-file bind mount), run `docker restart blog-caddy` rather than only `caddy reload` so the container picks up the new inode.
- See `docs/OPERATIONS_MANUAL.md` and `docs/releases/2026-11-29-release-runbook.md` for full runbooks.

## Gotchas
- `astro.config.mjs` must keep object-form export + explicit `loadEnv`; production builds hard-fail if `site` is localhost (bypass locally with `ALLOW_LOCALHOST_SITE=1`).
- Never deploy prerendered `index.html` or static page directories into `/srv` — they will shadow SSR routes.
- PocketBase 0.22.x Goja JSVM re-evaluates hook callbacks in isolated scopes; keep logic in `pb_hooks/lib/*.js` and `require(__hooks + '/lib/...')` inside callbacks.
- `pb_hooks` / `pb_migrations` changes are synced manually alongside `docker restart blog-pocketbase`; always run `backup-pb-data.sh` (`.tar.gz.age`) before schema changes.
