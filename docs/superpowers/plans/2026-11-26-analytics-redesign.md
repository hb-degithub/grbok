# Analytics Observatory Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Deliver trustworthy anonymous analytics, a map-first public observatory, and an administrator workbench with 90-day cross-dimensional drilldown and safe aggregate export.

**Architecture:** Retain PocketBase `page_views` as the 90-day raw source. Add daily anonymous rollups plus an explicit finalization watermark; query totals and single dimensions from rollups but every multi-filter drilldown from raw only. New typed frontend services feed small React components, lazy ECharts trend/map panels, and the existing admin step-up flow.

**Tech Stack:** PocketBase 0.22.21 JSVM / SQLite, Astro 7 SSR, React 19, TypeScript, ECharts 6, Three.js only on explicit 3D, Vitest, Playwright, PowerShell PB integration fixtures.

## Global Constraints

- Read and obey `AGENTS.md` and `CLAUDE.md`; React components use only `export default`.
- Never edit an applied migration. New migration only; no native JSVM array methods. Keep existing `stats_lib.js` route behavior and friend-link tests compatible during migration.
- Source specification: `docs/superpowers/specs/2026-11-26-analytics-redesign-design.md`. The reviewed corrections are binding.
- Raw `page_views` remains HMAC-per-day, at most 90 natural days, Asia/Shanghai. No cross-day identifier, IP, city, UA, raw referrer, session or UTM is added.
- `analytics_daily_dimensions` is not a cube. A request with two or more active dimensions (including object drilldown) uses raw exclusively; never add raw and rollup counts.
- 90-day cross-filter comparison is unavailable. Do not extend raw retention to manufacture it.
- Public country data is categorical only. Small countries with `max(page_views, visitor_days) < 5` return no value and no map heat. Other public countries expose only fixed levels (5–49 low, 50–499 medium, 500+ high), never exact views/visitorDays or a countable other bucket. Admin drilldown may expose exact aggregates after step-up.
- Admin drilldown and export require `requireAdminStepUp({requireVerifiedEmail:true})` and reject role `author`. Do not reuse `stats_lib.isAdminRequest` as authorization.
- No new chart or OLAP dependency. Default 2D; lazy 3D; preserve reduced motion, touch/keyboard alternatives and table equivalents.
- Frontend and admin hard gates: `cd astro && npm run build`, `cd astro && npx vitest run`, `cd astro && npm run test:admin-auth`. PB changes also require the real PB fixture, migration apply, login and comment checks.
- This plan is executed in three independently reviewable releases: A (Tasks 1–4, trustworthy API while old UI remains), B (Tasks 5–8, public observatory), C (Tasks 9–12, admin drilldown/export). Do not combine all tasks into one commit or dispatch children editing the same files.

## File Structure

**Backend**

- `pb_hooks/lib/analytics_time.js`: pure calendar-window and fixed-offset bucketing helpers; no PocketBase globals.
- `pb_hooks/lib/analytics_contract.js`: pure range/filter validation, shared metric helpers and public-country suppression.
- `pb_hooks/lib/analytics_schema.js`: additive collection/field/index creation used by one new migration.
- `pb_hooks/lib/analytics_rollup.js`: idempotent daily aggregation, zero-day rows, watermark and guarded retention.
- `pb_hooks/lib/analytics_query.js`: raw/rollup query matrix, bound SQL, overview/drilldown DTOs and bounded CSV.
- `pb_hooks/analytics_api.pb.js`: self-contained `routerAdd` callbacks for the three endpoints and cron callback.
- `pb_hooks/lib/stats_lib.js`: only path/post/geo normalization and legacy city-field removal; delegate new analytics behavior to modules.
- `pb_hooks/lib/stats_geo.js`: trusted-proxy-only ESA headers and explicit geo status.
- `pb_migrations/20261126183000_create_analytics_rollups.pb.js`: additive schema and indexes, down migration; no data deletion.

**Frontend**

- `astro/src/lib/analytics/types.ts`: canonical DTOs (`AnalyticsRange`, `AnalyticsFilters`, `Coverage`, `AnalyticsOverview`, `AnalyticsDrilldown`).
- `astro/src/lib/analytics/format.ts`: date/count/percentage formatting and truthful metric captions.
- `astro/src/lib/services/analyticsService.ts`: typed PB `send` requests, explicit admin headers when required, bounded CSV download.
- `astro/src/hooks/domains/useAnalytics.ts`: abort/stale-response handling, URL state and independent overview/drilldown states.
- `astro/src/components/stats/StatsDashboard.tsx`: public composition only.
- `astro/src/components/stats/MetricReadouts.tsx`: four correctly named readouts.
- `astro/src/components/stats/TrendPanel.tsx`: lazy trend and accessible data table.
- `astro/src/components/stats/GeoObservatory.tsx`: map/list selection and status composition.
- `astro/src/components/stats/DualModeGeoMap.tsx`: real 2D map / optional 3D renderer only.
- `astro/src/components/stats/RankedBreakdown.tsx`: public content/referrer summaries.
- `astro/src/lib/echarts-core.ts`: shared tree-shaken ECharts registration; `echarts-map.ts` retains GeoJSON registration and imports this core.
- `astro/src/components/admin/InsightsDashboard.tsx`: workbench composition, not a monolith of charts and tables.
- `astro/src/components/admin/analytics/AnalyticsFilters.tsx`: URL-backed filters, mobile drawer and reset.
- `astro/src/components/admin/analytics/DimensionExplorer.tsx`: dimension navigation and paged table.
- `astro/src/components/admin/analytics/DrilldownPanel.tsx`: selected-object trend and related dimensions.
- `astro/src/pages/admin/stats/index.astro`: compatibility redirect; `/admin/insights` remains canonical.

## Fixed Interfaces

```ts
export type AnalyticsRange = '7d' | '30d' | '90d' | '1y' | 'all';
export type AnalyticsDimension = 'post' | 'path' | 'referrer' | 'country' | 'region' | 'device';
export interface AnalyticsFilters {
  postId?: string;
  path?: string;
  referrerOrigin?: string;
  country?: string;
  region?: string;
  device?: 'desktop' | 'mobile' | 'tablet' | 'bot';
}
export interface AnalyticsQuery {
  range: AnalyticsRange;
  filters: AnalyticsFilters;
  compare: boolean;
  dimension?: AnalyticsDimension;
  page?: number;
  limit?: number;
}
export interface Coverage {
  mode: 'raw' | 'rollup' | 'mixed-daily';
  timezone: 'Asia/Shanghai';
  sourceMinDay: string;
  rawFromDay: string;
  lastFinalizedDay: string;
  coveredDays: number;
  missingDays: string[];
  partial: boolean;
  detail: 'available' | 'POLICY_LIMITED' | 'CROSS_FILTER_REQUIRES_RAW';
}
export interface AnalyticsOverview {
  meta: { range: AnalyticsRange; from: string; toExclusive: string; generatedAt: string };
  coverage: Coverage;
  metrics: {
    pageViews: number | null;
    visitorDays: number | null;
    averageDaily: number | null;
    completeDayAverage: number | null;
    coveredDayAverage: number | null;
    todayPartial: number | null;
    interactions: number | null;
  };
  compare: { available: boolean; baseline: number | null; delta: number | null; reason?: string };
  series: { bucket: string; pageViews: number; visitorDays: number; complete: boolean }[];
  countries: { key: string; level: 'low' | 'medium' | 'high' }[];
  smallCountryCount: number;
  geo: { status: 'ready' | 'empty' | 'unavailable' };
  availability: { views: boolean; interactions: boolean; geo: boolean };
  topPosts: { key: string; title: string; slug: string; views: number }[];
  topReferrers: { key: string; views: number }[];
}
export interface AnalyticsDrilldown extends AnalyticsOverview {
  items: { key: string; label: string; views: number; visitorDays: number }[];
  pagination: { total: number; page: number; limit: number; totalPages: number };
}
```

Every response uses these exact fields. Unknown values are explicit; they are never converted to zero to make the UI look complete.

---

### Task 1: Lock legacy behavior and add calendar/filter contracts

**Files:**
- Create: `pb_hooks/lib/analytics_time.js`
- Create: `pb_hooks/lib/analytics_contract.js`
- Create: `tests/frontend-backend/analytics_contract_test.cjs`
- Modify: `scripts/test-stats-friend-local.ps1:155-218`
- Modify: `tests/frontend-backend/stats_friend_fixture.pb.js`

**Interfaces:** Produces pure `windowForRange(range, now)` returning UTC `[from,toExclusive)` plus local `days`, and `normalizeQuery(input)` returning `AnalyticsQuery` or `{error:'INVALID_RANGE'|'INVALID_FILTER'}`. No DB access in this task.

- [ ] **Step 1: Write failing pure contract tests.** Use Node's built-in test runner and a VM context with `module.exports`; do not load PocketBase globals.

```js
const test = require('node:test');
const assert = require('node:assert/strict');
const time = require('../../pb_hooks/lib/analytics_time.js');
const contract = require('../../pb_hooks/lib/analytics_contract.js');

test('7d contains seven Asia/Shanghai dates and a UTC exclusive boundary', () => {
  const result = time.windowForRange('7d', new Date('2026-11-26T03:00:00Z'));
  assert.equal(result.from, '2026-11-19 16:00:00');
  assert.equal(result.toExclusive, '2026-11-26 16:00:00');
  assert.equal(result.days.length, 7);
  assert.equal(result.days[0], '2026-11-20');
  assert.equal(result.days[6], '2026-11-26');
});

test('average denominator includes zero-view days and previous period is complete', () => {
  assert.equal(contract.averageDaily(14, ['2026-11-20', '2026-11-21']), 7);
  assert.equal(contract.averageDaily(0, ['2026-11-20', '2026-11-21']), 0);
  const query = contract.normalizeQuery({ range: '90d', postId: 'p1', country: 'CN', compare: '1' });
  assert.equal(query.compare, true);
  assert.equal(contract.canCompareRaw(query, '2026-11-26', '2026-08-29'), false);
});

test('invalid ranges, incompatible post/path and dangerous dimensions fail closed', () => {
  assert.equal(contract.normalizeQuery({range:'90d'}).range, '90d');
  assert.equal(contract.normalizeQuery({range:'999d'}).error, 'INVALID_RANGE');
  assert.equal(contract.normalizeQuery({postId:'p1',path:'/about'}).error, 'INVALID_FILTER');
  assert.equal(contract.normalizeQuery({dimension:'visitor_hash'}).error, 'INVALID_FILTER');
});

test('small public country has no numeric DTO or heat value', () => {
  assert.deepEqual(contract.publicCountry({key:'CN',views:4,visitorDays:4}), null);
  assert.deepEqual(contract.publicCountry({key:'CN',views:5,visitorDays:1}),
    {key:'CN',views:5,visitorDays:1});
});
```

- [ ] **Step 2: Run tests and confirm failure.** `node --test tests/frontend-backend/analytics_contract_test.cjs` → FAIL `Cannot find module ... analytics_time.js`.

- [ ] **Step 3: Implement deterministic fixed-offset calendar helpers.** Use a pure date-shift function; never `setDate` across local DST.

```js
'use strict';
var OFFSET_MINUTES = 8 * 60;
var DAY_MS = 86400000;
function pad(n) { return String(n).padStart(2, '0'); }
function localDay(date) {
  var shifted = new Date(date.getTime() + OFFSET_MINUTES * 60000);
  return shifted.getUTCFullYear() + '-' + pad(shifted.getUTCMonth() + 1) + '-' + pad(shifted.getUTCDate());
}
function shiftDay(day, amount) {
  var parts = day.split('-').map(Number);
  return localDay(new Date(Date.UTC(parts[0], parts[1] - 1, parts[2] + amount) - OFFSET_MINUTES * 60000));
}
function utcBoundary(day) {
  var parts = day.split('-').map(Number);
  return new Date(Date.UTC(parts[0], parts[1] - 1, parts[2]) - OFFSET_MINUTES * 60000)
    .toISOString().replace('T', ' ').slice(0, 19);
}
function windowForRange(range, now) {
  var count = range === '7d' ? 7 : range === '30d' ? 30 : range === '90d' ? 90 : range === '1y' ? 365 : 1;
  var end = localDay(now);
  var start = shiftDay(end, 1 - count);
  var days = [];
  for (var i = 0; i < count; i++) days.push(shiftDay(start, i));
  return { from: utcBoundary(start), toExclusive: utcBoundary(shiftDay(end, 1)), days: days, today: end };
}
module.exports = { localDay: localDay, shiftDay: shiftDay, utcBoundary: utcBoundary, windowForRange: windowForRange };
```

- [ ] **Step 4: Implement exact whitelist/filter helpers and metric functions.** Include `RANGES`, `DIMENSIONS`, `DEVICES`, `averageDaily(total, days)`, `canCompareRaw(query,today,rawFromDay)` and `publicCountry(row)`. Count active filters; `path` and `postId` conflict. `canCompareRaw` checks the entire preceding complete-day interval is at or after `rawFromDay`; return false for any 90-day raw query.

- [ ] **Step 5: Extend the legacy integration assertions with real route contracts.** Keep old `/api/blog-stats` and friend-link markers; add a test that public legacy `geo.regions` has no `city` after Task 2. Do not replace actual PB checks with source-string matching.

- [ ] **Step 6: Run tests and commit.** `node --test tests/frontend-backend/analytics_contract_test.cjs` → PASS. Commit `test: lock analytics calendar and filter contracts` with only Task 1 files.

### Task 2: Add safe analytics schema, post identity and trusted geo collection

**Files:**
- Create: `pb_hooks/lib/analytics_schema.js`
- Create: `pb_migrations/20261126183000_create_analytics_rollups.pb.js`
- Create: `tests/frontend-backend/analytics_schema_fixture.pb.js`
- Modify: `pb_hooks/lib/stats_lib.js:35-69,165-227,264-376,461-481`
- Modify: `pb_hooks/lib/stats_geo.js:121-135,205-220`
- Modify: `Caddyfile` only at the PocketBase reverse-proxy header block
- Modify: `scripts/test-stats-friend-local.ps1`

**Interfaces:** Produces collections/fields exactly from spec: `analytics_daily`, `analytics_daily_dimensions`, `analytics_meta`; `page_views.post_id` (`cascadeDelete:false`), `geo_status`; composite indexes `(event,created)`, `(post_id,event,created)`, `(visitor_hash,path,created)`. New `stats_geo.resolve(e,ip)` returns `{country,region_code,city,source,status}`.

- [ ] **Step 1: Write failing migration fixture.** Seed posts with `published`, `archived`, and a deleted post; create old and new page views. Assert all three collections exist, zero-day rows are possible, relation deletion preserves `page_views`, index names exist, and no public raw rule is added.

```js
function expectSchema(dao) {
  var daily = dao.findCollectionByNameOrId('analytics_daily');
  var dimensions = dao.findCollectionByNameOrId('analytics_daily_dimensions');
  var meta = dao.findCollectionByNameOrId('analytics_meta');
  if (!daily || !dimensions || !meta) throw new Error('analytics schema missing');
  var views = dao.findCollectionByNameOrId('page_views');
  var relation = views.schema.getFieldByName('post_id');
  if (!relation || relation.options.cascadeDelete) throw new Error('unsafe post relation');
  if (views.listRule !== '@request.auth.role = "admin" || @request.auth.role = "super_admin"') {
    throw new Error('page_views public read rule changed');
  }
}
```

- [ ] **Step 2: Run fixture through a real isolated PB 0.22.48 using the new Linux Node harness.** Reuse `scripts/test-pentest-remediation-local.mjs` bootstrap/lifecycle patterns, copying all production hooks and migrations plus the schema fixture. Set `TZ=Asia/Shanghai` and a test `MAIL_HASH_SECRET`. Expect FAIL missing collection. Then run `bash scripts/verify-pocketbase-migrations-linux.sh` against the pinned 0.22.21 production image. PowerShell scripts remain supplemental Windows checks, not evidence of local execution.

- [ ] **Step 3: Implement additive migration using repository `Dao`, `Collection`, `SchemaField` patterns.** All analytics list/view/create/update/delete rules are null. `analytics_daily` fields: unique `day`, integer counts, `finalized_at`; dimensions unique logical `(day,dimension,value_key)` enforced by a SQLite unique index; meta has fixed singleton `key='analytics'`, timezone, source/watermark dates. Down removes only new collections and fields/indexes, never old rows.

- [ ] **Step 4: Normalize collection input without expanding collection policy.** Validate full path before stripping `?` and `#`. Resolve article after normalization. New `/posts/<slug>` events retain the existing privacy/anti-pollution boundary: only a published post writes `page_views` and increments `posts.views`; draft, archived and unknown slugs write neither. Set `post_id` for each admitted published event. Historical raw rows for later-unpublished/deleted posts retain their identity during Task 3 backfill and map to the unavailable-post bucket when no longer public; never reinterpret that backfill rule as permission to collect new non-published views. Keep `posts.views` behavior unchanged.

- [ ] **Step 5: Fail closed for spoofed geo headers.** Only accept `ali-*` headers if `client_ip.js` trusted-proxy matching accepts the TCP peer. Caddy overwrites/removes incoming `Ali-Ip-Country`, `Ali-Geo-Country`, `Ali-Geo-Region`, `Ali-Geo-City`. Keep GeoLite2 fallback and set `resolved/unavailable/unresolved` explicitly. Historical empty country becomes unavailable only if configuration evidence exists; otherwise unresolved.

- [ ] **Step 6: Remove legacy public city output without removing the server-side field.** Public `geo.regions` is removed entirely; anonymous clients cannot obtain region counts or city fields. Public `geo.countries` must suppress every country whose `max(views,uniqueVisitors)<5`, without a numeric other bucket. Admin region drilldown is deferred to the new step-up API. Update the PowerShell fixture assertion to assert this behavior directly rather than keying it off a migration filename.

- [ ] **Step 7: Test spoofing and deletion.** Forge `ali-ip-country: US` from untrusted peer while GeoLite2 returns CN; stored country must not be US. Delete a post after view insert; page view remains. Run schema fixture and old stats fixture → PASS.

- [ ] **Step 8: Commit.** Commit `feat: add safe analytics schema and trusted collection` with explicit pb_data backup note in commit body, not a production migration run.

### Task 3: Implement idempotent rollup, watermark and guarded retention

**Files:**
- Create: `pb_hooks/lib/analytics_rollup.js`
- Create: `tests/frontend-backend/analytics_rollup_fixture.pb.js`
- Modify: `pb_hooks/lib/stats_lib.js:522-531`
- Modify: `pb_hooks/stats_track.pb.js:24-26`
- Modify: `scripts/test-stats-friend-local.ps1`

**Interfaces:** Produces `finalizeDay(day)`, `backfill()`, `retentionCleanup(now)`, `readMeta()`. `finalizeDay` writes a zero row for a day with no events and advances only a contiguous watermark in one transaction.

- [ ] **Step 1: Write failing real-PB fixture.** Seed day D-91 (2 views, one post, one bot), D-90 (zero views), D-1 (post×CN×mobile×referrer A), D (today raw). Include empty referrer, missing geo, non-post `/about`, missing `/posts/gone`, and 101 unique paths.

```js
finalizeDay('2026-11-24');
var first = snapshot();
finalizeDay('2026-11-24');
assert.deepEqual(snapshot(), first); // idempotent, not +=
assert.equal(daily('2026-11-24').page_views, 3);
assert.equal(daily('2026-11-25').page_views, 0); // finalized zero day
assert.equal(meta().last_finalized_day, '2026-11-25');
assert.equal(sum('post') + sum('path'), daily('2026-11-24').page_views);
assert.equal(pathRows().length <= 101, true); // top 100 + other
```

- [ ] **Step 2: Run fixture → FAIL** `finalizeDay is not a function`.

- [ ] **Step 3: Implement day aggregation with bound parameters.** Aggregate `COUNT(*)`, `COUNT(DISTINCT visitor_hash)`, and geo state counts in local date buckets. Store explicit `post/unavailable`, `path/other`, empty-referrer and unknown-geo keys. Cap only long-term path dimension at top 100 plus `other`. Region key is normalized `country|region_code`. Delete and rewrite only the target day's derived rows within its transaction; never accumulate across runs.

- [ ] **Step 4: Implement watermark/backfill.** Start from actual `MIN(created)` and finalize chronologically through yesterday. `source_min_day` and `last_finalized_day` live only in meta. Stop on failure; never skip a failed day and advance. Record a safe error log without raw IP/visitor hash.

- [ ] **Step 5: Guard cleanup.** Calculate `rawFromDay = shiftDay(today,-89)`. Delete only rows older than its UTC boundary **and** whose local day is `<= last_finalized_day`. A simulated rollup failure on D-91 must leave D-91 intact, expose a missing day, and not advance the watermark. Next successful retry may finalize and then delete it.

- [ ] **Step 6: Register one cron** `analytics-daily-finalize` before retention cleanup, using self-contained callback `require(__hooks + '/lib/analytics_rollup.js')`. Old cleanup delegates to the guarded implementation.

- [ ] **Step 7: Verify.** Run new fixture twice, legacy stats fixture, and migration down/up in a disposable PB dir → PASS and identical aggregate snapshot. Commit `feat: finalize anonymous daily analytics safely`.

### Task 4: Implement overview/drilldown APIs and secure export

**Files:**
- Create: `pb_hooks/lib/analytics_query.js`
- Create: `pb_hooks/analytics_api.pb.js`
- Create: `tests/frontend-backend/analytics_api_fixture.pb.js`
- Create: `scripts/test-analytics-local.mjs`
- Modify: `astro/src/lib/admin-step-up.ts:91-124`
- Modify: `tests/frontend-backend/stats_friend_fixture.pb.js` only if shared setup is required

**Interfaces:** Produces `overview(e)`, `drilldown(e)`, `exportCsv(e)` returning the fixed TypeScript DTOs. Routes exactly `/api/analytics/overview`, `/drilldown`, `/export`.

- [ ] **Step 1: Write integration tests with a fixed now and known seeded records.** Test the matrix below with exact numbers, not just response keys.

| Query | Expected source/result |
| --- | --- |
| 30d no filters | rollup full days + today raw; no double count |
| 30d single country | raw query, matching country only |
| 30d post + country + device | raw exclusively; never rollup |
| 90d post + country + compare | current raw valid; `compare.available=false` |
| 1y totals | monthly rollup only |
| 1y drilldown | `POLICY_LIMITED`, no raw response |
| pre-raw cross filter | `CROSS_FILTER_REQUIRES_RAW`, no fake zeros |
| failed finalization day | `missingDays`, `partial=true`, no zero-filled missing bucket |
| anonymous `?detail=1` | unchanged public DTO, no region/city |
| author drilldown/export | 403 |
| admin token without step-up | 403 `ADMIN_STEP_UP_REQUIRED` |
| verified admin + valid step-up | allowed aggregate only |

- [ ] **Step 2: Run** `node scripts/test-analytics-local.mjs` → FAIL 404 on new endpoints. Reuse the Linux Node/PocketBase bootstrap and HTTP helpers from `scripts/test-pentest-remediation-local.mjs`, copying its imports and lifecycle cleanup rather than introducing a second process framework. Keep `.ps1` variants as Windows-only supplemental checks; never mark them passed without execution.

- [ ] **Step 3: Implement query planning.** `activeDimensionCount >= 2 || object drilldown` plans raw for the entire metric/series/dimension request. Otherwise rollup is authoritative through `last_finalized_day`; only unfinished dates use raw with `mixed-daily`. Compute all SQL with fixed whitelisted column mappings and bound values; `page` default 1, `limit` default 20/max100, `totalPages`, stable views-desc/key-asc ordering. Add short-lived cache keys containing full query and access scope.

- [ ] **Step 4: Implement metrics precisely.** `averageDaily` includes all requested dates, `completeDayAverage` excludes today, `coveredDayAverage/coveredDays` is only supplemental. `compare.baseline/delta` uses complete days on both sides only when both intervals have complete source coverage. 90d cross-filter always unavailable. Interactions count post-linked reactions and approved undeleted comments created in the selected window; cumulative content score remains a separate unchanged `post-engagement` concern.

- [ ] **Step 5: Apply privacy and authorization.** Public country DTO omits any country where `max(views,visitorDays)<5`; it has no numeric other bucket. Protected endpoints call `stepUp.requireAdminStepUp(e,{requireVerifiedEmail:true})`, then require actor role exactly admin or super_admin. Return no raw records or sensitive fields. Frontend `installAdminStepUpHeaders` includes `/api/analytics/drilldown` and `/api/analytics/export` in `isAdminApi`, so session/fingerprint headers are sent even when step-up expired; test 403 recovery, not silent retry loops.

- [ ] **Step 6: Implement bounded CSV.** Export current filter aggregate up to 10000 rows, include range/filter/timezone/definition header. Return `X-Exported-Rows`, `X-Truncated: true|false` and `Content-Disposition` response headers so the frontend can announce truncation without parsing sensitive content. Escape quotes, commas/newlines and prefix dangerous spreadsheet cells beginning `=,+,-,@` with `'`. No city/IP/visitor hash/UA/raw timestamps. `exportCsv` must explicitly carry PB `Authorization`, admin session, fingerprint, client time, X-Requested-With and optional step-up headers, plus a unique `_ts` cache buster; raw `fetch` does not inherit `pb.beforeSend`.

- [ ] **Step 7: Verify and commit.** Run API fixture, old stats/friend fixture, and `docker compose config` because Caddy changed. Expected: all new matrix cases PASS; anonymous and role-only admin cannot export. Commit `feat: add secure analytics overview and drilldown API`.

### Task 5: Add typed frontend analytics data layer

**Files:**
- Create: `astro/src/lib/analytics/types.ts`
- Create: `astro/src/lib/analytics/format.ts`
- Create: `astro/src/lib/services/analyticsService.ts`
- Create: `astro/src/lib/services/__tests__/analyticsService.test.ts`
- Create: `astro/src/lib/analytics/__tests__/format.test.ts`
- Create: `astro/src/hooks/domains/useAnalytics.ts`
- Create: `astro/src/hooks/domains/__tests__/useAnalytics.test.tsx`

**Interfaces:** Produces `analyticsService.overview(query)`, `.drilldown(query)`, `.exportCsv(query)`, and `useAnalytics({scope:'public'|'admin'})`. Existing `insightsService` remains until Task 9.

- [ ] **Step 1: Write failing service/format tests.** Mock `getPocketBase` exactly as `insightsService.test.ts` does. Assert query encoding, null metric protection, and no silent range fallback.

```ts
it('keeps 90d and encodes cross filters', async () => {
  await analyticsService.overview({range:'90d',filters:{postId:'p 1',country:'CN'},compare:true});
  expect(fake.sent[0]).toContain('/api/analytics/overview?');
  expect(fake.sent[0]).toContain('range=90d');
  expect(fake.sent[0]).toContain('postId=p+1');
});
it('uses truthful labels and complete-day comparison', () => {
  expect(metricCaption('visitorDays')).toContain('非跨天独立访客');
  expect(metricCaption('averageDaily')).toContain('含今天');
  expect(compareText({available:false,reason:'RAW_HISTORY_UNAVAILABLE'})).toBe('暂无可比历史');
});
```

- [ ] **Step 2:** `cd astro && npx vitest run src/lib/services/__tests__/analyticsService.test.ts src/lib/analytics/__tests__/format.test.ts` → FAIL module missing.

- [ ] **Step 3: Implement DTOs/service.** Use `getPocketBase().send`; construct `URLSearchParams`, never raw concatenated filter values. Preserve API error codes for UI capability messages. `exportCsv` uses a same-origin `fetch` with credentials and admin headers, parses CSV errors before download, and revokes object URLs.

- [ ] **Step 4: Write hook stale-response tests.** Deferred request A for CN, request B for US; resolve B then A; visible data must remain US. Abort on unmount, retain previous successful sections on partial failure, expose `retry()` per request. Parse URL `range=7d|30d|90d|1y|all`, known filters/dimension/page only; history back restores state without duplicate writes.

- [ ] **Step 5: Implement hook and test.** `cd astro && npx vitest run src/hooks/domains/__tests__/useAnalytics.test.tsx src/lib/services/__tests__/analyticsService.test.ts src/lib/analytics/__tests__/format.test.ts` → PASS. Commit `feat: add typed analytics frontend data layer`.

### Task 6: Build accessible trend/readout observatory primitives

**Files:**
- Create: `astro/src/lib/echarts-core.ts`
- Create: `astro/src/components/stats/MetricReadouts.tsx`
- Create: `astro/src/components/stats/TrendPanel.tsx`
- Create: `astro/src/components/stats/RankedBreakdown.tsx`
- Create: `astro/src/components/stats/__tests__/TrendPanel.test.tsx`
- Modify: `astro/src/lib/echarts-map.ts:11-18`

**Interfaces:** `MetricReadouts({metrics,compare,coverage})`, `TrendPanel({series,compareSeries,loading,error,onRetry})`, `RankedBreakdown({title,items,onSelect?})`. All React components default export.

- [ ] **Step 1: Write failing tests.** Mock `echarts-core` with `init/setOption/resize/dispose`. Assert 7 zero-view days remain visible, a missing day is not zero, partial/current coverage disables comparison, error retry does not reload page, and a table alternative exposes every numeric value.

```tsx
render(<TrendPanel series={[{bucket:'2026-11-25',pageViews:0,visitorDays:0,complete:true},
  {bucket:'2026-11-26',pageViews:4,visitorDays:2,complete:false}]} loading={false} onRetry={vi.fn()} />);
expect(screen.getByRole('table',{name:'访问趋势数据'})).toBeTruthy();
expect(screen.getByText('尚未日结')).toBeTruthy();
expect(screen.getByText('0')).toBeTruthy();
```

- [ ] **Step 2:** `cd astro && npx vitest run src/components/stats/__tests__/TrendPanel.test.tsx` → FAIL missing component.

- [ ] **Step 3: Implement shared ECharts core and lazy panel.** Register LineChart, Grid/Tooltip/Legend/DataZoom, CanvasRenderer; map module reuses the same core. Dynamic import on intersection, dispose on unmount, ignore zero-size resize, stable height and `aria-busy`. Use `--sf-*` colors resolved at option creation and update on theme change. Reduced motion disables animation.

- [ ] **Step 4: Implement readouts/ranking with no anonymous other-country value.** Readout labels: `近 N 天浏览量`, `访客·日`, `日均浏览（含今天）`, `当前有效互动`. Explain bot inclusion and cumulative content score separately. No CountUp when reduced motion.

- [ ] **Step 5:** Run focused tests and existing `DualModeGeoMap.test.tsx` → PASS; commit `feat: add accessible observatory metric and trend panels`.

### Task 7: Rebuild global footprint as linked real map and ranking

**Files:**
- Create: `astro/src/components/stats/GeoObservatory.tsx`
- Create: `astro/src/components/stats/__tests__/GeoObservatory.test.tsx`
- Modify: `astro/src/components/stats/DualModeGeoMap.tsx`
- Modify: `astro/src/components/stats/DualModeGeoMap.test.tsx`
- Modify: `astro/src/lib/geoConstants.ts` only if a missing country mapping is exposed by fixture

**Interfaces:** `GeoObservatory({countries,smallCountryCount,status:'ready'|'empty'|'unavailable'|'error',canDrilldown,onDrilldown,onRetry})`; map emits `onSelect(countryKey|null)` and accepts `selectedCountry`.

- [ ] **Step 1: Add failing interaction tests.** Use real-shaped CN/US country DTOs, mock ECharts and lazy Globe3D. Assertions: default 2D; no three import until 3D click; click ranking updates map selected data and detail; map event updates selected ranking; reset zoom and keyboard selection work; small countries have neither item numeric value nor `series.data` value; error retry preserves 2D switch; zero/empty/unavailable are different messages.

```tsx
fireEvent.click(screen.getByRole('button',{name:/中国/}));
expect(screen.getByRole('region',{name:'全球足迹'}).getAttribute('data-selected')).toBe('CN');
expect(latestOption().geo.regions.find((d:any)=>d.name==='中国').selected).toBe(true);
expect(latestOption().series[0].data.some((d:any)=>d.regionId==='SMALL')).toBe(false);
fireEvent.keyDown(screen.getByRole('tab',{name:'2D'}),{key:'ArrowRight'});
expect(screen.getByRole('tab',{name:'3D'})).toHaveAttribute('aria-selected','true');
```

- [ ] **Step 2:** Run both map tests → FAIL missing linked selection/new status behavior.

- [ ] **Step 3: Implement composition and actual map.** Desktop CSS grid `minmax(0,2fr) minmax(240px,1fr)`; mobile stacks with `clamp(280px,60vw,520px)` map height. Keep `world-zh.json` standard boundary handling and CN merging. Use map IDs and Chinese names consistently. Include zoom/reset/legend, 2D/3D tabpanel associations and arrow-key navigation. 3D fallback sets 2D without `window.location.reload`. Keep chart/table fallback alive on renderer failure.

- [ ] **Step 4: Verify reduced motion/mobile.** Test no automatic 3D and no animation under reduced motion. Add a Playwright viewport case at 375px and desktop 1440px, both themes, asserting no overflow and ranking/map selection.

- [ ] **Step 5:** `cd astro && npx vitest run src/components/stats` → PASS. Commit `feat: link world map and geographic analytics ranking`.

### Task 8: Ship public observatory with truthful fallback states

**Files:**
- Modify: `astro/src/pages/stats.astro`
- Modify: `astro/src/components/stats/StatsDashboard.tsx`
- Create: `astro/src/components/stats/__tests__/StatsDashboard.test.tsx`
- Modify: `astro/src/__tests__/showcase-pages.test.ts`
- Modify: `astro/scripts/mobile-viewport-check.mjs`
- Modify: `astro/e2e/sci-fi-site/` only in a focused new `stats-observatory.spec.ts`

**Interfaces:** Public composition consumes Tasks 5–7. Existing public `/stats` URL remains.

- [ ] **Step 1: Write failing public-page tests.** Replace the obsolete fixed-30d string assumptions with actual render tests for 7/30/90 selection, generatedAt, error retry, independent sections, and no privacy overclaim. `1y/all` shows summary trend only and no misleading drilldown affordance.

- [ ] **Step 2:** Focused tests → FAIL old dashboard still uses `useStats`, `总访问量`, `独立访客（30天）` and no public filter.

- [ ] **Step 3: Implement compact composition.** Keep one h1 in `PageShell`, heading `每一次到访，都有回响。`, `Stats / Observatory`, honest copy `按日匿名标识与聚合统计`. Four readouts, trend, global footprint, content/referrer panels. Do not create another set of CSS design tokens or full-page heavy canvas background.

- [ ] **Step 4: Verify loading/empty/error.** Geo always occupies a stable, state-appropriate region; only real content determines skeleton branch. No fabricated production numbers. Screen-reader table, mobile touch tooltip, reduced motion and light theme checked.

- [ ] **Step 5: Run public release gates.** `cd astro && npx vitest run && npm run build && npm run test:admin-auth`; then local PB/SSR Playwright stats test with fixtures. Expected PASS, no console errors/overflow. Commit `feat: redesign public analytics observatory`. Pause for public-UI review before Task 9.

### Task 9: Consolidate admin entry and implement URL-backed filters

**Files:**
- Modify: `astro/src/pages/admin/insights/index.astro`
- Modify: `astro/src/pages/admin/stats/index.astro`
- Modify: `astro/src/components/admin/AdminSidebar.tsx:18-23`
- Modify: `astro/src/components/admin/InsightsDashboard.tsx`
- Create: `astro/src/components/admin/analytics/AnalyticsFilters.tsx`
- Create: `astro/src/components/admin/analytics/__tests__/AnalyticsFilters.test.tsx`
- Modify: `astro/src/components/admin/__tests__/InsightsDashboard.test.tsx`

**Interfaces:** Canonical `/admin/insights?range=30d&postId=...&country=...&device=...&compare=1`; `/admin/stats` redirects preserving query. Filter component emits a complete sanitized `AnalyticsQuery`, not independent local filters.

- [ ] **Step 1: Failing tests.** Old links navigate to canonical page; selecting multiple filters updates URL atomically; refresh/back restores; `postId` and path conflict is prevented; unknown values removed; mobile drawer applies/cancels without losing prior URL. The page keeps `requiredRole="author"` for overview access; region/device cross filtering, object drilldown and export are rendered only for admin/super_admin and remain server-enforced. Filter options come from the current overview Top N plus already-selected URL values, without adding a broad options endpoint.

- [ ] **Step 2:** Focused Vitest → FAIL duplicate nav and no filter URL behavior.

- [ ] **Step 3: Implement filter/workbench shell.** Single `数据洞察` nav entry to `/admin/insights`, old page `Astro.redirect('/admin/insights' + search)`. Desktop inline filters, mobile dialog/drawer with focus trap, reset and active-filter summary. Keep `AdminLayout` and auth guard unchanged.

- [ ] **Step 4:** Focused tests + existing admin auth tests → PASS. Commit `feat: consolidate admin analytics filters`.

### Task 10: Add cross-dimensional explorer and drilldown

**Files:**
- Create: `astro/src/components/admin/analytics/DimensionExplorer.tsx`
- Create: `astro/src/components/admin/analytics/DrilldownPanel.tsx`
- Create: `astro/src/components/admin/analytics/__tests__/DimensionExplorer.test.tsx`
- Modify: `astro/src/components/admin/InsightsDashboard.tsx`
- Modify: `astro/src/hooks/domains/useAnalytics.ts` only for drilldown state needed by tests

**Interfaces:** `DimensionExplorer({dimension,items,pagination,onSelect,onPage,onSort})`; `DrilldownPanel({query,onFilter,onBack})`. Both use service DTOs; no direct collection reads.

- [ ] **Step 1: Failing explorer tests.** From article P1, select CN then mobile; request contains both; changing source preserves article; back restores original filters. Sort stable and page bounded. Show 90d comparison unavailable rather than fake percent. Old request response cannot overwrite newer filter.

- [ ] **Step 2:** Focused tests → FAIL missing components.

- [ ] **Step 3: Implement panels.** Reuse `TrendPanel` and compact ranking/table components. All four dimensions and object detail use the same frame; article/slug link only for published posts, unavailable bucket has no title leak. Tables have labels, pagination, keyboard focus and mobile overflow containment. Do not show raw records.

- [ ] **Step 4: Handle degraded data.** Overview failure leaves interaction/cumulative ranking separately marked; drilldown `POLICY_LIMITED` is explanatory, not a retryable server error. Step-up 403 triggers existing `notifyStepUpExpired`, preserving URL until reauthentication.

- [ ] **Step 5:** Focused tests + `npx vitest run src/components/admin` → PASS. Commit `feat: add analytics dimensional drilldown`.

### Task 11: Add safe admin CSV export

**Files:**
- Modify: `astro/src/lib/services/analyticsService.ts`
- Create: `astro/src/components/admin/analytics/ExportButton.tsx`
- Create: `astro/src/components/admin/analytics/__tests__/ExportButton.test.tsx`
- Modify: `astro/src/components/admin/InsightsDashboard.tsx`

**Interfaces:** `ExportButton({query,disabled?})`; calls Task 4/5 bounded export, not a table-client CSV approximation.

- [ ] **Step 1: Failing browser test.** Valid admin/step-up exports exactly current filters; 403 opens existing step-up recovery; network error offers retry; `truncated` is announced; malicious `=HYPERLINK(...)` title is escaped by backend fixture; no raw headers or visitor identifiers appear.

- [ ] **Step 2:** Focused tests → FAIL missing export.

- [ ] **Step 3: Implement button and service behavior.** Disable during request, preserve filters, generate a filename containing range and ISO generation date, download Blob then revoke URL. No repeated automatic retries or export on page load.

- [ ] **Step 4:** Run focused tests and PB export fixture → PASS. Commit `feat: export privacy-safe analytics aggregates`.

### Task 12: Full verification, documentation and deployment-safe handoff

**Files:**
- Modify: `docs/pocketbase-schema.md` with raw/rollup/meta ownership and retention
- Modify: `docs/api-inventory.md` with endpoints and auth matrix
- Modify: `docs/OPERATIONS_MANUAL.md` with backup, backfill, cron failure and rollback
- Modify: `astro/scripts/visual-check.mjs` only to add actual available admin test route with authenticated fixture
- No production data migration in this task without an explicit deployment request

- [ ] **Step 1: Run frontend hard gates and preserve outputs.**

```bash
cd astro && npm run build
cd astro && npx vitest run
cd astro && npm run test:admin-auth
```

Expected all exit 0; do not use `continue-on-error` or claim skipped suites pass.

- [ ] **Step 2: Run real PB migration/API/security fixtures.** `node scripts/test-analytics-local.mjs`, `node scripts/test-pentest-remediation-local.mjs --suite abuse`, and `node scripts/test-pentest-remediation-local.mjs --suite baseline`; run `bash scripts/verify-pocketbase-migrations-linux.sh` for the production migration version. Existing `.ps1` stats/login/comment tests remain Windows-only supplemental checks until actually executed there. Test migration up/down/up, idempotent backfill, failed-finalization retention, spoofed geo, all role/step-up denials and CSV formula escaping.

- [ ] **Step 3: Verify UI in the running local app.** Use desktop/mobile, dark/light, keyboard, reduced-motion, WebGL failure, 2D map selection, partial outage, cross-filter/back, export/step-up. Capture browser evidence and console/network status. Do not start a replacement production service or deploy.

- [ ] **Step 4: Document operations.** Backup `pb_data` before applying migration; verify raw/rollup reconciliation before old-event cleanup. Rollback via `git revert` and migration down only with a backup/restore plan; rollup cannot restore deleted raw data.

- [ ] **Step 5: Independent review and final commit.** Dispatch read-only reviewer against the complete diff and the spec matrix, resolve only evidenced findings, rerun gates, then commit `docs: document analytics operations and verification`. Report actual commands/results and any environment-limited unrun tests explicitly.

## Self-Review

- Spec coverage: Tasks 1–4 cover calendar/metrics/schema/rollup/query/privacy/step-up/export; Tasks 5–8 cover typed data, public observatory, real map-first UI and accessibility; Tasks 9–11 cover consolidated admin, URL filters, full drilldown and export; Task 12 covers integration and rollback.
- The source matrix never treats single-dimension rollup as a multi-dimensional cube; 90-day cross-filter comparison is explicitly unavailable.
- Type names and endpoints are consistent across backend and frontend tasks. No child task silently changes DTO fields; any needed adjustment requires updating this plan and dependent tests first.
- No placeholder implementations or unassigned "add tests" steps. Fixture functions named in steps must be implemented in that fixture with exact input rows and expected counts; production responses must come from real PB integration, not source-text assertions.
