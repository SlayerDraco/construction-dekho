import { after, NextResponse, type NextRequest } from 'next/server'
import type { ZodType } from 'zod'
import { requireAdmin, requireAuth } from '@/lib/auth'
import { prisma } from '@/lib/prisma'
import { rateLimit } from '@/lib/rate-limit'
import { prismaExecutor } from '../directory/prisma-executor'
import type { SqlExecutor } from '../directory/sql-executor'
import { DirectoryError, handleRouteError } from '../directory/errors'
import { createDefaultRegistry } from './adapters'
import type { AdapterRegistry } from './adapters/registry'
import { requestDiscoveryForHouse } from './trigger'
import { runWorkerTick } from './worker'

const g = globalThis as unknown as { __discoveryRegistry?: AdapterRegistry }
export const getRegistry = (): AdapterRegistry => (g.__discoveryRegistry ??= createDefaultRegistry())
export const db = (): SqlExecutor => prismaExecutor(prisma)

type Handler<C> = (req: NextRequest, ctx: C) => Promise<NextResponse>

/** Wraps a handler so expected errors map to clean responses and unexpected ones never leak internals. */
export function safe<C = unknown>(handler: Handler<C>): Handler<C> {
  return async (req, ctx) => {
    try { return await handler(req, ctx) } catch (e) { return handleRouteError(e) }
  }
}

function limited(key: string, limit: number, windowMs: number): NextResponse | null {
  const rl = rateLimit(key, { limit, windowMs })
  return rl.ok ? null : NextResponse.json({ error: 'Too many requests' }, { status: 429, headers: { 'Retry-After': String(rl.retryAfterSec) } })
}

/** Admin-only, rate limited per admin. Returns the authenticated user or a ready-made error response. */
export async function guardAdmin(scope: string, limit = 120): Promise<{ userId: string } | NextResponse> {
  const { user, error } = await requireAdmin()
  if (error || !user) return error ?? NextResponse.json({ error: 'Not authenticated' }, { status: 401 })
  return limited(`vi:${scope}:${user.id}`, limit, 60_000) ?? { userId: user.id }
}

export async function guardUser(scope: string, limit = 60): Promise<{ userId: string; role: string } | NextResponse> {
  const { user, error } = await requireAuth()
  if (error || !user) return error ?? NextResponse.json({ error: 'Not authenticated' }, { status: 401 })
  return limited(`dir:${scope}:${user.id}`, limit, 60_000) ?? { userId: user.id, role: user.role }
}

export const isResponse = (v: unknown): v is NextResponse => v instanceof NextResponse

export function parseQuery<T>(schema: ZodType<T>, req: NextRequest): T {
  return schema.parse(Object.fromEntries(req.nextUrl.searchParams))
}

export async function parseBody<T>(schema: ZodType<T>, req: NextRequest): Promise<T> {
  let body: unknown
  try { body = await req.json() } catch { throw new DirectoryError(400, 'Invalid JSON body', 'INVALID_JSON') }
  return schema.parse(body)
}

/**
 * Starts a bounded worker pass AFTER the response has been sent. Requests never wait for discovery.
 * Disable with DISCOVERY_INLINE_WORKER=false when a dedicated worker (`npm run worker`) or cron tick is used instead.
 */
export function kickWorker(maxJobs = 5): void {
  if (process.env.DISCOVERY_INLINE_WORKER === 'false') return
  try {
    after(async () => {
      try { await runWorkerTick(db(), { registry: getRegistry(), maxJobs, budgetMs: 20_000 }) } catch (e) { console.error('[discovery] background worker pass failed', e) }
    })
  } catch { /* outside a request scope (e.g. a script): nothing to schedule */ }
}

/** Fire-and-forget enqueue after the response: house create/update must never be slowed or failed by discovery. */
export function scheduleAfterResponse(fn: () => Promise<void>): void {
  try {
    after(async () => { try { await fn() } catch (e) { console.error('[discovery] background task failed', e) } })
  } catch { /* outside a request scope */ }
}

/**
 * Project-driven discovery, entirely AFTER the response: enqueue missing coverage for the project's PIN, then run a bounded
 * worker pass (unless a dedicated worker is configured). Failures are logged and never reach the homeowner.
 */
export function discoverForHouseInBackground(houseId: string, userId: string | null, trigger: 'HOMEOWNER_PROJECT' | 'HOMEOWNER_SEARCH' = 'HOMEOWNER_PROJECT'): void {
  scheduleAfterResponse(async () => {
    const r = await requestDiscoveryForHouse(db(), getRegistry(), houseId, { now: new Date(), trigger, requestedById: userId })
    if (r.counts.enqueued > 0 && process.env.DISCOVERY_INLINE_WORKER !== 'false') {
      await runWorkerTick(db(), { registry: getRegistry(), maxJobs: 5, budgetMs: 20_000 })
    }
  })
}
