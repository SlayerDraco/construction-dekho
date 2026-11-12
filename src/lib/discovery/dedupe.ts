import type { SqlExecutor } from '../directory/sql-executor'
import { boundingBox, haversineKm } from './geo'
import { addressSimilarity, addressTokens, nameSimilarity, normalizeName, normalizePhone, normalizeWebsite } from './normalize'
import type { DuplicateBand } from './types'

/** What we compare. Built from a candidate or from an existing listing. */
export interface DedupeSubject {
  id: string
  name: string | null
  phoneNormalized: string | null
  websiteDomain: string | null
  pincode: string | null
  addressTokens: string[]
  latitude: number | null
  longitude: number | null
}

export interface DuplicateEvidence {
  phoneMatch: boolean
  domainMatch: boolean
  nameSimilarity: number
  distanceKm: number | null
  samePincode: boolean
  addressSimilarity: number
}

export interface DuplicateScore { band: DuplicateBand; score: number; evidence: DuplicateEvidence }

/**
 * Pure matching rules.
 *
 * HARD RULE: similar names alone never exceed LOW. A name match only counts when corroborated by proximity, address, phone or website.
 *   HIGH   - strong identity (phone/website + a name or location signal) or near-identical name at (almost) the same spot.
 *   MEDIUM - a single strong identifier on its own, or a near-identical name in the same PIN/very close.
 *   LOW    - names look alike, nothing else supports it.
 */
export function scoreDuplicate(a: DedupeSubject, b: DedupeSubject): DuplicateScore {
  const sim = nameSimilarity(a.name, b.name)
  const phoneMatch = !!a.phoneNormalized && a.phoneNormalized === b.phoneNormalized
  const domainMatch = !!a.websiteDomain && a.websiteDomain === b.websiteDomain
  const dist = a.latitude !== null && a.longitude !== null && b.latitude !== null && b.longitude !== null
    ? haversineKm({ latitude: a.latitude, longitude: a.longitude }, { latitude: b.latitude, longitude: b.longitude }) : null
  const samePin = !!a.pincode && a.pincode === b.pincode
  const addr = addressSimilarity(a.addressTokens, b.addressTokens)
  const evidence: DuplicateEvidence = { phoneMatch, domainMatch, nameSimilarity: Math.round(sim * 100) / 100, distanceKm: dist === null ? null : Math.round(dist * 1000) / 1000, samePincode: samePin, addressSimilarity: Math.round(addr * 100) / 100 }

  const close = dist !== null && dist <= 0.5
  const veryClose = dist !== null && dist <= 0.15
  const nearby = dist !== null && dist <= 1

  let band: DuplicateBand = 'NONE'
  if (phoneMatch && (sim >= 0.5 || close || (samePin && addr >= 0.5))) band = 'HIGH'
  else if (domainMatch && (sim >= 0.5 || close)) band = 'HIGH'
  else if (sim >= 0.85 && (veryClose || (samePin && addr >= 0.7))) band = 'HIGH'
  else if (phoneMatch || domainMatch) band = 'MEDIUM'
  else if (sim >= 0.85 && (samePin || nearby)) band = 'MEDIUM'
  else if (sim >= 0.6 && veryClose && addr >= 0.5) band = 'MEDIUM'
  else if (sim >= 0.6) band = 'LOW'

  const score = Math.min(1, (phoneMatch ? 0.45 : 0) + (domainMatch ? 0.3 : 0) + sim * 0.25 + (dist === null ? 0 : Math.max(0, 0.2 * (1 - Math.min(dist, 1)))) + (samePin ? 0.05 : 0) + addr * 0.15)
  return { band, score: Math.round(score * 100) / 100, evidence }
}

const RANK: Record<DuplicateBand, number> = { NONE: 0, LOW: 1, MEDIUM: 2, HIGH: 3 }
export const bandAtLeast = (band: DuplicateBand, min: DuplicateBand) => RANK[band] >= RANK[min]

export interface DuplicateMatch extends DuplicateScore {
  kind: 'BUSINESS' | 'CANDIDATE'
  id: string
  name: string | null
}

export interface DuplicateReport {
  /** Highest band across all matches. */
  band: DuplicateBand
  score: number
  /** Same source + same external id already attached to a business. Safe to auto-link. */
  sourceIdMatch: { businessId: string } | null
  matches: DuplicateMatch[]
  pendingCandidateMatch: boolean
  /** Best matching existing listing (not a candidate), when band is MEDIUM or HIGH. */
  bestBusinessId: string | null
}

export interface DedupeInput {
  dataSourceId: string
  externalId: string
  candidateId?: string
  name: string | null
  normalizedName: string | null
  phoneNormalized: string | null
  websiteDomain: string | null
  pincode: string | null
  addressLine1: string | null
  locality: string | null
  latitude: number | null
  longitude: number | null
}

const subjectOf = (i: DedupeInput, id: string): DedupeSubject => ({
  id, name: i.name, phoneNormalized: i.phoneNormalized, websiteDomain: i.websiteDomain, pincode: i.pincode,
  addressTokens: addressTokens(i.addressLine1, i.locality), latitude: i.latitude, longitude: i.longitude,
})

const PROXIMITY_BOX_KM = 1.5
const MAX_PROXIMITY_ROWS = 60

/**
 * Finds likely duplicates using INDEXED lookups only: source id, phone/domain/name+PIN keys, and a bounded bounding-box
 * on business_locations. There is no scan of the listings table.
 */
export async function findDuplicates(exec: SqlExecutor, input: DedupeInput): Promise<DuplicateReport> {
  const me = subjectOf(input, input.candidateId ?? 'new')

  // 1. Same source record already attached to a business: identity, not a guess.
  const sr = await exec.all<{ businessId: string | null }>(
    `SELECT "businessId" FROM "business_source_records" WHERE "dataSourceId" = $1 AND "externalId" = $2`, [input.dataSourceId, input.externalId])
  const sourceIdMatch = sr[0]?.businessId ? { businessId: sr[0].businessId } : null

  // 2. Candidate business ids from indexed keys and proximity.
  const ids = new Set<string>()
  if (sourceIdMatch) ids.add(sourceIdMatch.businessId)
  const keyClauses: string[] = []
  const keyParams: unknown[] = []
  const addKey = (type: string, value: string | null) => { if (value) { keyParams.push(type, value); keyClauses.push(`("keyType" = $${keyParams.length - 1}::"DedupeKeyType" AND "keyValue" = $${keyParams.length})`) } }
  addKey('PHONE', input.phoneNormalized)
  addKey('DOMAIN', input.websiteDomain)
  if (input.normalizedName && input.pincode) addKey('NAME_PIN', `${input.normalizedName}|${input.pincode}`)
  if (keyClauses.length) {
    const rows = await exec.all<{ businessId: string }>(`SELECT DISTINCT "businessId" FROM "business_dedupe_keys" WHERE ${keyClauses.join(' OR ')} LIMIT 100`, keyParams)
    rows.forEach((r) => ids.add(r.businessId))
  }
  if (input.latitude !== null && input.longitude !== null) {
    const bb = boundingBox({ latitude: input.latitude, longitude: input.longitude }, PROXIMITY_BOX_KM)
    const rows = await exec.all<{ businessId: string }>(
      `SELECT DISTINCT "businessId" FROM "business_locations" WHERE "latitude" BETWEEN $1 AND $2 AND "longitude" BETWEEN $3 AND $4 LIMIT ${MAX_PROXIMITY_ROWS}`,
      [bb.minLat, bb.maxLat, bb.minLng, bb.maxLng])
    rows.forEach((r) => ids.add(r.businessId))
  }

  const matches: DuplicateMatch[] = []
  if (ids.size) {
    const list = [...ids]
    const biz = await exec.all<{ id: string; name: string; phone: string | null; website: string | null; latitude: number | null; longitude: number | null; pincode: string | null; addressLine1: string | null; locality: string | null }>(
      `SELECT b."id", b."name", b."phone", b."website", l."latitude", l."longitude", l."pincode", l."addressLine1", l."locality"
       FROM "business_listings" b
       LEFT JOIN LATERAL (SELECT * FROM "business_locations" x WHERE x."businessId" = b."id" ORDER BY x."isPrimary" DESC, x."createdAt" LIMIT 1) l ON true
       WHERE b."id" = ANY($1::text[]) AND b."listingStatus" <> 'REMOVED'`, [list])
    const keys = await exec.all<{ businessId: string; keyType: string; keyValue: string }>(
      `SELECT "businessId","keyType"::text AS "keyType","keyValue" FROM "business_dedupe_keys" WHERE "businessId" = ANY($1::text[]) AND "keyType" IN ('PHONE','DOMAIN')`, [list])
    for (const b of biz) {
      const k = keys.filter((x) => x.businessId === b.id)
      const subject: DedupeSubject = {
        id: b.id, name: b.name,
        phoneNormalized: k.find((x) => x.keyType === 'PHONE')?.keyValue ?? normalizePhone(b.phone),
        websiteDomain: k.find((x) => x.keyType === 'DOMAIN')?.keyValue ?? normalizeWebsite(b.website)?.domain ?? null,
        pincode: b.pincode, addressTokens: addressTokens(b.addressLine1, b.locality), latitude: b.latitude, longitude: b.longitude,
      }
      const s = scoreDuplicate(me, subject)
      if (s.band !== 'NONE') matches.push({ ...s, kind: 'BUSINESS', id: b.id, name: b.name })
    }
  }

  // 3. Other candidates still awaiting review (indexed columns on discovery_candidates).
  let pendingCandidateMatch = false
  const cClauses: string[] = []
  const cParams: unknown[] = [input.candidateId ?? '00000000-0000-0000-0000-000000000000']
  const addC = (col: string, v: string | null) => { if (v) { cParams.push(v); cClauses.push(`"${col}" = $${cParams.length}`) } }
  addC('phoneNormalized', input.phoneNormalized)
  addC('websiteDomain', input.websiteDomain)
  if (input.normalizedName && input.pincode) { cParams.push(input.normalizedName, input.pincode); cClauses.push(`("normalizedName" = $${cParams.length - 1} AND "pincode" = $${cParams.length})`) }
  if (cClauses.length) {
    const cands = await exec.all<{ id: string; name: string | null; phoneNormalized: string | null; websiteDomain: string | null; pincode: string | null; addressLine1: string | null; locality: string | null; latitude: number | null; longitude: number | null }>(
      `SELECT "id","name","phoneNormalized","websiteDomain","pincode","addressLine1","locality","latitude","longitude"
       FROM "discovery_candidates" WHERE "status" = 'NEEDS_REVIEW' AND "id" <> $1 AND (${cClauses.join(' OR ')}) LIMIT 25`, cParams)
    for (const c of cands) {
      const s = scoreDuplicate(me, { id: c.id, name: c.name, phoneNormalized: c.phoneNormalized, websiteDomain: c.websiteDomain, pincode: c.pincode, addressTokens: addressTokens(c.addressLine1, c.locality), latitude: c.latitude, longitude: c.longitude })
      if (s.band === 'MEDIUM' || s.band === 'HIGH') { pendingCandidateMatch = true; matches.push({ ...s, kind: 'CANDIDATE', id: c.id, name: c.name }) }
    }
  }

  matches.sort((a, b) => RANK[b.band] - RANK[a.band] || b.score - a.score)
  const top = matches[0]
  const bestBiz = matches.find((m) => m.kind === 'BUSINESS' && bandAtLeast(m.band, 'MEDIUM'))
  return {
    band: top?.band ?? 'NONE', score: top?.score ?? 0, sourceIdMatch, matches: matches.slice(0, 5),
    pendingCandidateMatch, bestBusinessId: bestBiz?.id ?? null,
  }
}

/** Keeps the indexed identity keys of a listing current. Called whenever a listing is created or enriched. */
export async function upsertDedupeKeys(
  exec: SqlExecutor, businessId: string, f: { phone?: string | null; website?: string | null; name?: string | null; pincode?: string | null }
): Promise<number> {
  const rows: { type: string; value: string }[] = []
  const phone = normalizePhone(f.phone)
  if (phone) rows.push({ type: 'PHONE', value: phone })
  const dom = normalizeWebsite(f.website)?.domain
  if (dom) rows.push({ type: 'DOMAIN', value: dom })
  const n = normalizeName(f.name)
  if (n && f.pincode) rows.push({ type: 'NAME_PIN', value: `${n}|${f.pincode}` })
  if (!rows.length) return 0
  return exec.run(
    `INSERT INTO "business_dedupe_keys" ("id","businessId","keyType","keyValue")
     SELECT gen_random_uuid()::text, $1, m.type::"DedupeKeyType", m.value FROM jsonb_to_recordset($2::jsonb) AS m(type text, value text)
     ON CONFLICT ("businessId","keyType","keyValue") DO NOTHING`, [businessId, JSON.stringify(rows)])
}
