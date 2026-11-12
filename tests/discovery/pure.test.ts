import { describe, expect, it } from 'vitest'
import { FIXTURE_CATEGORY_MAPPINGS, FIXTURE_IRRELEVANT_CODES, FIXTURE_RECORDS } from '../../src/lib/discovery/adapters/fixture-data'
import { boundingBox, circleContains, geoKeyFor, haversineKm, normalizePincode } from '../../src/lib/discovery/geo'
import { addressSimilarity, addressTokens, nameSimilarity, normalizeName, normalizePhone, normalizeRecord, normalizeWebsite, validateRawRecord } from '../../src/lib/discovery/normalize'
import { applyFieldPolicy, canDisplayPublicly, canRunSource, retainUntil, type SourceConfig, type SourcePolicy } from '../../src/lib/discovery/policy'
import { AUTO_PUBLISH_MIN_SCORE, decide, evaluateGeoRelevance, scoreCandidate, type DecisionInput } from '../../src/lib/discovery/quality'
import { scoreDuplicate, type DedupeSubject } from '../../src/lib/discovery/dedupe'
import { computeBackoffMs } from '../../src/lib/discovery/queue'
import { TAXONOMY } from '../../src/lib/directory/taxonomy-data'
import type { GeoArea } from '../../src/lib/discovery/types'

describe('geography', () => {
  it('normalises Indian PIN codes', () => {
    expect(normalizePincode('141001')).toBe('141001')
    expect(normalizePincode(' 141 001 ')).toBe('141001')
    expect(normalizePincode('141-001')).toBe('141001')
    for (const bad of ['014001', '14100', '1410011', 'abcdef', '', null, undefined]) expect(normalizePincode(bad as string), String(bad)).toBeNull()
  })

  it('computes great-circle distance', () => {
    const ldh = { latitude: 30.901, longitude: 75.8573 }, jal = { latitude: 31.326, longitude: 75.5762 }
    expect(haversineKm(ldh, ldh)).toBe(0)
    expect(haversineKm(ldh, jal)).toBeGreaterThan(52); expect(haversineKm(ldh, jal)).toBeLessThan(57)
    expect(haversineKm(ldh, jal)).toBeCloseTo(haversineKm(jal, ldh), 9)
    expect(haversineKm({ latitude: 0, longitude: 0 }, { latitude: 0, longitude: 1 })).toBeCloseTo(111.2, 0)
  })

  it('bounding box always contains the circle (so the indexed prefilter never drops a true match)', () => {
    const center = { latitude: 30.901, longitude: 75.8573 }
    const bb = boundingBox(center, 50)
    let seed = 7
    const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647
    for (let i = 0; i < 2000; i++) {
      const p = { latitude: center.latitude + (rnd() - 0.5) * 2, longitude: center.longitude + (rnd() - 0.5) * 2 }
      if (haversineKm(center, p) <= 50) {
        expect(p.latitude >= bb.minLat && p.latitude <= bb.maxLat && p.longitude >= bb.minLng && p.longitude <= bb.maxLng).toBe(true)
      }
    }
  })

  it('knows when one circle contains another', () => {
    const a = { latitude: 30.9, longitude: 75.85, radiusKm: 100 }
    expect(circleContains(a, { latitude: 30.9, longitude: 75.85, radiusKm: 50 })).toBe(true)
    expect(circleContains(a, { latitude: 31.3, longitude: 75.85, radiusKm: 50 })).toBe(true)
    expect(circleContains(a, { latitude: 31.7, longitude: 75.85, radiusKm: 50 })).toBe(false)
    expect(circleContains({ ...a, radiusKm: 40 }, { latitude: 30.9, longitude: 75.85, radiusKm: 50 })).toBe(false)
  })

  it('builds stable geo keys', () => {
    expect(geoKeyFor({ pincode: '141001', city: 'Ludhiana', state: 'Punjab', hasCoordinates: true })).toBe('pin:141001')
    expect(geoKeyFor({ pincode: '141001', city: 'Ludhiana', state: 'Punjab', hasCoordinates: false })).toBe('area:punjab|ludhiana')
    expect(geoKeyFor({ pincode: '999999', city: null, state: null, hasCoordinates: false })).toBe('pin-unresolved:999999')
    expect(geoKeyFor({ pincode: null, city: null, state: null, hasCoordinates: false })).toBe('unknown')
  })
})

describe('name, phone, website normalisation', () => {
  it('normalises names and strips demo markers', () => {
    expect(normalizeName('  Greenfield   Électricals (Demo) ')).toBe('greenfield electricals')
    expect(normalizeName('A & B Traders')).toBe('a and b traders')
  })

  it('similar names alone are not strong; trade words carry little weight', () => {
    expect(nameSimilarity('Sharma Electricals', 'Sharma Electricals')).toBe(1)
    expect(nameSimilarity('Sharma Electricals', 'Verma Electricals')).toBeLessThan(0.3)
    expect(nameSimilarity('Sharma Plumbing Works', 'Verma Plumbing Works')).toBeLessThan(0.3)
    expect(nameSimilarity('Greenfield Electricals', 'Greenfield Electricls')).toBeGreaterThan(0.85) // single typo tolerated
    expect(nameSimilarity('Greenfield Electricals (Demo)', 'Greenfield Electricals')).toBe(1)
    expect(nameSimilarity('Apex Sparks', 'Metro Power')).toBe(0)
    expect(nameSimilarity(null, 'x')).toBe(0)
  })

  it('normalises phones to the last 10 digits', () => {
    expect(normalizePhone('+91 98765 43210')).toBe('9876543210')
    expect(normalizePhone('098765-43210')).toBe('9876543210')
    expect(normalizePhone('12345')).toBeNull()
    expect(normalizePhone(null)).toBeNull()
  })

  it('extracts website domains but never treats platforms as identity', () => {
    expect(normalizeWebsite('www.Example-Co.in/about')?.domain).toBe('example-co.in')
    expect(normalizeWebsite('https://shop.example-co.in')?.domain).toBe('shop.example-co.in')
    expect(normalizeWebsite('https://www.facebook.com/somebusiness')?.domain).toBeNull()
    expect(normalizeWebsite('https://mybiz.wixsite.com/home')?.domain).toBeNull()
    expect(normalizeWebsite('https://m.justdial.com/x')?.domain).toBeNull()
    expect(normalizeWebsite('javascript:alert(1)')).toBeNull()
    expect(normalizeWebsite('not a url')).toBeNull()
    expect(normalizeWebsite('')).toBeNull()
  })

  it('validates raw records without throwing', () => {
    expect(validateRawRecord(null)).toMatchObject({ ok: false })
    expect(validateRawRecord({ name: 'x' })).toMatchObject({ ok: false, reason: 'missing externalId' })
    expect(validateRawRecord({ externalId: 'x'.repeat(300) })).toMatchObject({ ok: false })
    expect(validateRawRecord({ externalId: 'a', categories: 'oops' })).toMatchObject({ ok: false, externalId: 'a' })
    expect(validateRawRecord({ externalId: ' a ' })).toMatchObject({ ok: true })
  })

  it('normalises a record defensively (bad coordinates, junk URL, bad PIN)', () => {
    const n = normalizeRecord({ externalId: 'a', name: '  X  Co ', latitude: 95, longitude: 10, website: 'javascript:1', address: { pincode: '12' }, categories: ['a', 'a', ' b '] })
    expect(n).toMatchObject({ name: 'X Co', latitude: null, longitude: null, website: null, pincode: null, sourceCategories: ['a', 'b'] })
    expect(normalizeRecord({ externalId: 'a', latitude: 30, longitude: null }).latitude).toBeNull() // coordinates are all-or-nothing
  })

  it('compares addresses by tokens', () => {
    expect(addressSimilarity(addressTokens('Demo Address 1, Model Town'), addressTokens('Demo Address 1 Model Town'))).toBe(1)
    expect(addressSimilarity(addressTokens('12 Mall Road'), addressTokens('Station Road'))).toBeLessThan(0.5)
    expect(addressSimilarity([], ['a'])).toBe(0)
  })
})

const policy = (o: Partial<SourcePolicy> = {}): SourcePolicy => ({
  dataSourceId: 'ds', key: 'k', name: 'K', kind: 'EXTERNAL_API', isActive: true, policyReviewStatus: 'APPROVED', permittedFields: ['*'],
  publicDisplayAllowed: true, imagesAllowed: false, maxRetentionDays: null, licenceBasis: null, attributionText: null, isFixture: false, ...o,
})
const config = (o: Partial<SourceConfig> = {}): SourceConfig => ({
  dataSourceId: 'ds', adapterKey: 'a', enabled: true, maxConcurrency: 1, requestsPerMinute: 30, dailyRequestQuota: null, maxPagesPerJob: 5, pageSize: 10,
  refreshIntervalDays: 30, maxAttempts: 4, consecutiveFailures: 0, pausedUntil: null, pausedReason: null, ...o,
})
const NOW = new Date('2026-01-15T10:00:00Z')

describe('source policy enforcement', () => {
  it('only runs approved, active, enabled, un-paused sources', () => {
    expect(canRunSource(policy(), config(), NOW)).toEqual({ ok: true })
    expect(canRunSource(policy({ isActive: false }), config(), NOW)).toMatchObject({ ok: false, code: 'SOURCE_INACTIVE' })
    expect(canRunSource(policy({ policyReviewStatus: 'NEEDS_HUMAN_REVIEW' }), config(), NOW)).toMatchObject({ ok: false, code: 'POLICY_REVIEW_REQUIRED' })
    expect(canRunSource(policy({ policyReviewStatus: 'BLOCKED' }), config(), NOW)).toMatchObject({ ok: false, code: 'POLICY_BLOCKED' })
    expect(canRunSource(policy(), null, NOW)).toMatchObject({ ok: false, code: 'SOURCE_NOT_CONFIGURED' })
    expect(canRunSource(policy(), config({ enabled: false }), NOW)).toMatchObject({ ok: false, code: 'SOURCE_DISABLED' })
    expect(canRunSource(policy(), config({ pausedUntil: new Date(NOW.getTime() + 1000), pausedReason: 'x' }), NOW)).toMatchObject({ ok: false, code: 'SOURCE_PAUSED' })
    expect(canRunSource(policy(), config({ pausedUntil: new Date(NOW.getTime() - 1000) }), NOW)).toEqual({ ok: true })
  })

  it('requires approval AND display permission to publish publicly', () => {
    expect(canDisplayPublicly(policy())).toBe(true)
    expect(canDisplayPublicly(policy({ publicDisplayAllowed: false }))).toBe(false)
    expect(canDisplayPublicly(policy({ policyReviewStatus: 'NEEDS_HUMAN_REVIEW' }))).toBe(false)
    expect(canDisplayPublicly(policy({ isActive: false }))).toBe(false)
  })

  it('strips every field the policy does not permit us to persist, keeping only the identifier', () => {
    const n = normalizeRecord({ externalId: 'ChIJ123', name: 'X Co', phone: '+91 98765 43210', website: 'https://x.example', description: 'd', address: { city: 'Ludhiana', pincode: '141001' }, latitude: 30.9, longitude: 75.8, categories: ['c'], payload: { secret: 1 } })
    const { candidate, stripped } = applyFieldPolicy(n, policy({ permittedFields: ['place_id'] }))
    expect(candidate.externalId).toBe('ChIJ123')
    expect(candidate).toMatchObject({ name: null, phone: null, phoneNormalized: null, website: null, description: null, city: null, pincode: null, latitude: null, longitude: null, sourceCategories: [], payload: null })
    expect(stripped.sort()).toEqual(['address', 'categories', 'description', 'location', 'name', 'phone', 'website'])
    const keep = applyFieldPolicy(n, policy({ permittedFields: ['name', 'location'] })).candidate
    expect(keep).toMatchObject({ name: 'X Co', latitude: 30.9, phone: null, city: null, payload: null })
    // fields that were never present are not reported as stripped
    expect(applyFieldPolicy(normalizeRecord({ externalId: 'z', name: 'Only Name' }), policy({ permittedFields: ['name'] })).stripped).toEqual([])
    expect(applyFieldPolicy(n, policy({ permittedFields: ['*'] })).candidate.payload).toEqual({ secret: 1 })
  })

  it('computes retention deadlines only when the source states a limit', () => {
    expect(retainUntil(policy(), NOW)).toBeNull()
    expect(retainUntil(policy({ maxRetentionDays: 30 }), NOW)?.toISOString()).toBe('2026-02-14T10:00:00.000Z')
  })
})

const area = (o: Partial<GeoArea> = {}): GeoArea => ({ pincode: '141001', locality: null, city: 'Ludhiana', district: null, state: 'Punjab', latitude: 30.901, longitude: 75.8573, resolutionQuality: 'APPROXIMATE', geoKey: 'pin:141001', note: '', ...o })

describe('geographic relevance', () => {
  const at = (lat: number, lng: number) => ({ latitude: lat, longitude: lng, pincode: null, city: null, state: null })
  it('uses distance when both sides have coordinates', () => {
    expect(evaluateGeoRelevance(at(30.91, 75.86), area(), 50).relevance).toBe('WITHIN_RADIUS')
    expect(evaluateGeoRelevance(at(31.326, 75.5762), area(), 50)).toMatchObject({ relevance: 'OUTSIDE' })
    expect(evaluateGeoRelevance(at(31.326, 75.5762), area(), 100).relevance).toBe('WITHIN_RADIUS')
  })
  it('falls back to administrative matching and never invents a distance', () => {
    const noCoords = { latitude: null, longitude: null }
    expect(evaluateGeoRelevance({ ...noCoords, pincode: '141001', city: null, state: null }, area(), 50)).toEqual({ relevance: 'AREA_MATCH', distanceKm: null })
    expect(evaluateGeoRelevance({ ...noCoords, pincode: null, city: 'ludhiana', state: 'Punjab' }, area(), 50).relevance).toBe('AREA_MATCH')
    expect(evaluateGeoRelevance({ ...noCoords, pincode: null, city: 'Pune', state: 'Maharashtra' }, area(), 50).relevance).toBe('OUTSIDE')
    expect(evaluateGeoRelevance({ ...noCoords, pincode: null, city: null, state: null }, area(), 50).relevance).toBe('UNKNOWN')
    expect(evaluateGeoRelevance({ ...noCoords, pincode: null, city: 'Ludhiana', state: null }, area({ latitude: null, longitude: null, resolutionQuality: 'ADMIN_AREA_ONLY' }), 50).relevance).toBe('AREA_MATCH')
  })
})

describe('quality score and publication decision', () => {
  const full = { name: 'Good Co', phoneNormalized: '9876543210', website: 'https://x.example', pincode: '141001', locality: 'Model Town', addressLine1: 'a', city: 'Ludhiana' }
  const base: DecisionInput = { name: 'Good Co', categoryIds: ['c1'], allCategoriesIrrelevant: false, geo: 'WITHIN_RADIUS', geoVerifiable: true, quality: 90, dup: { band: 'NONE', sourceIdMatch: false, pendingCandidateMatch: false }, canDisplay: true, canAutoPublish: true, hasContact: true, hasAddress: true }

  it('scores deterministically and rewards completeness', () => {
    const s = scoreCandidate(full, { mappedCategoryCount: 1, geo: 'WITHIN_RADIUS', sourceKind: 'FIXTURE' })
    expect(s).toMatchObject({ identity: 25, category: 20, geography: 20, contact: 15, address: 10, sourceTrust: 6, total: 96 })
    expect(scoreCandidate({ ...full, name: '12345' }, { mappedCategoryCount: 1, geo: 'WITHIN_RADIUS', sourceKind: 'FIXTURE' }).identity).toBe(0)
    expect(scoreCandidate({ name: null, phoneNormalized: null, website: null, pincode: null, locality: null, addressLine1: null, city: null }, { mappedCategoryCount: 0, geo: 'OUTSIDE', sourceKind: 'FIXTURE' }).total).toBe(6)
    expect(scoreCandidate(full, { mappedCategoryCount: 1, geo: 'WITHIN_RADIUS', sourceKind: 'INTERNAL' }).total).toBeGreaterThan(s.total)
  })

  it('auto-publishes only when every gate passes', () => {
    expect(decide(base)).toMatchObject({ action: 'PUBLISH', codes: ['AUTO_PUBLISH_ELIGIBLE'] })
  })

  it('rejects the impossible, in priority order', () => {
    expect(decide({ ...base, name: null })).toMatchObject({ action: 'REJECT', codes: ['NO_IDENTITY'] })
    expect(decide({ ...base, canDisplay: false })).toMatchObject({ action: 'REJECT', codes: ['POLICY_NO_PUBLIC_DISPLAY'] })
    expect(decide({ ...base, canDisplay: false, name: null }).codes).toEqual(['POLICY_NO_PUBLIC_DISPLAY']) // policy is reported before identity
    expect(decide({ ...base, allCategoriesIrrelevant: true })).toMatchObject({ action: 'REJECT', codes: ['IRRELEVANT_CATEGORY'] })
    expect(decide({ ...base, geo: 'OUTSIDE' })).toMatchObject({ action: 'REJECT', codes: ['OUTSIDE_AREA'] })
    expect(decide({ ...base, quality: 20 })).toMatchObject({ action: 'REJECT', codes: ['LOW_QUALITY'] })
    expect(decide({ ...base, name: null, geo: 'OUTSIDE', canDisplay: true }).codes).toEqual(['NO_IDENTITY'])
  })

  it('links a record already known from the same source instead of re-publishing', () => {
    expect(decide({ ...base, dup: { band: 'HIGH', sourceIdMatch: true, pendingCandidateMatch: false } })).toMatchObject({ action: 'LINK', codes: ['SOURCE_ID_MATCH'] })
  })

  it('sends anything uncertain to review, listing every reason', () => {
    expect(decide({ ...base, categoryIds: [] })).toMatchObject({ action: 'REVIEW', codes: ['UNMAPPED_CATEGORY'] })
    expect(decide({ ...base, dup: { band: 'HIGH', sourceIdMatch: false, pendingCandidateMatch: false } }).codes).toContain('DUPLICATE_HIGH')
    expect(decide({ ...base, dup: { band: 'MEDIUM', sourceIdMatch: false, pendingCandidateMatch: false } }).codes).toContain('DUPLICATE_MEDIUM')
    expect(decide({ ...base, dup: { band: 'NONE', sourceIdMatch: false, pendingCandidateMatch: true } }).codes).toContain('DUPLICATE_PENDING_CANDIDATE')
    expect(decide({ ...base, geo: 'UNKNOWN' }).codes).toContain('GEO_UNCERTAIN')
    expect(decide({ ...base, hasContact: false }).codes).toContain('NO_CONTACT')
    expect(decide({ ...base, hasAddress: false }).codes).toContain('NO_ADDRESS')
    expect(decide({ ...base, quality: AUTO_PUBLISH_MIN_SCORE - 1 }).codes).toContain('BELOW_AUTO_THRESHOLD')
    expect(decide({ ...base, canAutoPublish: false }).codes).toContain('SOURCE_NOT_AUTOPUBLISHABLE')
    expect(decide({ ...base, hasContact: false, hasAddress: false, geo: 'UNKNOWN' }).codes).toEqual(['GEO_UNCERTAIN', 'NO_CONTACT', 'NO_ADDRESS'])
  })

  it('treats a LOW duplicate as informational, not a blocker', () => {
    expect(decide({ ...base, dup: { band: 'LOW', sourceIdMatch: false, pendingCandidateMatch: false } }).action).toBe('PUBLISH')
  })

  it('requires a verifiable distance when the area has coordinates, but accepts a city match when it does not', () => {
    expect(decide({ ...base, geo: 'AREA_MATCH', geoVerifiable: true }).codes).toContain('GEO_NOT_VERIFIED')
    expect(decide({ ...base, geo: 'AREA_MATCH', geoVerifiable: false }).action).toBe('PUBLISH')
  })
})

const subj = (o: Partial<DedupeSubject> = {}): DedupeSubject => ({ id: 'x', name: 'Greenfield Electricals', phoneNormalized: null, websiteDomain: null, pincode: '141001', addressTokens: [], latitude: 30.9035, longitude: 75.8601, ...o })

describe('duplicate scoring: safe by construction', () => {
  it('NEVER exceeds LOW on similar names alone', () => {
    for (const other of [subj({ name: 'Greenfield Electricals', latitude: 31.5, longitude: 76.5, pincode: '144001' }), subj({ name: 'Greenfield Electricals', latitude: null, longitude: null, pincode: null })]) {
      expect(scoreDuplicate(subj({ latitude: null, longitude: null, pincode: null }), other).band, JSON.stringify(other)).not.toMatch(/MEDIUM|HIGH/)
    }
    expect(scoreDuplicate(subj({ latitude: null, longitude: null, pincode: '141001' }), subj({ latitude: null, longitude: null, pincode: '144001' })).band).toBe('LOW')
  })
  it('same phone with a corroborating signal is HIGH; phone alone is only MEDIUM', () => {
    expect(scoreDuplicate(subj({ phoneNormalized: '9' }), subj({ name: 'Green Field Electrical', phoneNormalized: '9' })).band).toBe('HIGH')
    expect(scoreDuplicate(subj({ phoneNormalized: '9', latitude: null, longitude: null }), subj({ name: 'Totally Different Co', phoneNormalized: '9', latitude: 32, longitude: 77, pincode: '160017' })).band).toBe('MEDIUM')
    expect(scoreDuplicate(subj({ phoneNormalized: '9' }), subj({ name: 'Totally Different Co', phoneNormalized: '9', latitude: 30.9036, longitude: 75.8602 })).band).toBe('HIGH') // same spot
  })
  it('website domain follows the same rule', () => {
    expect(scoreDuplicate(subj({ websiteDomain: 'x.in' }), subj({ websiteDomain: 'x.in', name: 'Greenfield Electrical Works' })).band).toBe('HIGH')
    expect(scoreDuplicate(subj({ websiteDomain: 'x.in' }), subj({ websiteDomain: 'x.in', name: 'Other', latitude: 32, longitude: 77, pincode: '1' })).band).toBe('MEDIUM')
  })
  it('a near-identical name at the same spot is HIGH, in the same PIN only MEDIUM', () => {
    expect(scoreDuplicate(subj(), subj({ latitude: 30.9036, longitude: 75.8602 })).band).toBe('HIGH')
    expect(scoreDuplicate(subj(), subj({ latitude: 30.95, longitude: 75.9 })).band).toBe('MEDIUM')
    expect(scoreDuplicate(subj(), subj({ latitude: 31.5, longitude: 76.5, pincode: '144001' })).band).toBe('LOW')
  })
  it('different businesses that share a trade word stay NONE/LOW even when adjacent', () => {
    const verma = scoreDuplicate(subj({ name: 'Sharma Electricals' }), subj({ name: 'Verma Electricals', latitude: 30.9036, longitude: 75.8602 }))
    expect(['NONE', 'LOW']).toContain(verma.band)
  })
  it('reports its evidence', () => {
    const r = scoreDuplicate(subj({ phoneNormalized: '9' }), subj({ phoneNormalized: '9' }))
    expect(r.evidence).toMatchObject({ phoneMatch: true, domainMatch: false, samePincode: true })
    expect(r.score).toBeGreaterThan(0.5)
  })
})

describe('retry backoff', () => {
  it('grows exponentially, is capped, and is jittered within +/-20%', () => {
    const mid = () => 0.5
    expect([1, 2, 3, 4].map((n) => computeBackoffMs(n, { random: mid }))).toEqual([30_000, 60_000, 120_000, 240_000])
    expect(computeBackoffMs(20, { random: mid })).toBe(3_600_000)
    expect(computeBackoffMs(1, { random: () => 0 })).toBe(24_000)
    expect(computeBackoffMs(1, { random: () => 1 })).toBe(36_000)
  })
})

describe('demo fixture dataset is unmistakably synthetic', () => {
  const ids = FIXTURE_RECORDS.map((r) => r.externalId)
  it('has unique ids and a useful size', () => { expect(new Set(ids).size).toBe(ids.length); expect(ids.length).toBeGreaterThanOrEqual(40) })
  it('labels every named business "(Demo)"', () => { for (const r of FIXTURE_RECORDS) if (r.name) expect(r.name, r.externalId).toMatch(/\(Demo\)$/) })
  it('uses only the reserved .example TLD for websites', () => { for (const r of FIXTURE_RECORDS) if (r.website) expect(r.website, r.externalId).toMatch(/\.example$/) })
  it('uses only non-routable phone numbers', () => { for (const r of FIXTURE_RECORDS) if (r.phone) expect(r.phone, r.externalId).toMatch(/^\+91 00000 00\d{3}$/) })
  it('tags payloads as demo', () => { for (const r of FIXTURE_RECORDS) expect((r.payload as { demo: boolean }).demo).toBe(true) })
  it('maps only to categories that exist, and never maps an irrelevant code', () => {
    const slugs = new Set(TAXONOMY.flatMap((g) => g.children.map((c) => c.slug)))
    for (const [code, list] of Object.entries(FIXTURE_CATEGORY_MAPPINGS)) { expect(FIXTURE_IRRELEVANT_CODES).not.toContain(code); for (const s of list) expect(slugs.has(s), `${code} -> ${s}`).toBe(true) }
  })
  it('contains the deliberate edge cases', () => {
    const by = (id: string) => FIXTURE_RECORDS.find((r) => r.externalId === id)!
    expect(by('demo-ldh-001').phone).toBe(by('demo-ldh-004').phone)         // exact-duplicate pair
    expect(by('demo-ldh-090').name).toBeNull()                               // invalid
    expect(FIXTURE_IRRELEVANT_CODES).toContain(by('demo-ldh-091').categories![0]) // irrelevant
    expect(Object.keys(FIXTURE_CATEGORY_MAPPINGS)).not.toContain(by('demo-ldh-093').categories![0]) // unmapped
  })
})
