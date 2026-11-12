import { randomUUID } from 'node:crypto'
import { DirectoryError } from '../directory/errors'
import type { SqlExecutor } from '../directory/sql-executor'
import { slugify } from '../directory/slug'
import { writeAudit } from './audit'
import { upsertDedupeKeys } from './dedupe'
import { canDisplayPublicly, canStoreRawPayload, loadSourcePolicyById, type SourcePolicy } from './policy'

const ts = (d: Date) => d.toISOString()

export interface CandidateRow {
  id: string; dataSourceId: string; coverageId: string | null; jobId: string | null; externalId: string
  status: 'NEEDS_REVIEW' | 'PUBLISHED' | 'REJECTED' | 'SUPPRESSED' | 'LINKED'
  name: string | null; normalizedName: string | null; description: string | null; phone: string | null; phoneNormalized: string | null
  website: string | null; websiteDomain: string | null; addressLine1: string | null; locality: string | null; city: string | null
  district: string | null; state: string | null; pincode: string | null; latitude: number | null; longitude: number | null
  distanceKm: number | null; sourceCategories: string[]; categoryIds: string[]; sourceData: unknown
  qualityScore: number | null; qualityBreakdown: unknown; decisionCodes: string[]; decisionReason: string | null; decidedBy: string | null
  decidedAt: Date | null; duplicateBand: 'NONE' | 'LOW' | 'MEDIUM' | 'HIGH'; duplicateScore: number | null; duplicateBusinessId: string | null
  duplicateEvidence: unknown; publishedBusinessId: string | null; isFixture: boolean; fieldEdits: Record<string, unknown> | null
  fetchedAt: Date; lastSeenAt: Date; retainUntil: Date | null; createdAt: Date
}

export interface Actor { userId: string | null }

async function loadCandidateForUpdate(tx: SqlExecutor, id: string): Promise<CandidateRow> {
  const rows = await tx.all<CandidateRow>(`SELECT * FROM "discovery_candidates" WHERE "id" = $1 FOR UPDATE`, [id])
  if (!rows[0]) throw new DirectoryError(404, 'Candidate not found', 'NOT_FOUND')
  return rows[0]
}

const requirePending = (c: CandidateRow) => {
  if (c.status !== 'NEEDS_REVIEW') throw new DirectoryError(409, `Candidate is already ${c.status}`, 'INVALID_STATE')
}

async function requireDisplayPolicy(tx: SqlExecutor, c: CandidateRow): Promise<SourcePolicy> {
  const policy = await loadSourcePolicyById(tx, c.dataSourceId)
  if (!policy) throw new DirectoryError(409, 'Source not found', 'SOURCE_MISSING')
  if (!canDisplayPublicly(policy)) throw new DirectoryError(409, 'This source does not permit public display, so its records cannot be published', 'POLICY_NO_PUBLIC_DISPLAY')
  return policy
}

const hasLocationData = (c: CandidateRow) => !!(c.latitude !== null || c.addressLine1 || c.locality || c.city || c.pincode || c.state)

/** Which fields this candidate actually has, as provenance field names. */
function presentFields(c: CandidateRow): string[] {
  const f = ['name', 'categories']
  if (c.description) f.push('description')
  if (c.phone) f.push('phone')
  if (c.website) f.push('website')
  if (c.addressLine1 || c.locality || c.city || c.pincode || c.state) f.push('address')
  if (c.latitude !== null && c.longitude !== null) f.push('location')
  return f
}

async function writeProvenance(tx: SqlExecutor, businessId: string, c: CandidateRow, policy: SourcePolicy, sourceRecordId: string, fields: string[], now: Date) {
  const edits = c.fieldEdits ?? {}
  const edited = (f: string) => Object.keys(edits).some((k) => (f === 'address' ? ['addressLine1', 'locality', 'city', 'district', 'state', 'pincode'] : f === 'location' ? ['latitude', 'longitude'] : f === 'categories' ? ['categoryIds'] : [f]).includes(k))
  const rows = fields.map((fieldName) => ({ fieldName, origin: edited(fieldName) ? 'ADMIN_EDITED' : 'SOURCE_PROVIDED' }))
  await tx.run(
    `INSERT INTO "business_field_provenance" ("id","businessId","fieldName","dataSourceId","sourceRecordId","origin","licenceBasis","displayPolicy","obtainedAt","lastCheckedAt","retainUntil","createdAt","updatedAt")
     SELECT gen_random_uuid()::text, $1, m."fieldName", $2, $3, m.origin::"BusinessFieldOrigin", $4, $5::"BusinessDisplayPolicy", $6::timestamp, $7::timestamp, $8::timestamp, $7::timestamp, $7::timestamp
     FROM jsonb_to_recordset($9::jsonb) AS m("fieldName" text, origin text)
     ON CONFLICT ("businessId","fieldName","dataSourceId") DO NOTHING`,
    [businessId, policy.dataSourceId, sourceRecordId, policy.licenceBasis, policy.publicDisplayAllowed ? 'PUBLIC' : 'INTERNAL_ONLY', ts(c.fetchedAt), ts(now), c.retainUntil ? ts(c.retainUntil) : null, JSON.stringify(rows)])
}

async function upsertSourceRecord(tx: SqlExecutor, c: CandidateRow, policy: SourcePolicy, businessId: string, now: Date): Promise<string> {
  const rows = await tx.all<{ id: string; businessId: string | null }>(
    `INSERT INTO "business_source_records" ("id","dataSourceId","businessId","externalId","status","rawPayload","obtainedAt","lastCheckedAt","retainUntil","createdAt","updatedAt")
     VALUES (gen_random_uuid()::text,$1,$2,$3,'ACTIVE',$4::jsonb,$5::timestamp,$6::timestamp,$7::timestamp,$6::timestamp,$6::timestamp)
     ON CONFLICT ("dataSourceId","externalId") DO UPDATE SET "lastCheckedAt" = EXCLUDED."lastCheckedAt", "status" = 'ACTIVE', "updatedAt" = EXCLUDED."updatedAt",
       "businessId" = COALESCE("business_source_records"."businessId", EXCLUDED."businessId")
     RETURNING "id","businessId"`,
    [c.dataSourceId, businessId, c.externalId, canStoreRawPayload(policy) && c.sourceData ? JSON.stringify(c.sourceData) : null, ts(c.fetchedAt), ts(now), c.retainUntil ? ts(c.retainUntil) : null])
  if (rows[0].businessId !== businessId) throw new DirectoryError(409, 'This source record is already attached to a different business', 'SOURCE_RECORD_CONFLICT')
  return rows[0].id
}

// ---------------------------------------------------------------------------------------------------------------------

/**
 * Turns a candidate into a published listing. Runs in one transaction. The listing is PUBLISHED but always UNVERIFIED:
 * publication and verification are independent. Used both by auto-publication (actor.userId = null) and by admin approval.
 */
export async function publishCandidate(
  exec: SqlExecutor, candidateId: string, actor: Actor, now: Date,
  opts: { auto?: boolean; confirmNotDuplicate?: boolean; reason?: string } = {}
): Promise<{ businessId: string }> {
  return exec.transaction(async (tx) => {
    const c = await loadCandidateForUpdate(tx, candidateId)
    requirePending(c)
    const policy = await requireDisplayPolicy(tx, c)
    if (!c.name) throw new DirectoryError(422, 'A candidate needs a name to be published', 'NO_IDENTITY')
    if (c.categoryIds.length === 0) throw new DirectoryError(422, 'Map the candidate to at least one category before publishing', 'NO_CATEGORY')
    if (!opts.auto && c.duplicateBand === 'HIGH' && !opts.confirmNotDuplicate) {
      throw new DirectoryError(409, 'This candidate is a high-confidence duplicate. Merge it, or confirm it is a different business.', 'DUPLICATE_CONFIRMATION_REQUIRED')
    }

    const businessId = randomUUID()
    const slug = `${slugify(c.name, 60) || 'business'}-${businessId.slice(0, 8)}`
    await tx.run(
      `INSERT INTO "business_listings" ("id","slug","name","description","listingStatus","verificationStatus","promotionStatus","phone","website","dataQualityScore","isFixture","createdAt","updatedAt")
       VALUES ($1,$2,$3,$4,'PUBLISHED','UNVERIFIED','NONE',$5,$6,$7,$8,$9::timestamp,$9::timestamp)`,
      [businessId, slug, c.name, c.description, c.phone, c.website, c.qualityScore, c.isFixture, ts(now)])
    for (const [i, categoryId] of c.categoryIds.entries()) {
      await tx.run(`INSERT INTO "business_listing_categories" ("id","businessId","categoryId","isPrimary","createdAt") VALUES (gen_random_uuid()::text,$1,$2,$3,$4::timestamp)`, [businessId, categoryId, i === 0, ts(now)])
    }
    if (hasLocationData(c)) {
      await tx.run(
        `INSERT INTO "business_locations" ("id","businessId","addressLine1","locality","city","district","state","pincode","country","latitude","longitude","geocodeAccuracy","isPrimary","createdAt","updatedAt")
         VALUES (gen_random_uuid()::text,$1,$2,$3,$4,$5,$6,$7,'IN',$8,$9,$10,true,$11::timestamp,$11::timestamp)`,
        [businessId, c.addressLine1, c.locality, c.city, c.district, c.state, c.pincode, c.latitude, c.longitude, c.latitude !== null ? 'SOURCE_PROVIDED' : null, ts(now)])
    }
    const sourceRecordId = await upsertSourceRecord(tx, c, policy, businessId, now)
    await writeProvenance(tx, businessId, c, policy, sourceRecordId, presentFields(c), now)
    await upsertDedupeKeys(tx, businessId, { phone: c.phone, website: c.website, name: c.name, pincode: c.pincode })

    const codes = opts.auto ? c.decisionCodes : Array.from(new Set([...c.decisionCodes, 'ADMIN_APPROVED']))
    await tx.run(
      `UPDATE "discovery_candidates" SET "status" = 'PUBLISHED', "publishedBusinessId" = $2, "decidedBy" = $3, "decidedAt" = $4::timestamp, "decisionCodes" = $5::text[], "decisionReason" = $6, "updatedAt" = $4::timestamp WHERE "id" = $1`,
      [c.id, businessId, actor.userId ?? 'SYSTEM', ts(now), codes, opts.reason ?? (opts.auto ? 'Automatically published: met every criterion' : 'Approved by administrator')])
    await writeAudit(tx, {
      actorId: actor.userId, action: 'LISTING_PUBLISHED', entityType: 'DiscoveryCandidate', entityId: c.id, businessId,
      after: { auto: !!opts.auto, qualityScore: c.qualityScore, duplicateBand: c.duplicateBand, isFixture: c.isFixture, verificationStatus: 'UNVERIFIED' }, reason: opts.reason ?? (opts.auto ? 'AUTO_PUBLISH' : null),
    })
    return { businessId }
  })
}

/** Attaches a candidate to an existing listing without creating a new one. Only fills EMPTY fields; never overwrites. */
export async function mergeCandidate(exec: SqlExecutor, candidateId: string, businessId: string, actor: Actor, now: Date, reason: string): Promise<{ businessId: string; fieldsApplied: string[] }> {
  return exec.transaction(async (tx) => {
    const c = await loadCandidateForUpdate(tx, candidateId)
    requirePending(c)
    const policy = await requireDisplayPolicy(tx, c)
    const biz = (await tx.all<{ id: string; name: string; description: string | null; phone: string | null; website: string | null; isFixture: boolean; listingStatus: string }>(
      `SELECT "id","name","description","phone","website","isFixture","listingStatus"::text AS "listingStatus" FROM "business_listings" WHERE "id" = $1 FOR UPDATE`, [businessId]))[0]
    if (!biz || biz.listingStatus === 'REMOVED') throw new DirectoryError(404, 'Target listing not found', 'NOT_FOUND')
    if (biz.isFixture !== c.isFixture) throw new DirectoryError(409, 'Demo (fixture) data and real data cannot be merged into each other', 'FIXTURE_MISMATCH')

    const sourceRecordId = await upsertSourceRecord(tx, c, policy, businessId, now)
    const protectedFields = new Set((await tx.all<{ fieldName: string }>(
      `SELECT "fieldName" FROM "business_field_provenance" WHERE "businessId" = $1 AND "origin" = 'ADMIN_EDITED'`, [businessId])).map((r) => r.fieldName))

    const applied: string[] = []
    const sets: string[] = []
    const params: unknown[] = [businessId]
    const fill = (field: 'description' | 'phone' | 'website', current: string | null, incoming: string | null) => {
      if (!current && incoming && !protectedFields.has(field)) { params.push(incoming); sets.push(`"${field}" = $${params.length}`); applied.push(field) }
    }
    fill('description', biz.description, c.description)
    fill('phone', biz.phone, c.phone)
    fill('website', biz.website, c.website)
    if (sets.length) await tx.run(`UPDATE "business_listings" SET ${sets.join(', ')}, "updatedAt" = (now() AT TIME ZONE 'UTC') WHERE "id" = $1`, params)

    const hasLoc = (await tx.all(`SELECT 1 FROM "business_locations" WHERE "businessId" = $1 LIMIT 1`, [businessId])).length > 0
    if (!hasLoc && hasLocationData(c) && !protectedFields.has('address') && !protectedFields.has('location')) {
      await tx.run(
        `INSERT INTO "business_locations" ("id","businessId","addressLine1","locality","city","district","state","pincode","country","latitude","longitude","geocodeAccuracy","isPrimary","createdAt","updatedAt")
         VALUES (gen_random_uuid()::text,$1,$2,$3,$4,$5,$6,$7,'IN',$8,$9,$10,true,$11::timestamp,$11::timestamp)`,
        [businessId, c.addressLine1, c.locality, c.city, c.district, c.state, c.pincode, c.latitude, c.longitude, c.latitude !== null ? 'SOURCE_PROVIDED' : null, ts(now)])
      applied.push('address')
      if (c.latitude !== null) applied.push('location')
    }
    for (const categoryId of c.categoryIds) {
      const n = await tx.run(`INSERT INTO "business_listing_categories" ("id","businessId","categoryId","isPrimary","createdAt") VALUES (gen_random_uuid()::text,$1,$2,false,$3::timestamp) ON CONFLICT ("businessId","categoryId") DO NOTHING`, [businessId, categoryId, ts(now)])
      if (n && !applied.includes('categories')) applied.push('categories')
    }

    await writeProvenance(tx, businessId, c, policy, sourceRecordId, applied, now)
    const merged = (await tx.all<{ name: string; phone: string | null; website: string | null; pincode: string | null }>(
      `SELECT b."name", b."phone", b."website", (SELECT l."pincode" FROM "business_locations" l WHERE l."businessId" = b."id" ORDER BY l."isPrimary" DESC LIMIT 1) AS "pincode" FROM "business_listings" b WHERE b."id" = $1`, [businessId]))[0]
    await upsertDedupeKeys(tx, businessId, { phone: merged.phone, website: merged.website, name: merged.name, pincode: merged.pincode })

    await tx.run(
      `INSERT INTO "business_merge_records" ("id","survivorBusinessId","candidateId","mergedById","reason","fieldsApplied","candidateSnapshot","createdAt")
       VALUES (gen_random_uuid()::text,$1,$2,$3,$4,$5::jsonb,$6::jsonb,$7::timestamp)`,
      [businessId, c.id, actor.userId, reason, JSON.stringify(applied), JSON.stringify({ name: c.name, phone: c.phone, website: c.website, pincode: c.pincode, externalId: c.externalId, source: c.dataSourceId }), ts(now)])
    await tx.run(
      `UPDATE "discovery_candidates" SET "status" = 'LINKED', "publishedBusinessId" = $2, "decidedBy" = $3, "decidedAt" = $4::timestamp, "decisionCodes" = $5::text[], "decisionReason" = $6, "updatedAt" = $4::timestamp WHERE "id" = $1`,
      [c.id, businessId, actor.userId ?? 'SYSTEM', ts(now), Array.from(new Set([...c.decisionCodes, 'ADMIN_MERGED'])), reason])
    await writeAudit(tx, { actorId: actor.userId, action: 'LISTING_MERGED', entityType: 'DiscoveryCandidate', entityId: c.id, businessId, before: { listingName: biz.name }, after: { fieldsApplied: applied }, reason })
    return { businessId, fieldsApplied: applied }
  })
}

export async function rejectCandidate(exec: SqlExecutor, candidateId: string, actor: Actor, now: Date, reason: string): Promise<void> {
  await exec.transaction(async (tx) => {
    const c = await loadCandidateForUpdate(tx, candidateId)
    requirePending(c)
    await tx.run(
      `UPDATE "discovery_candidates" SET "status" = 'REJECTED', "decidedBy" = $2, "decidedAt" = $3::timestamp, "decisionCodes" = $4::text[], "decisionReason" = $5, "updatedAt" = $3::timestamp WHERE "id" = $1`,
      [c.id, actor.userId ?? 'SYSTEM', ts(now), Array.from(new Set([...c.decisionCodes, 'ADMIN_REJECTED'])), reason])
    await writeAudit(tx, { actorId: actor.userId, action: 'LISTING_REJECTED', entityType: 'DiscoveryCandidate', entityId: c.id, before: { status: c.status }, after: { status: 'REJECTED' }, reason })
  })
}

/** Suppression is sticky: the same source record will not be re-evaluated or re-published by later discovery runs. */
export async function suppressCandidate(exec: SqlExecutor, candidateId: string, actor: Actor, now: Date, reason: string): Promise<void> {
  await exec.transaction(async (tx) => {
    const c = await loadCandidateForUpdate(tx, candidateId)
    if (c.status !== 'NEEDS_REVIEW' && c.status !== 'REJECTED') throw new DirectoryError(409, `Cannot suppress a candidate that is ${c.status}`, 'INVALID_STATE')
    await tx.run(
      `UPDATE "discovery_candidates" SET "status" = 'SUPPRESSED', "decidedBy" = $2, "decidedAt" = $3::timestamp, "decisionCodes" = $4::text[], "decisionReason" = $5, "updatedAt" = $3::timestamp WHERE "id" = $1`,
      [c.id, actor.userId ?? 'SYSTEM', ts(now), Array.from(new Set([...c.decisionCodes, 'ADMIN_SUPPRESSED'])), reason])
    await writeAudit(tx, { actorId: actor.userId, action: 'CANDIDATE_SUPPRESSED', entityType: 'DiscoveryCandidate', entityId: c.id, before: { status: c.status }, after: { status: 'SUPPRESSED' }, reason })
  })
}

export { loadCandidateForUpdate, requireDisplayPolicy, hasLocationData }
