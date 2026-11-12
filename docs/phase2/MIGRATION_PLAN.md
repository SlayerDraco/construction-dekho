# Phase 2 migration and deployment plan

## What changes in the database
- **9 new tables, 9 new enums, 26 indexes, 17 foreign keys, 13 CHECK constraints.**
- **One change to an existing table:** `houses.pincode` (nullable `TEXT`), an index `houses_pincode_idx`, and a PIN-format CHECK. Every existing row stays valid (`NULL`).
- Nothing is dropped, renamed or rewritten. Verified by `tests/discovery/migration-p2.test.ts` (every pre-existing table is byte-for-byte unchanged apart from that column).

## READ THIS FIRST: order matters
The updated Prisma client selects `houses.pincode` in every house query. **If the new code runs against a database that has not been migrated, house pages will fail.** So:

1. **Migrate the database first, then deploy the code.** (`prisma db push` is additive and safe to run while the old code is still serving: the old code simply ignores the new column.)
2. Do it on your Neon **`phase1-testing`** branch first, exactly as you did for Phase 1.

## Path A: `prisma db push` (your current workflow)
```bash
# use the DIRECT (non-pooled) URL for schema changes
npm install
npx prisma generate
npx prisma db push                 # additive; no data-loss prompt is expected
npm run db:seed-directory          # Phase 1 foundation, idempotent
npm run db:seed-discovery          # Phase 2 foundation: CHECK constraints, demo source, source configs, demo PINs, fixture mappings
```
`npm run db:setup` runs `db push` and the full seed (Phase 1 and Phase 2) in one step on a fresh database.

If `db push` ever asks to drop anything, **stop and do not confirm**; send me the prompt. It should not.

## Path B: SQL (production-like databases)
```bash
psql "$DIRECT_URL" -v ON_ERROR_STOP=1 -f prisma/sql/002_discovery_engine.sql
npm run db:seed-discovery
```
Run Phase 1's `001_business_directory_foundation.sql` first if you have not already. Use one path per environment, never both. As in Phase 1, the SQL lives in `prisma/sql/` (not `prisma/migrations/`) because the repository has no Prisma migration history.

## Verification queries
```sql
-- the only altered existing table
SELECT column_name, is_nullable FROM information_schema.columns WHERE table_name = 'houses' AND column_name = 'pincode';   -- 1 row, YES
SELECT count(*) FROM houses WHERE pincode IS NOT NULL;                       -- 2 after seeding (demo houses), 0 on a database without the demo seed

-- new objects
SELECT count(*) FROM pg_tables WHERE tablename IN ('pincode_references','discovery_source_configs','discovery_coverages','discovery_jobs','discovery_job_events','discovery_request_logs','discovery_candidates','business_dedupe_keys','business_merge_records');   -- 9
SELECT count(*) FROM pg_constraint WHERE conname LIKE '%\_chk' AND conrelid::regclass::text IN ('houses','pincode_references','discovery_source_configs','discovery_coverages','discovery_jobs','discovery_candidates','discovery_request_logs');  -- 13

-- seeds
SELECT "adapterKey", enabled FROM discovery_source_configs ORDER BY 1;       -- demo_fixture = true; osm_extract and google_places = false
SELECT count(*) FROM pincode_references WHERE "isFixture";                    -- 7
SELECT count(*) FROM business_category_external_mappings WHERE "sourceKey" = 'demo_fixture';   -- >= 19
```

## Then verify the feature
```bash
npm run discovery:demo               # should end with "Source requests made: N. Reported cost: ₹0."
```
Then walk the demonstration in `PHASE2_HANDOFF.md` section 8.

## Rollback
`prisma/sql/002_discovery_engine.rollback.sql` drops only what migration 002 created, including `houses.pincode`. **It permanently deletes all discovery data** (coverage, jobs, candidates, merge records, PIN reference rows) and any project PIN codes. Published listings created by discovery live in Phase 1 tables and are **not** removed by it; delete those separately if you want them gone (`isFixture` listings are the demo ones). Back up or use a Neon branch first.

Tested: after rollback, every Phase 1 and legacy table and every row is identical, `houses` has its original columns, and the forward migration re-applies cleanly.

If you only need to *stop* discovery without touching data: set `enabled = false` on every row of `discovery_source_configs` (or use the Sources tab). Nothing else runs.

## Production notes
- Run exactly one of: `npm run worker`, a scheduler calling `/api/internal/discovery/tick` (needs `CRON_SECRET`), or the inline worker (`DISCOVERY_INLINE_WORKER=true`, the default). With a dedicated worker or cron, set `DISCOVERY_INLINE_WORKER=false` on the web app.
- Keep the Neon **pooled** URL in `DATABASE_URL` for the app and worker. Locking is row-level and transaction-scoped, so it is pooler-safe. Use `DIRECT_URL` only for `db push`.
- Set `DIRECTORY_SHOW_DEMO_DATA=false` on any environment real homeowners can reach.
