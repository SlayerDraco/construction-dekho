import { DirectoryError } from '../directory/errors'
import type { SqlExecutor } from '../directory/sql-executor'
import { writeAudit } from './audit'
import { mapSourceCategories } from './category-mapping'
import { findDuplicates, type DuplicateReport } from './dedupe'
import { areaHasCoordinates, normalizePincode } from './geo'
import { normalizePhone, normalizeRecord, normalizeWebsite, normalizeName, validateRawRecord, type NormalizedCandidate } from './normalize'
import { applyFieldPolicy, canDisplayPublicly, canStoreRawPayload, fieldPermitted, loadSourcePolicyById, retainUntil, type SourcePolicy } from './policy'
import { publishCandidate, loadCandidateForUpdate, type CandidateRow } from './publish'
import { decide, evaluateGeoRelevance, scoreCandidate, type Decision, type GeoRelevance, type QualityBreakdown } from './quality'
import type { AdapterDescriptor } from './adapters/types'
import type { DuplicateBand, GeoArea } from './types'

const ts = (d: Date) => d.toISOString()

export interface IngestContext {
  policy: SourcePolicy
  descriptor: Pick<AdapterDescriptor, 'mappingSourceKey' | 'irrelevantCategoryCodes'>
  area: GeoArea
  radiusKm: number
  coverageId: string
  jobId: string | null
  now: Date
}

export type IngestOutcomeKind = 'PUBLISHED' | 'REVIEW' | 'REJECTED' | 'LINKED' | 'UNCHANGED' | 'INVALID'
export interface IngestOutcome { externalId: string | null; outcome: IngestOutcomeKind; candidateId?: string; codes: string[]; duplicateBand?: DuplicateBand }

interface Evaluation {
  geo: GeoRelevance; distanceKm: number | null; quality: QualityBreakdown; dup: DuplicateReport; decision: Decision
}

type Persisted = Pick<NormalizedCandidate, 'name' | 'normalizedName' | 'phoneNormalized' | 'websiteDomain' | 'website' | 'pincode' | 'locality' | 'addressLine1' | 'city' | 'latitude' | 'longitude'>

async function evaluate(
  exec: SqlExecutor,
  i: { dataSourceId: string; externalId: string; candidateId?: string; persisted: Persisted; geoInput: Pick<NormalizedCandidate, 'latitude' | 'longitude' | 'pincode' | 'city' | 'state'>; categoryIds: string[]; sourceCategories: string[]; irrelevantCodes: string[]; area: GeoArea; radiusKm: number; policy: SourcePolicy; previousGeo?: GeoRelevance }
): Promise<Evaluation> {
  const hasGeoData = i.geoInput.latitude !== null || !!i.geoInput.pincode || !!i.geoInput.city
  const g = hasGeoData || !i.previousGeo
    ? evaluateGeoRelevance(i.geoInput, i.area, i.radiusKm)
    : { relevance: i.previousGeo, distanceKm: null as number | null }
  const dup = await findDuplicates(exec, {
    dataSourceId: i.dataSourceId, externalId: i.externalId, candidateId: i.candidateId, name: i.persisted.name, normalizedName: i.persisted.normalizedName,
    phoneNormalized: i.persisted.phoneNormalized, websiteDomain: i.persisted.websiteDomain, pincode: i.persisted.pincode,
    addressLine1: i.persisted.addressLine1, locality: i.persisted.locality, latitude: i.persisted.latitude, longitude: i.persisted.longitude,
  })
  const quality = scoreCandidate(i.persisted, { mappedCategoryCount: i.categoryIds.length, geo: g.relevance, sourceKind: i.policy.kind })
  const display = canDisplayPublicly(i.policy)
  const decision = decide({
    name: i.persisted.name, categoryIds: i.categoryIds,
    allCategoriesIrrelevant: i.sourceCategories.length > 0 && i.sourceCategories.every((c) => i.irrelevantCodes.includes(c)),
    geo: g.relevance, geoVerifiable: areaHasCoordinates(i.area), quality: quality.total,
    dup: { band: dup.band, sourceIdMatch: !!dup.sourceIdMatch, pendingCandidateMatch: dup.pendingCandidateMatch },
    canDisplay: display,
    canAutoPublish: display && fieldPermitted(i.policy, 'name') && (fieldPermitted(i.policy, 'location') || fieldPermitted(i.policy, 'address')),
    hasContact: !!(i.persisted.phoneNormalized || i.persisted.website),
    hasAddress: !!(i.persisted.pincode || i.persisted.locality || i.persisted.addressLine1),
  })
  return { geo: g.relevance, distanceKm: g.distanceKm, quality, dup, decision }
}

/**
 * Processes ONE source record end to end. Idempotent per (source, externalId): a record that is already known is only
 * "seen again" and is never re-decided, re-published or overwritten, so retries and refreshes are safe.
 * Everything for the record happens in one transaction.
 */
export async function ingestRecord(exec: SqlExecutor, input: unknown, ctx: IngestContext): Promise<IngestOutcome> {
  const v = validateRawRecord(input)
  if (!v.ok) {
    if (!v.externalId) return { externalId: null, outcome: 'INVALID', codes: [`INVALID_RECORD:${v.reason}`] }
    await exec.run(
      `INSERT INTO "discovery_candidates" ("id","dataSourceId","coverageId","jobId","externalId","status","sourceCategories","categoryIds","decisionCodes","decisionReason","decidedBy","decidedAt","duplicateBand","isFixture","fetchedAt","lastSeenAt","createdAt","updatedAt")
       VALUES (gen_random_uuid()::text,$1,$2,$3,$4,'REJECTED','{}','{}',$5::text[],$6,'SYSTEM',$7::timestamp,'NONE',$8,$7::timestamp,$7::timestamp,$7::timestamp,$7::timestamp)
       ON CONFLICT ("dataSourceId","externalId") DO NOTHING`,
      [ctx.policy.dataSourceId, ctx.coverageId, ctx.jobId, v.externalId, [`INVALID_RECORD`], v.reason, ts(ctx.now), ctx.policy.isFixture])
    return { externalId: v.externalId, outcome: 'INVALID', codes: ['INVALID_RECORD'] }
  }
  const externalId = v.record.externalId

  return exec.transaction(async (tx) => {
    const existing = await tx.all<{ id: string; status: string; decisionCodes: string[]; duplicateBand: DuplicateBand }>(
      `SELECT "id","status"::text AS "status","decisionCodes","duplicateBand" FROM "discovery_candidates" WHERE "dataSourceId" = $1 AND "externalId" = $2`, [ctx.policy.dataSourceId, externalId])
    if (existing[0]) {
      await tx.run(`UPDATE "discovery_candidates" SET "lastSeenAt" = $2::timestamp WHERE "id" = $1`, [existing[0].id, ts(ctx.now)])
      return { externalId, outcome: 'UNCHANGED', candidateId: existing[0].id, codes: existing[0].decisionCodes, duplicateBand: existing[0].duplicateBand }
    }

    const full = normalizeRecord(v.record)
    const { candidate: persisted, stripped } = applyFieldPolicy(full, ctx.policy)
    const { categoryIds, unmappedCodes } = await mapSourceCategories(tx, ctx.descriptor.mappingSourceKey, full.sourceCategories)
    const ev = await evaluate(tx, {
      dataSourceId: ctx.policy.dataSourceId, externalId, persisted, geoInput: full, categoryIds, sourceCategories: full.sourceCategories,
      irrelevantCodes: ctx.descriptor.irrelevantCategoryCodes, area: ctx.area, radiusKm: ctx.radiusKm, policy: ctx.policy,
    })

    const status = ev.decision.action === 'REJECT' ? 'REJECTED' : ev.decision.action === 'LINK' ? 'LINKED' : 'NEEDS_REVIEW'
    const decided = status !== 'NEEDS_REVIEW'
    const evidence = { matches: ev.dup.matches, strippedFields: stripped, unmappedSourceCategories: unmappedCodes, geoRelevance: ev.geo }
    const inserted = await tx.all<{ id: string }>(
      `INSERT INTO "discovery_candidates" (
         "id","dataSourceId","coverageId","jobId","externalId","status","name","normalizedName","description","phone","phoneNormalized","website","websiteDomain",
         "addressLine1","locality","city","district","state","pincode","latitude","longitude","distanceKm","sourceCategories","categoryIds","sourceData",
         "qualityScore","qualityBreakdown","decisionCodes","decisionReason","decidedBy","decidedAt","duplicateBand","duplicateScore","duplicateBusinessId","duplicateEvidence",
         "publishedBusinessId","isFixture","fetchedAt","lastSeenAt","retainUntil","createdAt","updatedAt")
       VALUES (gen_random_uuid()::text,$1,$2,$3,$4,$5::"DiscoveryCandidateStatus",$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22::text[],$23::text[],$24::jsonb,
               $25,$26::jsonb,$27::text[],$28,$29,$30::timestamp,$31::"DuplicateBand",$32,$33,$34::jsonb,$35,$36,$37::timestamp,$37::timestamp,$38::timestamp,$37::timestamp,$37::timestamp)
       ON CONFLICT ("dataSourceId","externalId") DO NOTHING RETURNING "id"`,
      [ctx.policy.dataSourceId, ctx.coverageId, ctx.jobId, externalId, status, persisted.name, persisted.normalizedName, persisted.description, persisted.phone, persisted.phoneNormalized,
        persisted.website, persisted.websiteDomain, persisted.addressLine1, persisted.locality, persisted.city, persisted.district, persisted.state, persisted.pincode, persisted.latitude,
        persisted.longitude, ev.distanceKm, persisted.sourceCategories, categoryIds, canStoreRawPayload(ctx.policy) && persisted.payload ? JSON.stringify(persisted.payload) : null,
        ev.quality.total, JSON.stringify({ ...ev.quality, geoRelevance: ev.geo }), ev.decision.codes, ev.decision.reason, decided ? 'SYSTEM' : null, decided ? ts(ctx.now) : null,
        ev.dup.band, ev.dup.score, ev.dup.bestBusinessId ?? ev.dup.sourceIdMatch?.businessId ?? null, JSON.stringify(evidence),
        ev.decision.action === 'LINK' ? ev.dup.sourceIdMatch?.businessId ?? null : null, ctx.policy.isFixture, ts(ctx.now), retainUntil(ctx.policy, ctx.now) ? ts(retainUntil(ctx.policy, ctx.now) as Date) : null])
    if (!inserted[0]) return { externalId, outcome: 'UNCHANGED', codes: [] } // lost a race with a concurrent identical insert
    const candidateId = inserted[0].id

    if (ev.decision.action === 'LINK' && ev.dup.sourceIdMatch) {
      await tx.run(`UPDATE "business_source_records" SET "lastCheckedAt" = $3::timestamp, "status" = 'ACTIVE' WHERE "dataSourceId" = $1 AND "externalId" = $2`, [ctx.policy.dataSourceId, externalId, ts(ctx.now)])
      return { externalId, outcome: 'LINKED', candidateId, codes: ev.decision.codes, duplicateBand: ev.dup.band }
    }
    if (ev.decision.action === 'PUBLISH') {
      await publishCandidate(tx, candidateId, { userId: null }, ctx.now, { auto: true })
      return { externalId, outcome: 'PUBLISHED', candidateId, codes: ev.decision.codes, duplicateBand: ev.dup.band }
    }
    return { externalId, outcome: ev.decision.action === 'REJECT' ? 'REJECTED' : 'REVIEW', candidateId, codes: ev.decision.codes, duplicateBand: ev.dup.band }
  })
}

// ---------------------------------------------------------------------------------------------------------------------
// Re-evaluation and admin edits (status never changes automatically here: an admin decides)
// ---------------------------------------------------------------------------------------------------------------------

async function areaFromCoverage(tx: SqlExecutor, coverageId: string | null): Promise<{ area: GeoArea; radiusKm: number } | null> {
  if (!coverageId) return null
  const r = (await tx.all<{ pincode: string | null; locality: string | null; city: string | null; district: string | null; state: string | null; latitude: number | null; longitude: number | null; resolutionQuality: GeoArea['resolutionQuality']; geoKey: string; radiusKm: number }>(
    `SELECT "pincode","locality","city","district","state","latitude","longitude","resolutionQuality"::text AS "resolutionQuality","geoKey","radiusKm" FROM "discovery_coverages" WHERE "id" = $1`, [coverageId]))[0]
  return r ? { radiusKm: r.radiusKm, area: { ...r, note: 'from coverage' } } : null
}

/** Recomputes categories, quality, duplicates and the (informational) decision codes for a pending candidate. */
export async function reevaluateCandidate(exec: SqlExecutor, candidateId: string, now: Date): Promise<{ codes: string[]; qualityScore: number; duplicateBand: DuplicateBand }> {
  return exec.transaction(async (tx) => {
    const c = await loadCandidateForUpdate(tx, candidateId)
    if (c.status !== 'NEEDS_REVIEW') throw new DirectoryError(409, `Candidate is already ${c.status}`, 'INVALID_STATE')
    const policy = await loadSourcePolicyById(tx, c.dataSourceId)
    if (!policy) throw new DirectoryError(409, 'Source not found', 'SOURCE_MISSING')
    const src = (await tx.all<{ mappingKey: string }>(`SELECT CASE s."key" WHEN 'openstreetmap' THEN 'osm' ELSE s."key" END AS "mappingKey" FROM "business_data_sources" s WHERE s."id" = $1`, [c.dataSourceId]))[0]
    const { categoryIds } = await mapSourceCategories(tx, src.mappingKey, c.sourceCategories)
    // Keep categories an admin chose by hand; add anything newly mapped.
    const merged = Array.from(new Set([...c.categoryIds, ...categoryIds]))
    const cov = await areaFromCoverage(tx, c.coverageId)
    const prevGeo = (c.qualityBreakdown as { geoRelevance?: GeoRelevance } | null)?.geoRelevance
    const ev = await evaluate(tx, {
      dataSourceId: c.dataSourceId, externalId: c.externalId, candidateId: c.id,
      persisted: { name: c.name, normalizedName: c.normalizedName, phoneNormalized: c.phoneNormalized, websiteDomain: c.websiteDomain, website: c.website, pincode: c.pincode, locality: c.locality, addressLine1: c.addressLine1, city: c.city, latitude: c.latitude, longitude: c.longitude },
      geoInput: c, categoryIds: merged, sourceCategories: [], irrelevantCodes: [], area: cov?.area ?? { pincode: null, locality: null, city: null, district: null, state: null, latitude: null, longitude: null, resolutionQuality: 'UNRESOLVED', geoKey: 'unknown', note: '' },
      radiusKm: cov?.radiusKm ?? 50, policy, previousGeo: prevGeo,
    })
    await tx.run(
      `UPDATE "discovery_candidates" SET "categoryIds" = $2::text[], "qualityScore" = $3, "qualityBreakdown" = $4::jsonb, "decisionCodes" = $5::text[], "decisionReason" = $6,
         "duplicateBand" = $7::"DuplicateBand", "duplicateScore" = $8, "duplicateBusinessId" = $9, "duplicateEvidence" = $10::jsonb, "distanceKm" = COALESCE($11, "distanceKm"), "updatedAt" = $12::timestamp WHERE "id" = $1`,
      [c.id, merged, ev.quality.total, JSON.stringify({ ...ev.quality, geoRelevance: ev.geo }), ev.decision.codes, ev.decision.reason, ev.dup.band, ev.dup.score, ev.dup.bestBusinessId,
        JSON.stringify({ matches: ev.dup.matches, geoRelevance: ev.geo }), ev.distanceKm, ts(now)])
    return { codes: ev.decision.codes, qualityScore: ev.quality.total, duplicateBand: ev.dup.band }
  })
}

export interface CandidateEditPatch {
  name?: string | null; description?: string | null; phone?: string | null; website?: string | null
  addressLine1?: string | null; locality?: string | null; city?: string | null; district?: string | null; state?: string | null; pincode?: string | null
  latitude?: number | null; longitude?: number | null; categoryIds?: string[]
}

const FIELD_GROUP: Record<string, string> = {
  name: 'name', description: 'description', phone: 'phone', website: 'website',
  addressLine1: 'address', locality: 'address', city: 'address', district: 'address', state: 'address', pincode: 'address', latitude: 'location', longitude: 'location',
}

/** Admin correction of a pending candidate. Only fields the source policy permits us to hold can be edited; before/after is audited. */
export async function editCandidate(exec: SqlExecutor, candidateId: string, patch: CandidateEditPatch, actor: { userId: string | null }, now: Date, reason: string): Promise<void> {
  await exec.transaction(async (tx) => {
    const c = await loadCandidateForUpdate(tx, candidateId)
    if (c.status !== 'NEEDS_REVIEW') throw new DirectoryError(409, `Candidate is already ${c.status}`, 'INVALID_STATE')
    const policy = await loadSourcePolicyById(tx, c.dataSourceId)
    if (!policy) throw new DirectoryError(409, 'Source not found', 'SOURCE_MISSING')

    const sets: string[] = []
    const params: unknown[] = [c.id]
    const set = (col: string, value: unknown, cast = '') => { params.push(value); sets.push(`"${col}" = $${params.length}${cast}`) }
    const before: Record<string, unknown> = {}
    const after: Record<string, unknown> = {}

    for (const [field, group] of Object.entries(FIELD_GROUP)) {
      if (!(field in patch)) continue
      if (!fieldPermitted(policy, group)) throw new DirectoryError(409, `The source policy does not permit holding "${group}" data, so ${field} cannot be edited`, 'FIELD_NOT_PERMITTED')
    }
    const val = (f: keyof CandidateEditPatch) => (typeof patch[f] === 'string' ? (patch[f] as string).trim() || null : (patch[f] as null | undefined))
    const record = (f: string, next: unknown) => { before[f] = (c as unknown as Record<string, unknown>)[f] ?? null; after[f] = next }

    if ('name' in patch) { const n = val('name') as string | null; set('name', n); set('normalizedName', n ? normalizeName(n) || null : null); record('name', n) }
    if ('description' in patch) { const d = val('description') as string | null; set('description', d); record('description', d) }
    if ('phone' in patch) { const p = val('phone') as string | null; set('phone', p); set('phoneNormalized', normalizePhone(p)); record('phone', p) }
    if ('website' in patch) {
      const raw = val('website') as string | null
      const w = raw ? normalizeWebsite(raw) : null
      if (raw && !w) throw new DirectoryError(400, 'Website is not a valid URL', 'INVALID_WEBSITE')
      set('website', w?.url ?? null); set('websiteDomain', w?.domain ?? null); record('website', w?.url ?? null)
    }
    for (const f of ['addressLine1', 'locality', 'city', 'district', 'state'] as const) if (f in patch) { const x = val(f) as string | null; set(f, x); record(f, x) }
    if ('pincode' in patch) {
      const raw = val('pincode') as string | null
      const p = raw ? normalizePincode(raw) : null
      if (raw && !p) throw new DirectoryError(400, 'PIN code must be 6 digits and not start with 0', 'INVALID_PINCODE')
      set('pincode', p); record('pincode', p)
    }
    if ('latitude' in patch || 'longitude' in patch) {
      const lat = 'latitude' in patch ? patch.latitude ?? null : c.latitude
      const lng = 'longitude' in patch ? patch.longitude ?? null : c.longitude
      if ((lat === null) !== (lng === null)) throw new DirectoryError(400, 'latitude and longitude must be set together', 'INVALID_COORDINATES')
      if (lat !== null && (lat < -90 || lat > 90 || (lng as number) < -180 || (lng as number) > 180)) throw new DirectoryError(400, 'Coordinates are out of range', 'INVALID_COORDINATES')
      set('latitude', lat); set('longitude', lng); record('latitude', lat); record('longitude', lng)
    }
    if (patch.categoryIds) {
      const valid = await tx.all<{ id: string }>(`SELECT "id" FROM "business_categories" WHERE "id" = ANY($1::text[]) AND "isActive"`, [patch.categoryIds])
      if (valid.length !== new Set(patch.categoryIds).size) throw new DirectoryError(400, 'One or more categories do not exist or are inactive', 'INVALID_CATEGORY')
      set('categoryIds', patch.categoryIds, '::text[]'); record('categoryIds', patch.categoryIds)
    }
    if (!sets.length) throw new DirectoryError(400, 'No editable fields supplied', 'NO_CHANGES')

    const edits = { ...(c.fieldEdits ?? {}) } as Record<string, unknown>
    for (const f of Object.keys(after)) edits[f] = { before: before[f], after: after[f], by: actor.userId, at: ts(now) }
    set('fieldEdits', JSON.stringify(edits), '::jsonb')
    set('updatedAt', ts(now), '::timestamp')
    await tx.run(`UPDATE "discovery_candidates" SET ${sets.join(', ')} WHERE "id" = $1`, params)
    await writeAudit(tx, { actorId: actor.userId, action: 'CANDIDATE_EDITED', entityType: 'DiscoveryCandidate', entityId: c.id, before, after, reason })
    await reevaluateCandidate(tx, c.id, now)
  })
}

export type { CandidateRow }
