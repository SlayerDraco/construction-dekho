import { db, getRegistry, scheduleAfterResponse } from './http'
import { requestDiscovery } from './trigger'
import { runWorkerTick } from './worker'
import type { GeoArea } from './types'

/** Search-driven discovery for ONE category, enqueued and run strictly after the response. */
export function requestDiscoveryForCategoryInBackground(a: { area: GeoArea; radiusKm: number; categoryId: string; houseId: string | null; userId: string }): void {
  scheduleAfterResponse(async () => {
    const r = await requestDiscovery(db(), getRegistry(), { area: a.area, radiusKm: a.radiusKm, categoryIds: [a.categoryId], trigger: 'HOMEOWNER_SEARCH', priority: 5, houseId: a.houseId, requestedById: a.userId, now: new Date() })
    if (r.counts.enqueued > 0 && process.env.DISCOVERY_INLINE_WORKER !== 'false') await runWorkerTick(db(), { registry: getRegistry(), maxJobs: 3, budgetMs: 20_000 })
  })
}
