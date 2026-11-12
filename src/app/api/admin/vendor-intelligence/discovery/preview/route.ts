import { NextResponse } from 'next/server'
import { previewDiscovery } from '@/lib/discovery/admin'
import { db, getRegistry, guardAdmin, isResponse, parseBody, safe } from '@/lib/discovery/http'
import { discoveryRequestSchema } from '@/lib/discovery/schemas'

/** Read-only: shows what discovery WOULD do for a location (no coverage rows, no jobs). */
export const POST = safe(async (req) => {
  const g = await guardAdmin('discovery-preview')
  if (isResponse(g)) return g
  return NextResponse.json(await previewDiscovery(db(), getRegistry(), await parseBody(discoveryRequestSchema, req), new Date()))
})
