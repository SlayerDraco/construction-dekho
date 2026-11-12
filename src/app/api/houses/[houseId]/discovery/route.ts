import { NextResponse } from 'next/server'
import { requireHouseAccess } from '@/lib/auth'
import { db, discoverForHouseInBackground, getRegistry, guardUser, isResponse, safe } from '@/lib/discovery/http'
import { resolvePincode } from '@/lib/discovery/geo'

/**
 * Asks for local discovery for this project. Always returns 202 immediately; the work happens in the background.
 * Needs a project PIN code, otherwise it explains what is missing.
 */
export const POST = safe(async (_req, { params }: { params: Promise<{ houseId: string }> }) => {
  const { houseId } = await params
  const access = await requireHouseAccess(houseId, 'house:read')
  if (access.error) return access.error
  const g = await guardUser('house-discovery', 10)
  if (isResponse(g)) return g
  const exec = db()
  const h = (await exec.all<{ pincode: string | null; city: string | null; state: string | null }>(`SELECT "pincode","city","state" FROM "houses" WHERE "id" = $1`, [houseId]))[0]
  if (!h) return NextResponse.json({ error: 'Project not found' }, { status: 404 })
  if (!h.pincode) return NextResponse.json({ status: 'NO_PIN', message: 'Add your project PIN code to find businesses near you.' }, { status: 422 })
  const area = await resolvePincode(exec, h.pincode, h)
  getRegistry()
  discoverForHouseInBackground(houseId, g.userId)
  return NextResponse.json({ status: 'ACCEPTED', location: { pincode: area.pincode, resolutionQuality: area.resolutionQuality, note: area.note } }, { status: 202 })
})
