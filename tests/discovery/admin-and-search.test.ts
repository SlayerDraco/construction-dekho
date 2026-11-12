import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { getOverview, listSources, previewDiscovery, reviewSourcePolicy, startDiscovery, updateSourceConfig } from '../../src/lib/discovery/admin'
import { resolvePincode } from '../../src/lib/discovery/geo'
import { importPincodes, parseCsv, validatePincodeRows } from '../../src/lib/discovery/pincode-import'
import { seedDiscoveryFoundation } from '../../src/lib/discovery/seed'
import { coverageSummary, searchDirectory } from '../../src/lib/discovery/search'
import { requestDiscovery, requestDiscoveryForHouse } from '../../src/lib/discovery/trigger'
import { categoryIds, discoverLudhiana, insertHouse, insertUser, makeClock, migratedP2Db, pgliteExecutor, registry, resetState, runUntilIdle, seededWorld, type World } from './helpers'

let w: World
beforeAll(async () => { w = await seededWorld(); await insertUser(w.db, 'admin1', 'admin@example.com', 'ADMIN'); await insertUser(w.db, 'owner1', 'owner@example.com') })
afterAll(async () => { await w.db.close() })
beforeEach(async () => { await resetState(w.db) })

const now = () => new Date('2026-01-15T10:00:00Z')
const one = async <T = any>(sql: string, p: unknown[] = []) => (await w.db.query<T>(sql, p)).rows[0] // eslint-disable-line @typescript-eslint/no-explicit-any

describe('overview', () => {
  it('reports real numbers after a discovery run, with ₹0 spend and nothing unreported', async () => {
    await discoverLudhiana(w, makeClock())
    const o = await getOverview(w.exec, now())
    expect(o.candidates.PUBLISHED).toBeGreaterThan(15)
    expect(o.candidates.NEEDS_REVIEW).toBeGreaterThan(3)
    expect(o.candidates.REJECTED).toBeGreaterThan(5)
    expect(o.jobs.SUCCEEDED).toBe(14)
    expect(o.listings).toMatchObject({ published: o.candidates.PUBLISHED, demo: o.candidates.PUBLISHED, verified: 0 })   // every published listing is demo and unverified
    expect(o.review.duplicates).toBeGreaterThanOrEqual(1); expect(o.review.unmapped).toBe(2)
    expect(o.coverageByLocation[0]).toMatchObject({ location: '141001', total: 14 })
    const u = o.usage.find((x) => x.sourceKey === 'demo_fixture')!
    expect(u).toMatchObject({ errors: 0, rateLimited: 0, costPaise: 0, costUnknown: 0 }); expect(u.requestsTotal).toBeGreaterThanOrEqual(14)
    expect(o.externalSpend).toMatchObject({ knownPaise: 0, requestsWithUnknownCost: 0 })
    expect(o.usage.find((x) => x.sourceKey === 'google_places')!.requestsTotal).toBe(0)   // the paid source was never touched
    expect(o.recentFailures).toEqual([]); expect(o.provenanceExpired).toBe(0)
  })

  it('counts unreported costs as unknown, never as zero', async () => {
    await w.db.query(`INSERT INTO discovery_request_logs (id,"dataSourceId",ok,"resultCount") SELECT gen_random_uuid()::text, id, true, 3 FROM business_data_sources WHERE key = 'google_places'`)
    const o = await getOverview(w.exec, now())
    expect(o.usage.find((x) => x.sourceKey === 'google_places')).toMatchObject({ costPaise: 0, costUnknown: 1 })
    expect(o.externalSpend.requestsWithUnknownCost).toBe(1)
  })

  it('works on an empty system', async () => {
    const o = await getOverview(w.exec, now())
    expect(o.candidates).toEqual({}); expect(o.listings).toEqual({ published: 0, demo: 0, verified: 0 }); expect(o.coverageByLocation).toEqual([])
  })
})

describe('source configuration and policy review', () => {
  it('lists every source with its gate, adapter availability and usage', async () => {
    const list = await listSources(w.exec, registry(), now())
    expect(list.map((s) => s.policy.key).sort()).toEqual(['demo_fixture', 'google_places', 'openstreetmap'])
    const by = Object.fromEntries(list.map((s) => [s.policy.key, s]))
    expect(by.demo_fixture).toMatchObject({ gate: { ok: true }, availability: { available: true } }); expect(by.demo_fixture.policy.isFixture).toBe(true)
    expect(by.openstreetmap.gate).toMatchObject({ ok: false, code: 'SOURCE_INACTIVE' }); expect(by.openstreetmap.availability.available).toBe(false)
    expect(by.google_places.gate.ok).toBe(false); expect(by.google_places.availability.reason).toMatch(/GOOGLE_PLACES_ENABLED/)
    expect(by.openstreetmap.adapter!.attribution).toBe('© OpenStreetMap contributors')
  })

  it('changes runtime settings, audits before/after, and can clear an automatic pause', async () => {
    const r = await updateSourceConfig(w.exec, 'demo_fixture', { requestsPerMinute: 120, dailyRequestQuota: 500, enabled: false }, 'admin1', now())
    expect(r).toMatchObject({ requestsPerMinute: 120, dailyRequestQuota: 500, enabled: false })
    const a = await one(`SELECT before, after, "actorId" FROM business_audit_logs WHERE action = 'SOURCE_CONFIG_CHANGED'`)
    expect(a.actorId).toBe('admin1'); expect(a.before.requestsPerMinute).toBe(600); expect(a.after.requestsPerMinute).toBe(120)
    await w.db.query(`UPDATE discovery_source_configs SET "pausedUntil" = '2030-01-01', "pausedReason" = 'x', "consecutiveFailures" = 5 WHERE "adapterKey" = 'demo_fixture'`)
    expect(await updateSourceConfig(w.exec, 'demo_fixture', { clearPause: true }, 'admin1', now())).toMatchObject({ pausedUntil: null, pausedReason: null, consecutiveFailures: 0 })
    await expect(updateSourceConfig(w.exec, 'nope', { enabled: true }, 'admin1', now())).rejects.toMatchObject({ status: 404 })
    await updateSourceConfig(w.exec, 'demo_fixture', { enabled: true }, 'admin1', now())          // clearing a pause does not by itself re-enable a source
    expect(await requestDiscovery(w.exec, registry(), { area: await resolvePincode(w.exec, '141001'), categoryIds: await categoryIds(w.db, ['electrician']), trigger: 'ADMIN', now: now() })).toMatchObject({ status: 'OK' })
  })

  it('a disabled source is not queued', async () => {
    await updateSourceConfig(w.exec, 'demo_fixture', { enabled: false }, 'admin1', now())
    const r = await requestDiscovery(w.exec, registry(), { area: await resolvePincode(w.exec, '141001'), categoryIds: await categoryIds(w.db, ['electrician']), trigger: 'ADMIN', now: now() })
    expect(r.status).toBe('NO_SOURCES'); expect(await one(`SELECT count(*)::int n FROM discovery_jobs`)).toEqual({ n: 0 })
  })

  it('a policy review appends the reviewer notes, activates on approval, deactivates on block, and is audited', async () => {
    const original = (await one(`SELECT notes FROM business_data_sources WHERE key = 'openstreetmap'`)).notes
    const ok = await reviewSourcePolicy(w.exec, 'openstreetmap', { status: 'APPROVED', notes: 'ODbL attribution and share-alike reviewed.', publicDisplayAllowed: true, permittedFields: ['name', 'location'] }, 'admin1', now())
    expect(ok).toMatchObject({ policyReviewStatus: 'APPROVED', isActive: true, publicDisplayAllowed: true, permittedFields: ['name', 'location'] })
    const notes = (await one(`SELECT notes FROM business_data_sources WHERE key = 'openstreetmap'`)).notes as string
    expect(notes.startsWith(original)).toBe(true); expect(notes).toContain('[Review 2026-01-15] ODbL attribution'); // original text preserved
    const blocked = await reviewSourcePolicy(w.exec, 'openstreetmap', { status: 'BLOCKED', notes: 'Terms changed; stop using this source.' }, 'admin1', now())
    expect(blocked).toMatchObject({ policyReviewStatus: 'BLOCKED', isActive: false })
    const audit = (await w.db.query<any>(`SELECT before, after, reason, "actorId" FROM business_audit_logs WHERE action = 'SOURCE_POLICY_REVIEWED' ORDER BY "createdAt", id`)).rows // eslint-disable-line @typescript-eslint/no-explicit-any
    expect(audit).toHaveLength(2); expect(audit[0].before.status).toBe('NEEDS_HUMAN_REVIEW'); expect(audit[0].after).toMatchObject({ status: 'APPROVED', isActive: true }); expect(audit[1].after.status).toBe('BLOCKED')
    expect(audit.every((a: any) => a.actorId === 'admin1')).toBe(true) // eslint-disable-line @typescript-eslint/no-explicit-any
    await expect(reviewSourcePolicy(w.exec, 'nope', { status: 'APPROVED', notes: 'long enough notes' }, 'admin1', now())).rejects.toMatchObject({ status: 404 })
  })
})

describe('preview and start discovery', () => {
  const cats = () => categoryIds(w.db, ['electrician', 'plumber', 'interior-painting'])

  it('previews without creating anything, and explains which sources are blocked and why', async () => {
    const p = await previewDiscovery(w.exec, registry(), { pincode: '141001', radiusKm: 50, categoryIds: await cats() }, now())
    expect(p.geo).toMatchObject({ pincode: '141001', resolutionQuality: 'APPROXIMATE' })
    expect(p.items.map((i) => [i.categoryName, i.state, i.wouldEnqueue])).toEqual(expect.arrayContaining([['Electrician', 'MISSING', true], ['Plumber', 'MISSING', true]]))
    expect(p.sources.find((s) => s.sourceKey === 'demo_fixture')).toMatchObject({ runnable: true, reason: null })
    expect(p.sources.find((s) => s.sourceKey === 'google_places')).toMatchObject({ runnable: false }); expect(p.sources.find((s) => s.sourceKey === 'openstreetmap')!.reason).toBeTruthy()
    expect(await one(`SELECT (SELECT count(*) FROM discovery_jobs)::int AS jobs, (SELECT count(*) FROM discovery_coverages)::int AS cov`)).toEqual({ jobs: 0, cov: 0 })
  })

  it('starts discovery, audits it, is idempotent while running, and previews FRESH afterwards', async () => {
    const clock = makeClock(), reg = registry()
    const body = { pincode: '141001', radiusKm: 50, categoryIds: await cats() }
    const a = await startDiscovery(w.exec, reg, body, 'admin1', clock())
    expect(a).toMatchObject({ status: 'OK', counts: { enqueued: 3 } })
    expect((await one(`SELECT DISTINCT trigger::text t, priority FROM discovery_jobs`))).toEqual({ t: 'ADMIN', priority: 10 })
    expect((await one(`SELECT "actorId", after FROM business_audit_logs WHERE action = 'DISCOVERY_STARTED'`)).after).toMatchObject({ geoKey: 'pin:141001', categories: 3 })
    expect((await startDiscovery(w.exec, reg, body, 'admin1', clock())).counts).toMatchObject({ enqueued: 0, inProgress: 3 })     // a second click adds nothing
    expect(await one(`SELECT count(*)::int n FROM discovery_jobs`)).toEqual({ n: 3 })
    await runUntilIdle(w.exec, reg, clock)
    const p = await previewDiscovery(w.exec, reg, body, clock())
    expect(p.items.every((i) => i.state === 'FRESH' && !i.wouldEnqueue)).toBe(true)
  })

  it('handles unknown PINs, projects, and radius limits', async () => {
    const unknown = await previewDiscovery(w.exec, registry(), { pincode: '999999', radiusKm: 50, categoryIds: await cats() }, now())
    expect(unknown.geo.resolutionQuality).toBe('UNRESOLVED'); expect(unknown.items).toEqual([])
    expect(await startDiscovery(w.exec, registry(), { pincode: '999999', radiusKm: 50, categoryIds: await cats() }, 'admin1', now())).toMatchObject({ status: 'NO_LOCATION' })
    await expect(previewDiscovery(w.exec, registry(), { houseId: 'missing', radiusKm: 50, categoryIds: await cats() }, now())).rejects.toMatchObject({ status: 404 })
    await insertHouse(w.db, { id: 'h1', ownerId: 'owner1', pincode: '999999', city: 'Ludhiana', state: 'Punjab' })
    const viaHouse = await previewDiscovery(w.exec, registry(), { houseId: 'h1', radiusKm: 50, categoryIds: await cats() }, now())
    expect(viaHouse.geo).toMatchObject({ resolutionQuality: 'ADMIN_AREA_ONLY', city: 'Ludhiana' })   // unknown PIN, but the project's city lets us match by area
  })
})

describe('project-driven discovery', () => {
  it('prioritises categories relevant to the current stage but never limits which categories exist', async () => {
    await insertHouse(w.db, { id: 'h1', ownerId: 'owner1', pincode: '141001', stageStatuses: { 'Site Preparation': 'COMPLETED', Foundation: 'IN_PROGRESS' } })
    const r = await requestDiscoveryForHouse(w.exec, registry(), 'h1', { now: now(), requestedById: 'owner1' })
    expect(r.status).toBe('OK'); expect(r.counts.enqueued).toBeGreaterThan(0)
    const slugs = (await w.db.query<{ slug: string }>(`SELECT DISTINCT c.slug FROM discovery_jobs j JOIN business_categories c ON c.id = j."categoryId"`)).rows.map((x) => x.slug)
    const rel = (await w.db.query<{ slug: string }>(`SELECT c.slug FROM business_category_stages bcs JOIN business_categories c ON c.id = bcs."categoryId" JOIN stages s ON s.id = bcs."stageId" WHERE s.name = 'Foundation'`)).rows.map((x) => x.slug)
    expect(slugs.every((s) => rel.includes(s))).toBe(true)                                            // the FIRST discoveries follow the stage
    expect(slugs).not.toContain('interior-painting')
    expect(r.items.length).toBeLessThanOrEqual(12 * 1 + 12)                                           // bounded per trigger

    // ...but a painter is still reachable at the foundation stage, discovered on demand
    const area = await resolvePincode(w.exec, '141001')
    const painter = await requestDiscovery(w.exec, registry(), { area, categoryIds: await categoryIds(w.db, ['interior-painting']), trigger: 'HOMEOWNER_SEARCH', houseId: 'h1', now: now() })
    expect(painter.counts.enqueued).toBe(1)
  })

  it('records the project and trigger, and caps the work per trigger', async () => {
    await insertHouse(w.db, { id: 'h1', ownerId: 'owner1', pincode: '141001' })
    await requestDiscoveryForHouse(w.exec, registry(), 'h1', { now: now(), requestedById: 'owner1', maxCategories: 3 })
    const jobs = (await w.db.query<any>(`SELECT "houseId", "requestedById", trigger::text AS trigger FROM discovery_jobs`)).rows // eslint-disable-line @typescript-eslint/no-explicit-any
    expect(jobs.length).toBeLessThanOrEqual(3); expect(jobs.length).toBeGreaterThan(0)
    expect(jobs.every((j: any) => j.houseId === 'h1' && j.requestedById === 'owner1' && j.trigger === 'HOMEOWNER_PROJECT')).toBe(true) // eslint-disable-line @typescript-eslint/no-explicit-any
  })

  it('copes with projects that have no PIN, an unknown PIN, or do not exist', async () => {
    await insertHouse(w.db, { id: 'nopin', ownerId: 'owner1', pincode: null, city: 'Ludhiana', state: 'Punjab' })
    expect((await requestDiscoveryForHouse(w.exec, registry(), 'nopin', { now: now() })).geo).toMatchObject({ resolutionQuality: 'ADMIN_AREA_ONLY' })   // falls back to the project's city
    await insertHouse(w.db, { id: 'blank', ownerId: 'owner1', pincode: null, city: '', state: '' })
    expect((await requestDiscoveryForHouse(w.exec, registry(), 'blank', { now: now() })).status).toBe('NO_LOCATION')
    expect((await requestDiscoveryForHouse(w.exec, registry(), 'ghost', { now: now() })).status).toBe('NO_LOCATION')
  })
})

describe('homeowner directory search', () => {
  const area = () => resolvePincode(w.exec, '141001')
  const base = { radiusKm: 50, includeDemo: true, page: 1, limit: 50 }

  it('returns published demo listings nearest first, labelled as demo data', async () => {
    await discoverLudhiana(w, makeClock())
    const [electrician] = await categoryIds(w.db, ['electrician'])
    const r = await searchDirectory(w.exec, { ...base, area: await area(), categoryId: electrician })
    expect(r.results.length).toBeGreaterThanOrEqual(5)
    for (const b of r.results) { expect(b.isFixture).toBe(true); expect(b.dataLabel).toBe('DEMO_DATA'); expect(b.verificationStatus).toBe('UNVERIFIED'); expect(b.categories.some((c) => c.slug === 'electrician')).toBe(true); expect(b.matchedBy).toBe('LOCATION') }
    const d = r.results.map((x) => x.distanceKm!)
    expect(d).toEqual([...d].sort((a, b) => a - b)); expect(Math.max(...d)).toBeLessThanOrEqual(50)
    expect(r.results.map((x) => x.name)).not.toContain('Doaba Electrical Works (Demo)')       // 54 km away
  })

  it('hides demo data on request, respects the radius, and filters by text safely', async () => {
    await discoverLudhiana(w, makeClock())
    expect((await searchDirectory(w.exec, { ...base, area: await area(), includeDemo: false })).total).toBe(0)
    const near = await searchDirectory(w.exec, { ...base, area: await area(), radiusKm: 2 })
    const wide = await searchDirectory(w.exec, { ...base, area: await area(), radiusKm: 50 })
    expect(near.total).toBeLessThan(wide.total); expect(near.total).toBeGreaterThan(0)
    expect((await searchDirectory(w.exec, { ...base, area: await area(), q: 'greenfield' })).results.map((x) => x.name)).toEqual(expect.arrayContaining(['Greenfield Electricals (Demo)']))
    expect((await searchDirectory(w.exec, { ...base, area: await area(), q: '%' })).total).toBe(0)
    expect((await searchDirectory(w.exec, { ...base, area: await area(), q: "x'; DROP TABLE business_listings;--" })).total).toBe(0)
    expect((await one(`SELECT count(*)::int n FROM business_listings`)).n).toBeGreaterThan(0)
  })

  it('never shows unpublished, rejected or held-back records', async () => {
    await discoverLudhiana(w, makeClock())
    await w.db.query(`UPDATE business_listings SET "listingStatus" = 'SUPPRESSED' WHERE name LIKE 'Greenfield%'`)
    const names = (await searchDirectory(w.exec, { ...base, area: await area() })).results.map((r) => r.name)
    expect(names).not.toContain('Greenfield Electricals (Demo)')
    for (const held of ['Green Field Electrical (Demo)', 'Spice Route Restaurant (Demo)', 'Sunrise Electrical Solutions (Demo)']) expect(names).not.toContain(held)
  })

  it('matches by service area as well as by physical location, independently', async () => {
    const mk = async (id: string) => w.db.query(`INSERT INTO business_listings (id, slug, name, "listingStatus", "isFixture", "updatedAt") VALUES ($1,$1,$2,'PUBLISHED', true, now())`, [id, `${id} (Demo)`])
    for (const i of ['sa-city', 'sa-nation', 'sa-radius', 'sa-pin', 'sa-other', 'sa-far-radius']) await mk(i)
    const sa = (b: string, type: string, f: Record<string, unknown>) => w.db.query(`INSERT INTO business_service_areas (id,"businessId","areaType",city,pincode,state,"centerLatitude","centerLongitude","radiusKm") VALUES (gen_random_uuid()::text,$1,$2::"BusinessServiceAreaType",$3,$4,$5,$6,$7,$8)`, [b, type, f.city ?? null, f.pincode ?? null, f.state ?? null, f.lat ?? null, f.lng ?? null, f.r ?? null])
    await sa('sa-city', 'CITY', { city: 'ludhiana' }); await sa('sa-nation', 'NATIONWIDE', {}); await sa('sa-radius', 'RADIUS', { lat: 30.95, lng: 75.9, r: 20 })
    await sa('sa-pin', 'PINCODE', { pincode: '141001' }); await sa('sa-other', 'CITY', { city: 'Pune' }); await sa('sa-far-radius', 'RADIUS', { lat: 12.97, lng: 77.59, r: 100 })
    const r = await searchDirectory(w.exec, { ...base, area: await area() })
    expect(r.results.map((x) => x.id).sort()).toEqual(['sa-city', 'sa-nation', 'sa-pin', 'sa-radius'])
    expect(r.results.every((x) => x.matchedBy === 'SERVICE_AREA' && x.location === null && x.distanceKm === null)).toBe(true)
  })

  it('uses city/PIN matching when the area has no coordinates', async () => {
    await discoverLudhiana(w, makeClock())
    const adminOnly = await resolvePincode(w.exec, '999999', { city: 'Ludhiana', state: 'Punjab' })
    const r = await searchDirectory(w.exec, { ...base, area: adminOnly })
    expect(r.total).toBeGreaterThan(10); expect(r.results.every((x) => x.distanceKm === null)).toBe(true)
  })

  it('stage only reorders: no listing disappears, and stage-relevant ones come first', async () => {
    await discoverLudhiana(w, makeClock())
    const without = await searchDirectory(w.exec, { ...base, area: await area() })
    const mep = (await one(`SELECT id FROM stages WHERE name = 'MEP'`)).id
    const withStage = await searchDirectory(w.exec, { ...base, area: await area(), stageId: mep })
    expect(withStage.total).toBe(without.total)
    expect(withStage.results.map((r) => r.id).sort()).toEqual(without.results.map((r) => r.id).sort())
    const rel = withStage.results.map((r) => r.stageRelevance)
    expect(rel).toEqual([...rel].sort((a, b) => b - a)); expect(rel[0]).toBeGreaterThan(0); expect(rel[rel.length - 1]).toBe(0)
  })

  it('paginates', async () => {
    await discoverLudhiana(w, makeClock())
    const p1 = await searchDirectory(w.exec, { ...base, area: await area(), limit: 5 }), p2 = await searchDirectory(w.exec, { ...base, area: await area(), limit: 5, page: 2 })
    expect(p1.results).toHaveLength(5); expect(p1.totalPages).toBe(Math.ceil(p1.total / 5))
    expect(p1.results.some((x) => p2.results.some((y) => y.id === x.id))).toBe(false)
  })
})

describe('coverage status shown to homeowners', () => {
  it('moves from not-started to discovering to covered, and says it is an estimate', async () => {
    const clock = makeClock(), reg = registry(), a = await resolvePincode(w.exec, '141001')
    const [categoryId] = await categoryIds(w.db, ['electrician'])
    const q = () => coverageSummary(w.exec, reg, { area: a, radiusKm: 50, categoryId, now: clock() })
    expect((await q()).status).toBe('NOT_STARTED')
    await requestDiscovery(w.exec, reg, { area: a, categoryIds: [categoryId], trigger: 'HOMEOWNER_SEARCH', now: clock() })
    const mid = await q(); expect(mid.status).toBe('DISCOVERING'); expect(mid.message).toMatch(/new results may appear/i)
    await runUntilIdle(w.exec, reg, clock)
    const done = await q(); expect(done.status).toBe('COVERED'); expect(done.message).toMatch(/incomplete/i); expect(done.sources[0]).toMatchObject({ sourceKey: 'demo_fixture', state: 'FRESH' })
  })

  it('degrades honestly when discovery is off or has failed', async () => {
    const a = await resolvePincode(w.exec, '141001'); const [categoryId] = await categoryIds(w.db, ['electrician'])
    await w.db.query(`UPDATE discovery_source_configs SET enabled = false`)
    expect((await coverageSummary(w.exec, registry(), { area: a, radiusKm: 50, categoryId, now: now() })).status).toBe('NO_SOURCES')
  })
})

describe('demo seed and PIN data', () => {
  it('the discovery seed is idempotent and never overwrites admin changes or imported PIN data', async () => {
    const db = await migratedP2Db(); const exec = pgliteExecutor(db)
    const { seedDataSources } = await import('../../src/lib/directory/sources-data'); const { seedTaxonomy } = await import('../../src/lib/directory/taxonomy-seed')
    await seedDataSources(exec); await seedTaxonomy(exec)
    const first = await seedDiscoveryFoundation(exec)
    expect(first).toMatchObject({ demoSourceCreated: 1, sourceConfigsCreated: 3, pincodeFixturesCreated: 7, warnings: [] }); expect(first.fixtureMappingsCreated).toBeGreaterThanOrEqual(19)
    await db.query(`UPDATE discovery_source_configs SET enabled = false, "requestsPerMinute" = 7 WHERE "adapterKey" = 'demo_fixture'`)
    await db.query(`UPDATE pincode_references SET city = 'Imported City', "isFixture" = false WHERE pincode = '141001'`)
    expect(await seedDiscoveryFoundation(exec)).toMatchObject({ demoSourceCreated: 0, sourceConfigsCreated: 0, pincodeFixturesCreated: 0, fixtureMappingsCreated: 0 })
    expect((await db.query(`SELECT enabled, "requestsPerMinute" FROM discovery_source_configs WHERE "adapterKey" = 'demo_fixture'`)).rows[0]).toEqual({ enabled: false, requestsPerMinute: 7 })
    expect((await db.query(`SELECT city FROM pincode_references WHERE pincode = '141001'`)).rows[0]).toEqual({ city: 'Imported City' })
    await db.close()
  })

  it('warns instead of failing when the Phase 1 taxonomy has not been seeded', async () => {
    const db = await migratedP2Db(); const exec = pgliteExecutor(db)
    const { seedDataSources } = await import('../../src/lib/directory/sources-data'); await seedDataSources(exec)
    const r = await seedDiscoveryFoundation(exec)
    expect(r.fixtureMappingsCreated).toBe(0); expect(r.warnings.join(' ')).toMatch(/seed-directory/)
    await db.close()
  })

  it('the demo source is the only one enabled by default, and every demo PIN is flagged as a fixture', async () => {
    expect((await w.db.query(`SELECT "adapterKey" FROM discovery_source_configs WHERE enabled`)).rows).toEqual([{ adapterKey: 'demo_fixture' }])
    const pins = (await w.db.query<any>(`SELECT "isFixture", accuracy::text AS accuracy, "licenceNote" FROM pincode_references`)).rows // eslint-disable-line @typescript-eslint/no-explicit-any
    expect(pins).toHaveLength(7); expect(pins.every((p: any) => p.isFixture && p.accuracy === 'APPROXIMATE' && /DEMO FIXTURE/.test(p.licenceNote))).toBe(true) // eslint-disable-line @typescript-eslint/no-explicit-any
  })
})

describe('PIN dataset importer', () => {
  it('parses CSV with quotes, escaped quotes and CRLF', () => {
    expect(parseCsv('a,b\r\n"x, y","say ""hi"""\r\n\r\n')).toEqual([['a', 'b'], ['x, y', 'say "hi"']])
  })

  it('validates rows and reports every problem with its line number', () => {
    const csv = 'pincode,city,state,latitude,longitude\n141001,Ludhiana,Punjab,30.9,75.85\n12,Bad,Punjab,,\n141001,Dup,Punjab,,\n560001,Bengaluru,Karnataka,77.59,12.97\n400001,Mumbai,Maharashtra,19.07,\n411001,,Maharashtra,,\n'
    const { rows, issues } = validatePincodeRows(parseCsv(csv))
    expect(rows.map((r) => r.pincode)).toEqual(['141001'])
    expect(issues.map((i) => i.line)).toEqual([3, 4, 5, 6, 7]); expect(issues[2].reason).toMatch(/swapped/i)
    expect(validatePincodeRows([]).issues[0].reason).toMatch(/empty/i)
    expect(validatePincodeRows(parseCsv('pincode,city\n141001,X')).issues[0].reason).toMatch(/state/)
  })

  it('imports a licensed dataset, replacing fixture rows, and then resolves to the dataset values', async () => {
    const { rows } = validatePincodeRows(parseCsv('pincode,city,state,district,latitude,longitude\n141001,Ludhiana,Punjab,Ludhiana,30.9123,75.8456\n141999,Smallville,Punjab,Somewhere,,\n'))
    const r = await importPincodes(w.exec, rows, { source: 'Test dataset', licenceNote: 'Test licence', accuracy: 'EXACT' })
    expect(r.upserted).toBe(2)
    expect(await resolvePincode(w.exec, '141001')).toMatchObject({ resolutionQuality: 'EXACT', latitude: 30.9123, longitude: 75.8456 })
    expect((await one(`SELECT "isFixture", source FROM pincode_references WHERE pincode = '141001'`))).toEqual({ isFixture: false, source: 'Test dataset' })
    expect(await resolvePincode(w.exec, '141999')).toMatchObject({ resolutionQuality: 'ADMIN_AREA_ONLY', latitude: null })   // a known PIN with no coordinates is area-only, never guessed
    expect(await importPincodes(w.exec, rows, { source: 'Test dataset', licenceNote: 'Test licence', accuracy: 'EXACT' })).toEqual({ upserted: 2 }) // re-import is safe
    expect((await one(`SELECT count(*)::int n FROM pincode_references`)).n).toBe(8)
  })

  it('writes and reads a real CSV file', async () => {
    const f = path.join(mkdtempSync(path.join(tmpdir(), 'pin-')), 'p.csv'); writeFileSync(f, 'pincode,city,state\n302001,Jaipur,Rajasthan\n')
    const { readFileSync } = await import('node:fs')
    expect(validatePincodeRows(parseCsv(readFileSync(f, 'utf8'))).rows).toHaveLength(1)
  })
})
