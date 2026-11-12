import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { FixtureAdapter } from '../../src/lib/discovery/adapters/fixture'
import { GOOGLE_FIELD_MASK, GooglePlacesAdapter } from '../../src/lib/discovery/adapters/google-places'
import { OsmExtractAdapter } from '../../src/lib/discovery/adapters/osm-extract'
import type { SearchRequest, SourceAdapter } from '../../src/lib/discovery/adapters/types'
import { reviewSourcePolicy } from '../../src/lib/discovery/admin'
import { resolvePincode } from '../../src/lib/discovery/geo'
import { publishCandidate } from '../../src/lib/discovery/publish'
import { requestDiscovery } from '../../src/lib/discovery/trigger'
import { AdapterError } from '../../src/lib/discovery/types'
import { addSource, candidates, categoryIds, customRegistry, discoverLudhiana, insertUser, makeClock, registry, resetState, runUntilIdle, seededWorld, type World } from './helpers'

let w: World
beforeAll(async () => { w = await seededWorld() })
afterAll(async () => { await w.db.close() })
beforeEach(async () => { await resetState(w.db) })

describe('end-to-end with the ₹0 demo fixture (Ludhiana 141001, 50 km)', () => {
  it('produces the expected outcome for every edge case', async () => {
    const clock = makeClock()
    const { trig, results } = await discoverLudhiana(w, clock)
    expect(trig.status).toBe('OK')
    expect(results.every((r) => r.outcome === 'SUCCEEDED')).toBe(true)
    const c = await candidates(w.db)

    // clean records auto-publish
    for (const id of ['demo-ldh-001', 'demo-ldh-002', 'demo-ldh-003', 'demo-ldh-006', 'demo-ldh-010', 'demo-ldh-020', 'demo-ldh-033', 'demo-ldh-034']) expect(c[id], id).toMatchObject({ status: 'PUBLISHED' })
    // exact duplicate (same phone, adjacent) is held for review, NOT published, and points at the listing it duplicates
    expect(c['demo-ldh-004']).toMatchObject({ status: 'NEEDS_REVIEW', duplicateBand: 'HIGH' })
    expect(c['demo-ldh-004'].decisionCodes).toContain('DUPLICATE_HIGH')
    expect(c['demo-ldh-004'].duplicateBusinessId).toBe(c['demo-ldh-001'].publishedBusinessId)
    // similar NAME only (different phone, 7 km away): stays a separate published business
    expect(c['demo-ldh-005']).toMatchObject({ status: 'PUBLISHED', duplicateBand: expect.stringMatching(/NONE|LOW/) })
    expect(c['demo-ldh-005'].publishedBusinessId).not.toBe(c['demo-ldh-001'].publishedBusinessId)
    // shared trade words alone do not make a duplicate
    expect(c['demo-ldh-006'].duplicateBand).toMatch(/NONE|LOW/)
    // missing contact -> review; city-text-only location -> review (distance cannot be verified)
    expect(c['demo-ldh-007']).toMatchObject({ status: 'NEEDS_REVIEW' }); expect(c['demo-ldh-007'].decisionCodes).toContain('NO_CONTACT')
    expect(c['demo-ldh-095']).toMatchObject({ status: 'NEEDS_REVIEW' }); expect(c['demo-ldh-095'].decisionCodes).toContain('GEO_NOT_VERIFIED')
    // unmapped categories -> review; known non-construction -> reject; no name -> reject
    for (const id of ['demo-ldh-093', 'demo-ldh-094']) { expect(c[id].status, id).toBe('NEEDS_REVIEW'); expect(c[id].decisionCodes).toContain('UNMAPPED_CATEGORY') }
    for (const id of ['demo-ldh-091', 'demo-ldh-092']) expect(c[id], id).toMatchObject({ status: 'REJECTED', decisionCodes: ['IRRELEVANT_CATEGORY'] })
    expect(c['demo-ldh-090']).toMatchObject({ status: 'REJECTED', decisionCodes: ['NO_IDENTITY'] })
    // ~54 km away: outside 50 km, so rejected for THIS search
    for (const id of ['demo-jal-001', 'demo-jal-002', 'demo-jal-003', 'demo-jal-004']) expect(c[id], id).toMatchObject({ status: 'REJECTED', decisionCodes: ['OUTSIDE_AREA'] })
    // other cities never reach this search
    expect(Object.keys(c).filter((k) => /blr|pun/.test(k))).toEqual([])
  })

  it('never lets a similar-name-only candidate be merged or flagged above LOW', async () => {
    await discoverLudhiana(w, makeClock())
    const rows = (await w.db.query<{ externalId: string; duplicateBand: string }>(`SELECT "externalId","duplicateBand"::text AS "duplicateBand" FROM discovery_candidates WHERE "externalId" IN ('demo-ldh-005','demo-ldh-006')`)).rows
    for (const r of rows) expect(['NONE', 'LOW']).toContain(r.duplicateBand)
    expect((await w.db.query(`SELECT 1 FROM business_merge_records`)).rows).toHaveLength(0) // nothing is ever auto-merged
  })

  it('creates complete, correctly-labelled listings with provenance, source records, keys and audit', async () => {
    await discoverLudhiana(w, makeClock())
    const listings = (await w.db.query<{ id: string; slug: string; listingStatus: string; verificationStatus: string; promotionStatus: string; isFixture: boolean; name: string }>(
      `SELECT id, slug, "listingStatus"::text AS "listingStatus", "verificationStatus"::text AS "verificationStatus", "promotionStatus"::text AS "promotionStatus", "isFixture", name FROM business_listings`)).rows
    expect(listings.length).toBeGreaterThan(15)
    for (const l of listings) {
      expect(l, l.name).toMatchObject({ listingStatus: 'PUBLISHED', verificationStatus: 'UNVERIFIED', promotionStatus: 'NONE', isFixture: true }) // published != verified; never promoted
      expect(l.slug).toMatch(/^[a-z0-9]+(-[a-z0-9]+)*$/)
    }
    expect((await w.db.query(`SELECT 1 FROM business_listings WHERE NOT "isFixture"`)).rows).toHaveLength(0)   // synthetic data is never mistaken for real

    const per = async (sql: string) => (await w.db.query<{ id: string; n: number }>(sql)).rows
    for (const [label, rows] of Object.entries({
      categories: await per(`SELECT b.id, count(lc.id)::int n FROM business_listings b LEFT JOIN business_listing_categories lc ON lc."businessId"=b.id GROUP BY b.id`),
      primaries: await per(`SELECT b.id, count(lc.id) FILTER (WHERE lc."isPrimary")::int n FROM business_listings b LEFT JOIN business_listing_categories lc ON lc."businessId"=b.id GROUP BY b.id`),
      locations: await per(`SELECT b.id, count(l.id)::int n FROM business_listings b LEFT JOIN business_locations l ON l."businessId"=b.id AND l.latitude IS NOT NULL GROUP BY b.id`),
      sourceRecords: await per(`SELECT b.id, count(s.id)::int n FROM business_listings b LEFT JOIN business_source_records s ON s."businessId"=b.id GROUP BY b.id`),
      provenance: await per(`SELECT b.id, count(p.id)::int n FROM business_listings b LEFT JOIN business_field_provenance p ON p."businessId"=b.id GROUP BY b.id`),
      audit: await per(`SELECT b.id, count(a.id)::int n FROM business_listings b LEFT JOIN business_audit_logs a ON a."businessId"=b.id AND a.action='LISTING_PUBLISHED' GROUP BY b.id`),
    })) for (const r of rows) expect(r.n, `${label} for ${r.id}`).toBeGreaterThanOrEqual(1)
    for (const r of await per(`SELECT b.id, count(lc.id) FILTER (WHERE lc."isPrimary")::int n FROM business_listings b JOIN business_listing_categories lc ON lc."businessId"=b.id GROUP BY b.id`)) expect(r.n).toBe(1)

    const prov = (await w.db.query<{ origin: string; displayPolicy: string; key: string }>(`SELECT p.origin::text, p."displayPolicy"::text AS "displayPolicy", s.key FROM business_field_provenance p JOIN business_data_sources s ON s.id=p."dataSourceId"`)).rows
    expect(new Set(prov.map((p) => `${p.origin}/${p.displayPolicy}/${p.key}`))).toEqual(new Set(['SOURCE_PROVIDED/PUBLIC/demo_fixture']))
    const audit = (await w.db.query<{ actorId: string | null; reason: string | null }>(`SELECT "actorId", reason FROM business_audit_logs WHERE action='LISTING_PUBLISHED'`)).rows
    expect(audit.every((a) => a.actorId === null && a.reason === 'AUTO_PUBLISH')).toBe(true)
    expect((await w.db.query<{ n: number }>(`SELECT count(*)::int n FROM business_dedupe_keys WHERE "keyType"='PHONE'`)).rows[0].n).toBeGreaterThan(10)
  })

  it('stores the original payload only because the demo policy allows it, and always tags candidates as demo', async () => {
    await discoverLudhiana(w, makeClock())
    const r = (await w.db.query<{ isFixture: boolean; sourceData: unknown }>(`SELECT "isFixture","sourceData" FROM discovery_candidates WHERE "externalId" = 'demo-ldh-001'`)).rows[0]
    expect(r.isFixture).toBe(true); expect(r.sourceData).toEqual({ demo: true, id: 'demo-ldh-001' })
  })

  it('is idempotent: re-running after the coverage goes stale creates no duplicate candidates or listings', async () => {
    const clock = makeClock()
    await discoverLudhiana(w, clock)
    const before = { cands: Object.keys(await candidates(w.db)).length, listings: (await w.db.query<{ n: number }>(`SELECT count(*)::int n FROM business_listings`)).rows[0].n }
    clock.advance(31 * 86_400_000)
    const again = await discoverLudhiana(w, clock)
    expect(again.trig.counts.enqueued).toBe(14)                       // stale -> refreshed
    expect(again.trig.counts.stale).toBe(14)
    expect(Object.keys(await candidates(w.db)).length).toBe(before.cands)
    expect((await w.db.query<{ n: number }>(`SELECT count(*)::int n FROM business_listings`)).rows[0].n).toBe(before.listings)
    expect((await w.db.query(`SELECT 1 FROM discovery_candidates WHERE "lastSeenAt" > $1::timestamp`, [new Date('2026-01-16').toISOString()])).rows.length).toBeGreaterThan(0) // seen again
    const cov = (await w.db.query<{ candidateCount: number }>(`SELECT "candidateCount" FROM discovery_coverages WHERE "nextRefreshAt" > $1::timestamp`, [clock().toISOString()])).rows
    expect(cov.every((r) => r.candidateCount === 0)).toBe(true)       // nothing new on the second pass
  })

  it('reuses fresh coverage instead of searching again, including from a wider radius', async () => {
    const clock = makeClock()
    await discoverLudhiana(w, clock, ['electrician', 'plumber'], { radiusKm: 100 })
    const reqs = (await w.db.query<{ n: number }>(`SELECT count(*)::int n FROM discovery_request_logs`)).rows[0].n
    const area = await resolvePincode(w.exec, '141001')
    const ids = await categoryIds(w.db, ['electrician', 'plumber'])
    const same = await requestDiscovery(w.exec, registry(), { area, radiusKm: 100, categoryIds: ids, trigger: 'ADMIN', now: clock() })
    const smaller = await requestDiscovery(w.exec, registry(), { area, radiusKm: 50, categoryIds: ids, trigger: 'ADMIN', now: clock() })
    expect(same.counts).toMatchObject({ enqueued: 0, fresh: 2 })
    expect(smaller.counts).toMatchObject({ enqueued: 0, fresh: 2 })
    expect((await w.db.query<{ n: number }>(`SELECT count(*)::int n FROM discovery_request_logs`)).rows[0].n).toBe(reqs)
    // a LARGER radius than anything covered is new work
    const bigger = await requestDiscovery(w.exec, registry(), { area, radiusKm: 150, categoryIds: ids, trigger: 'ADMIN', now: clock() })
    expect(bigger.counts.enqueued).toBe(2)
  })

  it('has zero external cost: the demo source reports ₹0 and makes no network calls', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch')
    await discoverLudhiana(w, makeClock())
    expect(fetchSpy).not.toHaveBeenCalled(); fetchSpy.mockRestore()
    const r = (await w.db.query<{ n: number; cost: number; nulls: number }>(`SELECT count(*)::int n, COALESCE(sum("costPaise"),0)::int cost, count(*) FILTER (WHERE "costPaise" IS NULL)::int nulls FROM discovery_request_logs`)).rows[0]
    expect(r.n).toBeGreaterThan(0); expect(r.cost).toBe(0); expect(r.nulls).toBe(0)
  })
})

describe('geographic fallback', () => {
  it('falls back to administrative-area matching when the PIN is unknown, and says so', async () => {
    const clock = makeClock()
    const area = await resolvePincode(w.exec, '999999', { city: 'Ludhiana', state: 'Punjab' })
    expect(area).toMatchObject({ resolutionQuality: 'ADMIN_AREA_ONLY', latitude: null, longitude: null, geoKey: 'area:punjab|ludhiana' })
    const reg = registry()
    await requestDiscovery(w.exec, reg, { area, categoryIds: await categoryIds(w.db, ['electrician']), trigger: 'ADMIN', now: clock() })
    await runUntilIdle(w.exec, reg, clock)
    const c = await candidates(w.db)
    expect(c['demo-ldh-001'].status).toBe('PUBLISHED')                      // city match is the best evidence available, and it is enough here
    expect(Object.keys(c).filter((k) => k.startsWith('demo-jal'))).toEqual([]) // other cities are not returned
    expect((await w.db.query<{ resolutionQuality: string }>(`SELECT "resolutionQuality"::text AS "resolutionQuality" FROM discovery_coverages`)).rows[0].resolutionQuality).toBe('ADMIN_AREA_ONLY')
  })

  it('enqueues nothing when the location cannot be resolved at all', async () => {
    const area = await resolvePincode(w.exec, null)
    expect(area.resolutionQuality).toBe('UNRESOLVED')
    const r = await requestDiscovery(w.exec, registry(), { area, categoryIds: await categoryIds(w.db, ['electrician']), trigger: 'ADMIN', now: new Date() })
    expect(r).toMatchObject({ status: 'NO_LOCATION', items: [] })
    expect((await w.db.query(`SELECT 1 FROM discovery_jobs`)).rows).toHaveLength(0)
  })

  it('flags demo-fixture PIN data as approximate and never invents coordinates for an unknown PIN', async () => {
    const known = await resolvePincode(w.exec, '141001')
    expect(known).toMatchObject({ resolutionQuality: 'APPROXIMATE', latitude: 30.901 }); expect(known.note).toMatch(/DEMO fixture/)
    const unknown = await resolvePincode(w.exec, '999999')
    expect(unknown).toMatchObject({ resolutionQuality: 'UNRESOLVED', latitude: null, longitude: null })
    expect(await resolvePincode(w.exec, '12')).toMatchObject({ resolutionQuality: 'UNRESOLVED' })
  })
})

/** A scripted adapter for policy tests: returns exactly the records it is given. */
function scripted(key: string, sourceKey: string, mappingSourceKey: string, records: unknown[], extra: Partial<SourceAdapter['descriptor']> = {}): SourceAdapter {
  return {
    descriptor: { key, sourceKey, mappingSourceKey, name: key, irrelevantCategoryCodes: [], ...extra },
    availability: () => ({ available: true }),
    search: async () => ({ records: records as never, nextCursor: null, meta: { costPaise: 0 } }),
  }
}
const LUD = { latitude: 30.9035, longitude: 75.8601 }
const rec = (id: string, over: Record<string, unknown> = {}) => ({ externalId: id, name: `Policy Test ${id} (Demo)`, phone: '+91 00000 00555', website: 'https://policy-test.example', address: { line1: 'x', locality: 'Model Town', city: 'Ludhiana', state: 'Punjab', pincode: '141001' }, ...LUD, categories: ['elec'], payload: { secret: 'raw' }, ...over })

async function runScripted(adapter: SourceAdapter, source: Parameters<typeof addSource>[1]) {
  await addSource(w.db, source)
  const reg = customRegistry(adapter)
  const clock = makeClock()
  const area = await resolvePincode(w.exec, '141001')
  await requestDiscovery(w.exec, reg, { area, categoryIds: await categoryIds(w.db, ['electrician']), trigger: 'ADMIN', now: clock(), sourceKeys: [source.key] })
  return { reg, clock, results: await runUntilIdle(w.exec, reg, clock) }
}

describe('source policy and permissions are enforced', () => {
  it('stores only permitted fields (and never the raw payload) for a restricted source', async () => {
    const adapter = scripted('restricted', 'restricted', 'restricted', [rec('r1')])
    await runScripted(adapter, { key: 'restricted', adapterKey: 'restricted', mappingKey: 'restricted', permitted: ['name', 'location', 'categories'], maps: { elec: ['electrician'] } })
    const r = (await w.db.query<{ name: string | null; phone: string | null; website: string | null; pincode: string | null; latitude: number | null; sourceData: unknown; status: string; decisionCodes: string[]; duplicateEvidence: { strippedFields: string[] } }>(
      `SELECT name, phone, website, pincode, latitude, "sourceData", status::text AS status, "decisionCodes", "duplicateEvidence" FROM discovery_candidates WHERE "externalId" = 'r1'`)).rows[0]
    expect(r).toMatchObject({ phone: null, website: null, pincode: null, sourceData: null })
    expect(r.name).toContain('Policy Test'); expect(r.latitude).toBe(LUD.latitude)
    expect(r.duplicateEvidence.strippedFields.sort()).toEqual(['address', 'phone', 'website'])
    expect(r.status).toBe('NEEDS_REVIEW'); expect(r.decisionCodes).toContain('NO_CONTACT')   // nothing to contact because we may not hold it
  })

  it('rejects, rather than publishes, records from a source that forbids public display', async () => {
    await runScripted(scripted('nodisplay', 'nodisplay', 'nodisplay', [rec('n1')]), { key: 'nodisplay', adapterKey: 'nodisplay', mappingKey: 'nodisplay', display: false, maps: { elec: ['electrician'] } })
    const r = (await candidates(w.db))['n1']
    expect(r).toMatchObject({ status: 'REJECTED', decisionCodes: ['POLICY_NO_PUBLIC_DISPLAY'] })
    expect((await w.db.query(`SELECT 1 FROM business_listings`)).rows).toHaveLength(0)
    await expect(publishCandidate(w.exec, (await w.db.query<{ id: string }>(`SELECT id FROM discovery_candidates WHERE "externalId"='n1'`)).rows[0].id, { userId: null }, new Date())).rejects.toThrow() // and an admin cannot force it
  })

  it('does not queue or run a source whose policy has not been approved by a human', async () => {
    const adapter = scripted('unreviewed', 'unreviewed', 'unreviewed', [rec('u1')])
    await addSource(w.db, { key: 'unreviewed', adapterKey: 'unreviewed', mappingKey: 'unreviewed', status: 'NEEDS_HUMAN_REVIEW', maps: { elec: ['electrician'] } })
    const reg = customRegistry(adapter), clock = makeClock()
    const area = await resolvePincode(w.exec, '141001')
    const r = await requestDiscovery(w.exec, reg, { area, categoryIds: await categoryIds(w.db, ['electrician']), trigger: 'ADMIN', now: clock(), sourceKeys: ['unreviewed'] })
    expect(r.status).toBe('NO_SOURCES')
    expect((await w.db.query(`SELECT 1 FROM discovery_jobs`)).rows).toHaveLength(0)
  })

  it('fails (not retries) a job whose source was blocked after it was queued', async () => {
    const adapter = scripted('blockme', 'blockme', 'blockme', [rec('b1')])
    await addSource(w.db, { key: 'blockme', adapterKey: 'blockme', mappingKey: 'blockme', maps: { elec: ['electrician'] } })
    const reg = customRegistry(adapter), clock = makeClock()
    const area = await resolvePincode(w.exec, '141001')
    await requestDiscovery(w.exec, reg, { area, categoryIds: await categoryIds(w.db, ['electrician']), trigger: 'ADMIN', now: clock(), sourceKeys: ['blockme'] })
    await w.db.query(`UPDATE business_data_sources SET "policyReviewStatus" = 'BLOCKED' WHERE key = 'blockme'`)
    const results = await runUntilIdle(w.exec, reg, clock)
    expect(results[0]).toMatchObject({ outcome: 'FAILED' })
    expect((await w.db.query<{ status: string; errorClass: string }>(`SELECT status::text AS status, "errorClass"::text AS "errorClass" FROM discovery_jobs`)).rows[0]).toEqual({ status: 'FAILED', errorClass: 'POLICY_BLOCKED' })
    expect((await w.db.query(`SELECT 1 FROM discovery_candidates`)).rows).toHaveLength(0)
  })

  it('applies a source retention limit to what it stores', async () => {
    await runScripted(scripted('ret', 'ret', 'ret', [rec('t1')]), { key: 'ret', adapterKey: 'ret', mappingKey: 'ret', retentionDays: 30, maps: { elec: ['electrician'] } })
    const c = (await w.db.query<{ retainUntil: Date; fetchedAt: Date }>(`SELECT "retainUntil","fetchedAt" FROM discovery_candidates WHERE "externalId"='t1'`)).rows[0]
    expect(Math.round((c.retainUntil.getTime() - c.fetchedAt.getTime()) / 86_400_000)).toBe(30)
    const p = (await w.db.query<{ retainUntil: Date | null }>(`SELECT "retainUntil" FROM business_field_provenance`)).rows
    expect(p.length).toBeGreaterThan(0); expect(p.every((x) => x.retainUntil !== null)).toBe(true)
    const nextRefresh = (await w.db.query<{ d: number }>(`SELECT EXTRACT(EPOCH FROM ("nextRefreshAt" - "lastSuccessAt"))/86400 AS d FROM discovery_coverages`)).rows[0].d
    expect(Number(nextRefresh)).toBe(30) // refresh is no later than the retention limit
  })
})

describe('failure isolation inside a job', () => {
  it('rejects malformed records and carries on with the valid ones', async () => {
    await runScripted(scripted('messy', 'messy', 'messy', [null, 42, { name: 'no id' }, { externalId: 'x', categories: 'bad' }, rec('ok1')]), { key: 'messy', adapterKey: 'messy', mappingKey: 'messy', maps: { elec: ['electrician'] } })
    const c = await candidates(w.db)
    expect(c['ok1'].status).toBe('PUBLISHED')
    expect(c['x']).toMatchObject({ status: 'REJECTED', decisionCodes: ['INVALID_RECORD'] })
    expect((await w.db.query<{ status: string }>(`SELECT status::text AS status FROM discovery_jobs`)).rows[0].status).toBe('SUCCEEDED')
  })

  it('isolates a record that makes the database error, so one poison record cannot fail the job', async () => {
    const { results } = await runScripted(scripted('poison', 'poison', 'poison', [rec('p1', { name: 'Bad\u0000Name (Demo)' }), rec('p2')]), { key: 'poison', adapterKey: 'poison', mappingKey: 'poison', maps: { elec: ['electrician'] } })
    expect(results[0].outcome).toBe('SUCCEEDED')
    expect((await candidates(w.db))['p2'].status).toBe('PUBLISHED')
    const ev = (await w.db.query<{ event: string }>(`SELECT event FROM discovery_job_events WHERE event = 'record_error'`)).rows
    expect(ev.length).toBe(1)
  })
})

describe('OpenStreetMap local-extract adapter (no network, human-gated)', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'osm-'))
  const file = path.join(dir, 'extract.json')
  writeFileSync(file, JSON.stringify({ elements: [
    { type: 'node', id: 1, lat: 30.9035, lon: 75.8601, tags: { name: 'OSM Test Electricals (Demo)', craft: 'electrician', phone: '+91 00000 00777', website: 'https://osm-test.example', 'addr:city': 'Ludhiana', 'addr:postcode': '141001', 'addr:street': 'Test Street' } },
    { type: 'node', id: 2, lat: 30.91, lon: 75.86, tags: { name: 'OSM Test Cafe (Demo)', amenity: 'cafe' } },
    { type: 'node', id: 3, lat: 12.97, lon: 77.59, tags: { name: 'OSM Far Electricals (Demo)', craft: 'electrician' } },
    { type: 'way', id: 4, center: { lat: 30.9, lon: 75.85 }, tags: { craft: 'electrician' } },
  ] }))
  const env = { OSM_EXTRACT_PATH: file }
  const osm = () => new OsmExtractAdapter(env)

  it('reports unavailable without an extract file, and makes no network call', () => {
    expect(new OsmExtractAdapter({}).availability()).toMatchObject({ available: false })
    expect(new OsmExtractAdapter({ OSM_EXTRACT_PATH: '/nope/x.json' }).availability()).toMatchObject({ available: false })
    expect(osm().availability()).toEqual({ available: true })
  })

  it('stays blocked until a reviewer approves the policy, then runs only as far as the reviewer allowed', async () => {
    const reg = customRegistry(osm()), clock = makeClock()
    await w.db.query(`UPDATE discovery_source_configs SET enabled = true WHERE "adapterKey" = 'osm_extract'`)
    const area = await resolvePincode(w.exec, '141001')
    const ids = await categoryIds(w.db, ['electrician'])

    const blocked = await requestDiscovery(w.exec, reg, { area, categoryIds: ids, trigger: 'ADMIN', now: clock(), sourceKeys: ['openstreetmap'] })
    expect(blocked.status).toBe('NO_SOURCES')                                       // seeded as NEEDS_HUMAN_REVIEW

    await insertUser(w.db, 'admin1', 'admin@example.com', 'ADMIN')
    await reviewSourcePolicy(w.exec, 'openstreetmap', { status: 'APPROVED', notes: 'Reviewed ODbL obligations with counsel; attribution shown.' }, 'admin1', clock())
    const approvedOnly = await requestDiscovery(w.exec, reg, { area, categoryIds: ids, trigger: 'ADMIN', now: clock(), sourceKeys: ['openstreetmap'] })
    expect(approvedOnly.counts.enqueued).toBe(1)
    await runUntilIdle(w.exec, reg, clock)
    let c = await candidates(w.db)
    expect(c['node/1']).toMatchObject({ status: 'REJECTED', decisionCodes: ['POLICY_NO_PUBLIC_DISPLAY'] }) // approved, but display was never granted: nothing is published
    expect(c['node/2']).toBeUndefined(); expect(c['node/3']).toBeUndefined()        // unrelated and far records are not even fetched

    // The human then decides what may be stored and shown.
    await w.db.query(`DELETE FROM discovery_candidates`); await w.db.query(`TRUNCATE discovery_jobs, discovery_coverages CASCADE`)
    await reviewSourcePolicy(w.exec, 'openstreetmap', { status: 'APPROVED', notes: 'Display permitted with attribution for these fields.', publicDisplayAllowed: true, permittedFields: ['name', 'phone', 'website', 'address', 'location', 'categories'] }, 'admin1', clock())
    await requestDiscovery(w.exec, reg, { area, categoryIds: ids, trigger: 'ADMIN', now: clock(), sourceKeys: ['openstreetmap'] })
    await runUntilIdle(w.exec, reg, clock)
    c = await candidates(w.db)
    expect(c['node/1'].status).toBe('PUBLISHED')
    const lic = (await w.db.query<{ licenceBasis: string; displayPolicy: string; key: string }>(`SELECT p."licenceBasis", p."displayPolicy"::text AS "displayPolicy", s.key FROM business_field_provenance p JOIN business_data_sources s ON s.id = p."dataSourceId" LIMIT 1`)).rows[0]
    expect(lic).toMatchObject({ key: 'openstreetmap', displayPolicy: 'PUBLIC' }); expect(lic.licenceBasis).toMatch(/ODbL/)
    expect((await w.db.query<{ sourceData: unknown }>(`SELECT "sourceData" FROM discovery_candidates WHERE "externalId" = 'node/1'`)).rows[0].sourceData).toBeNull() // raw payload not permitted ('*' not granted)
    expect(osm().descriptor.attribution).toBe('© OpenStreetMap contributors')
  })

  it('classifies a corrupt extract as a permanent failure', async () => {
    const bad = path.join(dir, 'bad.json'); writeFileSync(bad, '{not json')
    await expect(new OsmExtractAdapter({ OSM_EXTRACT_PATH: bad }).search({ area: await resolvePincode(w.exec, '141001'), radiusKm: 50, category: { id: 'c', slug: 's', name: 'n', discoveryTerms: [], externalCodes: ['craft=electrician'] }, cursor: null, pageSize: 10 })).rejects.toMatchObject({ errorClass: 'PERMANENT' })
  })
})

describe('Google Places adapter (optional, disabled by default, IDs only)', () => {
  const on = { GOOGLE_PLACES_ENABLED: 'true', GOOGLE_PLACES_API_KEY: 'test-key', GOOGLE_PLACES_COMPLIANCE_ACKNOWLEDGED: 'true' }
  const req = async (): Promise<SearchRequest> => ({ area: await resolvePincode(w.exec, '141001'), radiusKm: 50, category: { id: 'c', slug: 'electrician', name: 'Electrician', discoveryTerms: ['electrician'], externalCodes: ['electrician'] }, cursor: null, pageSize: 10 })

  it('is unavailable unless ALL THREE conditions hold', () => {
    expect(new GooglePlacesAdapter({}).availability().available).toBe(false)
    expect(new GooglePlacesAdapter({ ...on, GOOGLE_PLACES_ENABLED: 'false' }).availability().available).toBe(false)
    expect(new GooglePlacesAdapter({ ...on, GOOGLE_PLACES_API_KEY: '' }).availability().available).toBe(false)
    const noAck = new GooglePlacesAdapter({ ...on, GOOGLE_PLACES_COMPLIANCE_ACKNOWLEDGED: 'false' }).availability()
    expect(noAck.available).toBe(false); expect(noAck.reason).toMatch(/human/)
    expect(new GooglePlacesAdapter(on).availability().available).toBe(true)
  })

  it('never calls the network when unavailable', async () => {
    const fetchImpl = vi.fn()
    await expect(new GooglePlacesAdapter({}, fetchImpl as never).search(await req())).rejects.toMatchObject({ errorClass: 'POLICY_BLOCKED' })
    expect(fetchImpl).not.toHaveBeenCalled()
  })

  it('requests ONLY the place id, over the official endpoint, and returns identifiers only', async () => {
    const fetchImpl = vi.fn(async () => new Response(JSON.stringify({ places: [{ id: 'ChIJa', displayName: { text: 'Should be ignored' } }, { id: 'ChIJb' }, {}], nextPageToken: 'tok' }), { status: 200 }))
    const page = await new GooglePlacesAdapter(on, fetchImpl as never).search(await req())
    const [url, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit]
    expect(url).toBe('https://places.googleapis.com/v1/places:searchText')
    expect((init.headers as Record<string, string>)['X-Goog-FieldMask']).toBe(GOOGLE_FIELD_MASK); expect(GOOGLE_FIELD_MASK).toBe('places.id')
    expect(page.records).toEqual([{ externalId: 'ChIJa', categories: [] }, { externalId: 'ChIJb', categories: [] }])
    expect(page.nextCursor).toBe('tok'); expect(page.meta.costPaise).toBeNull()      // cost unknown is reported as unknown, not zero
  })

  it('classifies HTTP and network failures for the retry policy', async () => {
    const mk = (res: () => Promise<Response>) => new GooglePlacesAdapter(on, (async () => res()) as never)
    await expect(mk(async () => new Response('', { status: 429, headers: { 'retry-after': '30' } })).search(await req())).rejects.toMatchObject({ errorClass: 'RATE_LIMITED', retryAfterMs: 30_000 })
    for (const s of [401, 403]) await expect(mk(async () => new Response('', { status: s })).search(await req())).rejects.toMatchObject({ errorClass: 'PERMANENT' })
    await expect(mk(async () => new Response('', { status: 503 })).search(await req())).rejects.toMatchObject({ errorClass: 'RETRYABLE' })
    await expect(mk(async () => new Response('', { status: 400 })).search(await req())).rejects.toMatchObject({ errorClass: 'PERMANENT' })
    await expect(mk(async () => { throw new Error('socket hang up') }).search(await req())).rejects.toMatchObject({ errorClass: 'RETRYABLE' })
    expect(new AdapterError('x', 'RETRYABLE')).toBeInstanceOf(Error)
  })

  it('persists nothing but the identifier even when the source returns an id, and never publishes it', async () => {
    const fetchImpl = vi.fn(async () => new Response(JSON.stringify({ places: [{ id: 'ChIJonly' }] }), { status: 200 }))
    await w.db.query(`UPDATE business_data_sources SET "policyReviewStatus" = 'APPROVED', "isActive" = true WHERE key = 'google_places'`)
    await w.db.query(`UPDATE discovery_source_configs SET enabled = true WHERE "adapterKey" = 'google_places'`)
    await w.db.query(`INSERT INTO business_category_external_mappings (id, "categoryId", "sourceKey", "externalCode") SELECT gen_random_uuid()::text, id, 'google_places', 'electrician' FROM business_categories WHERE slug = 'electrician' ON CONFLICT DO NOTHING`)
    const reg = customRegistry(new GooglePlacesAdapter(on, fetchImpl as never)), clock = makeClock()
    const area = await resolvePincode(w.exec, '141001')
    await requestDiscovery(w.exec, reg, { area, categoryIds: await categoryIds(w.db, ['electrician']), trigger: 'ADMIN', now: clock(), sourceKeys: ['google_places'] })
    await runUntilIdle(w.exec, reg, clock)
    const r = (await w.db.query<Record<string, unknown>>(`SELECT name, phone, website, "addressLine1", pincode, latitude, "sourceData", status::text AS status, "decisionCodes" FROM discovery_candidates WHERE "externalId" = 'ChIJonly'`)).rows[0]
    expect(r).toMatchObject({ name: null, phone: null, website: null, addressLine1: null, pincode: null, latitude: null, sourceData: null, status: 'REJECTED' })
    expect(r.decisionCodes).toEqual(['POLICY_NO_PUBLIC_DISPLAY'])
    expect((await w.db.query(`SELECT 1 FROM business_listings`)).rows).toHaveLength(0)
    expect((await w.db.query<{ fieldMask: string }>(`SELECT "fieldMask" FROM discovery_request_logs`)).rows[0].fieldMask).toBe('places.id')
  })
})

it('FixtureAdapter exposes a stable descriptor', () => {
  expect(new FixtureAdapter().descriptor).toMatchObject({ key: 'demo_fixture', sourceKey: 'demo_fixture', mappingSourceKey: 'demo_fixture' })
})
