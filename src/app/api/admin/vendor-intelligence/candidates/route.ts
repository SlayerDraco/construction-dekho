import { NextResponse } from 'next/server'
import { listCandidates } from '@/lib/discovery/admin'
import { db, guardAdmin, isResponse, parseQuery, safe } from '@/lib/discovery/http'
import { candidateListSchema } from '@/lib/discovery/schemas'

export const GET = safe(async (req) => {
  const g = await guardAdmin('candidates')
  if (isResponse(g)) return g
  return NextResponse.json(await listCandidates(db(), parseQuery(candidateListSchema, req)))
})
