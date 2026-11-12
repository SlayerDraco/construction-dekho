import type { SqlExecutor } from '../directory/sql-executor'
import type { AdapterRegistry } from './adapters/registry'
import { planCoverage, type CoverageState } from './coverage'
import { areaHasCoordinates, boundingBox, haversineKm, haversineSql } from './geo'
import { loadRunnableSources } from './trigger'
import type { GeoArea } from './types'

export interface SearchParams {
  area: GeoArea
  radiusKm: number
  categoryId?: string
  q?: string
  /** Ranking hint only. It reorders results; it never removes any. */
  stageId?: string
  includeDemo: boolean
  page: number
  limit: number
}

export interface SearchResultItem {
  id: string; slug: string; name: string; description: string | null; phone: string | null; website: string | null
  verificationStatus: string
  /** True for synthetic demo records. The UI must show a "Demo data" label. */
  isFixture: boolean
  dataLabel: 'DEMO_DATA' | null
  categories: { id: string; slug: string; name: string; isPrimary: boolean }[]
  location: { city: string | null; locality: string | null; pincode: string | null; latitude: number | null; longitude: number | null } | null
  distanceKm: number | null
  matchedBy: 'LOCATION' | 'SERVICE_AREA'
  stageRelevance: number
}

const MAX_CANDIDATE_ROWS = 500
const escapeLike = (s: string) => s.replace(/[\\%_]/g, (m) => `\\${m}`)

interface Row {
  id: string; slug: string; name: string; description: string | null; phone: string | null; website: string | null; verificationStatus: string; isFixture: boolean
  latitude: number | null; longitude: number | null; city: string | null; locality: string | null; pincode: string | null
  inServiceArea: boolean; stageRelevance: number
}

/**
 * Reads PUBLISHED listings for a location. Pure read: it never triggers or waits on discovery.
 * A listing matches when its physical location is within the radius (bounding-box prefilter on the indexed lat/lng, then exact
 * haversine) OR any of its service areas covers the searched location. Location and service area are separate on purpose.
 */
export async function searchDirectory(exec: SqlExecutor, p: SearchParams): Promise<{ results: SearchResultItem[]; total: number; page: number; totalPages: number; truncated: boolean }> {
  const params: unknown[] = []
  const add = (v: unknown) => { params.push(v); return `$${params.length}` }
  const where: string[] = [`b."listingStatus" = 'PUBLISHED'`]
  if (!p.includeDemo) where.push(`NOT b."isFixture"`)
  if (p.categoryId) where.push(`EXISTS (SELECT 1 FROM "business_listing_categories" lc WHERE lc."businessId" = b."id" AND lc."categoryId" = ${add(p.categoryId)})`)
  if (p.q) { const like = add(`%${escapeLike(p.q)}%`); where.push(`(b."name" ILIKE ${like} OR b."description" ILIKE ${like})`) }

  const a = p.area
  const saClauses = [`sa."areaType" = 'NATIONWIDE'`]
  if (a.pincode) saClauses.push(`(sa."areaType" = 'PINCODE' AND sa."pincode" = ${add(a.pincode)})`)
  if (a.locality) saClauses.push(`(sa."areaType" = 'LOCALITY' AND lower(sa."locality") = lower(${add(a.locality)}))`)
  if (a.city) saClauses.push(`(sa."areaType" = 'CITY' AND lower(sa."city") = lower(${add(a.city)}))`)
  if (a.district) saClauses.push(`(sa."areaType" = 'DISTRICT' AND lower(sa."district") = lower(${add(a.district)}))`)
  if (a.state) saClauses.push(`(sa."areaType" = 'STATE' AND lower(sa."state") = lower(${add(a.state)}))`)

  let locClause: string
  if (areaHasCoordinates(a)) {
    const bb = boundingBox({ latitude: a.latitude, longitude: a.longitude }, p.radiusKm)
    locClause = `(loc."latitude" BETWEEN ${add(bb.minLat)} AND ${add(bb.maxLat)} AND loc."longitude" BETWEEN ${add(bb.minLng)} AND ${add(bb.maxLng)})`
    const la = add(a.latitude), ln = add(a.longitude)
    saClauses.push(`(sa."areaType" = 'RADIUS' AND ${haversineSql('sa."centerLatitude"', 'sa."centerLongitude"', `${la}::float8`, `${ln}::float8`)} <= sa."radiusKm")`)
  } else {
    const bits: string[] = []
    if (a.pincode) bits.push(`loc."pincode" = ${add(a.pincode)}`)
    if (a.city) bits.push(`lower(loc."city") = lower(${add(a.city)})`)
    locClause = bits.length ? `(${bits.join(' OR ')})` : 'false'
  }
  const saExists = `EXISTS (SELECT 1 FROM "business_service_areas" sa WHERE sa."businessId" = b."id" AND (${saClauses.join(' OR ')}))`
  where.push(`(${locClause} OR ${saExists})`)

  const stage = p.stageId ? `COALESCE((SELECT max(bcs."relevance") FROM "business_listing_categories" lc JOIN "business_category_stages" bcs ON bcs."categoryId" = lc."categoryId" AND bcs."stageId" = ${add(p.stageId)} WHERE lc."businessId" = b."id"), 0)` : '0'

  const rows = await exec.all<Row>(
    `SELECT b."id", b."slug", b."name", b."description", b."phone", b."website", b."verificationStatus"::text AS "verificationStatus", b."isFixture",
            loc."latitude", loc."longitude", loc."city", loc."locality", loc."pincode", ${saExists} AS "inServiceArea", ${stage} AS "stageRelevance"
     FROM "business_listings" b
     LEFT JOIN LATERAL (SELECT * FROM "business_locations" x WHERE x."businessId" = b."id" ORDER BY x."isPrimary" DESC, x."createdAt" LIMIT 1) loc ON true
     WHERE ${where.join(' AND ')} LIMIT ${MAX_CANDIDATE_ROWS}`, params)

  const center = areaHasCoordinates(a) ? { latitude: a.latitude, longitude: a.longitude } : null
  const scored = rows.map((r) => {
    const distance = center && r.latitude !== null && r.longitude !== null ? haversineKm(center, { latitude: r.latitude, longitude: r.longitude }) : null
    const inLocation = center ? (distance !== null && distance <= p.radiusKm) : true
    return { r, distance, inLocation }
  }).filter(({ r, inLocation }) => r.inServiceArea || inLocation)
    .sort((x, y) => y.r.stageRelevance - x.r.stageRelevance || (x.distance ?? 1e9) - (y.distance ?? 1e9) || x.r.name.localeCompare(y.r.name))

  const total = scored.length
  const pageRows = scored.slice((p.page - 1) * p.limit, p.page * p.limit)
  const ids = pageRows.map(({ r }) => r.id)
  const cats = ids.length ? await exec.all<{ businessId: string; id: string; slug: string; name: string; isPrimary: boolean }>(
    `SELECT lc."businessId", c."id", c."slug", c."name", lc."isPrimary" FROM "business_listing_categories" lc JOIN "business_categories" c ON c."id" = lc."categoryId"
     WHERE lc."businessId" = ANY($1::text[]) ORDER BY lc."isPrimary" DESC, c."name"`, [ids]) : []

  return {
    results: pageRows.map(({ r, distance, inLocation }) => ({
      id: r.id, slug: r.slug, name: r.name, description: r.description, phone: r.phone, website: r.website, verificationStatus: r.verificationStatus,
      isFixture: r.isFixture, dataLabel: r.isFixture ? 'DEMO_DATA' as const : null,
      categories: cats.filter((c) => c.businessId === r.id).map(({ id, slug, name, isPrimary }) => ({ id, slug, name, isPrimary })),
      location: r.latitude !== null || r.city || r.pincode ? { city: r.city, locality: r.locality, pincode: r.pincode, latitude: r.latitude, longitude: r.longitude } : null,
      distanceKm: distance === null ? null : Math.round(distance * 10) / 10,
      matchedBy: inLocation && r.latitude !== null ? 'LOCATION' as const : 'SERVICE_AREA' as const,
      stageRelevance: r.stageRelevance,
    })),
    total, page: p.page, totalPages: Math.max(1, Math.ceil(total / p.limit)), truncated: rows.length >= MAX_CANDIDATE_ROWS,
  }
}

export type DiscoveryStatus = 'NOT_STARTED' | 'DISCOVERING' | 'COVERED' | 'REFRESHING' | 'UNAVAILABLE' | 'NO_SOURCES'

export interface CoverageSummary {
  status: DiscoveryStatus
  /** Coverage is an estimate of where we have looked, not a guarantee that every business was found. */
  message: string
  resolutionQuality: GeoArea['resolutionQuality']
  sources: { sourceKey: string; state: CoverageState; lastSuccessAt: Date | null; resultsTruncated: boolean }[]
}

/** Read-only status for a location and one category, used by the homeowner UI to explain what is happening. */
export async function coverageSummary(exec: SqlExecutor, registry: AdapterRegistry, a: { area: GeoArea; radiusKm: number; categoryId: string; now: Date }): Promise<CoverageSummary> {
  const sources = await loadRunnableSources(exec, registry, a.now)
  if (!sources.length) return { status: 'NO_SOURCES', message: 'Local discovery is not active right now. Showing businesses we already have.', resolutionQuality: a.area.resolutionQuality, sources: [] }
  const plan = await planCoverage(exec, { area: a.area, radiusKm: a.radiusKm, categoryIds: [a.categoryId], sources: sources.map((s) => ({ dataSourceId: s.dataSourceId, sourceKey: s.sourceKey })), now: a.now })
  const items = plan.map((p) => ({ sourceKey: p.sourceKey, state: p.evaluation.state, lastSuccessAt: p.evaluation.lastSuccessAt, resultsTruncated: p.evaluation.resultsTruncated }))
  const states = items.map((i) => i.state)
  let status: DiscoveryStatus, message: string
  if (states.includes('IN_PROGRESS')) { status = 'DISCOVERING'; message = 'We are looking for more businesses in your area. New results may appear shortly.' }
  else if (states.every((s) => s === 'FRESH')) { status = 'COVERED'; message = 'We have searched your area recently. Results may still be incomplete.' }
  else if (states.includes('STALE') || states.includes('MISSING')) { status = states.includes('STALE') && !states.includes('MISSING') ? 'REFRESHING' : 'NOT_STARTED'; message = 'We will look for more businesses in your area shortly.' }
  else { status = 'UNAVAILABLE'; message = 'We could not search for more businesses just now. Showing what we already have.' }
  return { status, message, resolutionQuality: a.area.resolutionQuality, sources: items }
}
