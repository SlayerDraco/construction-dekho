import { NextResponse } from 'next/server'
import { z } from 'zod'
import { controlJob } from '@/lib/discovery/queue'
import { db, guardAdmin, isResponse, kickWorker, parseBody, safe } from '@/lib/discovery/http'
import { jobActionSchema } from '@/lib/discovery/schemas'

/** pause | resume | cancel | retry. Invalid transitions return 409. Every action is audited. */
export const POST = safe(async (req, { params }: { params: Promise<{ id: string }> }) => {
  const g = await guardAdmin('job-action', 60)
  if (isResponse(g)) return g
  const id = z.string().uuid().parse((await params).id)
  const body = await parseBody(jobActionSchema, req)
  const result = await controlJob(db(), id, body.action, g.userId, new Date(), body.reason)
  if (body.action === 'resume' || body.action === 'retry') kickWorker(2)
  return NextResponse.json(result)
})
