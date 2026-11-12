import { NextResponse } from 'next/server'
import { listUnmappedSourceCategories } from '@/lib/discovery/admin'
import { db, getRegistry, guardAdmin, isResponse, parseQuery, safe } from '@/lib/discovery/http'
import { unmappedQuerySchema } from '@/lib/discovery/schemas'

export const GET = safe(async (req) => {
  const g = await guardAdmin('mappings')
  if (isResponse(g)) return g
  return NextResponse.json(await listUnmappedSourceCategories(db(), getRegistry(), parseQuery(unmappedQuerySchema, req).sourceKey))
})
