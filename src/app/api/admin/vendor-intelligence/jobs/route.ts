import { NextResponse } from 'next/server'
import { listJobs } from '@/lib/discovery/admin'
import { db, guardAdmin, isResponse, parseQuery, safe } from '@/lib/discovery/http'
import { jobListSchema } from '@/lib/discovery/schemas'

export const GET = safe(async (req) => {
  const g = await guardAdmin('jobs')
  if (isResponse(g)) return g
  return NextResponse.json(await listJobs(db(), parseQuery(jobListSchema, req)))
})
