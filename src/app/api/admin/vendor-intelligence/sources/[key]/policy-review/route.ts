import { NextResponse } from 'next/server'
import { reviewSourcePolicy } from '@/lib/discovery/admin'
import { db, guardAdmin, isResponse, parseBody, safe } from '@/lib/discovery/http'
import { policyReviewSchema } from '@/lib/discovery/schemas'

/** The human compliance review. Reviewer notes are required, appended to the source record, and audited. */
export const POST = safe(async (req, { params }: { params: Promise<{ key: string }> }) => {
  const g = await guardAdmin('policy-review', 20)
  if (isResponse(g)) return g
  return NextResponse.json(await reviewSourcePolicy(db(), (await params).key, await parseBody(policyReviewSchema, req), g.userId, new Date()))
})
