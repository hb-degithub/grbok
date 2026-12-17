# Gemini Agent 远程受限博客管理接口 Implementation Plan

> **For agentic workers:** Execute task-by-task with TDD and verification before each commit. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Build a physically isolated, scope-limited, auditable REST API (`/api/agent/v1/*`) and TOTP-protected admin console (`/admin/agent`) so Gemini Agent can manage posts, comments, and tags in the blog owner's name with zero destructive or high-privilege capabilities.

**Architecture:** PocketBase 0.22.48 server-side hooks (`pb_hooks/agent_api.pb.js`, `pb_hooks/agent_tokens_admin.pb.js`) backed by modular libs (`pb_hooks/lib/agent_*.js`), a private `agent_tokens` collection, a fail-closed `settings.agent_api_enabled` kill switch, Caddy request limits/headers, and an Astro SSR + React 19 admin page.

**Tech Stack:** PocketBase 0.22.48 (Goja JSVM), SQLite, Caddy 2.8.4, Astro 7 SSR, React 19, TailwindCSS 4, Node `--test`, Vitest.

## Global Constraints

- Design spec: `docs/superpowers/specs/2026-12-17-gemini-agent-api-design.md`
- `pb_migrations/` MUST NOT use native array higher-order methods (`.map`, `.filter`, `.forEach`, `.includes`, etc.); use plain `for` loops only and include a `down` migration.
- `pb_hooks/*.pb.js` callbacks are re-evaluated in isolated Goja runtimes; callbacks MUST `require(__hooks + '/lib/...')` inside the callback body and NEVER close over top-level file variables.
- `security_policy_store.js` (`DEFAULTS` + `BOUNDS`) and `security_rate_policies` migration rows MUST match 1:1.
- React components in `astro/src/components/` MUST use `export default`.
- No `DELETE` routes under `/api/agent/v1/*`; Agent replies MUST NOT enqueue outbound emails (`comment_mail_outbox`).
- All repo hard gates in `AGENTS.md` must pass before completion.

---

### Task 1: Migration & Rate Policy Registration
**Files:**
- Create: `pb_migrations/20261217120000_create_agent_tokens_and_policies.pb.js`
- Modify: `pb_hooks/lib/security_policy_store.js`

- [ ] Add `agent_tokens` private collection (`listRule`/`viewRule`/`createRule`/`updateRule`/`deleteRule` all `null`) with indexes on `selector` (unique), `owner`, `revoked_at`.
- [ ] Seed `settings` key `agent_api_enabled = false` (if absent).
- [ ] Seed `security_rate_policies` rows `agent_auth_fail_ip` (10/900s), `agent_api_read` (60/60s), `agent_api_write` (20/60s) with `sharedVersion`.
- [ ] Add matching `DEFAULTS` and `BOUNDS` entries to `pb_hooks/lib/security_policy_store.js`.
- [ ] Verify existing rate-policy unit/admin tests still pass and commit.

### Task 2: Agent Auth Core (`pb_hooks/lib/agent_auth.js`) + Unit Tests
**Files:**
- Create: `pb_hooks/lib/agent_auth.js`
- Create: `tests/agent-api/agent-auth.unit.test.mjs`

- [ ] Implement token generation (`hba_v1.<24>.<43>`), HS256 secret hashing (`ADMIN_AUTH_HASH_SECRET`), constant-time compare, IPv4 & IPv6 CIDR matcher, fail-closed kill-switch reader, owner validation (`admin`/`super_admin` + `verified()`), scope check, rate limiting (`agent_auth_fail_ip`, `agent_api_read`, `agent_api_write`), redacted IP logging, `last_used_*` update, and `audit_logs` writer.
- [ ] Write unit tests covering token parsing, HMAC verification, CIDR matching (IPv4 + IPv6 + single IP + malformed), scope validation, TTL validation, and kill-switch fail-closed behavior.
- [ ] Run `node --test tests/agent-api/agent-auth.unit.test.mjs` and commit.

### Task 3: Agent Domain Handlers & Hook Routes
**Files:**
- Create: `pb_hooks/lib/agent_posts.js`
- Create: `pb_hooks/lib/agent_comments.js`
- Create: `pb_hooks/lib/agent_tags.js`
- Create: `pb_hooks/lib/agent_tokens_admin.js`
- Create: `pb_hooks/agent_api.pb.js`
- Create: `pb_hooks/agent_tokens_admin.pb.js`

- [ ] Implement `agent_posts.js`: list, get (by ID or slug), create, patch (with automatic `post_versions` snapshot on title/excerpt/content change), status transition, transactional `post_tags` sync, author/views/likes lock, and `cache_auto_purge` integration.
- [ ] Implement `agent_comments.js`: list (with `author_email` and metadata, omitting `ip_address`), moderate (`status` & `deleted` only), reply & top-level comment as owner (HTML sanitization via `comment_moderation`, depth <= 5, no outbound mail).
- [ ] Implement `agent_tags.js`: list (with published/total post counts), create, patch with duplicate checks.
- [ ] Implement `agent_tokens_admin.js`: TOTP Step-Up protected status, global toggle (`super_admin`), token issuance (plaintext once, max 10 active per owner, 1..90 day TTL), single revoke, revoke-all (`super_admin`), all audited.
- [ ] Wire thin shells `agent_api.pb.js` (including `/api/agent/*` anti-enumeration guard & catch-all) and `agent_tokens_admin.pb.js`.

### Task 4: Real PocketBase 0.22.48 Integration & Security Tests
**Files:**
- Create: `tests/agent-api/agent-api.integration.test.mjs`

- [ ] Boot isolated PocketBase 0.22.48 instance via `tests/_shared/pb-harness.mjs` with repo `pb_migrations/` & `pb_hooks/`.
- [ ] Test end-to-end admin TOTP step-up token issuance, kill-switch toggle, posts CRUD + version snapshot + author lock, comments list/moderate/reply (verifying `author_email` present, `ip_address` absent, `comment_mail_outbox` empty), tags CRUD, `audit_logs` records.
- [ ] Test security invariants: agent token rejected on `/api/collections/*` and `/api/blog-admin/*`, `DELETE` unavailable, scope violation 403, anti-enumeration uniform 401 on `/api/agent/*`, IP allowlist 403, rate limit 429, instant revoke & kill-switch 503.
- [ ] Run `node --test tests/agent-api/agent-api.integration.test.mjs` and commit.

### Task 5: Caddy Configuration Updates
**Files:**
- Modify: `Caddyfile`
- Modify: `Caddyfile.local`

- [ ] Add `/api/agent/v1/posts*` (2MB) and `/api/agent/*` (64KB) `request_body` limits in `Caddyfile` and update `@other_api` exclusions.
- [ ] Ensure `/api/agent/*` responses carry `Cache-Control: no-store` and `X-Robots-Tag: noindex, nofollow, noarchive` in both `Caddyfile` and `Caddyfile.local`.
- [ ] Verify `caddy-cache-policy.test.mjs`, `ops-config-gate.test.mjs`, `o4-local-parity.test.mjs`, `docker compose config -q`, and `caddy validate` (if binary available) and commit.

### Task 6: Frontend Admin Console (`/admin/agent`) & Unit Tests
**Files:**
- Create: `astro/src/lib/services/agentAccessService.ts`
- Create: `astro/src/components/admin/AgentAccessManager.tsx`
- Create: `astro/src/pages/admin/agent/index.astro`
- Modify: `astro/src/components/admin/AdminSidebar.tsx`
- Create: `astro/src/components/admin/__tests__/AgentAccessManager.test.tsx`

- [ ] Implement `agentAccessService.ts` using `getPocketBase().send()` + `notifyStepUpExpired`.
- [ ] Implement `AgentAccessManager.tsx` (`export default`) with global kill-switch, revoke-all, issue token form (7/30/90d presets, 6 scopes + templates, optional IP/CIDR allowlist), one-time plaintext token modal, token table with single revoke, and collapsible Gemini API quickstart prompt card (zero plaintext token).
- [ ] Add `/admin/agent` Astro page and sidebar entry in `AdminSidebar.tsx`.
- [ ] Add Vitest suite `AgentAccessManager.test.tsx` and run `npx vitest run`.

### Task 7: Full Verification & Hard Gates
- [ ] Run all `AGENTS.md` acceptance commands fresh and verify exit code 0 with zero failures.
