import type { PGlite } from '@electric-sql/pglite'

import { readFileSync } from 'node:fs'
import path from 'node:path'
import { newPglite } from '../directory/helpers'
import { seedDataSources } from '../../src/lib/directory/sources-data'
import { seedTaxonomy } from '../../src/lib/directory/taxonomy-seed'
import { createDefaultRegistry } from '../../src/lib/discovery/adapters'
import { seedDiscoveryFoundation } from '../../src/lib/discovery/seed'
import type { SqlExecutor } from '../../src/lib/directory/sql-executor'
import { insertStages, insertUser, LEGACY_SQL, MIGRATION_SQL, pgliteExecutor, STAGE_NAMES } from '../directory/helpers'

export { pgliteExecutor, insertUser, insertStages, STAGE_NAMES }
const root = path.resolve(__dirname, '../..')
export const P2_SQL = readFileSync(path.join(root, 'prisma/sql/002_discovery_engine.sql'), 'utf8')
export const P2_ROLLBACK_SQL = readFileSync(path.join(root, 'prisma/sql/002_discovery_engine.rollback.sql'), 'utf8')
export const P2_CHECKS_MARKER = '-- Database-level guards'
export const P2_DDL_ONLY = P2_SQL.split(P2_CHECKS_MARKER)[0]

/** Legacy tables + Phase 1 + Phase 2 migrations. No seed data. */
export async function migratedP2Db() {
  const db = newPglite()
  await db.exec(LEGACY_SQL)
  await db.exec(MIGRATION_SQL)
  await db.exec(P2_SQL)
  return db
}

export interface World { db: PGlite; exec: SqlExecutor }

/** Fully seeded database: stages, Phase 1 sources + taxonomy, Phase 2 sources/config/PINs/mappings. */
export async function seededWorld(): Promise<World> {
  const db = await migratedP2Db()
  const exec = pgliteExecutor(db)
  await insertStages(db)
  await seedDataSources(exec)
  await seedTaxonomy(exec)
  await seedDiscoveryFoundation(exec)
  return { db, exec }
}

/**
 * Restores the database to the freshly-seeded state: removes everything a test can create (including sources and mappings tests added),
 * and resets every seeded source's policy and runtime settings. Much faster than rebuilding the database for each test.
 */
export async function resetState(db: PGlite) {
  await db.exec(`
    TRUNCATE "discovery_request_logs","discovery_job_events","business_merge_records","discovery_candidates","discovery_jobs","discovery_coverages",
             "business_dedupe_keys","business_field_provenance","business_source_records","business_audit_logs","business_listing_categories",
             "business_locations","business_service_areas","business_user_links","business_listings" CASCADE;
    DELETE FROM "house_stages"; DELETE FROM "houses";

    -- sources added by tests
    DELETE FROM "discovery_source_configs" WHERE "adapterKey" NOT IN ('demo_fixture','osm_extract','google_places');
    DELETE FROM "business_data_sources" WHERE "key" NOT IN ('demo_fixture','openstreetmap','google_places','legacy_provider','fixture','admin_manual','vendor_supplied');
    DELETE FROM "business_category_external_mappings" WHERE "sourceKey" NOT IN ('demo_fixture','osm','google_places');

    -- seeded policy rows
    UPDATE "business_data_sources" SET "policyReviewStatus"='APPROVED', "isActive"=true, "publicDisplayAllowed"=true, "permittedFields"=ARRAY['*'], "policyReviewedAt"=NULL WHERE "key"='demo_fixture';
    UPDATE "business_data_sources" SET "policyReviewStatus"='NEEDS_HUMAN_REVIEW', "isActive"=false, "publicDisplayAllowed"=false, "permittedFields"=ARRAY[]::text[], "policyReviewedAt"=NULL WHERE "key"='openstreetmap';
    UPDATE "business_data_sources" SET "policyReviewStatus"='NEEDS_HUMAN_REVIEW', "isActive"=false, "publicDisplayAllowed"=false, "permittedFields"=ARRAY['place_id'], "policyReviewedAt"=NULL WHERE "key"='google_places';

    -- seeded runtime settings
    UPDATE "discovery_source_configs" SET "enabled"=("adapterKey"='demo_fixture'), "consecutiveFailures"=0, "pausedUntil"=NULL, "pausedReason"=NULL, "refreshIntervalDays"=30,
      "maxConcurrency"=CASE "adapterKey" WHEN 'demo_fixture' THEN 2 ELSE 1 END,
      "requestsPerMinute"=CASE "adapterKey" WHEN 'demo_fixture' THEN 600 WHEN 'osm_extract' THEN 60 ELSE 10 END,
      "dailyRequestQuota"=CASE "adapterKey" WHEN 'google_places' THEN 100 ELSE NULL END,
      "maxPagesPerJob"=CASE "adapterKey" WHEN 'google_places' THEN 2 ELSE 5 END,
      "pageSize"=CASE "adapterKey" WHEN 'demo_fixture' THEN 10 WHEN 'osm_extract' THEN 25 ELSE 20 END,
      "maxAttempts"=CASE "adapterKey" WHEN 'demo_fixture' THEN 4 ELSE 3 END;
  `)
}

export const registry = () => createDefaultRegistry({})

export async function insertHouse(db: PGlite, h: { id: string; ownerId: string; pincode?: string | null; city?: string; state?: string; stageStatuses?: Record<string, string> }) {
  await db.query(`INSERT INTO house_types (id, name) VALUES ('ht1','Independent House') ON CONFLICT DO NOTHING`)
  await db.query(
    `INSERT INTO houses (id, "ownerId", "projectName", city, state, "houseTypeId", pincode, "updatedAt") VALUES ($1,$2,'Test Project',$3,$4,'ht1',$5, now())`,
    [h.id, h.ownerId, h.city ?? 'Ludhiana', h.state ?? 'Punjab', h.pincode ?? null])
  const stages = await db.query<{ id: string; name: string }>(`SELECT id, name FROM stages ORDER BY "displayOrder"`)
  for (const s of stages.rows) {
    await db.query(`INSERT INTO house_stages (id, "houseId", "stageId", status) VALUES (gen_random_uuid()::text, $1, $2, $3::"HouseStageStatus")`, [h.id, s.id, h.stageStatuses?.[s.name] ?? 'NOT_STARTED'])
  }
}

/** A controllable clock for time-travel in queue tests. */
export function makeClock(start = new Date('2026-01-15T10:00:00.000Z')) {
  let t = start.getTime()
  const clock = () => new Date(t)
  return Object.assign(clock, { advance: (ms: number) => { t += ms }, set: (d: Date) => { t = d.getTime() } })
}

export const fixedRandom = () => 0.5 // jitter factor 1.0

// ---------------------------------------------------------------------------------------------------------------------
import { AdapterRegistry } from '../../src/lib/discovery/adapters/registry'
import { FixtureAdapter } from '../../src/lib/discovery/adapters/fixture'
import type { SourceAdapter } from '../../src/lib/discovery/adapters/types'
import { resolvePincode } from '../../src/lib/discovery/geo'
import { requestDiscovery } from '../../src/lib/discovery/trigger'
import { runWorkerTick, type TickSummary } from '../../src/lib/discovery/worker'

export const LUDHIANA_SLUGS = ['electrician', 'plumber', 'interior-painting', 'exterior-painting', 'hardware-store', 'general-contractor', 'architect', 'tiles-showroom', 'carpenter-woodwork', 'solar-panel-installation', 'cctv-installation', 'waterproofing-contractor', 'steel-tmt-supplier', 'cement-supplier']

export async function categoryIds(db: PGlite, slugs: string[]): Promise<string[]> {
  const r = await db.query<{ id: string; slug: string }>(`SELECT id, slug FROM business_categories WHERE slug = ANY($1)`, [slugs])
  expect(r.rows.length, `all slugs exist: ${slugs}`).toBe(slugs.length)
  return slugs.map((s) => r.rows.find((x) => x.slug === s)!.id)
}

/** Runs worker passes until nothing is runnable. Returns every result. */
export async function runUntilIdle(exec: SqlExecutor, reg: AdapterRegistry, clock: () => Date, max = 40): Promise<TickSummary['results']> {
  const all: TickSummary['results'] = []
  for (let i = 0; i < max; i++) {
    const t = await runWorkerTick(exec, { registry: reg, clock, random: fixedRandom, concurrency: 1, maxJobs: 5 })
    all.push(...t.results)
    if (!t.ran) break
  }
  return all
}

export async function discoverLudhiana(w: World, clock: () => Date, slugs = LUDHIANA_SLUGS, opts: { pin?: string; radiusKm?: number; registry?: AdapterRegistry } = {}) {
  const reg = opts.registry ?? registry()
  const area = await resolvePincode(w.exec, opts.pin ?? '141001')
  const trig = await requestDiscovery(w.exec, reg, { area, radiusKm: opts.radiusKm, categoryIds: await categoryIds(w.db, slugs), trigger: 'ADMIN', now: clock() })
  const results = await runUntilIdle(w.exec, reg, clock)
  return { trig, results, area }
}

export interface CandRow { externalId: string; status: string; decisionCodes: string[]; duplicateBand: string; qualityScore: number | null; publishedBusinessId: string | null; duplicateBusinessId: string | null; name: string | null; phone: string | null; categoryIds: string[] }
export async function candidates(db: PGlite): Promise<Record<string, CandRow>> {
  const r = await db.query<CandRow>(`SELECT "externalId", status::text AS status, "decisionCodes", "duplicateBand"::text AS "duplicateBand", "qualityScore", "publishedBusinessId", "duplicateBusinessId", name, phone, "categoryIds" FROM discovery_candidates ORDER BY "externalId"`)
  return Object.fromEntries(r.rows.map((c) => [c.externalId, c]))
}

/** Registers an extra source (policy row + runtime config + category mapping) for adapter tests. */
export async function addSource(db: PGlite, s: { key: string; adapterKey: string; mappingKey: string; kind?: string; permitted?: string[]; display?: boolean; status?: 'APPROVED' | 'NEEDS_HUMAN_REVIEW' | 'BLOCKED'; enabled?: boolean; retentionDays?: number | null; maps?: Record<string, string[]> }) {
  await db.query(
    `INSERT INTO business_data_sources (id, key, name, kind, "permittedFields", "publicDisplayAllowed", "policyReviewStatus", "maxRetentionDays", "isActive", "updatedAt")
     VALUES ($1,$1,$1,$2,$3,$4,$5::"SourcePolicyReviewStatus",$6,true, now()) ON CONFLICT (key) DO NOTHING`,
    [s.key, s.kind ?? 'EXTERNAL_API', s.permitted ?? ['*'], s.display ?? true, s.status ?? 'APPROVED', s.retentionDays ?? null])
  await db.query(
    `INSERT INTO discovery_source_configs ("dataSourceId","adapterKey",enabled,"maxConcurrency","requestsPerMinute","maxPagesPerJob","pageSize","maxAttempts","updatedAt") VALUES ($1,$2,$3,2,600,5,10,3, now()) ON CONFLICT DO NOTHING`,
    [s.key, s.adapterKey, s.enabled ?? true])
  for (const [code, slugs] of Object.entries(s.maps ?? {})) for (const slug of slugs) {
    await db.query(`INSERT INTO business_category_external_mappings (id, "categoryId", "sourceKey", "externalCode") SELECT gen_random_uuid()::text, id, $1, $2 FROM business_categories WHERE slug = $3 ON CONFLICT DO NOTHING`, [s.mappingKey, code, slug])
  }
}

export function customRegistry(...adapters: SourceAdapter[]) {
  const r = new AdapterRegistry().register(new FixtureAdapter())
  adapters.forEach((a) => r.register(a))
  return r
}

import { expect } from 'vitest'
