import { NextResponse } from 'next/server'
import { z } from 'zod'
import { getCandidateDetail } from '@/lib/discovery/admin'
import { db, guardAdmin, isResponse, safe } from '@/lib/discovery/http'

export const GET = safe(async (_req, { params }: { params: Promise<{ id: string }> }) => {
  const g = await guardAdmin('candidate-detail')
  if (isResponse(g)) return g
  return NextResponse.json(await getCandidateDetail(db(), z.string().uuid().parse((await params).id)))
})
