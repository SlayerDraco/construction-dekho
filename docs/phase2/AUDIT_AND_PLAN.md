# Phase 2 audit and implementation plan (as agreed before building)

This is the record of what was inspected and what was planned before any code changed. Outcomes are in `PHASE2_HANDOFF.md`.

## Audit findings

| Area | Finding | Consequence |
| --- | --- | --- |
| Repository | Matches the Phase 1 delivery; one change by you: `directUrl = env("DIRECT_URL")` in the Prisma datasource (Neon pooler) | Job locking must be row-level and transaction-scoped; no session advisory locks |
| Project location | `House` had `city` and `state` only: **no PIN code**, no coordinates | The one change to an existing table: nullable `houses.pincode`. Optional on creation to keep clients working |
| Auth | Still the demo cookie (unsigned, browser-settable) | New admin routes use `requireAdmin` and inherit future auth; flagged again |
| Reusable from Phase 1 | Taxonomy, stage mappings, external mappings, source registry, provenance, source records, audit log, listing tables, SQL executor, test harness | Reused; nothing rebuilt |
| Registry gap | Phase 1's `fixture` source only permits four fields (name, description, categories, serviceAreas) | New `demo_fixture` registry source rather than loosening a reviewed row |
| Registry gap | Phase 1 seeded OSM and Google as inactive, with no way for a human review to activate them | Policy approval now activates a source (found during testing) |
| Mapping keys | Phase 1 stores OpenStreetMap mappings under `osm` while the registry key is `openstreetmap` | Adapter descriptors carry a `mappingSourceKey` |
| Admin UI | `/admin` had Users, Houses, Providers, Claims | One new module page plus nav entry |
| Homeowner directory | The Providers page reads legacy `ServiceProvider` | Not redesigned; added a small per-project Directory page and a search API |
| Tests and tooling | Vitest + PGlite from Phase 1; no Prisma engine available in the sandbox | All Phase 2 data access goes through the `SqlExecutor` port so it runs on real PostgreSQL in tests |
| Migrations | No Prisma migration history; `db push` workflow | SQL kept in `prisma/sql/`, same approach as Phase 1 |

## Plan (executed)

1. **Schema:** 9 additive tables and 9 enums plus `houses.pincode`; reviewed SQL, CHECK constraints, tested rollback and a drift test against the Prisma schema.
2. **Queue and worker:** database-backed, `FOR UPDATE SKIP LOCKED`, leases and heartbeats, backoff and dead-lettering, circuit breaker, per-source concurrency and budgets, resumable cursors. Worker runs three ways: standalone, cron tick, admin button/inline `after()`.
3. **Geography:** local PIN reference table only; resolution quality recorded; bounding box then haversine; no invented coordinates.
4. **Adapters:** `demo_fixture` (free, default), `osm_extract` (local file, human-gated), `google_places` (IDs only, triple-gated, unverified).
5. **Pipeline:** validate, normalise, field policy, category mapping, geo relevance, duplicates, score, decide; one transaction per record; idempotent per source id.
6. **Deduplication and publication:** indexed keys plus proximity; names alone never exceed LOW; only same-source ids auto-link; hybrid publication; listings always UNVERIFIED.
7. **Admin module and homeowner page:** working controls for every listed capability.
8. **Tests:** unit, integration, migration/rollback, discovery, dedupe, retry/idempotency, authorisation, API.

## Risks recorded up front, and where they ended up

| Risk | Outcome |
| --- | --- |
| The one existing-table change breaks existing data | Nullable; tested that every existing row is preserved |
| New code deployed before the migration breaks house pages | Documented prominently in `MIGRATION_PLAN.md` (migrate first) |
| Real concurrency cannot be tested on a single-connection engine | Locking, leases, recovery and idempotency are tested; true parallel workers are not (stated in the handoff) |
| Prisma ORM paths cannot execute in the sandbox | Phase 2 data access avoids the ORM; the two edited house routes are type-checked and built only (stated) |
| PIN coordinates for real data need a licensed dataset | Importer provided; demo fixtures flagged approximate |
| Pooled connections | Short transactions, no session state |
