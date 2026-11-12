import type { SqlExecutor } from '../directory/sql-executor'
import type { AdapterRegistry } from './adapters/registry'
import { planCoverage, type CoverageState } from './coverage'
import { resolvePincode } from './geo'
import { canRunSource, loadSourceConfig, loadSourcePolicy, type SourceConfig, type SourcePolicy } from './policy'
import { enqueueDiscoveryJob } from './queue'
import { DEFAULT_RADIUS_KM, MAX_RADIUS_KM, type GeoArea, type JobTrigger } from './types'

export interface RunnableSource { dataSourceId: string; sourceKey: string; adapterKey: string; mappingKey: string; config: SourceConfig; policy: SourcePolicy }

/** Sources that may run right now: enabled, policy-approved, adapter registered and available. Nothing else is ever queued. */
export async function loadRunnableSources(exec: SqlExecutor, registry: AdapterRegistry, now: Date): Promise<RunnableSource[]> {
  const rows = await exec.all<{ key: string }>(
    `SELECT s."key" FROM "business_data_sources" s JOIN "discovery_source_configs" c ON c."dataSourceId" = s."id" WHERE c."enabled" ORDER BY s."key"`)
  const out: RunnableSource[] = []
  for (const r of rows) {
    const policy = await loadSourcePolicy(exec, r.key)
    if (!policy) continue
    const config = await loadSourceConfig(exec, policy.dataSourceId)
    const adapter = config ? registry.get(config.adapterKey) : null
    if (!config || !adapter || !canRunSource(policy, config, now).ok || !adapter.availability().available) continue
    out.push({ dataSourceId: policy.dataSourceId, sourceKey: policy.key, adapterKey: config.adapterKey, mappingKey: adapter.descriptor.mappingSourceKey, config, policy })
  }
  return out
}

export interface TriggerItem { categoryId: string; sourceKey: string; state: CoverageState | 'NO_MAPPING'; enqueued: boolean; jobId: string | null }
export interface TriggerResult {
  status: 'OK' | 'NO_LOCATION' | 'NO_SOURCES'
  geo: GeoArea | null
  radiusKm: number
  items: TriggerItem[]
  counts: { enqueued: number; fresh: number; inProgress: number; stale: number; failedRecently: number; noMapping: number }
}

const emptyCounts = () => ({ enqueued: 0, fresh: 0, inProgress: 0, stale: 0, failedRecently: 0, noMapping: 0 })

/**
 * Enqueues (never runs) discovery for the categories that are missing or stale at this location. Reuses fresh coverage.
 * Only indexed reads and a few inserts: cheap enough to call from a request, and it never waits on a source.
 */
export async function requestDiscovery(
  exec: SqlExecutor, registry: AdapterRegistry,
  a: { area: GeoArea; radiusKm?: number; categoryIds: string[]; trigger: JobTrigger; priority?: number; houseId?: string | null; requestedById?: string | null; now: Date; sourceKeys?: string[] }
): Promise<TriggerResult> {
  const radiusKm = Math.min(MAX_RADIUS_KM, Math.max(1, a.radiusKm ?? DEFAULT_RADIUS_KM))
  const counts = emptyCounts()
  if (a.area.resolutionQuality === 'UNRESOLVED') return { status: 'NO_LOCATION', geo: a.area, radiusKm, items: [], counts }

  let sources = await loadRunnableSources(exec, registry, a.now)
  if (a.sourceKeys) sources = sources.filter((s) => a.sourceKeys!.includes(s.sourceKey))
  if (!sources.length) return { status: 'NO_SOURCES', geo: a.area, radiusKm, items: [], counts }

  // A source can only search a category it has a mapping for.
  const mapped = await exec.all<{ categoryId: string; sourceKey: string }>(
    `SELECT DISTINCT m."categoryId", m."sourceKey" FROM "business_category_external_mappings" m WHERE m."categoryId" = ANY($1::text[]) AND m."sourceKey" = ANY($2::text[])`,
    [a.categoryIds, sources.map((s) => s.mappingKey)])
  const has = new Set(mapped.map((m) => `${m.categoryId}|${m.sourceKey}`))

  const items: TriggerItem[] = []
  for (const s of sources) {
    const cats = a.categoryIds.filter((c) => has.has(`${c}|${s.mappingKey}`))
    for (const c of a.categoryIds.filter((c) => !cats.includes(c))) { items.push({ categoryId: c, sourceKey: s.sourceKey, state: 'NO_MAPPING', enqueued: false, jobId: null }); counts.noMapping++ }
    const plan = await planCoverage(exec, { area: a.area, radiusKm, categoryIds: cats, sources: [{ dataSourceId: s.dataSourceId, sourceKey: s.sourceKey }], now: a.now })
    for (const p of plan) {
      const st = p.evaluation.state
      if (st === 'MISSING' || st === 'STALE') {
        const r = await enqueueDiscoveryJob(exec, {
          area: a.area, radiusKm, categoryId: p.categoryId, dataSourceId: p.dataSourceId, maxAttempts: s.config.maxAttempts, trigger: st === 'STALE' && a.trigger.startsWith('HOMEOWNER') ? 'SCHEDULED_REFRESH' : a.trigger,
          priority: a.priority ?? 0, houseId: a.houseId, requestedById: a.requestedById,
        }, a.now)
        if (r.created) counts.enqueued++; else counts.inProgress++
        if (st === 'STALE') counts.stale++
        items.push({ categoryId: p.categoryId, sourceKey: p.sourceKey, state: st, enqueued: r.created, jobId: r.jobId })
      } else {
        if (st === 'FRESH') counts.fresh++; else if (st === 'IN_PROGRESS') counts.inProgress++; else counts.failedRecently++
        items.push({ categoryId: p.categoryId, sourceKey: p.sourceKey, state: st, enqueued: false, jobId: null })
      }
    }
  }
  return { status: 'OK', geo: a.area, radiusKm, items, counts }
}

const DEFAULT_CATEGORIES_PER_TRIGGER = 12

/**
 * Project-driven trigger. Picks the most stage-relevant categories for the project's current stage as the FIRST to discover (a cost and
 * freshness priority only). It never limits what the homeowner can browse: every category stays accessible and is discovered on demand.
 */
export async function requestDiscoveryForHouse(
  exec: SqlExecutor, registry: AdapterRegistry, houseId: string,
  o: { now: Date; trigger?: JobTrigger; maxCategories?: number; radiusKm?: number; requestedById?: string | null }
): Promise<TriggerResult> {
  const house = (await exec.all<{ id: string; pincode: string | null; city: string | null; state: string | null }>(`SELECT "id","pincode","city","state" FROM "houses" WHERE "id" = $1`, [houseId]))[0]
  if (!house) return { status: 'NO_LOCATION', geo: null, radiusKm: o.radiusKm ?? DEFAULT_RADIUS_KM, items: [], counts: emptyCounts() }
  const area = await resolvePincode(exec, house.pincode, { city: house.city, state: house.state })

  const cats = await exec.all<{ id: string }>(
    `SELECT c."id" FROM "business_categories" c
     JOIN "business_category_stages" bcs ON bcs."categoryId" = c."id"
     WHERE c."isActive" AND c."parentId" IS NOT NULL
       AND bcs."stageId" = (
         SELECT hs."stageId" FROM "house_stages" hs JOIN "stages" s ON s."id" = hs."stageId" WHERE hs."houseId" = $1
         ORDER BY (CASE hs."status"::text WHEN 'IN_PROGRESS' THEN 0 WHEN 'NOT_STARTED' THEN 1 ELSE 2 END), s."displayOrder" LIMIT 1)
     ORDER BY bcs."relevance" DESC, c."displayOrder", c."name" LIMIT $2`, [houseId, o.maxCategories ?? DEFAULT_CATEGORIES_PER_TRIGGER])
  return requestDiscovery(exec, registry, { area, radiusKm: o.radiusKm, categoryIds: cats.map((c) => c.id), trigger: o.trigger ?? 'HOMEOWNER_PROJECT', houseId, requestedById: o.requestedById, now: o.now })
}
