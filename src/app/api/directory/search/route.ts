import { NextResponse } from 'next/server'
import { requireHouseAccess } from '@/lib/auth'
import { resolvePincode } from '@/lib/discovery/geo'
import { db, getRegistry, guardUser, isResponse, parseQuery, safe } from '@/lib/discovery/http'
import { directorySearchSchema } from '@/lib/discovery/schemas'
import { coverageSummary, searchDirectory } from '@/lib/discovery/search'
import { requestDiscoveryForCategoryInBackground } from '@/lib/discovery/search-trigger'

const showDemo = () => process.env.DIRECTORY_SHOW_DEMO_DATA === 'true' || (process.env.DIRECTORY_SHOW_DEMO_DATA !== 'false' && process.env.NODE_ENV !== 'production')

/**
 * Homeowner directory search. Returns what we already have IMMEDIATELY (a pure read). If coverage for the chosen category is
 * missing or stale, discovery is enqueued after the response and the reply says so. Every category is searchable at every stage;
 * `stage` only reorders. Demo (fixture) records are always labelled and can be hidden with DIRECTORY_SHOW_DEMO_DATA=false.
 */
export const GET = safe(async (req) => {
  const g = await guardUser('search', 60)
  if (isResponse(g)) return g
  const q = parseQuery(directorySearchSchema, req)
  const exec = db()

  let hint: { city: string | null; state: string | null } = { city: null, state: null }
  let pincode: string | null | undefined = q.pincode
  let stageId: string | undefined
  if (q.houseId) {
    const access = await requireHouseAccess(q.houseId, 'house:read')
    if (access.error) return access.error
    const h = (await exec.all<{ pincode: string | null; city: string | null; state: string | null }>(`SELECT "pincode","city","state" FROM "houses" WHERE "id" = $1`, [q.houseId]))[0]
    if (!h) return NextResponse.json({ error: 'Project not found' }, { status: 404 })
    hint = h
    pincode = q.pincode ?? h.pincode
    stageId = (await exec.all<{ stageId: string }>(
      `SELECT hs."stageId" FROM "house_stages" hs JOIN "stages" s ON s."id" = hs."stageId" WHERE hs."houseId" = $1
       ORDER BY (CASE hs."status"::text WHEN 'IN_PROGRESS' THEN 0 WHEN 'NOT_STARTED' THEN 1 ELSE 2 END), s."displayOrder" LIMIT 1`, [q.houseId]))[0]?.stageId
  }
  const area = await resolvePincode(exec, pincode, hint)
  const now = new Date()

  const found = await searchDirectory(exec, { area, radiusKm: q.radiusKm, categoryId: q.categoryId, q: q.q, stageId, includeDemo: showDemo(), page: q.page, limit: q.limit })

  let discovery = null
  if (q.categoryId && area.resolutionQuality !== 'UNRESOLVED') {
    discovery = await coverageSummary(exec, getRegistry(), { area, radiusKm: q.radiusKm, categoryId: q.categoryId, now })
    if (discovery.status === 'NOT_STARTED' || discovery.status === 'REFRESHING') {
      requestDiscoveryForCategoryInBackground({ area, radiusKm: q.radiusKm, categoryId: q.categoryId, houseId: q.houseId ?? null, userId: g.userId })
      discovery = { ...discovery, status: 'DISCOVERING' as const, message: 'We are looking for more businesses in your area. New results may appear shortly.' }
    }
  }
  return NextResponse.json({
    ...found,
    location: { pincode: area.pincode, city: area.city, state: area.state, radiusKm: q.radiusKm, resolutionQuality: area.resolutionQuality, note: area.note },
    discovery,
    demoDataVisible: showDemo(),
  })
})
