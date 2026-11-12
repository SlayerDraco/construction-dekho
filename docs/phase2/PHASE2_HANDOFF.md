# Phase 2 handoff: geographic discovery, multi-source ingestion and admin processing

## 1. Summary

Phase 2 adds a Vendor Intelligence Engine to the existing app, built on the Phase 1 foundation (taxonomy, source registry, provenance, audit, listings). It discovers local construction businesses **asynchronously** from a project's PIN code, stages them as candidates, de-duplicates and scores them, **auto-publishes only the clearly safe ones**, and sends everything uncertain to an admin review queue. The whole demo runs on local, clearly-marked synthetic fixtures at **₹0 external cost**.

Nothing from Phase 3 (reviews, ranking models, claims, monetisation) was started. The existing house, roadmap, provider and admin features are unchanged apart from the small additive edits listed in section 5.

**Verification status (what was actually run):**
- `tsc --noEmit`: 0 errors. `next build`: succeeds (all new routes/pages compiled; built in a scratch copy with the Google-Fonts import stubbed, because the build sandbox has no internet).
- `vitest`: **281 tests pass in 13 files** (83 from Phase 1, 198 new). Details in section 10.
- ESLint: the repository's original 10 errors are unchanged; **0 errors in any Phase 2 code**.

## 2. Acceptance criteria (from the Phase 2 specification)

| Criterion | How it is met | Proven by |
| --- | --- | --- |
| A project PIN code triggers coverage lookup | `POST /api/houses` and `PUT /api/houses/[id]` accept `pincode`; `discoverForHouseInBackground` resolves it and plans coverage after the response | `admin-and-search` "project-driven discovery"; `api` "find businesses for a project" |
| Initial radius is 50 km | `DEFAULT_RADIUS_KM = 50`, configurable per request (1 to 200) | `pipeline` Ludhiana tests; zod schemas |
| Existing coverage is reused | Fresh exact/wider coverage, or a fresh circle that *contains* the request, creates no job | `pipeline` "reuses fresh coverage... including from a wider radius" |
| Missing coverage queues a background job | `requestDiscovery` only enqueues; `enqueueDiscoveryJob` is idempotent | `queue` "enqueue is idempotent"; `api` "discovery start is asynchronous" |
| User-facing requests do not wait for discovery | Search is a pure read; discovery is enqueued/run inside Next's `after()` | `api` "answers immediately... starts discovery only AFTER the response" |
| Local demo source works with zero external spend | `demo_fixture` adapter, no network, cost 0 | `pipeline` "zero external cost" (also asserts `fetch` is never called) |
| Duplicates are not blindly published | HIGH/MEDIUM duplicates go to review; HIGH needs explicit confirmation; nothing auto-merges | `pipeline` golden outcomes; `review-actions` "approve" |
| Eligible candidates can be automatically published | Every gate must pass (identity, mapped category, verified distance, no duplicate, display permitted, contact + address, score >= 70) | `pure` decision tests; `pipeline` |
| Uncertain candidates reach admin review | Each uncertainty has a code (`NO_CONTACT`, `UNMAPPED_CATEGORY`, `GEO_NOT_VERIFIED`, `DUPLICATE_*`...) | `pure`; `pipeline` |
| Source permissions are enforced | Policy gate to run, per-field persistence filter, display permission for publication, retention purge | `pure` policy tests; `pipeline` "source policy and permissions are enforced" |
| One failing source does not break others | Separate job per source, isolated errors, per-source circuit breaker | `queue` "a failing source never stops other sources" |
| Jobs can be paused/resumed/retried safely | Guarded state machine, lease-owned writes, resumable cursor | `queue` "admin job controls", "pagination, resume and partial progress" |
| No fake records are represented as real businesses | Fixture data is labelled in name, domain and phone; listings carry `isFixture`; UI shows "Demo data"; demo and real data cannot be merged | `pure` dataset tests; `pipeline` invariants; `review-actions` fixture mismatch |
| All categories remain accessible at any stage | Stage only reorders; discovery for any category is available on demand | `admin-and-search` "stage only reorders"; `api` "ANY category at ANY stage" |
| Existing functionality remains intact | Additive migration, `houses.pincode` nullable, all Phase 1 tests still pass | `migration-p2` "additive"; full suite |

## 3. Architecture

Everything lives in one module, `src/lib/discovery/`, inside the existing Next.js app. No new service or infrastructure.

```
House create/update (PIN)        Homeowner search            Admin "Start discovery"
          \                           |                            /
           +--------> requestDiscovery (plan coverage, ENQUEUE ONLY) <--+
                                |  coverage reuse / idempotent job per (area x category x source)
                                v
                  discovery_jobs  (database queue)
                                |  claimJobs: FOR UPDATE SKIP LOCKED, per-source concurrency, leases
                                v
   worker (3 ways)  ->  runJob: page loop with resumable cursor, per-source budget, timeout
   npm run worker               |
   cron tick endpoint           v
   admin "process now"   SourceAdapter.search()  (demo_fixture | osm_extract | google_places)
                                |
                                v
   ingestRecord (one transaction per record, idempotent per source id):
     validate -> normalise -> apply field policy -> map category -> geo relevance
       -> find duplicates -> quality score -> decide
              |-- REJECT  -> candidate REJECTED
              |-- LINK    -> same source id already known: refresh only
              |-- REVIEW  -> candidate NEEDS_REVIEW  -> Admin review queue
              `-- PUBLISH -> listing PUBLISHED (UNVERIFIED) + location + categories + source record + provenance + dedupe keys + audit
```

**Why raw SQL behind a `SqlExecutor` port.** The sandbox can't run Prisma's query engine, and the discovery code is set-based SQL (locking, upserts, aggregates). Putting it behind a tiny interface let every line run against a real PostgreSQL engine (PGlite) in tests. In the app it runs through Prisma's `$queryRawUnsafe`/`$executeRawUnsafe`. Parameters are always bound; identifiers are never built from user input.

**Queue.** `FOR UPDATE SKIP LOCKED` claiming in a short transaction, with a lock on the source's config row so `maxConcurrency` holds across workers. No session state or advisory locks, so it is safe behind Neon's pooler. Leases are extended by heartbeats; a crashed worker's job is re-queued after the lease expires. Failures are classified (`RETRYABLE`, `RATE_LIMITED`, `QUOTA_EXHAUSTED`, `PERMANENT`, `POLICY_BLOCKED`): retryable ones back off exponentially with jitter then dead-letter; rate limits and quota never consume an attempt; five consecutive failures open a 15-minute circuit breaker for that source.

**Geography.** The PIN is resolved from a local `pincode_references` table only (no third-party lookup). Outcomes: `EXACT` / `APPROXIMATE` (dataset-declared), `ADMIN_AREA_ONLY` (area text matching, no coordinates), `UNRESOLVED` (nothing is queued). Coordinates are never invented. Radius search is an indexed bounding-box prefilter followed by exact haversine.

**Coverage.** One row per (location, category, source, radius), stored as an *estimate* with time, source, counts and a truncation flag. A request is satisfied by fresh coverage of the same or a wider radius, or by any fresh coverage whose circle contains the request. A just-failed coverage is not retried automatically for an hour.

**Deduplication.** Indexed keys (source id, phone, website domain, name+PIN) plus a bounded 1.5 km proximity lookup, then rule-based scoring. **Similar names alone never exceed LOW.** Trade words ("electricals", "works") carry little weight; platform domains (Facebook, Justdial, ...) are never identity. HIGH and MEDIUM go to review with side-by-side evidence; only a same-source-id match is auto-linked.

**Publication.** Hybrid: auto-publish only when every gate passes; otherwise review; invalid/irrelevant/out-of-area/impermissible records are rejected. Published listings are always `UNVERIFIED` (publication and verification are independent) and never promoted.

**Admin module** (`/admin/vendor-intelligence`): Overview, Discovery (preview, start with source selection, job table with pause/resume/cancel/retry and logs, coverage), Candidates (filters, detail with duplicate comparison, provenance, history; approve/reject/suppress/merge/edit/re-evaluate), Sources (enable, limits, human policy review, usage), Mappings (map unmapped source categories). Every action is a real API call, validated, rate-limited and audited.

**Homeowner directory** (`/houses/[id]/directory`): PIN prompt if missing, stage-aware suggestions plus *all* categories, results labelled "Demo data", a discovery banner that polls cheaply, and a plain statement that results may be incomplete. This is a deliberately small page; the existing Providers page was not redesigned.

## 4. Database changes

9 new tables and 9 enums, plus **one nullable column on an existing table**: `houses.pincode` (with an index and a format CHECK). Nothing else existing is altered, renamed or dropped. 13 CHECK constraints (Prisma cannot express them) are applied idempotently.

`pincode_references`, `discovery_source_configs`, `discovery_coverages`, `discovery_jobs`, `discovery_job_events`, `discovery_request_logs`, `discovery_candidates`, `business_dedupe_keys`, `business_merge_records`.

SQL: `prisma/sql/002_discovery_engine.sql` and `002_discovery_engine.rollback.sql` (both tested). Details and the deployment order are in `MIGRATION_PLAN.md`.

## 5. Files

**Modified existing files (15), all small and additive:**
- `README.md` (Phase 2 section appended)
- `package.json`
- `prisma/schema.prisma`
- `prisma/seed.ts`
- `src/app/(dashboard)/houses/new/page.tsx`
- `src/app/api/houses/[houseId]/route.ts`
- `src/app/api/houses/route.ts`
- `src/components/house/house-settings.tsx`
- `src/components/layout/sidebar.tsx`
- `src/lib/directory/constraints.ts`
- `src/lib/directory/prisma-executor.ts`
- `src/lib/directory/sql-executor.ts`
- `tests/directory/fixtures/legacy-schema.sql`
- `tests/directory/helpers.ts`
- `tests/directory/schema-drift.test.ts`

What changed in the app code: `package.json` gained scripts only (no new dependencies). `api/houses/route.ts` and `api/houses/[houseId]/route.ts` accept an optional `pincode` and schedule discovery *after* the response; the new-project form and project settings gained a PIN field; `sidebar.tsx` gained two links; the Phase 1 SQL executor gained a backward-compatible `transaction()` method; `seed.ts` calls the new foundation seed and gives the two demo houses PINs.

**New files (78):**

Engine (`src/lib/discovery/`):
- `src/lib/discovery/adapters/fixture-data.ts`
- `src/lib/discovery/adapters/fixture.ts`
- `src/lib/discovery/adapters/google-places.ts`
- `src/lib/discovery/adapters/index.ts`
- `src/lib/discovery/adapters/osm-extract.ts`
- `src/lib/discovery/adapters/registry.ts`
- `src/lib/discovery/adapters/types.ts`
- `src/lib/discovery/admin.ts`
- `src/lib/discovery/audit.ts`
- `src/lib/discovery/category-mapping.ts`
- `src/lib/discovery/constraints.ts`
- `src/lib/discovery/coverage.ts`
- `src/lib/discovery/dedupe.ts`
- `src/lib/discovery/geo.ts`
- `src/lib/discovery/http.ts`
- `src/lib/discovery/normalize.ts`
- `src/lib/discovery/pincode-fixture-data.ts`
- `src/lib/discovery/pincode-import.ts`
- `src/lib/discovery/pipeline.ts`
- `src/lib/discovery/policy.ts`
- `src/lib/discovery/publish.ts`
- `src/lib/discovery/quality.ts`
- `src/lib/discovery/queue.ts`
- `src/lib/discovery/retention.ts`
- `src/lib/discovery/run.ts`
- `src/lib/discovery/schemas.ts`
- `src/lib/discovery/search-trigger.ts`
- `src/lib/discovery/search.ts`
- `src/lib/discovery/seed.ts`
- `src/lib/discovery/trigger.ts`
- `src/lib/discovery/types.ts`
- `src/lib/discovery/worker.ts`

API routes:
- `src/app/api/admin/vendor-intelligence/candidates/[id]/action/route.ts`
- `src/app/api/admin/vendor-intelligence/candidates/[id]/route.ts`
- `src/app/api/admin/vendor-intelligence/candidates/route.ts`
- `src/app/api/admin/vendor-intelligence/coverage/route.ts`
- `src/app/api/admin/vendor-intelligence/discovery/preview/route.ts`
- `src/app/api/admin/vendor-intelligence/discovery/start/route.ts`
- `src/app/api/admin/vendor-intelligence/jobs/[id]/action/route.ts`
- `src/app/api/admin/vendor-intelligence/jobs/[id]/route.ts`
- `src/app/api/admin/vendor-intelligence/jobs/route.ts`
- `src/app/api/admin/vendor-intelligence/mappings/route.ts`
- `src/app/api/admin/vendor-intelligence/mappings/unmapped/route.ts`
- `src/app/api/admin/vendor-intelligence/overview/route.ts`
- `src/app/api/admin/vendor-intelligence/sources/[key]/policy-review/route.ts`
- `src/app/api/admin/vendor-intelligence/sources/[key]/route.ts`
- `src/app/api/admin/vendor-intelligence/sources/route.ts`
- `src/app/api/admin/vendor-intelligence/worker/run/route.ts`
- `src/app/api/directory/discovery-status/route.ts`
- `src/app/api/directory/search/route.ts`
- `src/app/api/houses/[houseId]/discovery/route.ts`
- `src/app/api/internal/discovery/tick/route.ts`

UI:
- `src/components/directory/directory-view.tsx`
- `src/components/vendor-intelligence/candidates-tab.tsx`
- `src/components/vendor-intelligence/discovery-tab.tsx`
- `src/components/vendor-intelligence/mappings-tab.tsx`
- `src/components/vendor-intelligence/overview-tab.tsx`
- `src/components/vendor-intelligence/shared.tsx`
- `src/components/vendor-intelligence/sources-tab.tsx`
- `src/components/vendor-intelligence/vendor-intelligence.tsx`
- `src/app/(dashboard)/admin/vendor-intelligence/page.tsx`
- `src/app/(dashboard)/houses/[houseId]/directory/page.tsx`

Database, scripts, config:
- `prisma/seed-discovery.ts`
- `prisma/sql/002_discovery_engine.rollback.sql`
- `prisma/sql/002_discovery_engine.sql`
- `scripts/discovery-demo.ts`
- `scripts/discovery-worker.ts`
- `scripts/generate-sql.cjs`
- `scripts/import-pincodes.ts`
- `.env.example`

Tests:
- `tests/discovery/admin-and-search.test.ts`
- `tests/discovery/api.test.ts`
- `tests/discovery/helpers.ts`
- `tests/discovery/migration-p2.test.ts`
- `tests/discovery/pipeline.test.ts`
- `tests/discovery/pure.test.ts`
- `tests/discovery/queue.test.ts`
- `tests/discovery/review-actions.test.ts`

## 6. Environment variables

All Phase 2 variables are **optional**. The free demo needs none.

| Variable | Default | Purpose |
| --- | --- | --- |
| `DATABASE_URL`, `DIRECT_URL` | (yours) | Neon pooled URL for the app, direct URL for `db push` |
| `DISCOVERY_INLINE_WORKER` | `true` | Run a bounded worker pass after responses. Set `false` when using `npm run worker` or cron |
| `DIRECTORY_SHOW_DEMO_DATA` | `true` outside production, `false` in production | Show labelled demo businesses to homeowners |
| `CRON_SECRET` | unset (endpoint disabled) | Enables `/api/internal/discovery/tick` for a scheduler; send `Authorization: Bearer <secret>` |
| `DISCOVERY_WORKER_POLL_MS`, `DISCOVERY_WORKER_CONCURRENCY` | 3000, 2 | Standalone worker tuning |
| `OSM_EXTRACT_PATH` | unset | Local OpenStreetMap extract for the optional OSM adapter |
| `GOOGLE_PLACES_ENABLED`, `GOOGLE_PLACES_API_KEY`, `GOOGLE_PLACES_COMPLIANCE_ACKNOWLEDGED` | off | All three required, plus an approved policy, for the optional Google adapter |

## 7. Commands

```bash
npm install
npx prisma generate
npx prisma db push           # FIRST: adds houses.pincode and the 9 tables (see MIGRATION_PLAN.md)
npm run db:seed-directory    # Phase 1 foundation (idempotent)
npm run db:seed-discovery    # Phase 2 foundation (idempotent)
npm run dev
npm run worker               # optional dedicated worker (recommended for anything beyond a demo)
npm run discovery:demo       # scripted end-to-end demo in the terminal
npm run db:import-pincodes -- ./pincodes.csv --accuracy APPROXIMATE --source "<name>" --licence "<licence>"
npm test                     # 281 tests, ~2.5 minutes
```

## 8. Demonstration (free, about five minutes)

1. `npm run db:setup` (or the existing-database steps in `MIGRATION_PLAN.md`), then `npm run dev`.
2. **Terminal demo:** `npm run discovery:demo`. It resolves PIN 141001, enqueues discovery, runs the worker, prints published / held / rejected counts and *why*, then repeats the request to show coverage reuse.
3. **Admin:** choose **Aryaman (Admin)**, open **Vendor Intelligence**.
   - *Discovery*: PIN `141001`, radius 50 km, pick a few categories, **Preview coverage** (all MISSING), **Start discovery**. Watch the jobs complete; open one to see its log and the source requests (cost ₹0, field mask, timings).
   - *Overview*: published listings (all demo, none verified), needs-review count, duplicates, ₹0 spend.
   - *Candidates*: open **Green Field Electrical (Demo)**: a HIGH duplicate of *Greenfield Electricals (Demo)* (same phone, 15 m apart). Compare, then **Merge** (or **Approve** after ticking the confirmation).
   - Open **Greenfield Electronics Hub (Demo)**: a similar *name* but a different business 7 km away. It was published as separate, because names alone never merge.
   - *Mappings*: map `general_services` to a category; the pending candidate is re-evaluated (and stays in review for you to approve).
   - *Sources*: OpenStreetMap and Google are shown blocked with the reason. Reviewing/approving a source policy is the human step that unlocks it.
4. **Homeowner:** switch profile to a homeowner, open a project, **Directory**. Choose a category: existing results appear at once with a "searching" banner, then update when the background job finishes. Every result is labelled "Demo data".
5. **Jalandhar test:** run 144001 (about 54 km from Ludhiana) to see the 50 km boundary behave.

Demo PINs with coordinates (approximate city centres, flagged as fixtures): 141001, 144001, 160017, 560001, 400001, 411001, 110001.

## 9. Licence and compliance documentation

- **Demo fixtures:** synthetic. Names carry "(Demo)", websites use the reserved `.example` TLD, phone numbers are non-routable, payloads are tagged `demo: true`, listings carry `isFixture`. Fixture and real data cannot be merged.
- **OpenStreetMap (optional adapter):** data is under the **Open Database Licence (ODbL) 1.0** (attribution "© OpenStreetMap contributors", share-alike obligations). The adapter reads a **local extract you supply** and makes **no network calls**, so it cannot misuse the community Overpass/Nominatim endpoints, which prohibit bulk extraction. It stays blocked until a human approves the policy in the admin module and grants display and field permissions. *How share-alike applies to a derived directory is deliberately left for human/legal review; nothing here asserts it.*
- **Google Places (optional adapter):** disabled by default, behind three configuration gates plus an approved policy. It uses only the official Places API (New) over HTTPS with a hard-coded field mask of `places.id` (Place ID only), and the registry permits only `place_id`. No scraping or unofficial endpoints. **It has not been verified against the live API**, and current terms and pricing must be reviewed by a human before enabling. Cost is stored as unknown (null), never estimated.
- **PIN reference data:** the app never downloads PIN data. Import a dataset you are licensed to use. The bundled seven rows are fixtures with approximate city-centre coordinates and say so.

## 10. Test results

Run with `npm test`: **13 files, 281 tests, all passing** (this was the final run; type check and build were also re-run after the last code change).

| File | Tests | What it proves |
| --- | ---: | --- |
| `directory/*` (Phase 1, 6 files) | 83 | Phase 1 is unaffected (including its schema-drift test, scoped to Phase 1 models) |
| `discovery/pure.test.ts` | 39 | geography, normalisation, name/duplicate scoring, policy and decision rules, backoff, fixture dataset safety |
| `discovery/migration-p2.test.ts` | 18 | additive-only migration, one new nullable column, drift against the Prisma schema, 17 FKs, constraints, tested rollback + re-apply |
| `discovery/pipeline.test.ts` | 26 | end-to-end demo with golden outcomes, idempotency, coverage reuse, fallback geography, policy and field enforcement, retention, all three adapters |
| `discovery/queue.test.ts` | 29 | enqueue idempotency, claiming, leases and crash recovery, retry/backoff/dead-letter, error classes, circuit breaker, admin controls, stale-worker protection, resume, source isolation, budgets |
| `discovery/review-actions.test.ts` | 21 | approve/reject/suppress/merge/edit rules and audit, duplicate retrieval, mapping, retention |
| `discovery/admin-and-search.test.ts` | 29 | overview, source config and policy review, preview/start, project-driven triggering, directory search, seeds, PIN importer |
| `discovery/api.test.ts` | 36 | every admin route: 401/403 before any data access; validation; async behaviour; rate limiting; safe 500s; homeowner API; cron tick |

Two real defects were found and fixed by these tests during development (fuzzy name weighting; overview counting phantom rows for unused sources), plus several design corrections (policy checked before identity; approval activates a source; auto-publish requires verifiable distance).

**What the tests do NOT cover (be aware):**
- **Real concurrency.** PGlite is single-connection. Locking SQL, leases, recovery and idempotency are tested, but not true parallel workers against Neon.
- **Neon itself.** All SQL ran on PostgreSQL 17 (PGlite). Run the first deployment on your `phase1-testing` branch, as you planned.
- **The Prisma-ORM code.** House create/update (the two edited routes) and the Phase 1 category services use Prisma's ORM, which could not execute here. They are type-checked and built, but not run.
- **The browser UI.** No component or end-to-end tests were written. The pages compile and type-check; **I did not render or click through them.** Please walk the demo (section 8) once.
- **The Google adapter against the live API**, and `after()` scheduling on a serverless host.

## 11. Known limitations and remaining work

- **Auth is still the demo cookie** (unsigned, browser-settable). New admin routes use `requireAdmin`, so they inherit any future auth, but real authentication is required before any non-demo use.
- **Rate limiting is in-memory per server instance** (as in Phase 1). Use a shared store for multi-instance deployments.
- **Refresh does not rewrite published listings.** A refresh re-checks coverage and adds new businesses; it does not update fields of already-published listings. Listings whose provenance has passed its retention date are counted in the overview (`provenanceExpired`) but are not auto-removed.
- **Merging two existing listings** is not implemented (only candidate to listing).
- **Edits to legacy `ServiceProvider` rows are still not propagated** to listings (carried from Phase 1, decision D5).
- **Coverage reuse** across different PINs relies on circle containment; coverage of *neighbouring but not containing* areas is not combined.
- **Existing houses have no PIN.** They get a prompt on the Directory page; there is no bulk back-fill (and none should be invented).
- **PIN fixture coordinates are approximate.** Import a licensed dataset for real use.
- **`DiscoveryRequestLog` has no retention/archival job.** At scale, add one.
- Phase 1 items still open: legacy placeholder-user route, `Review.rating` default 5, unauthenticated `GET /api/reviews`, claim submission being admin-only.

## 12. Deviations from the brief and decisions to confirm

| # | Item | What I did |
| --- | --- | --- |
| D1 | Stage-aware discovery order | Project-driven discovery enqueues the categories most relevant to the current stage *first* (a cost/freshness priority). All other categories are discovered on demand when searched. Visibility is never restricted. |
| D2 | Policy approval activates a source | Approving a source's policy sets `isActive = true`; blocking sets it false. Runtime on/off is the separate `enabled` switch. |
| D3 | Auto-publish needs a verifiable distance | When the searched area has coordinates, a city-text-only match goes to review (`GEO_NOT_VERIFIED`). |
| D4 | Policy reported before identity | A source that forbids display is rejected as `POLICY_NO_PUBLIC_DISPLAY` even if its policy also removed the name. |
| D5 | New registry source `demo_fixture` | Phase 1's `fixture` row (legacy backfill) only permits four fields, so discovery has its own demo source rather than loosening a reviewed row. |
| D6 | Optional PIN on project creation | Optional, to keep existing clients working; the Directory page prompts for it. |
| D7 | Overview/Discovery UI | Added total candidates, rejected/suppressed counts and source selection to match the specification's lists. |
