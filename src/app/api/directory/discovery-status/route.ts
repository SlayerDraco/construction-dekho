import { NextResponse } from 'next/server'
import { requireHouseAccess } from '@/lib/auth'
import { resolvePincode } from '@/lib/discovery/geo'
import { db, getRegistry, guardUser, isResponse, parseQuery, safe } from '@/lib/discovery/http'
import { discoveryStatusSchema } from '@/lib/discovery/schemas'
import { coverageSummary } from '@/lib/discovery/search'

/** Cheap read-only poll so the UI can tell the homeowner when discovery has finished. Never starts discovery. */
export const GET = safe(async (req) => {
  const g = await guardUser('discovery-status', 120)
  if (isResponse(g)) return g
  const q = parseQuery(discoveryStatusSchema, req)
  const access = await requireHouseAccess(q.houseId, 'house:read')
  if (access.error) return access.error
  const exec = db()
  const h = (await exec.all<{ pincode: string | null; city: string | null; state: string | null }>(`SELECT "pincode","city","state" FROM "houses" WHERE "id" = $1`, [q.houseId]))[0]
  if (!h) return NextResponse.json({ error: 'Project not found' }, { status: 404 })
  const area = await resolvePincode(exec, h.pincode, h)
  return NextResponse.json(await coverageSummary(exec, getRegistry(), { area, radiusKm: q.radiusKm, categoryId: q.categoryId, now: new Date() }))
})
