import { NextResponse } from 'next/server'
import { listCoverage } from '@/lib/discovery/admin'
import { db, guardAdmin, isResponse, parseQuery, safe } from '@/lib/discovery/http'
import { coverageListSchema } from '@/lib/discovery/schemas'

export const GET = safe(async (req) => {
  const g = await guardAdmin('coverage')
  if (isResponse(g)) return g
  return NextResponse.json(await listCoverage(db(), parseQuery(coverageListSchema, req)))
})
