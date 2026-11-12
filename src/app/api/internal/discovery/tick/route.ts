import { timingSafeEqual } from 'node:crypto'
import { NextRequest, NextResponse } from 'next/server'
import { db, getRegistry, safe } from '@/lib/discovery/http'
import { runWorkerTick } from '@/lib/discovery/worker'

function authorised(req: NextRequest): boolean {
  const secret = process.env.CRON_SECRET
  if (!secret) return false // disabled unless a secret is configured
  const given = req.headers.get('authorization')?.replace(/^Bearer\s+/i, '') ?? ''
  const a = Buffer.from(given), b = Buffer.from(secret)
  return a.length === b.length && timingSafeEqual(a, b)
}

/**
 * Scheduler hook (Vercel Cron, GitHub Actions, any cron): runs one bounded worker pass.
 * Disabled (401) unless CRON_SECRET is set; send `Authorization: Bearer <CRON_SECRET>`.
 */
export const POST = safe(async (req) => {
  if (!authorised(req)) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  const summary = await runWorkerTick(db(), { registry: getRegistry(), maxJobs: 10, budgetMs: 25_000 })
  return NextResponse.json({ ran: summary.ran, recovered: summary.recovered, outcomes: summary.results.map((r) => r.outcome) })
})
export const GET = POST
