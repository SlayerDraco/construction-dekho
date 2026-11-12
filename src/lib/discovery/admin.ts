import { DirectoryError } from '../directory/errors'
import type { SqlExecutor } from '../directory/sql-executor'
import type { AdapterRegistry } from './adapters/registry'
import { writeAudit } from './audit'
import { planCoverage, type CoverageEvaluation } from './coverage'
import { findDuplicates } from './dedupe'
import { resolvePincode } from './geo'
import { canRunSource, loadSourceConfig, loadSourcePolicy } from './policy'
import { reevaluateCandidate } from './pipeline'
import { loadRunnableSources, requestDiscovery, type TriggerResult } from './trigger'
import type { GeoArea } from './types'

const ts = (d: Date) => d.toISOString()
const pageOf = (page: number, limit: number) => ({ limit, offset: (page - 1) * limit })

// ---------------------------------------------------------------------------------------------------------------------
// Overview
// ---------------------------------------------------------------------------------------------------------------------

export async function getOverview(exec: SqlExecutor, now: Date) {
  const n = ts(now)
  const countBy = async (sql: string, params: unknown[] = []) => Object.fromEntries((await exec.all<{ k: string; n: number }>(sql, params)).map((r) => [r.k, r.n]))
  const [candidates, jobs, coverage] = await Promise.all([
    countBy(`SELECT "status"::text AS k, count(*)::int AS n FROM "discovery_candidates" GROUP BY 1`),
    countBy(`SELECT "status"::text AS k, count(*)::int AS n FROM "discovery_jobs" GROUP BY 1`),
    countBy(`SELECT "status"::text AS k, count(*)::int AS n FROM "discovery_coverages" GROUP BY 1`),
  ])
  const one = async <T>(sql: string, params: unknown[] = []) => (await exec.all<T>(sql, params))[0]
  const listings = await one<{ published: number; demo: number; verified: number }>(
    `SELECT count(*) FILTER (WHERE "listingStatus" = 'PUBLISHED')::int AS published, count(*) FILTER (WHERE "listingStatus" = 'PUBLISHED' AND "isFixture")::int AS demo,
            count(*) FILTER (WHERE "listingStatus" = 'PUBLISHED' AND "verificationStatus" = 'VERIFIED')::int AS verified FROM "business_listings"`)
  const review = await one<{ duplicates: number; unmapped: number }>(
    `SELECT count(*) FILTER (WHERE "duplicateBand" IN ('HIGH','MEDIUM'))::int AS duplicates, count(*) FILTER (WHERE 'UNMAPPED_CATEGORY' = ANY("decisionCodes"))::int AS unmapped
     FROM "discovery_candidates" WHERE "status" = 'NEEDS_REVIEW'`)
  const coverageByLocation = await exec.all<{ location: string; total: number; fresh: number; stale: number; failed: number; running: number }>(
    `SELECT COALESCE("pincode", "city", "geoKey") AS location, count(*)::int AS total,
            count(*) FILTER (WHERE "status" = 'SUCCEEDED' AND "nextRefreshAt" > $1::timestamp)::int AS fresh,
            count(*) FILTER (WHERE "status" = 'SUCCEEDED' AND "nextRefreshAt" <= $1::timestamp)::int AS stale,
            count(*) FILTER (WHERE "status" IN ('FAILED','CANCELLED'))::int AS failed,
            count(*) FILTER (WHERE "status" IN ('PENDING','RUNNING'))::int AS running
     FROM "discovery_coverages" GROUP BY COALESCE("pincode", "city", "geoKey") ORDER BY total DESC LIMIT 10`, [n])
  const coverageByCategory = await exec.all<{ category: string; slug: string; locations: number }>(
    `SELECT c."name" AS category, c."slug", count(DISTINCT cv."geoKey")::int AS locations FROM "discovery_coverages" cv JOIN "business_categories" c ON c."id" = cv."categoryId"
     WHERE cv."status" = 'SUCCEEDED' GROUP BY c."name", c."slug" ORDER BY locations DESC, c."name" LIMIT 10`)
  const usage = await exec.all<{ sourceKey: string; requestsToday: number; requestsTotal: number; errors: number; rateLimited: number; results: number; costPaise: number; costUnknown: number }>(
    `SELECT s."key" AS "sourceKey",
            count(l."id") FILTER (WHERE l."requestedAt" >= date_trunc('day', $1::timestamp))::int AS "requestsToday", count(l."id")::int AS "requestsTotal",
            count(l."id") FILTER (WHERE l."ok" = false)::int AS errors, count(l."id") FILTER (WHERE l."errorClass" = 'RATE_LIMITED')::int AS "rateLimited",
            COALESCE(sum(l."resultCount"), 0)::int AS results, COALESCE(sum(l."costPaise"), 0)::int AS "costPaise", count(l."id") FILTER (WHERE l."costPaise" IS NULL)::int AS "costUnknown"
     FROM "business_data_sources" s LEFT JOIN "discovery_request_logs" l ON l."dataSourceId" = s."id"
     WHERE EXISTS (SELECT 1 FROM "discovery_source_configs" c WHERE c."dataSourceId" = s."id") GROUP BY s."key" ORDER BY s."key"`, [n])
  const recentFailures = await exec.all<{ id: string; sourceKey: string; category: string; status: string; errorClass: string | null; lastError: string | null; finishedAt: Date | null }>(
    `SELECT j."id", s."key" AS "sourceKey", c."name" AS category, j."status"::text AS status, j."errorClass"::text AS "errorClass", j."lastError", j."finishedAt"
     FROM "discovery_jobs" j JOIN "business_data_sources" s ON s."id" = j."dataSourceId" JOIN "business_categories" c ON c."id" = j."categoryId"
     WHERE j."status" IN ('FAILED','DEAD') ORDER BY j."updatedAt" DESC LIMIT 5`)
  const expired = await one<{ n: number }>(`SELECT count(*)::int AS n FROM "business_field_provenance" WHERE "retainUntil" IS NOT NULL AND "retainUntil" < $1::timestamp`, [n])
  const spend = usage.reduce((s, u) => s + u.costPaise, 0)
  return {
    candidates, jobs, coverage, listings, review, coverageByLocation, coverageByCategory, usage, recentFailures,
    provenanceExpired: expired.n,
    // Cost is reported only where a source reported it. Unknown is never turned into an estimate.
    externalSpend: { knownPaise: spend, requestsWithUnknownCost: usage.reduce((s, u) => s + u.costUnknown, 0), note: 'Only costs reported by a source are counted. The demo fixture source is ₹0.' },
  }
}

// ---------------------------------------------------------------------------------------------------------------------
// Jobs and coverage lists
// ---------------------------------------------------------------------------------------------------------------------

export async function listJobs(exec: SqlExecutor, f: { status?: string; sourceKey?: string; page: number; limit: number }) {
  const params: unknown[] = []
  const w: string[] = []
  if (f.status) { params.push(f.status); w.push(`j."status" = $${params.length}::"DiscoveryJobStatus"`) }
  if (f.sourceKey) { params.push(f.sourceKey); w.push(`s."key" = $${params.length}`) }
  const where = w.length ? `WHERE ${w.join(' AND ')}` : ''
  const base = `FROM "discovery_jobs" j JOIN "business_data_sources" s ON s."id" = j."dataSourceId" JOIN "business_categories" c ON c."id" = j."categoryId" JOIN "discovery_coverages" cv ON cv."id" = j."coverageId" ${where}`
  const total = (await exec.all<{ n: number }>(`SELECT count(*)::int AS n ${base}`, params))[0].n
  const { limit, offset } = pageOf(f.page, f.limit)
  const rows = await exec.all(
    `SELECT j."id", j."status"::text AS status, j."trigger"::text AS trigger, j."priority", j."attempts", j."maxAttempts", j."runAfter", j."pagesDone", j."recordsSeen", j."errorClass"::text AS "errorClass",
            j."lastError", j."startedAt", j."finishedAt", j."createdAt", s."key" AS "sourceKey", c."name" AS category, cv."pincode", cv."city", cv."radiusKm", cv."resolutionQuality"::text AS "resolutionQuality"
     ${base} ORDER BY j."createdAt" DESC, j."id" LIMIT ${limit} OFFSET ${offset}`, params)
  return { jobs: rows, total, page: f.page, totalPages: Math.max(1, Math.ceil(total / f.limit)) }
}

export async function getJobDetail(exec: SqlExecutor, jobId: string) {
  const job = (await exec.all(
    `SELECT j.*, j."status"::text AS status, j."trigger"::text AS trigger, j."errorClass"::text AS "errorClass", s."key" AS "sourceKey", c."name" AS category,
            cv."pincode", cv."city", cv."state", cv."radiusKm", cv."resolutionQuality"::text AS "resolutionQuality", cv."resultsTruncated"
     FROM "discovery_jobs" j JOIN "business_data_sources" s ON s."id" = j."dataSourceId" JOIN "business_categories" c ON c."id" = j."categoryId" JOIN "discovery_coverages" cv ON cv."id" = j."coverageId"
     WHERE j."id" = $1`, [jobId]))[0]
  if (!job) throw new DirectoryError(404, 'Job not found', 'NOT_FOUND')
  const events = await exec.all(`SELECT "id","level","event","message","data","createdAt" FROM "discovery_job_events" WHERE "jobId" = $1 ORDER BY "createdAt" DESC, "id" LIMIT 200`, [jobId])
  const requests = await exec.all(
    `SELECT "requestedAt","durationMs","ok","httpStatus","resultCount","fieldMask","costPaise","errorClass"::text AS "errorClass","errorMessage" FROM "discovery_request_logs" WHERE "jobId" = $1 ORDER BY "requestedAt" DESC LIMIT 50`, [jobId])
  const outcomes = await exec.all(`SELECT "status"::text AS status, count(*)::int AS n FROM "discovery_candidates" WHERE "jobId" = $1 GROUP BY 1`, [jobId])
  return { job, events, requests, outcomes }
}

export async function listCoverage(exec: SqlExecutor, f: { pincode?: string; categoryId?: string; status?: string; page: number; limit: number }) {
  const params: unknown[] = []
  const w: string[] = []
  if (f.pincode) { params.push(f.pincode); w.push(`cv."pincode" = $${params.length}`) }
  if (f.categoryId) { params.push(f.categoryId); w.push(`cv."categoryId" = $${params.length}`) }
  if (f.status) { params.push(f.status); w.push(`cv."status" = $${params.length}::"DiscoveryCoverageStatus"`) }
  const where = w.length ? `WHERE ${w.join(' AND ')}` : ''
  const base = `FROM "discovery_coverages" cv JOIN "business_categories" c ON c."id" = cv."categoryId" JOIN "business_data_sources" s ON s."id" = cv."dataSourceId" ${where}`
  const total = (await exec.all<{ n: number }>(`SELECT count(*)::int AS n ${base}`, params))[0].n
  const { limit, offset } = pageOf(f.page, f.limit)
  const rows = await exec.all(
    `SELECT cv."id", cv."geoKey", cv."pincode", cv."city", cv."state", cv."radiusKm", cv."resolutionQuality"::text AS "resolutionQuality", cv."status"::text AS status, cv."lastAttemptAt", cv."lastSuccessAt", cv."nextRefreshAt",
            cv."resultsTruncated", cv."candidateCount", cv."acceptedCount", cv."rejectedCount", cv."reviewCount", cv."duplicateCount", cv."errorCode", cv."errorMessage",
            c."name" AS category, c."slug" AS "categorySlug", s."key" AS "sourceKey"
     ${base} ORDER BY cv."updatedAt" DESC, cv."id" LIMIT ${limit} OFFSET ${offset}`, params)
  return { coverage: rows, total, page: f.page, totalPages: Math.max(1, Math.ceil(total / f.limit)) }
}

// ---------------------------------------------------------------------------------------------------------------------
// Candidates
// ---------------------------------------------------------------------------------------------------------------------

export async function listCandidates(exec: SqlExecutor, f: { status?: string; sourceKey?: string; categoryId?: string; band?: string; pincode?: string; q?: string; page: number; limit: number }) {
  const params: unknown[] = []
  const w: string[] = []
  const add = (v: unknown) => { params.push(v); return `$${params.length}` }
  if (f.status) w.push(`c."status" = ${add(f.status)}::"DiscoveryCandidateStatus"`)
  if (f.sourceKey) w.push(`s."key" = ${add(f.sourceKey)}`)
  if (f.categoryId) w.push(`${add(f.categoryId)} = ANY(c."categoryIds")`)
  if (f.band) w.push(`c."duplicateBand" = ${add(f.band)}::"DuplicateBand"`)
  if (f.pincode) w.push(`c."pincode" = ${add(f.pincode)}`)
  if (f.q) w.push(`c."name" ILIKE ${add(`%${f.q.replace(/[\\%_]/g, (m) => `\\${m}`)}%`)}`)
  const base = `FROM "discovery_candidates" c JOIN "business_data_sources" s ON s."id" = c."dataSourceId" ${w.length ? `WHERE ${w.join(' AND ')}` : ''}`
  const total = (await exec.all<{ n: number }>(`SELECT count(*)::int AS n ${base}`, params))[0].n
  const { limit, offset } = pageOf(f.page, f.limit)
  const rows = await exec.all<Record<string, any> & { categoryIds: string[] }>( // eslint-disable-line @typescript-eslint/no-explicit-any
    `SELECT c."id", c."externalId", c."status"::text AS status, c."name", c."phone", c."website", c."city", c."pincode", c."locality", c."distanceKm", c."qualityScore", c."decisionCodes", c."decisionReason",
            c."duplicateBand"::text AS "duplicateBand", c."duplicateScore", c."isFixture", c."categoryIds", c."sourceCategories", c."publishedBusinessId", c."createdAt", c."decidedAt", c."decidedBy", s."key" AS "sourceKey"
     ${base} ORDER BY (c."status" = 'NEEDS_REVIEW') DESC, c."createdAt" DESC, c."id" LIMIT ${limit} OFFSET ${offset}`, params)
  const ids = Array.from(new Set(rows.flatMap((r) => r.categoryIds)))
  const names = ids.length ? await exec.all<{ id: string; name: string }>(`SELECT "id","name" FROM "business_categories" WHERE "id" = ANY($1::text[])`, [ids]) : []
  const nameOf = new Map(names.map((x) => [x.id, x.name]))
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return { candidates: rows.map((r): Record<string, any> => ({ ...r, categories: r.categoryIds.map((id) => ({ id, name: nameOf.get(id) ?? id })) })), total, page: f.page, totalPages: Math.max(1, Math.ceil(total / f.limit)) }
}

export async function getCandidateDetail(exec: SqlExecutor, candidateId: string) {
  const c = (await exec.all<{ id: string; dataSourceId: string; status: string; categoryIds: string[]; publishedBusinessId: string | null; name: string | null; categoryNames?: string[]; coverageId: string | null; jobId: string | null; externalId: string; latitude: number | null; longitude: number | null; normalizedName: string | null; phoneNormalized: string | null; websiteDomain: string | null; pincode: string | null; addressLine1: string | null; locality: string | null }>(
    `SELECT c.*, c."status"::text AS status, c."duplicateBand"::text AS "duplicateBand", s."key" AS "sourceKey" FROM "discovery_candidates" c JOIN "business_data_sources" s ON s."id" = c."dataSourceId" WHERE c."id" = $1`, [candidateId]))[0]
  if (!c) throw new DirectoryError(404, 'Candidate not found', 'NOT_FOUND')

  const source = await exec.all(
    `SELECT "key","name","kind","policyReviewStatus"::text AS "policyReviewStatus","permittedFields","publicDisplayAllowed","imagesAllowed","licenceBasis","attributionText","maxRetentionDays" FROM "business_data_sources" WHERE "id" = $1`, [c.dataSourceId])
  const categories = c.categoryIds.length ? await exec.all(`SELECT "id","name","slug" FROM "business_categories" WHERE "id" = ANY($1::text[])`, [c.categoryIds]) : []

  // Duplicates are recomputed live so the reviewer sees the current state of the directory, with side-by-side detail.
  const report = c.status === 'NEEDS_REVIEW' ? await findDuplicates(exec, {
    dataSourceId: c.dataSourceId, externalId: c.externalId, candidateId: c.id, name: c.name, normalizedName: c.normalizedName, phoneNormalized: c.phoneNormalized,
    websiteDomain: c.websiteDomain, pincode: c.pincode, addressLine1: c.addressLine1, locality: c.locality, latitude: c.latitude, longitude: c.longitude }) : null
  const bizIds = report?.matches.filter((m) => m.kind === 'BUSINESS').map((m) => m.id) ?? []
  const candIds = report?.matches.filter((m) => m.kind === 'CANDIDATE').map((m) => m.id) ?? []
  const bizs = bizIds.length ? await exec.all<{ id: string }>(
    `SELECT b."id", b."name", b."phone", b."website", b."isFixture", b."listingStatus"::text AS "listingStatus", b."verificationStatus"::text AS "verificationStatus", l."city", l."locality", l."pincode", l."latitude", l."longitude"
     FROM "business_listings" b LEFT JOIN LATERAL (SELECT * FROM "business_locations" x WHERE x."businessId" = b."id" ORDER BY x."isPrimary" DESC LIMIT 1) l ON true WHERE b."id" = ANY($1::text[])`, [bizIds]) : []
  const cands = candIds.length ? await exec.all<{ id: string }>(`SELECT "id","name","phone","website","city","locality","pincode","latitude","longitude" FROM "discovery_candidates" WHERE "id" = ANY($1::text[])`, [candIds]) : []
  const duplicates = (report?.matches ?? []).map((m) => ({ ...m, record: (m.kind === 'BUSINESS' ? bizs : cands).find((x) => x.id === m.id) ?? null }))

  const provenance = c.publishedBusinessId ? {
    sourceRecords: await exec.all(`SELECT sr."id", s."key" AS "sourceKey", sr."externalId", sr."status"::text AS status, sr."obtainedAt", sr."lastCheckedAt", sr."retainUntil" FROM "business_source_records" sr JOIN "business_data_sources" s ON s."id" = sr."dataSourceId" WHERE sr."businessId" = $1`, [c.publishedBusinessId]),
    fields: await exec.all(`SELECT p."fieldName", s."key" AS "sourceKey", p."origin"::text AS origin, p."displayPolicy"::text AS "displayPolicy", p."obtainedAt", p."retainUntil" FROM "business_field_provenance" p JOIN "business_data_sources" s ON s."id" = p."dataSourceId" WHERE p."businessId" = $1 ORDER BY p."fieldName"`, [c.publishedBusinessId]),
  } : null
  const history = await exec.all(
    `SELECT a."id", a."action", a."reason", a."before", a."after", a."createdAt", u."fullName" AS "actorName" FROM "business_audit_logs" a LEFT JOIN "users" u ON u."id" = a."actorId"
     WHERE a."entityType" = 'DiscoveryCandidate' AND a."entityId" = $1 ORDER BY a."createdAt" DESC`, [candidateId])
  const policy = source[0] as { publicDisplayAllowed: boolean; policyReviewStatus: string }
  return {
    candidate: c, source: source[0], categories, duplicates, provenance, history,
    actions: {
      canApprove: c.status === 'NEEDS_REVIEW' && !!c.name && c.categoryIds.length > 0 && policy.publicDisplayAllowed && policy.policyReviewStatus === 'APPROVED',
      canReject: c.status === 'NEEDS_REVIEW', canSuppress: c.status === 'NEEDS_REVIEW' || c.status === 'REJECTED',
      canMerge: c.status === 'NEEDS_REVIEW' && policy.publicDisplayAllowed, canEdit: c.status === 'NEEDS_REVIEW',
    },
  }
}

// ---------------------------------------------------------------------------------------------------------------------
// Sources and policy
// ---------------------------------------------------------------------------------------------------------------------

export async function listSources(exec: SqlExecutor, registry: AdapterRegistry, now: Date) {
  const rows = await exec.all<{ key: string }>(`SELECT s."key" FROM "business_data_sources" s JOIN "discovery_source_configs" c ON c."dataSourceId" = s."id" ORDER BY s."key"`)
  const usage = new Map((await getOverview(exec, now)).usage.map((u) => [u.sourceKey, u]))
  const out = []
  for (const r of rows) {
    const policy = (await loadSourcePolicy(exec, r.key))!
    const config = (await loadSourceConfig(exec, policy.dataSourceId))!
    const adapter = registry.get(config.adapterKey)
    const availability = adapter ? adapter.availability() : { available: false, reason: `Adapter "${config.adapterKey}" is not registered` }
    const extra = (await exec.all<{ notes: string | null; rateLimitNotes: string | null; deletionObligations: string | null; policyReviewedAt: Date | null; licenceUrl: string | null }>(
      `SELECT "notes","rateLimitNotes","deletionObligations","policyReviewedAt","licenceUrl" FROM "business_data_sources" WHERE "id" = $1`, [policy.dataSourceId]))[0]
    out.push({ policy: { ...policy, ...extra }, config, adapter: adapter ? { key: adapter.descriptor.key, name: adapter.descriptor.name, attribution: adapter.descriptor.attribution ?? null } : null, availability, gate: canRunSource(policy, config, now), usage: usage.get(r.key) ?? null })
  }
  return out
}

export async function updateSourceConfig(exec: SqlExecutor, sourceKey: string, patch: Record<string, unknown>, actorId: string, now: Date) {
  return exec.transaction(async (tx) => {
    const policy = await loadSourcePolicy(tx, sourceKey)
    const before = policy ? await loadSourceConfig(tx, policy.dataSourceId) : null
    if (!policy || !before) throw new DirectoryError(404, 'Source not found', 'NOT_FOUND')
    const sets: string[] = []
    const params: unknown[] = [policy.dataSourceId]
    for (const k of ['enabled', 'maxConcurrency', 'requestsPerMinute', 'dailyRequestQuota', 'maxPagesPerJob', 'pageSize', 'refreshIntervalDays', 'maxAttempts'] as const) {
      if (k in patch) { params.push(patch[k]); sets.push(`"${k}" = $${params.length}`) }
    }
    if (patch.clearPause) sets.push(`"pausedUntil" = NULL, "pausedReason" = NULL, "consecutiveFailures" = 0`)
    params.push(actorId, ts(now)); sets.push(`"updatedById" = $${params.length - 1}`, `"updatedAt" = $${params.length}::timestamp`)
    await tx.run(`UPDATE "discovery_source_configs" SET ${sets.join(', ')} WHERE "dataSourceId" = $1`, params)
    const after = await loadSourceConfig(tx, policy.dataSourceId)
    await writeAudit(tx, { actorId, action: 'SOURCE_CONFIG_CHANGED', entityType: 'DiscoverySourceConfig', entityId: policy.dataSourceId, before, after, reason: sourceKey })
    return after
  })
}

/** The human policy review. Approving an external source is what allows it to run; it is audited with the reviewer's notes. */
export async function reviewSourcePolicy(
  exec: SqlExecutor, sourceKey: string, review: { status: 'APPROVED' | 'BLOCKED' | 'NEEDS_HUMAN_REVIEW'; notes: string; publicDisplayAllowed?: boolean; permittedFields?: string[] }, actorId: string, now: Date
) {
  return exec.transaction(async (tx) => {
    const before = await loadSourcePolicy(tx, sourceKey)
    if (!before) throw new DirectoryError(404, 'Source not found', 'NOT_FOUND')
    // Reviewer notes are appended so the original registry notes are never lost.
    const sets = [`"policyReviewStatus" = $2::"SourcePolicyReviewStatus"`, `"policyReviewedAt" = $3::timestamp`, `"notes" = CASE WHEN "notes" IS NULL THEN $4 ELSE "notes" || E'\n' || $4 END`, `"updatedAt" = $3::timestamp`]
    // Approval is what makes a source usable; blocking makes it unusable. (Runtime on/off is the separate config.enabled switch.)
    if (review.status === 'APPROVED') sets.push(`"isActive" = true`)
    if (review.status === 'BLOCKED') sets.push(`"isActive" = false`)
    const params: unknown[] = [before.dataSourceId, review.status, ts(now), `[Review ${ts(now).slice(0, 10)}] ${review.notes}`]
    if (review.publicDisplayAllowed !== undefined) { params.push(review.publicDisplayAllowed); sets.push(`"publicDisplayAllowed" = $${params.length}`) }
    if (review.permittedFields) { params.push(review.permittedFields); sets.push(`"permittedFields" = $${params.length}::text[]`) }
    await tx.run(`UPDATE "business_data_sources" SET ${sets.join(', ')} WHERE "id" = $1`, params)
    const after = await loadSourcePolicy(tx, sourceKey)
    await writeAudit(tx, { actorId, action: 'SOURCE_POLICY_REVIEWED', entityType: 'BusinessDataSource', entityId: before.dataSourceId,
      before: { status: before.policyReviewStatus, isActive: before.isActive, publicDisplayAllowed: before.publicDisplayAllowed, permittedFields: before.permittedFields },
      after: { status: after?.policyReviewStatus, isActive: after?.isActive, publicDisplayAllowed: after?.publicDisplayAllowed, permittedFields: after?.permittedFields }, reason: review.notes })
    return after
  })
}

// ---------------------------------------------------------------------------------------------------------------------
// Category mappings for source category codes
// ---------------------------------------------------------------------------------------------------------------------

function mappingKeyFor(registry: AdapterRegistry, adapterKey: string, fallback: string) {
  return registry.get(adapterKey)?.descriptor.mappingSourceKey ?? fallback
}

export async function listUnmappedSourceCategories(exec: SqlExecutor, registry: AdapterRegistry, sourceKey: string) {
  const policy = await loadSourcePolicy(exec, sourceKey)
  const config = policy ? await loadSourceConfig(exec, policy.dataSourceId) : null
  if (!policy || !config) throw new DirectoryError(404, 'Source not found', 'NOT_FOUND')
  const mappingKey = mappingKeyFor(registry, config.adapterKey, sourceKey)
  const rows = await exec.all<{ code: string; candidates: number }>(
    `SELECT u."code", count(*)::int AS candidates FROM "discovery_candidates" c, LATERAL unnest(c."sourceCategories") AS u("code")
     WHERE c."dataSourceId" = $1 AND c."status" = 'NEEDS_REVIEW'
       AND NOT EXISTS (SELECT 1 FROM "business_category_external_mappings" m WHERE m."sourceKey" = $2 AND m."externalCode" = u."code")
     GROUP BY u."code" ORDER BY candidates DESC, u."code"`, [policy.dataSourceId, mappingKey])
  const irrelevant = registry.get(config.adapterKey)?.descriptor.irrelevantCategoryCodes ?? []
  return { sourceKey, mappingSourceKey: mappingKey, unmapped: rows.map((r) => ({ ...r, knownIrrelevant: irrelevant.includes(r.code) })) }
}

export async function addCategoryMapping(
  exec: SqlExecutor, registry: AdapterRegistry, m: { sourceKey: string; externalCode: string; categoryId: string; label?: string }, actorId: string, now: Date
) {
  return exec.transaction(async (tx) => {
    const policy = await loadSourcePolicy(tx, m.sourceKey)
    const config = policy ? await loadSourceConfig(tx, policy.dataSourceId) : null
    if (!policy || !config) throw new DirectoryError(404, 'Source not found', 'NOT_FOUND')
    const cat = await tx.all(`SELECT 1 FROM "business_categories" WHERE "id" = $1 AND "isActive"`, [m.categoryId])
    if (!cat.length) throw new DirectoryError(400, 'Category does not exist or is inactive', 'INVALID_CATEGORY')
    const mappingKey = mappingKeyFor(registry, config.adapterKey, m.sourceKey)
    const created = await tx.run(
      `INSERT INTO "business_category_external_mappings" ("id","categoryId","sourceKey","externalCode","externalLabel") VALUES (gen_random_uuid()::text,$1,$2,$3,$4)
       ON CONFLICT ("categoryId","sourceKey","externalCode") DO NOTHING`, [m.categoryId, mappingKey, m.externalCode, m.label ?? null])
    await writeAudit(tx, { actorId, action: 'CATEGORY_MAPPING_ADDED', entityType: 'BusinessCategory', entityId: m.categoryId, after: { sourceKey: mappingKey, externalCode: m.externalCode, created: created === 1 } })
    // Pending candidates carrying this code now map; they stay in review for an administrator to decide.
    const pending = await tx.all<{ id: string }>(`SELECT "id" FROM "discovery_candidates" WHERE "dataSourceId" = $1 AND "status" = 'NEEDS_REVIEW' AND $2 = ANY("sourceCategories")`, [policy.dataSourceId, m.externalCode])
    for (const p of pending) await reevaluateCandidate(tx, p.id, now)
    return { created: created === 1, reevaluated: pending.length }
  })
}

// ---------------------------------------------------------------------------------------------------------------------
// Discovery preview / start
// ---------------------------------------------------------------------------------------------------------------------

async function resolveArea(exec: SqlExecutor, a: { pincode?: string; houseId?: string }): Promise<{ area: GeoArea; houseId: string | null }> {
  if (a.houseId) {
    const h = (await exec.all<{ pincode: string | null; city: string | null; state: string | null }>(`SELECT "pincode","city","state" FROM "houses" WHERE "id" = $1`, [a.houseId]))[0]
    if (!h) throw new DirectoryError(404, 'Project not found', 'NOT_FOUND')
    return { area: await resolvePincode(exec, a.pincode ?? h.pincode, { city: h.city, state: h.state }), houseId: a.houseId }
  }
  return { area: await resolvePincode(exec, a.pincode), houseId: null }
}

export interface DiscoveryPreview {
  geo: GeoArea
  radiusKm: number
  sources: { sourceKey: string; runnable: boolean; reason: string | null }[]
  items: { categoryId: string; categoryName: string; sourceKey: string; state: CoverageEvaluation['state'] | 'NO_MAPPING'; wouldEnqueue: boolean; lastSuccessAt: Date | null }[]
}

/** What would happen, without doing it: resolved location, which sources can run (and why not), and coverage state per category. */
export async function previewDiscovery(exec: SqlExecutor, registry: AdapterRegistry, a: { pincode?: string; houseId?: string; radiusKm: number; categoryIds: string[]; sourceKeys?: string[] }, now: Date): Promise<DiscoveryPreview> {
  const { area } = await resolveArea(exec, a)
  const all = await listSources(exec, registry, now)
  const runnable = (await loadRunnableSources(exec, registry, now)).filter((s) => !a.sourceKeys || a.sourceKeys.includes(s.sourceKey))
  const sources = all.filter((s) => !a.sourceKeys || a.sourceKeys.includes(s.policy.key)).map((s) => ({
    sourceKey: s.policy.key, runnable: runnable.some((r) => r.sourceKey === s.policy.key),
    reason: runnable.some((r) => r.sourceKey === s.policy.key) ? null : (!s.gate.ok ? s.gate.reason : !s.availability.available ? s.availability.reason ?? 'Unavailable' : 'Not runnable'),
  }))
  const names = new Map((await exec.all<{ id: string; name: string }>(`SELECT "id","name" FROM "business_categories" WHERE "id" = ANY($1::text[])`, [a.categoryIds])).map((c) => [c.id, c.name]))
  const mapped = new Set((await exec.all<{ categoryId: string; sourceKey: string }>(`SELECT DISTINCT "categoryId","sourceKey" FROM "business_category_external_mappings" WHERE "categoryId" = ANY($1::text[])`, [a.categoryIds])).map((m) => `${m.categoryId}|${m.sourceKey}`))
  const items: DiscoveryPreview['items'] = []
  if (area.resolutionQuality !== 'UNRESOLVED') {
    for (const s of runnable) {
      const adapterKey = registry.get(s.adapterKey)?.descriptor.mappingSourceKey ?? s.sourceKey
      const cats = a.categoryIds.filter((c) => mapped.has(`${c}|${adapterKey}`))
      for (const c of a.categoryIds.filter((c) => !cats.includes(c))) items.push({ categoryId: c, categoryName: names.get(c) ?? c, sourceKey: s.sourceKey, state: 'NO_MAPPING', wouldEnqueue: false, lastSuccessAt: null })
      const plan = await planCoverage(exec, { area, radiusKm: a.radiusKm, categoryIds: cats, sources: [{ dataSourceId: s.dataSourceId, sourceKey: s.sourceKey }], now })
      for (const p of plan) items.push({ categoryId: p.categoryId, categoryName: names.get(p.categoryId) ?? p.categoryId, sourceKey: p.sourceKey, state: p.evaluation.state, wouldEnqueue: p.evaluation.state === 'MISSING' || p.evaluation.state === 'STALE', lastSuccessAt: p.evaluation.lastSuccessAt })
    }
  }
  return { geo: area, radiusKm: a.radiusKm, sources, items }
}

export async function startDiscovery(exec: SqlExecutor, registry: AdapterRegistry, a: { pincode?: string; houseId?: string; radiusKm: number; categoryIds: string[]; sourceKeys?: string[] }, actorId: string, now: Date): Promise<TriggerResult> {
  const { area, houseId } = await resolveArea(exec, a)
  const result = await requestDiscovery(exec, registry, { area, radiusKm: a.radiusKm, categoryIds: a.categoryIds, trigger: 'ADMIN', priority: 10, houseId, requestedById: actorId, now, sourceKeys: a.sourceKeys })
  await writeAudit(exec, { actorId, action: 'DISCOVERY_STARTED', entityType: 'DiscoveryCoverage', after: { geoKey: area.geoKey, resolutionQuality: area.resolutionQuality, radiusKm: result.radiusKm, categories: a.categoryIds.length, counts: result.counts, status: result.status } })
  return result
}
