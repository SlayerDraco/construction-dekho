import { NextResponse } from 'next/server'
import { z } from 'zod'
import { getJobDetail } from '@/lib/discovery/admin'
import { db, guardAdmin, isResponse, safe } from '@/lib/discovery/http'

export const GET = safe(async (_req, { params }: { params: Promise<{ id: string }> }) => {
  const g = await guardAdmin('job-detail')
  if (isResponse(g)) return g
  return NextResponse.json(await getJobDetail(db(), z.string().uuid().parse((await params).id)))
})
