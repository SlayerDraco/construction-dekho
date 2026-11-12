import { NextResponse } from 'next/server'
import { z } from 'zod'
import { db, guardAdmin, isResponse, parseBody, safe } from '@/lib/discovery/http'
import { editCandidate, reevaluateCandidate } from '@/lib/discovery/pipeline'
import { mergeCandidate, publishCandidate, rejectCandidate, suppressCandidate } from '@/lib/discovery/publish'
import { candidateActionSchema } from '@/lib/discovery/schemas'

/** approve | reject | suppress | merge | edit | reevaluate. Decisions need a reason and are audited. */
export const POST = safe(async (req, { params }: { params: Promise<{ id: string }> }) => {
  const g = await guardAdmin('candidate-action', 60)
  if (isResponse(g)) return g
  const id = z.string().uuid().parse((await params).id)
  const body = await parseBody(candidateActionSchema, req)
  const exec = db(), now = new Date(), actor = { userId: g.userId }

  switch (body.action) {
    case 'approve': return NextResponse.json({ status: 'PUBLISHED', ...(await publishCandidate(exec, id, actor, now, { confirmNotDuplicate: body.confirmNotDuplicate, reason: body.reason })) })
    case 'reject': await rejectCandidate(exec, id, actor, now, body.reason); return NextResponse.json({ status: 'REJECTED' })
    case 'suppress': await suppressCandidate(exec, id, actor, now, body.reason); return NextResponse.json({ status: 'SUPPRESSED' })
    case 'merge': return NextResponse.json({ status: 'LINKED', ...(await mergeCandidate(exec, id, body.businessId, actor, now, body.reason)) })
    case 'edit': await editCandidate(exec, id, body.changes, actor, now, body.reason); return NextResponse.json({ status: 'NEEDS_REVIEW', edited: true })
    case 'reevaluate': return NextResponse.json(await reevaluateCandidate(exec, id, now))
  }
})
