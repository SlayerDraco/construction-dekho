import type { SqlExecutor } from '../directory/sql-executor'
import { upsertDedupeKeys } from './dedupe'
import { FIXTURE_CATEGORY_MAPPINGS } from './adapters/fixture-data'
import { PINCODE_FIXTURES, PINCODE_FIXTURE_LICENCE_NOTE, PINCODE_FIXTURE_SOURCE } from './pincode-fixture-data'

export interface DiscoverySeedReport {
  demoSourceCreated: number
  sourceConfigsCreated: number
  pincodeFixturesCreated: number
  fixtureMappingsCreated: number
  dedupeKeysBackfilled: number
  warnings: string[]
}

/** Source configs inserted when missing. Admin changes are never overwritten. Only the demo fixture is enabled by default. */
const DEFAULT_CONFIGS = [
  { sourceKey: 'demo_fixture', adapterKey: 'demo_fixture', enabled: true, maxConcurrency: 2, requestsPerMinute: 600, dailyRequestQuota: null, maxPagesPerJob: 5, pageSize: 10, refreshIntervalDays: 30, maxAttempts: 4 },
  { sourceKey: 'openstreetmap', adapterKey: 'osm_extract', enabled: false, maxConcurrency: 1, requestsPerMinute: 60, dailyRequestQuota: null, maxPagesPerJob: 5, pageSize: 25, refreshIntervalDays: 30, maxAttempts: 3 },
  { sourceKey: 'google_places', adapterKey: 'google_places', enabled: false, maxConcurrency: 1, requestsPerMinute: 10, dailyRequestQuota: 100, maxPagesPerJob: 2, pageSize: 20, refreshIntervalDays: 30, maxAttempts: 3 },
]

/**
 * Idempotent Phase 2 seed. Prerequisite: Phase 1 seeds (data sources + taxonomy) have run.
 * Never overwrites: existing PIN rows (an imported dataset wins), existing configs, or existing mappings.
 */
export async function seedDiscoveryFoundation(exec: SqlExecutor): Promise<DiscoverySeedReport> {
  const warnings: string[] = []

  const demo = await exec.all(
    `INSERT INTO "business_data_sources" ("id","key","name","kind","licenceBasis","permittedFields","publicDisplayAllowed","imagesAllowed","policyReviewStatus","notes","isActive","createdAt","updatedAt")
     VALUES (gen_random_uuid()::text,'demo_fixture','Local demo fixtures (discovery)','FIXTURE','Synthetic demo records created for ConstructionDekho. Not real businesses.',ARRAY['*']::text[],true,false,'APPROVED',
       'Every record is synthetic and is labelled "(Demo)". Listings from this source carry isFixture = true and must never be presented as discovered real businesses.',true,(now() AT TIME ZONE 'UTC'),(now() AT TIME ZONE 'UTC'))
     ON CONFLICT ("key") DO NOTHING RETURNING "id"`)

  const configs = await exec.all(
    `INSERT INTO "discovery_source_configs" ("dataSourceId","adapterKey","enabled","maxConcurrency","requestsPerMinute","dailyRequestQuota","maxPagesPerJob","pageSize","refreshIntervalDays","maxAttempts","createdAt","updatedAt")
     SELECT s."id", m."adapterKey", m."enabled", m."maxConcurrency", m."requestsPerMinute", m."dailyRequestQuota", m."maxPagesPerJob", m."pageSize", m."refreshIntervalDays", m."maxAttempts", (now() AT TIME ZONE 'UTC'), (now() AT TIME ZONE 'UTC')
     FROM jsonb_to_recordset($1::jsonb) AS m("sourceKey" text, "adapterKey" text, enabled boolean, "maxConcurrency" int, "requestsPerMinute" int, "dailyRequestQuota" int, "maxPagesPerJob" int, "pageSize" int, "refreshIntervalDays" int, "maxAttempts" int)
     JOIN "business_data_sources" s ON s."key" = m."sourceKey"
     ON CONFLICT ("dataSourceId") DO NOTHING RETURNING "dataSourceId"`, [JSON.stringify(DEFAULT_CONFIGS)])

  const pins = await exec.all(
    `INSERT INTO "pincode_references" ("pincode","locality","city","district","state","latitude","longitude","accuracy","source","isFixture","licenceNote","updatedAt")
     SELECT m.pincode, m.locality, m.city, m.district, m.state, m.latitude, m.longitude, 'APPROXIMATE'::"PincodeAccuracy", $2, true, $3, (now() AT TIME ZONE 'UTC')
     FROM jsonb_to_recordset($1::jsonb) AS m(pincode text, locality text, city text, district text, state text, latitude float8, longitude float8)
     ON CONFLICT ("pincode") DO NOTHING RETURNING "pincode"`, [JSON.stringify(PINCODE_FIXTURES), PINCODE_FIXTURE_SOURCE, PINCODE_FIXTURE_LICENCE_NOTE])

  const mapRows = Object.entries(FIXTURE_CATEGORY_MAPPINGS).flatMap(([code, slugs]) => slugs.map((slug) => ({ slug, code })))
  const maps = await exec.all(
    `INSERT INTO "business_category_external_mappings" ("id","categoryId","sourceKey","externalCode","externalLabel")
     SELECT gen_random_uuid()::text, c."id", 'demo_fixture', m.code, 'Demo fixture category'
     FROM jsonb_to_recordset($1::jsonb) AS m(slug text, code text) JOIN "business_categories" c ON c."slug" = m.slug
     ON CONFLICT ("categoryId","sourceKey","externalCode") DO NOTHING RETURNING "id"`, [JSON.stringify(mapRows)])
  const taxonomyHas = (await exec.all<{ n: number }>(`SELECT count(*)::int AS n FROM "business_categories"`))[0].n
  if (taxonomyHas === 0) warnings.push('Taxonomy is empty: run `npm run db:seed-directory` first so fixture category mappings can be created.')
  else if (maps.length === 0 && (await exec.all<{ n: number }>(`SELECT count(*)::int AS n FROM "business_category_external_mappings" WHERE "sourceKey" = 'demo_fixture'`))[0].n === 0) warnings.push('No fixture category mappings could be created. Check that the Phase 1 taxonomy slugs exist.')

  // Identity keys for listings that existed before Phase 2 (bounded batches).
  let dedupeKeys = 0
  for (;;) {
    const batch = await exec.all<{ id: string; name: string; phone: string | null; website: string | null; pincode: string | null }>(
      `SELECT b."id", b."name", b."phone", b."website", l."pincode"
       FROM "business_listings" b LEFT JOIN LATERAL (SELECT "pincode" FROM "business_locations" x WHERE x."businessId" = b."id" ORDER BY x."isPrimary" DESC LIMIT 1) l ON true
       WHERE b."listingStatus" <> 'REMOVED' AND (b."phone" IS NOT NULL OR b."website" IS NOT NULL OR l."pincode" IS NOT NULL)
         AND NOT EXISTS (SELECT 1 FROM "business_dedupe_keys" k WHERE k."businessId" = b."id") LIMIT 500`)
    if (!batch.length) break
    let progressed = 0
    for (const b of batch) progressed += await upsertDedupeKeys(exec, b.id, b)
    dedupeKeys += progressed
    if (progressed === 0) break // listings whose fields yield no key (e.g. social-media-only website): nothing more to do
  }

  return { demoSourceCreated: demo.length, sourceConfigsCreated: configs.length, pincodeFixturesCreated: pins.length, fixtureMappingsCreated: maps.length, dedupeKeysBackfilled: dedupeKeys, warnings }
}
