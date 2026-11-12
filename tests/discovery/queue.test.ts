import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { AdapterRegistry } from '../../src/lib/discovery/adapters/registry'
import type { SearchPage, SearchRequest, SourceAdapter } from '../../src/lib/discovery/adapters/types'
import { resolvePincode } from '../../src/lib/discovery/geo'
import { DirectoryError } from '../../src/lib/directory/errors'
import { FAILURE_COOLDOWN_MS } from '../../src/lib/discovery/coverage'
import { CIRCUIT_BREAKER_THRESHOLD, claimJobs, completeJob, controlJob, enqueueDiscoveryJob, failJob, heartbeat, recoverStaleJobs, saveProgress } from '../../src/lib/discovery/queue'
import { runJob, runWorkerTick } from '../../src/lib/discovery/worker'
import { AdapterError, type GeoArea } from '../../src/lib/discovery/types'
import { addSource, categoryIds, fixedRandom, insertUser, makeClock, resetState, seededWorld, type World } from './helpers'

let w: World
let area: GeoArea
let SRC: string
beforeAll(async () => {
  w = await seededWorld()
  await insertUser(w.db, 'admin1', 'admin@example.com', 'ADMIN')
  area = await resolvePincode(w.exec, '141001')
  SRC = (await w.db.query<{ id: string }>(`SELECT id FROM business_data_sources WHERE key = 'demo_fixture'`)).rows[0].id
})
afterAll(async () => { await w.db.close() })
beforeEach(async () => { await resetState(w.db) })

// Distinct names, places and phones, so records are genuinely different businesses (identical ones at one address WOULD be flagged as duplicates).
const WORDS = ['Alder', 'Birch', 'Cedar', 'Dogwood', 'Elm', 'Fir', 'Ginkgo', 'Hazel', 'Ironwood', 'Juniper', 'Kauri', 'Larch', 'Maple', 'Neem', 'Olive', 'Pine']
const order = new Map<string, number>()
const rec = (id: string) => {
  if (!order.has(id)) order.set(id, order.size)
  const n = order.get(id)!
  return { externalId: id, name: `${WORDS[n % WORDS.length]}${n >= WORDS.length ? ` ${WORDS[(n * 7) % WORDS.length]}` : ''} Works (Demo)`, phone: `+91 00000 ${String(1000 + n).padStart(5, '0')}`, website: `https://q-${id}.example`,
    address: { line1: `Plot ${n}`, locality: `Sector ${n}`, city: 'Ludhiana', state: 'Punjab', pincode: '141001' }, latitude: 30.9035 + n * 0.02, longitude: 75.8601, categories: ['electrical_contractor'] }
}

/** A scripted adapter registered under the demo fixture's adapter key, so jobs for the demo source run it. */
function scripted(search: (req: SearchRequest, call: number) => Promise<SearchPage> | SearchPage, key = 'demo_fixture', sourceKey = 'demo_fixture', mappingSourceKey = 'demo_fixture'): SourceAdapter {
  let call = 0
  return { descriptor: { key, sourceKey, mappingSourceKey, name: key, irrelevantCategoryCodes: [] }, availability: () => ({ available: true }), search: async (r) => search(r, ++call) }
}
const regOf = (...a: SourceAdapter[]) => { const r = new AdapterRegistry(); a.forEach((x) => r.register(x)); return r }
const page = (ids: string[], next: unknown = null): SearchPage => ({ records: ids.map(rec), nextCursor: next, meta: { costPaise: 0 } })
const deps = (registry: AdapterRegistry, clock: () => Date) => ({ registry, clock, random: fixedRandom, workerId: 'w1' })

async function enqueue(slug: string, clock: () => Date, o: { src?: string; maxAttempts?: number; priority?: number; radiusKm?: number } = {}) {
  const [categoryId] = await categoryIds(w.db, [slug])
  return enqueueDiscoveryJob(w.exec, { area, radiusKm: o.radiusKm ?? 50, categoryId, categorySlug: slug, dataSourceId: o.src ?? SRC, maxAttempts: o.maxAttempts ?? 3, trigger: 'ADMIN', priority: o.priority }, clock())
}
const job = async (id: string) => (await w.db.query<Record<string, any>>(`SELECT *, status::text AS status, "errorClass"::text AS "errorClass" FROM discovery_jobs WHERE id = $1`, [id])).rows[0] // eslint-disable-line @typescript-eslint/no-explicit-any
const cov = async (id: string) => (await w.db.query<Record<string, any>>(`SELECT *, status::text AS status FROM discovery_coverages WHERE id = $1`, [id])).rows[0] // eslint-disable-line @typescript-eslint/no-explicit-any
const claim = (clock: () => Date, o: { limit?: number; workerId?: string; leaseMs?: number } = {}) => claimJobs(w.exec, { workerId: o.workerId ?? 'w1', limit: o.limit ?? 5, leaseMs: o.leaseMs, now: clock() })

describe('enqueue is idempotent', () => {
  it('collapses repeated and concurrent requests for the same coverage into one job', async () => {
    const clock = makeClock()
    const first = await enqueue('electrician', clock)
    const second = await enqueue('electrician', clock)
    expect(first.created).toBe(true)
    expect(second).toMatchObject({ created: false, reason: 'ACTIVE_JOB_EXISTS', jobId: first.jobId })
    const burst = await Promise.all(Array.from({ length: 6 }, () => enqueue('electrician', clock)))
    expect(burst.every((b) => b.jobId === first.jobId && !b.created)).toBe(true)
    expect((await w.db.query(`SELECT 1 FROM discovery_jobs`)).rows).toHaveLength(1)
    expect((await w.db.query(`SELECT 1 FROM discovery_coverages`)).rows).toHaveLength(1)
  })

  it('allows a fresh job once the previous one has finished, with a distinct idempotency key', async () => {
    const clock = makeClock()
    const a = await enqueue('electrician', clock)
    await controlJob(w.exec, a.jobId!, 'cancel', 'admin1', clock())
    const b = await enqueue('electrician', clock)
    expect(b.created).toBe(true); expect(b.jobId).not.toBe(a.jobId)
    const keys = (await w.db.query<{ idempotencyKey: string }>(`SELECT "idempotencyKey" FROM discovery_jobs`)).rows.map((r) => r.idempotencyKey)
    expect(new Set(keys).size).toBe(2)
  })

  it('records the trigger, priority and request context', async () => {
    const clock = makeClock()
    const r = await enqueue('plumber', clock, { priority: 7 })
    expect(await job(r.jobId!)).toMatchObject({ status: 'QUEUED', trigger: 'ADMIN', priority: 7, attempts: 0, maxAttempts: 3, params: { pincode: '141001', radiusKm: 50, categorySlug: 'plumber' } })
  })
})

describe('claiming', () => {
  it('claims by priority, then age, and never before it is due', async () => {
    const clock = makeClock()
    const low = await enqueue('electrician', clock)
    const high = await enqueue('plumber', clock, { priority: 9 })
    const claimed = await claim(clock, { limit: 1 })
    expect(claimed.map((j) => j.id)).toEqual([high.jobId])
    expect(claimed[0]).toMatchObject({ status: 'RUNNING', lockedBy: 'w1', attempts: 1 })
    await w.db.query(`UPDATE discovery_jobs SET "runAfter" = $2::timestamp WHERE id = $1`, [low.jobId, new Date(clock().getTime() + 60_000).toISOString()])
    expect(await claim(clock)).toEqual([])                           // low is not due yet
    clock.advance(61_000)
    expect((await claim(clock)).map((j) => j.id)).toEqual([low.jobId])
    expect((await cov(high.coverageId)).status).toBe('RUNNING')
  })

  it('never hands the same job to two workers', async () => {
    const clock = makeClock()
    await enqueue('electrician', clock)
    const [a, b] = [await claim(clock, { workerId: 'wA' }), await claim(clock, { workerId: 'wB' })]
    expect(a).toHaveLength(1); expect(b).toHaveLength(0)
    expect((await job(a[0].id)).lockedBy).toBe('wA')
  })

  it('enforces maxConcurrency per source across claims', async () => {
    const clock = makeClock()
    await w.db.query(`UPDATE discovery_source_configs SET "maxConcurrency" = 1 WHERE "dataSourceId" = $1`, [SRC])
    for (const s of ['electrician', 'plumber', 'interior-painting']) await enqueue(s, clock)
    expect(await claim(clock, { limit: 5 })).toHaveLength(1)
    expect(await claim(clock, { limit: 5, workerId: 'w2' })).toHaveLength(0)   // the source is full
    await w.db.query(`UPDATE discovery_source_configs SET "maxConcurrency" = 2 WHERE "dataSourceId" = $1`, [SRC])
    expect(await claim(clock, { limit: 5, workerId: 'w2' })).toHaveLength(1)   // one more slot
  })

  it('skips disabled and paused sources, and claims again once they recover', async () => {
    const clock = makeClock()
    await enqueue('electrician', clock)
    await w.db.query(`UPDATE discovery_source_configs SET enabled = false WHERE "dataSourceId" = $1`, [SRC])
    expect(await claim(clock)).toHaveLength(0)
    await w.db.query(`UPDATE discovery_source_configs SET enabled = true, "pausedUntil" = $2::timestamp WHERE "dataSourceId" = $1`, [SRC, new Date(clock().getTime() + 600_000).toISOString()])
    expect(await claim(clock)).toHaveLength(0)
    clock.advance(601_000)
    expect(await claim(clock)).toHaveLength(1)
  })
})

describe('leases and crashed workers', () => {
  it('re-queues a job whose worker disappeared, with backoff, keeping the attempt count', async () => {
    const clock = makeClock()
    const { jobId } = await enqueue('electrician', clock)
    await claim(clock, { leaseMs: 1000 })
    expect(await recoverStaleJobs(w.exec, clock(), fixedRandom)).toEqual({ requeued: 0, dead: 0 })   // still within the lease
    clock.advance(2000)
    expect(await recoverStaleJobs(w.exec, clock(), fixedRandom)).toEqual({ requeued: 1, dead: 0 })
    const j = await job(jobId!)
    expect(j).toMatchObject({ status: 'QUEUED', lockedBy: null, attempts: 1, lastError: 'Worker lease expired' })
    expect(j.runAfter.getTime()).toBe(clock().getTime() + 30_000)
  })

  it('dead-letters a job that keeps losing its worker', async () => {
    const clock = makeClock()
    const { jobId, coverageId } = await enqueue('electrician', clock, { maxAttempts: 2 })
    for (let i = 0; i < 2; i++) { await claim(clock, { leaseMs: 1000 }); clock.advance(2000); await recoverStaleJobs(w.exec, clock(), fixedRandom); clock.advance(3_600_000) }
    expect(await job(jobId!)).toMatchObject({ status: 'DEAD', errorClass: 'RETRYABLE' })
    expect((await cov(coverageId)).status).toBe('FAILED')
  })

  it('only the owning worker can heartbeat, save progress or complete', async () => {
    const clock = makeClock()
    const { jobId } = await enqueue('electrician', clock)
    const [j] = await claim(clock, { workerId: 'owner' })
    expect(await heartbeat(w.exec, jobId!, 'owner', clock())).toBe(true)
    expect(await heartbeat(w.exec, jobId!, 'intruder', clock())).toBe(false)
    expect(await saveProgress(w.exec, jobId!, 'intruder', { cursor: 1, pagesDone: 1, recordsSeen: 1 }, clock())).toBe(false)
    const summary = { candidateCount: 0, acceptedCount: 0, rejectedCount: 0, reviewCount: 0, duplicateCount: 0, truncated: false }
    expect(await completeJob(w.exec, j, 'intruder', clock(), summary, clock())).toBe(false)
    expect((await job(jobId!)).status).toBe('RUNNING')
  })
})

describe('retry, backoff and dead-lettering', () => {
  it('retries a failing source with exponential backoff, then dead-letters and marks coverage failed', async () => {
    const clock = makeClock()
    const adapter = scripted(() => { throw new AdapterError('upstream 503', 'RETRYABLE') })
    const { jobId, coverageId } = await enqueue('electrician', clock, { maxAttempts: 3 })
    const reg = regOf(adapter)
    const delays: number[] = []
    for (let attempt = 1; attempt <= 3; attempt++) {
      const [j] = await claim(clock)
      expect(j.attempts).toBe(attempt)
      const r = await runJob(w.exec, j, deps(reg, clock))
      if (attempt < 3) { expect(r.outcome).toBe('REQUEUED'); const after = await job(jobId!); delays.push(after.runAfter.getTime() - clock().getTime()); expect(await claim(clock)).toHaveLength(0); clock.advance(after.runAfter.getTime() - clock().getTime()) }
      else expect(r.outcome).toBe('DEAD')
    }
    expect(delays).toEqual([30_000, 60_000])
    expect(await job(jobId!)).toMatchObject({ status: 'DEAD', attempts: 3, errorClass: 'RETRYABLE', lastError: 'upstream 503' })
    expect(await cov(coverageId)).toMatchObject({ status: 'FAILED', errorCode: 'RETRYABLE', errorMessage: 'upstream 503' })
    const events = (await w.db.query<{ event: string }>(`SELECT event FROM discovery_job_events WHERE "jobId" = $1 ORDER BY "createdAt", id`, [jobId])).rows.map((e) => e.event)
    expect(events).toEqual(expect.arrayContaining(['queued', 'claimed', 'retry_scheduled', 'dead']))
  })

  it('treats a non-AdapterError exception as retryable', async () => {
    const clock = makeClock()
    const { jobId } = await enqueue('electrician', clock)
    const [j] = await claim(clock)
    expect((await runJob(w.exec, j, deps(regOf(scripted(() => { throw new TypeError('boom') })), clock))).outcome).toBe('REQUEUED')
    expect(await job(jobId!)).toMatchObject({ status: 'QUEUED', errorClass: 'RETRYABLE', lastError: 'boom' })
  })

  it('does not consume an attempt for rate limits, and honours Retry-After', async () => {
    const clock = makeClock()
    const { jobId } = await enqueue('electrician', clock)
    const [j] = await claim(clock)
    const r = await runJob(w.exec, j, deps(regOf(scripted(() => { throw new AdapterError('slow down', 'RATE_LIMITED', 90_000, 429) })), clock))
    expect(r.outcome).toBe('RATE_LIMITED')
    const after = await job(jobId!)
    expect(after).toMatchObject({ status: 'QUEUED', attempts: 0, errorClass: 'RATE_LIMITED' })
    expect(after.runAfter.getTime()).toBe(clock().getTime() + 90_000)
    expect((await w.db.query<{ consecutiveFailures: number }>(`SELECT "consecutiveFailures" FROM discovery_source_configs WHERE "dataSourceId" = $1`, [SRC])).rows[0].consecutiveFailures).toBe(0) // the source is fine, just busy
  })

  it('defers to the next UTC day when a quota is exhausted, without consuming an attempt', async () => {
    const clock = makeClock(new Date('2026-01-15T22:30:00Z'))
    const { jobId } = await enqueue('electrician', clock)
    const [j] = await claim(clock)
    expect((await runJob(w.exec, j, deps(regOf(scripted(() => { throw new AdapterError('quota', 'QUOTA_EXHAUSTED') })), clock))).outcome).toBe('QUOTA_DEFERRED')
    const after = await job(jobId!)
    expect(after.attempts).toBe(0); expect(after.runAfter.toISOString()).toBe('2026-01-16T00:01:00.000Z')
  })

  it('fails immediately on a permanent error, with no retry', async () => {
    const clock = makeClock()
    const { jobId, coverageId } = await enqueue('electrician', clock)
    const [j] = await claim(clock)
    expect((await runJob(w.exec, j, deps(regOf(scripted(() => { throw new AdapterError('bad credentials', 'PERMANENT', undefined, 403) })), clock))).outcome).toBe('FAILED')
    expect(await job(jobId!)).toMatchObject({ status: 'FAILED', errorClass: 'PERMANENT' })
    expect((await cov(coverageId)).status).toBe('FAILED')
    clock.advance(86_400_000)
    expect(await claim(clock)).toHaveLength(0)
  })

  it('fails a job whose adapter is not registered, and one that times out is retried', async () => {
    const clock = makeClock()
    const a = await enqueue('electrician', clock)
    const [j] = await claim(clock)
    expect((await runJob(w.exec, j, deps(regOf(), clock))).outcome).toBe('FAILED')
    expect((await job(a.jobId!)).lastError).toMatch(/not registered/)

    const b = await enqueue('plumber', clock)
    const [k] = await claim(clock)
    const hang = scripted(() => new Promise<SearchPage>(() => {}))
    expect((await runJob(w.exec, k, { ...deps(regOf(hang), clock), adapterTimeoutMs: 40 })).outcome).toBe('REQUEUED')
    expect((await job(b.jobId!)).lastError).toMatch(/did not respond/)
  })

  it('does not let automatic triggers hammer a coverage that just failed', async () => {
    const clock = makeClock()
    const { jobId } = await enqueue('electrician', clock, { maxAttempts: 1 })
    const [j] = await claim(clock)
    await runJob(w.exec, j, deps(regOf(scripted(() => { throw new AdapterError('x', 'PERMANENT') })), clock))
    const { evaluateCoverage } = await import('../../src/lib/discovery/coverage')
    const [categoryId] = await categoryIds(w.db, ['electrician'])
    expect((await evaluateCoverage(w.exec, { area, radiusKm: 50, categoryId, dataSourceId: SRC, now: clock() })).state).toBe('FAILED_RECENTLY')
    clock.advance(FAILURE_COOLDOWN_MS + 1000)
    expect((await evaluateCoverage(w.exec, { area, radiusKm: 50, categoryId, dataSourceId: SRC, now: clock() })).state).toBe('MISSING')
    expect(jobId).toBeTruthy()
  })
})

describe('circuit breaker', () => {
  it('pauses a source after repeated failures, and a success resets the count', async () => {
    const clock = makeClock()
    const failing = regOf(scripted(() => { throw new AdapterError('down', 'RETRYABLE') }))
    const slugs = ['electrician', 'plumber', 'interior-painting', 'exterior-painting', 'hardware-store', 'architect']
    for (let i = 0; i < CIRCUIT_BREAKER_THRESHOLD; i++) {
      await enqueue(slugs[i], clock, { maxAttempts: 9 })
      const [j] = await claim(clock)
      await runJob(w.exec, j, deps(failing, clock))
    }
    const cfg = (await w.db.query<{ consecutiveFailures: number; pausedUntil: Date | null; pausedReason: string }>(`SELECT "consecutiveFailures","pausedUntil","pausedReason" FROM discovery_source_configs WHERE "dataSourceId" = $1`, [SRC])).rows[0]
    expect(cfg.consecutiveFailures).toBe(CIRCUIT_BREAKER_THRESHOLD)
    expect(cfg.pausedUntil!.getTime()).toBeGreaterThan(clock().getTime()); expect(cfg.pausedReason).toMatch(/Auto-paused/)

    await enqueue(slugs[5], clock)
    expect(await claim(clock)).toHaveLength(0)                       // open circuit: nothing is claimed
    clock.advance(16 * 60_000)
    const [ok] = await claim(clock)
    expect(ok).toBeTruthy()
    expect((await runJob(w.exec, ok, deps(regOf(scripted(() => page([]))), clock))).outcome).toBe('SUCCEEDED')
    expect((await w.db.query<{ consecutiveFailures: number }>(`SELECT "consecutiveFailures" FROM discovery_source_configs WHERE "dataSourceId" = $1`, [SRC])).rows[0].consecutiveFailures).toBe(0)
  })
})

describe('admin job controls', () => {
  it('allows only valid transitions, and records an event and an audit row for each', async () => {
    const clock = makeClock()
    const { jobId } = await enqueue('electrician', clock)
    const act = (a: 'pause' | 'resume' | 'cancel' | 'retry') => controlJob(w.exec, jobId!, a, 'admin1', clock(), 'because')
    await expect(act('resume')).rejects.toMatchObject({ status: 409, code: 'INVALID_TRANSITION' })   // not paused
    await expect(act('retry')).rejects.toMatchObject({ status: 409 })                                // not terminal
    expect(await act('pause')).toMatchObject({ status: 'PAUSED' })
    expect(await claim(clock)).toHaveLength(0)                                                       // paused jobs are never claimed
    expect(await act('resume')).toMatchObject({ status: 'QUEUED' })
    expect(await act('cancel')).toMatchObject({ status: 'CANCELLED' })
    await expect(act('pause')).rejects.toBeInstanceOf(DirectoryError)
    expect(await act('retry')).toMatchObject({ status: 'QUEUED' })
    expect(await job(jobId!)).toMatchObject({ status: 'QUEUED', attempts: 0, lastError: null })
    const audit = (await w.db.query<{ action: string; actorId: string; reason: string }>(`SELECT action, "actorId", reason FROM business_audit_logs WHERE "entityId" = $1 ORDER BY "createdAt", id`, [jobId])).rows
    expect(audit.map((a) => a.action)).toEqual(['DISCOVERY_JOB_PAUSED', 'DISCOVERY_JOB_RESUMED', 'DISCOVERY_JOB_CANCELLED', 'DISCOVERY_JOB_RETRIED'])
    expect(audit.every((a) => a.actorId === 'admin1' && a.reason === 'because')).toBe(true)
    expect((await w.db.query(`SELECT 1 FROM discovery_job_events WHERE "jobId" = $1 AND event IN ('pause','resume','cancel','retry')`, [jobId])).rows).toHaveLength(4)
  })

  it('404s an unknown job and will not retry into a second active job for the same coverage', async () => {
    const clock = makeClock()
    await expect(controlJob(w.exec, '00000000-0000-4000-8000-000000000000', 'pause', 'admin1', clock())).rejects.toMatchObject({ status: 404 })
    const a = await enqueue('electrician', clock)
    await controlJob(w.exec, a.jobId!, 'cancel', 'admin1', clock())
    const b = await enqueue('electrician', clock)                      // new active job for the same coverage
    await expect(controlJob(w.exec, a.jobId!, 'retry', 'admin1', clock())).rejects.toMatchObject({ status: 409, code: 'ACTIVE_JOB_EXISTS' })
    expect(b.created).toBe(true)
  })

  it('a cancelled running job cannot be overwritten by its stale worker', async () => {
    const clock = makeClock()
    const { jobId, coverageId } = await enqueue('electrician', clock)
    const [j] = await claim(clock)
    await controlJob(w.exec, jobId!, 'cancel', 'admin1', clock())
    const summary = { candidateCount: 1, acceptedCount: 1, rejectedCount: 0, reviewCount: 0, duplicateCount: 0, truncated: false }
    expect(await completeJob(w.exec, j, 'w1', clock(), summary, clock())).toBe(false)
    expect(await failJob(w.exec, j, 'w1', new Error('late'), clock())).toBe('LOST')
    expect(await heartbeat(w.exec, jobId!, 'w1', clock())).toBe(false)
    expect(await job(jobId!)).toMatchObject({ status: 'CANCELLED' })
    expect((await cov(coverageId)).status).toBe('CANCELLED')           // never flipped to SUCCEEDED
  })
})

describe('pagination, resume and partial progress', () => {
  it('resumes from the saved cursor after a mid-job failure, without duplicating records', async () => {
    const clock = makeClock()
    const cursors: unknown[] = []
    const adapter = scripted((req, call) => {
      cursors.push(req.cursor)
      if (req.cursor === null) return page(['q-a1', 'q-a2'], 1)
      if (req.cursor === 1 && call === 2) throw new AdapterError('blip', 'RETRYABLE')   // fails once on page 2
      if (req.cursor === 1) return page(['q-b1', 'q-b2'], 2)
      return page(['q-c1'], null)
    })
    const { jobId, coverageId } = await enqueue('electrician', clock)
    const reg = regOf(adapter)
    let [j] = await claim(clock)
    expect((await runJob(w.exec, j, deps(reg, clock))).outcome).toBe('REQUEUED')
    expect((await job(jobId!)).pagesDone).toBe(1)                       // page 1 was kept
    clock.advance(31_000);[j] = await claim(clock)
    expect((await runJob(w.exec, j, deps(reg, clock))).outcome).toBe('SUCCEEDED')
    expect(cursors).toEqual([null, 1, 1, 2])                            // page 2 retried from the saved cursor, page 1 not repeated
    expect((await w.db.query(`SELECT 1 FROM discovery_candidates`)).rows).toHaveLength(5)
    expect(await cov(coverageId)).toMatchObject({ status: 'SUCCEEDED', candidateCount: 5, acceptedCount: 5, resultsTruncated: false })  // counters carry across the retry
    expect(await job(jobId!)).toMatchObject({ pagesDone: 3, recordsSeen: 5 })
  })

  it('records partial coverage when the page cap is reached', async () => {
    const clock = makeClock()
    await w.db.query(`UPDATE discovery_source_configs SET "maxPagesPerJob" = 2 WHERE "dataSourceId" = $1`, [SRC])
    const { coverageId } = await enqueue('electrician', clock)
    const [j] = await claim(clock)
    const adapter = scripted((req) => page([`q-${Number(req.cursor ?? 0)}a`], Number(req.cursor ?? 0) + 1)) // never-ending source
    expect((await runJob(w.exec, j, deps(regOf(adapter), clock))).outcome).toBe('SUCCEEDED')
    expect(await cov(coverageId)).toMatchObject({ status: 'SUCCEEDED', resultsTruncated: true })
  })

  it('an administrator pausing a running job stops it cleanly, and resuming completes it without duplicates', async () => {
    const clock = makeClock()
    const { jobId } = await enqueue('electrician', clock)
    let paused = false
    const adapter = scripted(async (req) => {
      if (req.cursor === null) { if (!paused) { paused = true; await controlJob(w.exec, jobId!, 'pause', 'admin1', clock()) } return page(['q-p1', 'q-p2'], 1) }
      return page(['q-p3'], null)
    })
    const reg = regOf(adapter)
    let [j] = await claim(clock)
    expect((await runJob(w.exec, j, deps(reg, clock))).outcome).toBe('STOPPED')
    expect((await job(jobId!)).status).toBe('PAUSED')
    expect(await claim(clock)).toHaveLength(0)
    await controlJob(w.exec, jobId!, 'resume', 'admin1', clock());[j] = await claim(clock)
    expect((await runJob(w.exec, j, deps(reg, clock))).outcome).toBe('SUCCEEDED')
    expect((await w.db.query(`SELECT 1 FROM discovery_candidates`)).rows).toHaveLength(3)   // re-seen records were not duplicated
  })
})

describe('per-source budgets', () => {
  it('defers (without using an attempt) when the per-minute limit is reached, and runs after the window', async () => {
    const clock = makeClock()
    await w.db.query(`UPDATE discovery_source_configs SET "requestsPerMinute" = 2, "maxConcurrency" = 5 WHERE "dataSourceId" = $1`, [SRC])
    const ids = []
    for (const s of ['electrician', 'plumber', 'interior-painting']) ids.push((await enqueue(s, clock)).jobId!)
    const reg = regOf(scripted(() => page([])))
    const outs = []
    for (const j of await claim(clock, { limit: 3 })) outs.push((await runJob(w.exec, j, deps(reg, clock))).outcome)
    expect(outs.sort()).toEqual(['DEFERRED', 'SUCCEEDED', 'SUCCEEDED'])
    const deferred = (await Promise.all(ids.map(job))).find((j) => j.status === 'QUEUED')!
    expect(deferred).toMatchObject({ attempts: 0, errorClass: 'RATE_LIMITED' })
    expect(deferred.runAfter.getTime()).toBeGreaterThan(clock().getTime())
    clock.advance(61_000)
    const [again] = await claim(clock)
    expect((await runJob(w.exec, again, deps(reg, clock))).outcome).toBe('SUCCEEDED')
  })

  it('defers to the next UTC day when the daily quota is spent', async () => {
    const clock = makeClock(new Date('2026-01-15T10:00:00Z'))
    await w.db.query(`UPDATE discovery_source_configs SET "dailyRequestQuota" = 1, "maxConcurrency" = 5 WHERE "dataSourceId" = $1`, [SRC])
    const a = await enqueue('electrician', clock), b = await enqueue('plumber', clock)
    const reg = regOf(scripted(() => page([])))
    const outs: string[] = []
    for (const j of await claim(clock, { limit: 2 })) outs.push((await runJob(w.exec, j, deps(reg, clock))).outcome)
    expect(outs.sort()).toEqual(['DEFERRED', 'SUCCEEDED'])
    const waiting = (await Promise.all([a.jobId!, b.jobId!].map(job))).find((j) => j.status === 'QUEUED')!
    expect(waiting.errorClass).toBe('QUOTA_EXHAUSTED'); expect(waiting.runAfter.toISOString()).toBe('2026-01-16T00:01:00.000Z')
  })
})

describe('worker tick', () => {
  it('runs a bounded number of jobs per pass and leaves the rest queued', async () => {
    const clock = makeClock()
    await w.db.query(`UPDATE discovery_source_configs SET "maxConcurrency" = 5 WHERE "dataSourceId" = $1`, [SRC])
    for (const s of ['electrician', 'plumber', 'interior-painting', 'exterior-painting', 'hardware-store', 'architect']) await enqueue(s, clock)
    const t = await runWorkerTick(w.exec, { registry: regOf(scripted(() => page([]))), clock, random: fixedRandom, concurrency: 2, maxJobs: 3 })
    expect(t.ran).toBe(3)
    expect((await w.db.query<{ n: number }>(`SELECT count(*)::int n FROM discovery_jobs WHERE status = 'QUEUED'`)).rows[0].n).toBe(3)
  })

  it('recovers abandoned jobs automatically at the start of a pass', async () => {
    const clock = makeClock()
    await enqueue('electrician', clock)
    await claim(clock, { leaseMs: 1000, workerId: 'crashed' })
    clock.advance(2000)
    const t = await runWorkerTick(w.exec, { registry: regOf(scripted(() => page([]))), clock, random: fixedRandom })
    expect(t.recovered.requeued).toBe(1); expect(t.ran).toBe(0)        // re-queued with backoff, so not runnable yet
    clock.advance(31_000)
    expect((await runWorkerTick(w.exec, { registry: regOf(scripted(() => page([]))), clock, random: fixedRandom })).ran).toBe(1)
  })

  it('a failing source never stops other sources from completing', async () => {
    const clock = makeClock()
    await addSource(w.db, { key: 'flaky', adapterKey: 'flaky', mappingKey: 'flaky', maps: { elec: ['electrician'] } })
    const good = scripted(() => page(['q-good1', 'q-good2']))
    const bad = scripted(() => { throw new AdapterError('flaky is down', 'RETRYABLE') }, 'flaky', 'flaky', 'flaky')
    const a = await enqueue('electrician', clock)
    const b = await enqueue('electrician', clock, { src: 'flaky' })
    const t = await runWorkerTick(w.exec, { registry: regOf(good, bad), clock, random: fixedRandom, concurrency: 2 })
    expect(t.ran).toBe(2)
    expect((await job(a.jobId!)).status).toBe('SUCCEEDED')
    expect((await job(b.jobId!))).toMatchObject({ status: 'QUEUED', lastError: 'flaky is down' })
    expect((await w.db.query(`SELECT 1 FROM discovery_candidates`)).rows).toHaveLength(2)          // the healthy source's results are intact
    expect((await w.db.query<{ consecutiveFailures: number }>(`SELECT "consecutiveFailures" FROM discovery_source_configs WHERE "dataSourceId" = 'flaky'`)).rows[0].consecutiveFailures).toBe(1)
    expect((await w.db.query<{ consecutiveFailures: number }>(`SELECT "consecutiveFailures" FROM discovery_source_configs WHERE "dataSourceId" = $1`, [SRC])).rows[0].consecutiveFailures).toBe(0)
  })
})
