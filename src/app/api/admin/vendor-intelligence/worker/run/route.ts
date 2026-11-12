import { NextResponse } from 'next/server'
import { db, getRegistry, guardAdmin, isResponse, kickWorker, parseBody, safe } from '@/lib/discovery/http'
import { tickBodySchema } from '@/lib/discovery/schemas'
import { runWorkerTick } from '@/lib/discovery/worker'

/**
 * "Process queue now". With ?wait=true runs one bounded pass and returns its summary (for demos and tests).
 * Otherwise returns 202 immediately and the pass runs after the response.
 */
export const POST = safe(async (req) => {
  const g = await guardAdmin('worker-run', 20)
  if (isResponse(g)) return g
  const body = await parseBody(tickBodySchema, req).catch(() => ({} as { maxJobs?: number }))
  if (req.nextUrl.searchParams.get('wait') === 'true') {
    return NextResponse.json(await runWorkerTick(db(), { registry: getRegistry(), maxJobs: body.maxJobs ?? 10, budgetMs: 20_000 }))
  }
  kickWorker(body.maxJobs ?? 10)
  return NextResponse.json({ accepted: true }, { status: 202 })
})
