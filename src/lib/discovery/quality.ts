import { haversineKm, areaHasCoordinates } from './geo'
import type { NormalizedCandidate } from './normalize'
import type { DuplicateBand, GeoArea } from './types'

export const AUTO_PUBLISH_MIN_SCORE = 70
export const REJECT_BELOW_SCORE = 35

export type GeoRelevance = 'WITHIN_RADIUS' | 'AREA_MATCH' | 'UNKNOWN' | 'OUTSIDE'

const ieq = (a: string | null | undefined, b: string | null | undefined) => !!a && !!b && a.trim().toLowerCase() === b.trim().toLowerCase()

/**
 * Is this candidate relevant to the area being searched? Uses distance when both sides have coordinates,
 * otherwise administrative-area matching. Never invents a distance.
 */
export function evaluateGeoRelevance(n: Pick<NormalizedCandidate, 'latitude' | 'longitude' | 'pincode' | 'city' | 'state'>, area: GeoArea, radiusKm: number): { relevance: GeoRelevance; distanceKm: number | null } {
  if (areaHasCoordinates(area) && n.latitude !== null && n.longitude !== null) {
    const d = haversineKm({ latitude: area.latitude, longitude: area.longitude }, { latitude: n.latitude, longitude: n.longitude })
    return { relevance: d <= radiusKm ? 'WITHIN_RADIUS' : 'OUTSIDE', distanceKm: Math.round(d * 10) / 10 }
  }
  if (area.pincode && n.pincode && area.pincode === n.pincode) return { relevance: 'AREA_MATCH', distanceKm: null }
  if (ieq(n.city, area.city) && (!area.state || !n.state || ieq(n.state, area.state))) return { relevance: 'AREA_MATCH', distanceKm: null }
  if (n.state && area.state && !ieq(n.state, area.state)) return { relevance: 'OUTSIDE', distanceKm: null }
  return { relevance: 'UNKNOWN', distanceKm: null }
}

export interface QualityBreakdown { identity: number; category: number; geography: number; contact: number; address: number; sourceTrust: number; total: number }

const TRUST: Record<string, number> = { INTERNAL: 10, EXTERNAL_API: 8, OPEN_DATA: 7, FIXTURE: 6 }

/** Deterministic 0-100 internal score. It is NOT shown to homeowners and is not a rating. */
export function scoreCandidate(
  n: Pick<NormalizedCandidate, 'name' | 'phoneNormalized' | 'website' | 'pincode' | 'locality' | 'addressLine1' | 'city'>,
  ctx: { mappedCategoryCount: number; geo: GeoRelevance; sourceKind: string }
): QualityBreakdown {
  const name = n.name?.trim() ?? ''
  const identity = !name ? 0 : /^[\d\W]+$/.test(name) ? 0 : name.length < 3 ? 8 : 25
  const category = ctx.mappedCategoryCount > 0 ? 20 : 0
  const geography = { WITHIN_RADIUS: 20, AREA_MATCH: 14, UNKNOWN: 5, OUTSIDE: 0 }[ctx.geo]
  const contact = (n.phoneNormalized ? 8 : 0) + (n.website ? 7 : 0)
  const address = (n.pincode ? 4 : 0) + (n.locality || n.addressLine1 ? 4 : 0) + (n.city ? 2 : 0)
  const sourceTrust = TRUST[ctx.sourceKind] ?? 4
  const total = Math.min(100, identity + category + geography + contact + address + sourceTrust)
  return { identity, category, geography, contact, address, sourceTrust, total }
}

export interface DecisionInput {
  name: string | null
  categoryIds: string[]
  /** True when the source gave categories and every one is on the adapter's "not construction" list. */
  allCategoriesIrrelevant: boolean
  geo: GeoRelevance
  /** The searched area has coordinates, so a candidate's distance CAN be verified. A text-only area match is then not enough to auto-publish. */
  geoVerifiable: boolean
  quality: number
  dup: { band: DuplicateBand; sourceIdMatch: boolean; pendingCandidateMatch: boolean }
  canDisplay: boolean
  canAutoPublish: boolean
  hasContact: boolean
  hasAddress: boolean
}

export interface Decision { action: 'PUBLISH' | 'REVIEW' | 'REJECT' | 'LINK'; codes: string[]; reason: string }

/**
 * Hybrid publication rules, in priority order. Auto-publish happens only when EVERY gate passes; anything uncertain goes to
 * admin review; invalid, irrelevant, out-of-area or impermissible candidates are rejected. A published listing is never verified.
 */
export function decide(i: DecisionInput): Decision {
  // Policy first: if the source forbids display, that is the reason, even when its policy also stripped the name.
  if (!i.canDisplay) return { action: 'REJECT', codes: ['POLICY_NO_PUBLIC_DISPLAY'], reason: 'The source policy does not permit public display.' }
  if (!i.name) return { action: 'REJECT', codes: ['NO_IDENTITY'], reason: 'No usable business name.' }
  if (i.allCategoriesIrrelevant) return { action: 'REJECT', codes: ['IRRELEVANT_CATEGORY'], reason: 'Not a construction-related business.' }
  if (i.geo === 'OUTSIDE') return { action: 'REJECT', codes: ['OUTSIDE_AREA'], reason: 'Outside the searched area.' }
  if (i.dup.sourceIdMatch) return { action: 'LINK', codes: ['SOURCE_ID_MATCH'], reason: 'Already known from the same source.' }
  if (i.quality < REJECT_BELOW_SCORE) return { action: 'REJECT', codes: ['LOW_QUALITY'], reason: `Quality score ${i.quality} is below ${REJECT_BELOW_SCORE}.` }

  const codes: string[] = []
  if (i.categoryIds.length === 0) codes.push('UNMAPPED_CATEGORY')
  if (i.dup.band === 'HIGH') codes.push('DUPLICATE_HIGH')
  else if (i.dup.band === 'MEDIUM') codes.push('DUPLICATE_MEDIUM')
  if (i.dup.pendingCandidateMatch) codes.push('DUPLICATE_PENDING_CANDIDATE')
  if (i.geo === 'UNKNOWN') codes.push('GEO_UNCERTAIN')
  else if (i.geo === 'AREA_MATCH' && i.geoVerifiable) codes.push('GEO_NOT_VERIFIED')
  if (!i.hasContact) codes.push('NO_CONTACT')
  if (!i.hasAddress) codes.push('NO_ADDRESS')
  if (i.quality < AUTO_PUBLISH_MIN_SCORE) codes.push('BELOW_AUTO_THRESHOLD')
  if (!i.canAutoPublish) codes.push('SOURCE_NOT_AUTOPUBLISHABLE')

  if (codes.length === 0) return { action: 'PUBLISH', codes: ['AUTO_PUBLISH_ELIGIBLE'], reason: 'Meets every automatic publication criterion.' }
  return { action: 'REVIEW', codes, reason: 'Needs administrator review.' }
}
