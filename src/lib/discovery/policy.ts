import type { SqlExecutor } from '../directory/sql-executor'
import type { NormalizedCandidate } from './normalize'

/** What the registry (business_data_sources) says about a source. Policy is data, reviewed by a human. */
export interface SourcePolicy {
  dataSourceId: string
  key: string
  name: string
  kind: 'INTERNAL' | 'FIXTURE' | 'EXTERNAL_API' | 'OPEN_DATA' | string
  isActive: boolean
  policyReviewStatus: 'NEEDS_HUMAN_REVIEW' | 'APPROVED' | 'BLOCKED'
  permittedFields: string[]
  publicDisplayAllowed: boolean
  imagesAllowed: boolean
  maxRetentionDays: number | null
  licenceBasis: string | null
  attributionText: string | null
  isFixture: boolean
}

/** Admin-controllable runtime settings (discovery_source_configs). */
export interface SourceConfig {
  dataSourceId: string
  adapterKey: string
  enabled: boolean
  maxConcurrency: number
  requestsPerMinute: number
  dailyRequestQuota: number | null
  maxPagesPerJob: number
  pageSize: number
  refreshIntervalDays: number
  maxAttempts: number
  consecutiveFailures: number
  pausedUntil: Date | null
  pausedReason: string | null
}

export async function loadSourcePolicy(exec: SqlExecutor, key: string): Promise<SourcePolicy | null> {
  const rows = await exec.all<Omit<SourcePolicy, 'isFixture' | 'dataSourceId'> & { id: string }>(
    `SELECT "id","key","name","kind","isActive","policyReviewStatus"::text AS "policyReviewStatus","permittedFields","publicDisplayAllowed","imagesAllowed","maxRetentionDays","licenceBasis","attributionText"
     FROM "business_data_sources" WHERE "key" = $1`, [key])
  const r = rows[0]
  return r ? { ...r, dataSourceId: r.id, isFixture: r.kind === 'FIXTURE' } : null
}

export async function loadSourcePolicyById(exec: SqlExecutor, id: string): Promise<SourcePolicy | null> {
  const rows = await exec.all<{ key: string }>(`SELECT "key" FROM "business_data_sources" WHERE "id" = $1`, [id])
  return rows[0] ? loadSourcePolicy(exec, rows[0].key) : null
}

export async function loadSourceConfig(exec: SqlExecutor, dataSourceId: string): Promise<SourceConfig | null> {
  const rows = await exec.all<SourceConfig>(
    `SELECT "dataSourceId","adapterKey","enabled","maxConcurrency","requestsPerMinute","dailyRequestQuota","maxPagesPerJob","pageSize","refreshIntervalDays","maxAttempts","consecutiveFailures","pausedUntil","pausedReason"
     FROM "discovery_source_configs" WHERE "dataSourceId" = $1`, [dataSourceId])
  return rows[0] ?? null
}

export type RunGate = { ok: true } | { ok: false; code: string; reason: string }

/**
 * May this source run at all? External and open-data sources need an explicit human policy approval.
 * Internal/fixture sources are approved by definition in their registry rows.
 */
export function canRunSource(policy: SourcePolicy, config: SourceConfig | null, now: Date): RunGate {
  if (!policy.isActive) return { ok: false, code: 'SOURCE_INACTIVE', reason: 'Source is inactive in the registry.' }
  if (policy.policyReviewStatus === 'BLOCKED') return { ok: false, code: 'POLICY_BLOCKED', reason: 'Source policy is BLOCKED.' }
  if (policy.policyReviewStatus !== 'APPROVED') return { ok: false, code: 'POLICY_REVIEW_REQUIRED', reason: 'Source policy has not been approved by a human reviewer.' }
  if (!config) return { ok: false, code: 'SOURCE_NOT_CONFIGURED', reason: 'No discovery configuration exists for this source.' }
  if (!config.enabled) return { ok: false, code: 'SOURCE_DISABLED', reason: 'Source is disabled.' }
  if (config.pausedUntil && config.pausedUntil.getTime() > now.getTime()) {
    return { ok: false, code: 'SOURCE_PAUSED', reason: config.pausedReason ?? 'Source is temporarily paused.' }
  }
  return { ok: true }
}

/** Public display is a hard requirement for publication; storage permission is enforced separately by field. */
export function canDisplayPublicly(policy: SourcePolicy): boolean {
  return policy.isActive && policy.policyReviewStatus === 'APPROVED' && policy.publicDisplayAllowed
}

export function fieldPermitted(policy: SourcePolicy, field: string): boolean {
  return policy.permittedFields.includes('*') || policy.permittedFields.includes(field)
}

export function canStoreRawPayload(policy: SourcePolicy): boolean {
  return policy.permittedFields.includes('*')
}

/**
 * Removes everything the policy does not permit us to PERSIST. The external id is always kept (it is an identifier,
 * not content) so the record can be recognised and suppressed later.
 */
export function applyFieldPolicy(n: NormalizedCandidate, policy: SourcePolicy): { candidate: NormalizedCandidate; stripped: string[] } {
  const stripped: string[] = []
  const out: NormalizedCandidate = { ...n }
  // Only fields that actually carried data are reported as stripped.
  const strip = (field: string, present: boolean, clear: () => void) => { if (!fieldPermitted(policy, field)) { clear(); if (present) stripped.push(field) } }

  strip('name', !!n.name, () => { out.name = null; out.normalizedName = null })
  strip('description', !!n.description, () => { out.description = null })
  strip('phone', !!n.phone, () => { out.phone = null; out.phoneNormalized = null })
  strip('website', !!n.website, () => { out.website = null; out.websiteDomain = null })
  strip('address', !!(n.addressLine1 || n.locality || n.city || n.district || n.state || n.pincode), () => { out.addressLine1 = null; out.locality = null; out.city = null; out.district = null; out.state = null; out.pincode = null })
  strip('location', n.latitude !== null, () => { out.latitude = null; out.longitude = null })
  strip('categories', n.sourceCategories.length > 0, () => { out.sourceCategories = [] })
  if (!canStoreRawPayload(policy)) out.payload = null
  return { candidate: out, stripped }
}

export function retainUntil(policy: SourcePolicy, fetchedAt: Date): Date | null {
  return policy.maxRetentionDays ? new Date(fetchedAt.getTime() + policy.maxRetentionDays * 86_400_000) : null
}
