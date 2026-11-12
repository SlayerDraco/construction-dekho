import { NextResponse } from 'next/server'
import { startDiscovery } from '@/lib/discovery/admin'
import { db, getRegistry, guardAdmin, isResponse, kickWorker, parseBody, safe } from '@/lib/discovery/http'
import { discoveryRequestSchema } from '@/lib/discovery/schemas'

/** Enqueues discovery jobs for missing/stale coverage and returns immediately (202). Jobs run in the background. */
export const POST = safe(async (req) => {
  const g = await guardAdmin('discovery-start', 30)
  if (isResponse(g)) return g
  const result = await startDiscovery(db(), getRegistry(), await parseBody(discoveryRequestSchema, req), g.userId, new Date())
  if (result.counts.enqueued > 0) kickWorker()
  return NextResponse.json(result, { status: 202 })
})
