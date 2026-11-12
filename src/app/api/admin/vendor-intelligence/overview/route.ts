import { NextResponse } from 'next/server'
import { getOverview } from '@/lib/discovery/admin'
import { db, guardAdmin, isResponse, safe } from '@/lib/discovery/http'

export const GET = safe(async () => {
  const g = await guardAdmin('overview')
  if (isResponse(g)) return g
  return NextResponse.json(await getOverview(db(), new Date()))
})
