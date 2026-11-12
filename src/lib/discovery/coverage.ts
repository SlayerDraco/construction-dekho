import type { SqlExecutor } from '../directory/sql-executor'
import { areaHasCoordinates, boundingBox, circleContains } from './geo'
import type { SourceConfig, SourcePolicy } from './policy'
import type { GeoArea } from './types'

export interface CoverageRow {
  id: string; geoKey: string; pincode: string | null; locality: string | null; city: string | null; district: string | null; state: string | null
  latitude: number | null; longitude: number | null; resolutionQuality: string; radiusKm: number; categoryId: string; dataSourceId: string
  status: 'PENDING' | 'RUNNING' | 'SUCCEEDED' | 'FAILED' | 'CANCELLED'
  lastAttemptAt: Date | null; lastSuccessAt: Date | null; nextRefreshAt: Date | null; resultsTruncated: boolean
  candidateCount: number; acceptedCount: number; rejectedCount: number; reviewCount: number; duplicateCount: number
  errorCode: string | null; errorMessage: string | null; updatedAt: Date
}

const ts = (d: Date) => d.toISOString()
/** After a failed or cancelled attempt, automatic triggers wait this long before trying the same coverage again. */
export const FAILURE_COOLDOWN_MS = 60 * 60 * 1000
const MAX_CONTAINING_RADIUS_KM = 400

export type CoverageState = 'FRESH' | 'STALE' | 'MISSING' | 'IN_PROGRESS' | 'FAILED_RECENTLY'

export interface CoverageEvaluation {
  state: CoverageState
  coverageId: string | null
  /** Set when FRESH coverage came from a wider/nearby area rather than an exact match. */
  reusedFromCoverageId: string | null
  lastSuccessAt: Date | null
  nextRefreshAt: Date | null
  resultsTruncated: boolean
}

export async function getOrCreateCoverage(
  exec: SqlExecutor, a: { area: GeoArea; radiusKm: number; categoryId: string; dataSourceId: string }
): Promise<CoverageRow> {
  await exec.run(
    `INSERT INTO "discovery_coverages" ("id","geoKey","pincode","locality","city","district","state","latitude","longitude","resolutionQuality","radiusKm","categoryId","dataSourceId","status","createdAt","updatedAt")
     VALUES (gen_random_uuid()::text,$1,$2,$3,$4,$5,$6,$7,$8,$9::"GeoResolutionQuality",$10,$11,$12,'PENDING',(now() AT TIME ZONE 'UTC'),(now() AT TIME ZONE 'UTC'))
     ON CONFLICT ("geoKey","radiusKm","categoryId","dataSourceId") DO NOTHING`,
    [a.area.geoKey, a.area.pincode, a.area.locality, a.area.city, a.area.district, a.area.state, a.area.latitude, a.area.longitude, a.area.resolutionQuality, a.radiusKm, a.categoryId, a.dataSourceId])
  const rows = await exec.all<CoverageRow>(
    `SELECT * FROM "discovery_coverages" WHERE "geoKey" = $1 AND "radiusKm" = $2 AND "categoryId" = $3 AND "dataSourceId" = $4 FOR UPDATE`,
    [a.area.geoKey, a.radiusKm, a.categoryId, a.dataSourceId])
  return rows[0]
}

/**
 * Do we already know this area? Order: active job, then an exact (or wider-radius) coverage row, then any fresh coverage whose
 * circle fully contains the requested circle. Coverage is an ESTIMATE: it says "a source was queried here at this time", never
 * "every business here has been found".
 */
export async function evaluateCoverage(
  exec: SqlExecutor,
  a: { area: GeoArea; radiusKm: number; categoryId: string; dataSourceId: string; now: Date }
): Promise<CoverageEvaluation> {
  const exact = await exec.all<CoverageRow & { activeJobs: number }>(
    `SELECT c.*, (SELECT count(*)::int FROM "discovery_jobs" j WHERE j."coverageId" = c."id" AND j."status" IN ('QUEUED','RUNNING','PAUSED')) AS "activeJobs"
     FROM "discovery_coverages" c
     WHERE c."geoKey" = $1 AND c."categoryId" = $2 AND c."dataSourceId" = $3 AND c."radiusKm" >= $4
     ORDER BY c."radiusKm" ASC`, [a.area.geoKey, a.categoryId, a.dataSourceId, a.radiusKm])

  const none = (state: CoverageState, row?: CoverageRow): CoverageEvaluation => ({
    state, coverageId: row?.id ?? null, reusedFromCoverageId: null, lastSuccessAt: row?.lastSuccessAt ?? null, nextRefreshAt: row?.nextRefreshAt ?? null, resultsTruncated: row?.resultsTruncated ?? false,
  })

  const active = exact.find((r) => r.activeJobs > 0)
  if (active) return none('IN_PROGRESS', active)

  const fresh = exact.find((r) => r.status === 'SUCCEEDED' && r.nextRefreshAt && r.nextRefreshAt.getTime() > a.now.getTime())
  if (fresh) return none('FRESH', fresh)

  const failedRecently = exact.find((r) => (r.status === 'FAILED' || r.status === 'CANCELLED') && a.now.getTime() - r.updatedAt.getTime() < FAILURE_COOLDOWN_MS)
  if (failedRecently) return none('FAILED_RECENTLY', failedRecently)

  // A wider or neighbouring coverage may already include this circle.
  if (areaHasCoordinates(a.area)) {
    const bb = boundingBox({ latitude: a.area.latitude, longitude: a.area.longitude }, MAX_CONTAINING_RADIUS_KM)
    const near = await exec.all<CoverageRow>(
      `SELECT * FROM "discovery_coverages"
       WHERE "categoryId" = $1 AND "dataSourceId" = $2 AND "status" = 'SUCCEEDED' AND "nextRefreshAt" > $3::timestamp
         AND "latitude" BETWEEN $4 AND $5 AND "longitude" BETWEEN $6 AND $7 AND "radiusKm" >= $8
       LIMIT 50`, [a.categoryId, a.dataSourceId, ts(a.now), bb.minLat, bb.maxLat, bb.minLng, bb.maxLng, a.radiusKm])
    const outer = near.find((r) => r.latitude !== null && r.longitude !== null && circleContains(
      { latitude: r.latitude, longitude: r.longitude, radiusKm: r.radiusKm }, { latitude: a.area.latitude as number, longitude: a.area.longitude as number, radiusKm: a.radiusKm }))
    if (outer) return { ...none('FRESH', outer), reusedFromCoverageId: outer.id }
  }

  const stale = exact.find((r) => r.status === 'SUCCEEDED')
  return stale ? none('STALE', stale) : none('MISSING', exact[0])
}

/** When coverage should next be refreshed: the source's refresh interval, never later than its retention limit. */
export function computeNextRefresh(now: Date, config: Pick<SourceConfig, 'refreshIntervalDays'>, policy: Pick<SourcePolicy, 'maxRetentionDays'>): Date {
  const days = policy.maxRetentionDays ? Math.min(config.refreshIntervalDays, policy.maxRetentionDays) : config.refreshIntervalDays
  return new Date(now.getTime() + days * 86_400_000)
}

export interface CoveragePlanItem {
  categoryId: string
  dataSourceId: string
  sourceKey: string
  evaluation: CoverageEvaluation
}

export async function planCoverage(
  exec: SqlExecutor,
  a: { area: GeoArea; radiusKm: number; categoryIds: string[]; sources: { dataSourceId: string; sourceKey: string }[]; now: Date }
): Promise<CoveragePlanItem[]> {
  const out: CoveragePlanItem[] = []
  for (const categoryId of a.categoryIds) {
    for (const s of a.sources) {
      out.push({ categoryId, dataSourceId: s.dataSourceId, sourceKey: s.sourceKey, evaluation: await evaluateCoverage(exec, { area: a.area, radiusKm: a.radiusKm, categoryId, dataSourceId: s.dataSourceId, now: a.now }) })
    }
  }
  return out
}
