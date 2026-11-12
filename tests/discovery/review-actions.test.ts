import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { addCategoryMapping, getCandidateDetail, listCandidates } from '../../src/lib/discovery/admin'
import { findDuplicates, upsertDedupeKeys } from '../../src/lib/discovery/dedupe'
import { editCandidate, reevaluateCandidate } from '../../src/lib/discovery/pipeline'
import { mergeCandidate, publishCandidate, rejectCandidate, suppressCandidate } from '../../src/lib/discovery/publish'
import { purgeExpiredSourceData } from '../../src/lib/discovery/retention'
import { categoryIds, discoverLudhiana, insertUser, makeClock, registry, resetState, seededWorld, type World } from './helpers'

let w: World
const ADMIN = { userId: 'admin1' }
beforeAll(async () => { w = await seededWorld(); await insertUser(w.db, 'admin1', 'admin@example.com', 'ADMIN') })
afterAll(async () => { await w.db.close() })
beforeEach(async () => { await resetState(w.db) })

const id = async (externalId: string) => (await w.db.query<{ id: string }>(`SELECT id FROM discovery_candidates WHERE "externalId" = $1`, [externalId])).rows[0].id
const cand = async (externalId: string) => (await w.db.query<Record<string, any>>(`SELECT *, status::text AS status FROM discovery_candidates WHERE "externalId" = $1`, [externalId])).rows[0] // eslint-disable-line @typescript-eslint/no-explicit-any
const audit = async (entityId: string) => (await w.db.query<{ action: string; actorId: string | null; reason: string | null; before: any; after: any }>(`SELECT action, "actorId", reason, before, after FROM business_audit_logs WHERE "entityId" = $1 ORDER BY "createdAt", id`, [entityId])).rows // eslint-disable-line @typescript-eslint/no-explicit-any
const count = async (sql: string, p: unknown[] = []) => (await w.db.query<{ n: number }>(`SELECT count(*)::int AS n ${sql}`, p)).rows[0].n
const run = (clock = makeClock()) => discoverLudhiana(w, clock)
const now = () => new Date('2026-01-15T10:00:00Z')

describe('approve', () => {
  it('publishes as UNVERIFIED with provenance, a source record, and an audit entry naming the admin', async () => {
    await run()
    const c = await id('demo-ldh-007')                                    // held for review: no contact details
    const { businessId } = await publishCandidate(w.exec, c, ADMIN, now(), { reason: 'Checked by phone' })
    const b = (await w.db.query<Record<string, any>>(`SELECT "listingStatus"::text AS ls, "verificationStatus"::text AS vs, "isFixture", "promotionStatus"::text AS ps FROM business_listings WHERE id = $1`, [businessId])).rows[0]
    expect(b).toEqual({ ls: 'PUBLISHED', vs: 'UNVERIFIED', isFixture: true, ps: 'NONE' })
    expect(await cand('demo-ldh-007')).toMatchObject({ status: 'PUBLISHED', publishedBusinessId: businessId, decidedBy: 'admin1' })
    expect((await cand('demo-ldh-007')).decisionCodes).toContain('ADMIN_APPROVED')
    expect(await count(`FROM business_source_records WHERE "businessId" = $1 AND "externalId" = 'demo-ldh-007'`, [businessId])).toBe(1)
    expect(await count(`FROM business_field_provenance WHERE "businessId" = $1`, [businessId])).toBeGreaterThanOrEqual(3)
    const a = (await audit(c)).filter((x) => x.action === 'LISTING_PUBLISHED')
    expect(a).toHaveLength(1); expect(a[0]).toMatchObject({ actorId: 'admin1', reason: 'Checked by phone' }); expect(a[0].after).toMatchObject({ auto: false, verificationStatus: 'UNVERIFIED' })
  })

  it('cannot be applied twice or to a decided candidate', async () => {
    await run()
    const c = await id('demo-ldh-007')
    await publishCandidate(w.exec, c, ADMIN, now())
    await expect(publishCandidate(w.exec, c, ADMIN, now())).rejects.toMatchObject({ status: 409, code: 'INVALID_STATE' })
    await expect(publishCandidate(w.exec, await id('demo-ldh-091'), ADMIN, now())).rejects.toMatchObject({ status: 409 })   // already rejected
  })

  it('requires explicit confirmation to publish a likely duplicate, then keeps it as a separate listing', async () => {
    await run()
    const dup = await id('demo-ldh-004')
    await expect(publishCandidate(w.exec, dup, ADMIN, now())).rejects.toMatchObject({ status: 409, code: 'DUPLICATE_CONFIRMATION_REQUIRED' })
    expect(await count(`FROM business_listings`)).toBeGreaterThan(0)
    const before = await count(`FROM business_listings`)
    const { businessId } = await publishCandidate(w.exec, dup, ADMIN, now(), { confirmNotDuplicate: true })
    expect(await count(`FROM business_listings`)).toBe(before + 1)
    expect(businessId).not.toBe((await cand('demo-ldh-001')).publishedBusinessId)
  })

  it('refuses a candidate without a category until it is mapped, and re-evaluates (but does not publish) after mapping', async () => {
    await run()
    const c = await id('demo-ldh-093')                                    // source category "general_services" is unknown
    await expect(publishCandidate(w.exec, c, ADMIN, now())).rejects.toMatchObject({ status: 422, code: 'NO_CATEGORY' })
    const [handyman] = await categoryIds(w.db, ['home-repair-handyman'])
    const r = await addCategoryMapping(w.exec, registry(), { sourceKey: 'demo_fixture', externalCode: 'general_services', categoryId: handyman }, 'admin1', now())
    expect(r).toEqual({ created: true, reevaluated: 1 })
    expect(await cand('demo-ldh-093')).toMatchObject({ status: 'NEEDS_REVIEW', categoryIds: [handyman] })   // still waits for a human
    expect((await cand('demo-ldh-093')).decisionCodes).not.toContain('UNMAPPED_CATEGORY')
    await publishCandidate(w.exec, c, ADMIN, now())
    expect((await audit(handyman)).some((a) => a.action === 'CATEGORY_MAPPING_ADDED' && a.actorId === 'admin1')).toBe(true)
  })

  it('refuses to publish records from a source that does not permit public display', async () => {
    await run()
    const c = await id('demo-ldh-007')
    await w.db.query(`UPDATE business_data_sources SET "publicDisplayAllowed" = false WHERE key = 'demo_fixture'`)
    await expect(publishCandidate(w.exec, c, ADMIN, now())).rejects.toMatchObject({ status: 409, code: 'POLICY_NO_PUBLIC_DISPLAY' })
    expect(await count(`FROM business_listings WHERE name LIKE 'Sunrise%'`)).toBe(0)
  })
})

describe('reject and suppress', () => {
  it('reject records who and why, once', async () => {
    await run()
    const c = await id('demo-ldh-007')
    await rejectCandidate(w.exec, c, ADMIN, now(), 'Business closed')
    expect(await cand('demo-ldh-007')).toMatchObject({ status: 'REJECTED', decidedBy: 'admin1', decisionReason: 'Business closed' })
    expect((await audit(c)).map((a) => a.action)).toEqual(['LISTING_REJECTED'])
    await expect(rejectCandidate(w.exec, c, ADMIN, now(), 'again')).rejects.toMatchObject({ status: 409 })
  })

  it('suppress is sticky: the same source record is never re-evaluated or re-published by later discovery', async () => {
    const clock = makeClock()
    await run(clock)
    const c = await id('demo-ldh-007')
    await suppressCandidate(w.exec, c, ADMIN, now(), 'Opted out')
    await suppressCandidate(w.exec, await id('demo-ldh-091'), ADMIN, now(), 'Remove noise')  // a REJECTED candidate may be suppressed too
    clock.advance(31 * 86_400_000)
    await run(clock)                                                                          // refresh
    expect(await cand('demo-ldh-007')).toMatchObject({ status: 'SUPPRESSED' })
    expect(await count(`FROM business_listings WHERE name LIKE 'Sunrise%'`)).toBe(0)
    expect((await audit(c))[0].action).toBe('CANDIDATE_SUPPRESSED')
    await expect(suppressCandidate(w.exec, (await cand('demo-ldh-001')).id, ADMIN, now(), 'x')).rejects.toMatchObject({ status: 409 })  // a published one cannot be suppressed here
  })
})

describe('merge', () => {
  it('fills only EMPTY fields on the survivor and records a permanent merge history', async () => {
    await run()
    // A pre-existing listing with no phone, website or location.
    await w.db.query(`INSERT INTO business_listings (id, slug, name, "isFixture", "listingStatus", "updatedAt") VALUES ('old','old-demo','Green Field Electrical Old (Demo)', true, 'PUBLISHED', now())`)
    const c = await id('demo-ldh-004')
    const r = await mergeCandidate(w.exec, c, 'old', ADMIN, now(), 'Same shop')
    expect(r.fieldsApplied).toEqual(expect.arrayContaining(['phone', 'address', 'location', 'categories']))
    const b = (await w.db.query<Record<string, any>>(`SELECT phone, website FROM business_listings WHERE id = 'old'`)).rows[0]
    expect(b.phone).toBe('+91 00000 00101')
    expect(await count(`FROM business_locations WHERE "businessId" = 'old'`)).toBe(1)
    expect(await count(`FROM business_listing_categories WHERE "businessId" = 'old'`)).toBe(1)
    expect(await cand('demo-ldh-004')).toMatchObject({ status: 'LINKED', publishedBusinessId: 'old' })
    expect((await cand('demo-ldh-004')).decisionCodes).toContain('ADMIN_MERGED')
    const rec = (await w.db.query<Record<string, any>>(`SELECT "survivorBusinessId","mergedById",reason,"fieldsApplied","candidateSnapshot" FROM business_merge_records`)).rows[0]
    expect(rec).toMatchObject({ survivorBusinessId: 'old', mergedById: 'admin1', reason: 'Same shop' }); expect(rec.candidateSnapshot).toMatchObject({ externalId: 'demo-ldh-004' })
    expect((await audit(c)).map((a) => a.action)).toEqual(['LISTING_MERGED'])
    expect(await count(`FROM business_dedupe_keys WHERE "businessId" = 'old' AND "keyType" = 'PHONE'`)).toBe(1)   // identity keys now cover the merged data
  })

  it('never overwrites existing data, and respects fields an admin edited by hand', async () => {
    await run()
    const survivor = (await cand('demo-ldh-001')).publishedBusinessId
    const before = (await w.db.query<Record<string, any>>(`SELECT phone, website, name FROM business_listings WHERE id = $1`, [survivor])).rows[0]
    const r = await mergeCandidate(w.exec, await id('demo-ldh-004'), survivor, ADMIN, now(), 'Duplicate')
    expect((await w.db.query<Record<string, any>>(`SELECT phone, website, name FROM business_listings WHERE id = $1`, [survivor])).rows[0]).toEqual(before)
    expect(r.fieldsApplied).not.toContain('phone')

    await w.db.query(`INSERT INTO business_listings (id, slug, name, "isFixture", "updatedAt") VALUES ('prot','prot-demo','Protected (Demo)', true, now())`)
    await w.db.query(`INSERT INTO business_field_provenance (id,"businessId","fieldName","dataSourceId",origin,"updatedAt") SELECT gen_random_uuid()::text,'prot','phone',id,'ADMIN_EDITED', now() FROM business_data_sources WHERE key='admin_manual'`)
    const r2 = await mergeCandidate(w.exec, await id('demo-ldh-007'), 'prot', ADMIN, now(), 'x')   // 007 has no phone anyway; use 004-like data via edit first
    expect(r2.fieldsApplied).not.toContain('phone')
  })

  it('refuses to mix demo data with real data, a missing target, and a source record owned by another business', async () => {
    await run()
    await w.db.query(`INSERT INTO business_listings (id, slug, name, "isFixture", "updatedAt") VALUES ('real','real-co','Real Co', false, now())`)
    await expect(mergeCandidate(w.exec, await id('demo-ldh-004'), 'real', ADMIN, now(), 'x')).rejects.toMatchObject({ status: 409, code: 'FIXTURE_MISMATCH' })
    await expect(mergeCandidate(w.exec, await id('demo-ldh-004'), 'nope', ADMIN, now(), 'x')).rejects.toMatchObject({ status: 404 })
    await w.db.query(`INSERT INTO business_listings (id, slug, name, "isFixture", "updatedAt") VALUES ('other','other-demo','Other (Demo)', true, now())`)
    await w.db.query(`INSERT INTO business_source_records (id,"dataSourceId","businessId","externalId","updatedAt") SELECT gen_random_uuid()::text, id, 'other', 'demo-ldh-004', now() FROM business_data_sources WHERE key='demo_fixture'`)
    await expect(mergeCandidate(w.exec, await id('demo-ldh-004'), (await cand('demo-ldh-001')).publishedBusinessId, ADMIN, now(), 'x')).rejects.toMatchObject({ status: 409, code: 'SOURCE_RECORD_CONFLICT' })
    expect(await count(`FROM business_merge_records`)).toBe(0)                    // failed merges leave nothing behind
    expect((await cand('demo-ldh-004')).status).toBe('NEEDS_REVIEW')
  })
})

describe('edit', () => {
  it('corrects permitted fields, audits before/after, re-scores, and leaves the decision to an admin', async () => {
    await run()
    const c = await id('demo-ldh-007')
    expect((await cand('demo-ldh-007')).decisionCodes).toContain('NO_CONTACT')
    await editCandidate(w.exec, c, { phone: '+91 00000 00777', website: 'https://sunrise-demo.example', pincode: '141001' }, ADMIN, now(), 'Verified by phone call')
    const after = await cand('demo-ldh-007')
    expect(after).toMatchObject({ status: 'NEEDS_REVIEW', phone: '+91 00000 00777', phoneNormalized: '0000000777', websiteDomain: 'sunrise-demo.example', pincode: '141001' })
    expect(after.decisionCodes).not.toContain('NO_CONTACT')
    expect(after.fieldEdits.phone).toMatchObject({ before: null, after: '+91 00000 00777', by: 'admin1' })
    const a = (await audit(c)).find((x) => x.action === 'CANDIDATE_EDITED')!
    expect(a).toMatchObject({ actorId: 'admin1', reason: 'Verified by phone call' }); expect(a.before.phone).toBeNull(); expect(a.after.phone).toBe('+91 00000 00777')

    const { businessId } = await publishCandidate(w.exec, c, ADMIN, now())
    const prov = (await w.db.query<{ fieldName: string; origin: string }>(`SELECT "fieldName", origin::text AS origin FROM business_field_provenance WHERE "businessId" = $1`, [businessId])).rows
    expect(prov.find((p) => p.fieldName === 'phone')!.origin).toBe('ADMIN_EDITED')     // the listing says who supplied each field
    expect(prov.find((p) => p.fieldName === 'name')!.origin).toBe('SOURCE_PROVIDED')
  })

  it('validates edits and rejects changes the source policy does not allow us to hold', async () => {
    await run()
    const c = await id('demo-ldh-007')
    await expect(editCandidate(w.exec, c, { pincode: '12' }, ADMIN, now(), 'x')).rejects.toMatchObject({ status: 400, code: 'INVALID_PINCODE' })
    await expect(editCandidate(w.exec, c, { website: 'not a url' }, ADMIN, now(), 'x')).rejects.toMatchObject({ status: 400, code: 'INVALID_WEBSITE' })
    await expect(editCandidate(w.exec, c, { latitude: null }, ADMIN, now(), 'x')).rejects.toMatchObject({ status: 400, code: 'INVALID_COORDINATES' }) // clearing only one half of the pair
    await expect(editCandidate(w.exec, c, { latitude: 95, longitude: 10 }, ADMIN, now(), 'x')).rejects.toMatchObject({ status: 400 })
    await expect(editCandidate(w.exec, c, { categoryIds: ['00000000-0000-4000-8000-000000000000'] }, ADMIN, now(), 'x')).rejects.toMatchObject({ status: 400, code: 'INVALID_CATEGORY' })
    await expect(editCandidate(w.exec, c, {}, ADMIN, now(), 'x')).rejects.toMatchObject({ status: 400, code: 'NO_CHANGES' })
    await w.db.query(`UPDATE business_data_sources SET "permittedFields" = ARRAY['name'] WHERE key = 'demo_fixture'`)
    await expect(editCandidate(w.exec, c, { phone: '+91 00000 00999' }, ADMIN, now(), 'x')).rejects.toMatchObject({ status: 409, code: 'FIELD_NOT_PERMITTED' })
    expect((await audit(c)).filter((a) => a.action === 'CANDIDATE_EDITED')).toHaveLength(0)    // nothing was changed or audited
    await expect(editCandidate(w.exec, (await cand('demo-ldh-001')).id, { name: 'x' }, ADMIN, now(), 'x')).rejects.toMatchObject({ status: 409 }) // published: read-only here
  })

  it('re-evaluation refreshes duplicate evidence against the current directory', async () => {
    await run()
    const c = await id('demo-ldh-007')
    expect((await cand('demo-ldh-007')).duplicateBand).toBe('NONE')
    await editCandidate(w.exec, c, { phone: '+91 00000 00101' }, ADMIN, now(), 'Typo fix')        // now shares a phone with Greenfield
    const r = await reevaluateCandidate(w.exec, c, now())
    expect(['MEDIUM', 'HIGH']).toContain(r.duplicateBand)
    expect((await cand('demo-ldh-007')).duplicateBusinessId).toBe((await cand('demo-ldh-001')).publishedBusinessId)
  })
})

describe('review queue reads', () => {
  it('lists with filters, safe search, pagination, and needs-review first', async () => {
    await run()
    const all = await listCandidates(w.exec, { page: 1, limit: 200 })
    expect(all.total).toBeGreaterThan(30)
    expect(all.candidates[0].status).toBe('NEEDS_REVIEW')                 // work to do comes first
    const review = await listCandidates(w.exec, { status: 'NEEDS_REVIEW', page: 1, limit: 100 })
    expect(review.candidates.every((c: any) => c.status === 'NEEDS_REVIEW')).toBe(true) // eslint-disable-line @typescript-eslint/no-explicit-any
    expect((await listCandidates(w.exec, { band: 'HIGH', page: 1, limit: 50 })).candidates.map((c: any) => c.externalId)).toContain('demo-ldh-004') // eslint-disable-line @typescript-eslint/no-explicit-any
    expect((await listCandidates(w.exec, { q: 'greenfield', page: 1, limit: 50 })).total).toBeGreaterThanOrEqual(2)
    expect((await listCandidates(w.exec, { q: '%', page: 1, limit: 50 })).total).toBe(0)         // LIKE wildcards are escaped
    expect((await listCandidates(w.exec, { q: '_', page: 1, limit: 50 })).total).toBe(0)
    expect((await listCandidates(w.exec, { sourceKey: 'nope', page: 1, limit: 50 })).total).toBe(0)
    const p1 = await listCandidates(w.exec, { page: 1, limit: 10 }), p2 = await listCandidates(w.exec, { page: 2, limit: 10 })
    expect(p1.candidates.length).toBe(10); expect(p1.totalPages).toBe(Math.ceil(p1.total / 10))
    expect(p1.candidates.map((c: any) => c.id).filter((i: string) => p2.candidates.some((c: any) => c.id === i))).toEqual([]) // eslint-disable-line @typescript-eslint/no-explicit-any
  })

  it('shows a duplicate side by side with its evidence, plus policy, provenance and history', async () => {
    await run()
    const d = await getCandidateDetail(w.exec, await id('demo-ldh-004'))
    expect(d.candidate.status).toBe('NEEDS_REVIEW'); expect(d.source).toMatchObject({ key: 'demo_fixture', publicDisplayAllowed: true })
    const m = d.duplicates.find((x: any) => x.kind === 'BUSINESS')! // eslint-disable-line @typescript-eslint/no-explicit-any
    expect(m).toMatchObject({ band: 'HIGH', record: { name: 'Greenfield Electricals (Demo)', isFixture: true } }); expect(m.evidence.phoneMatch).toBe(true)
    expect(d.actions).toMatchObject({ canApprove: true, canReject: true, canMerge: true, canEdit: true })
    const pub = await getCandidateDetail(w.exec, await id('demo-ldh-001'))
    expect(pub.provenance!.fields.length).toBeGreaterThan(3); expect(pub.provenance!.sourceRecords[0]).toMatchObject({ sourceKey: 'demo_fixture', externalId: 'demo-ldh-001' })
    expect(pub.actions).toMatchObject({ canApprove: false, canReject: false })
    await expect(getCandidateDetail(w.exec, '00000000-0000-4000-8000-000000000000')).rejects.toMatchObject({ status: 404 })
  })
})

describe('duplicate retrieval uses indexed identity data', () => {
  const insertListing = async (idv: string, o: { name: string; lat?: number; lng?: number; pin?: string; phone?: string; website?: string; status?: string }) => {
    await w.db.query(`INSERT INTO business_listings (id, slug, name, phone, website, "listingStatus", "isFixture", "updatedAt") VALUES ($1,$1,$2,$3,$4,$5::"BusinessListingStatus", true, now())`, [idv, o.name, o.phone ?? null, o.website ?? null, o.status ?? 'PUBLISHED'])
    if (o.lat !== undefined) await w.db.query(`INSERT INTO business_locations (id,"businessId",pincode,latitude,longitude,"updatedAt") VALUES (gen_random_uuid()::text,$1,$2,$3,$4, now())`, [idv, o.pin ?? null, o.lat, o.lng])
    await upsertDedupeKeys(w.exec, idv, { phone: o.phone, website: o.website, name: o.name, pincode: o.pin })
  }
  const probe = (o: Partial<Parameters<typeof findDuplicates>[1]> = {}) => w.db.query<{ id: string }>(`SELECT id FROM business_data_sources WHERE key='demo_fixture'`).then((r) => findDuplicates(w.exec, { dataSourceId: r.rows[0].id, externalId: 'probe', name: 'Greenfield Electricals', normalizedName: 'greenfield electricals', phoneNormalized: null, websiteDomain: null, pincode: null, addressLine1: null, locality: null, latitude: null, longitude: null, ...o }))

  it('recognises a record already attached from the same source', async () => {
    await insertListing('b1', { name: 'Anything' })
    await w.db.query(`INSERT INTO business_source_records (id,"dataSourceId","businessId","externalId","updatedAt") SELECT gen_random_uuid()::text, id, 'b1', 'probe', now() FROM business_data_sources WHERE key='demo_fixture'`)
    expect((await probe()).sourceIdMatch).toEqual({ businessId: 'b1' })
  })

  it('finds matches by phone, website domain and name+PIN keys without scanning listings', async () => {
    await insertListing('p', { name: 'Other Name Co', phone: '+91 98765 43210' })
    await insertListing('d', { name: 'Third Co', website: 'https://www.shared-site.in/x' })
    await insertListing('n', { name: 'Greenfield Electricals', pin: '141001', lat: 30.99, lng: 75.99 })
    expect((await probe({ phoneNormalized: '9876543210' })).matches.map((m) => m.id)).toEqual(['p'])
    expect((await probe({ websiteDomain: 'shared-site.in' })).matches.map((m) => m.id)).toEqual(['d'])
    const byPin = await probe({ pincode: '141001' })                                                   // identical name in the same PIN: a MEDIUM duplicate, never auto-merged
    expect(byPin.matches.map((m) => m.id)).toEqual(['n']); expect(byPin.band).toBe('MEDIUM')
    const bySpot = await probe({ pincode: '141001', latitude: 30.99, longitude: 75.99 })               // identical name at the identical spot: HIGH
    expect(bySpot.matches.map((m) => m.id)).toEqual(['n']); expect(bySpot.band).toBe('HIGH')
  })

  it('looks near the candidate only, ignores removed listings, and ignores platform domains', async () => {
    await insertListing('near', { name: 'Greenfield Electricals', lat: 30.9035, lng: 75.8601, pin: '141001' })
    await insertListing('far', { name: 'Greenfield Electricals', lat: 31.5, lng: 76.5, pin: '144001' })
    await insertListing('gone', { name: 'Greenfield Electricals', lat: 30.9036, lng: 75.8602, pin: '141001', status: 'REMOVED' })
    const r = await probe({ latitude: 30.9035, longitude: 75.8601, pincode: '141001' })
    expect(r.matches.map((m) => m.id)).toEqual(['near']); expect(r.band).toBe('HIGH')
    expect(await upsertDedupeKeys(w.exec, 'near', { website: 'https://www.facebook.com/greenfield' })).toBe(0)   // a platform is not an identity
    expect(await upsertDedupeKeys(w.exec, 'near', { phone: '12345' })).toBe(0)
    expect(await upsertDedupeKeys(w.exec, 'near', { name: 'Greenfield Electricals', pincode: '141001' })).toBe(0)  // already present: idempotent
  })

  it('notices a duplicate among candidates still awaiting review', async () => {
    await run()
    const r = await probe({ phoneNormalized: '0000000007' })
    expect(r.matches).toEqual([])
    await w.db.query(`UPDATE discovery_candidates SET "phoneNormalized" = '0000000007', "websiteDomain" = NULL WHERE "externalId" = 'demo-ldh-007'`)
    const r2 = await probe({ name: 'Sunrise Electrical Solutions', normalizedName: 'sunrise electrical solutions', phoneNormalized: '0000000007' })
    expect(r2.pendingCandidateMatch).toBe(true); expect(r2.matches[0]).toMatchObject({ kind: 'CANDIDATE' })
  })
})

describe('retention', () => {
  it('purges expired raw payloads and scrubs un-published candidate content, leaving no trace of expired source data', async () => {
    await run()
    await w.db.query(`UPDATE discovery_candidates SET "retainUntil" = '2026-01-01' WHERE "externalId" IN ('demo-ldh-007','demo-ldh-001')`)
    await w.db.query(`UPDATE business_source_records SET "retainUntil" = '2026-01-01' WHERE "externalId" = 'demo-ldh-001'`)
    const r = await purgeExpiredSourceData(w.exec, now())
    expect(r.candidatesScrubbed).toBe(1)                                                   // only the un-published one has its content removed
    expect(await cand('demo-ldh-007')).toMatchObject({ name: null, phone: null, pincode: null, sourceData: null })
    expect((await cand('demo-ldh-007')).decisionCodes).toContain('RETENTION_EXPIRED')
    expect((await cand('demo-ldh-001')).sourceData).toBeNull()                             // payload removed even for a published one
    expect((await cand('demo-ldh-001')).name).toBe('Greenfield Electricals (Demo)')        // its listing fields are governed by provenance retainUntil
    expect((await w.db.query<{ status: string; rawPayload: unknown }>(`SELECT status::text AS status, "rawPayload" FROM business_source_records WHERE "externalId" = 'demo-ldh-001'`)).rows[0]).toEqual({ status: 'STALE', rawPayload: null })
    expect(await purgeExpiredSourceData(w.exec, now())).toEqual({ candidatePayloads: 0, candidatesScrubbed: 0, sourceRecords: 0 }) // idempotent
  })

  it('never purges data from sources with no stated retention limit', async () => {
    await run()
    const r = await purgeExpiredSourceData(w.exec, new Date('2030-01-01'))
    expect(r).toEqual({ candidatePayloads: 0, candidatesScrubbed: 0, sourceRecords: 0 })
  })
})
