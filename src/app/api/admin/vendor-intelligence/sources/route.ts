import { NextResponse } from 'next/server'
import { listSources } from '@/lib/discovery/admin'
import { db, getRegistry, guardAdmin, isResponse, safe } from '@/lib/discovery/http'

export const GET = safe(async () => {
  const g = await guardAdmin('sources')
  if (isResponse(g)) return g
  return NextResponse.json({ sources: await listSources(db(), getRegistry(), new Date()) })
})
