import { randomUUID } from 'node:crypto'
import type { SqlExecutor } from '../directory/sql-executor'
import type { AdapterRegistry } from './adapters/registry'
import type { SearchPage } from './adapters/types'
import { loadSearchCategory } from './category-mapping'
import { computeNextRefresh } from './coverage'
import { ingestRecord, type IngestOutcome } from './pipeline'
import { canRunSource, loadSourceConfig, loadSourcePolicyById } from './policy'
import { checkSourceBudget, claimJobs, completeJob, deferJob, failJob, heartbeat, logJobEvent, logRequest, recoverStaleJobs, saveProgress, type JobRow, type JobSummary } from './queue'
import { purgeExpiredSourceData } from './retention'
import { AdapterError, systemClock, type Clock, type GeoArea } from './types'

export interface WorkerDeps {
  registry: AdapterRegistry
  clock?: Clock
  workerId?: string
  random?: () => number
  adapterTimeoutMs?: number
}

export type RunResult =
  | { jobId: string; outcome: 'SUCCEEDED'; summary: JobSummary }
  | { jobId: string; outcome: 'STOPPED' | 'DEFERRED' | 'REQUEUED' | 'RATE_LIMITED' | 'QUOTA_DEFERRED' | 'FAILED' | 'DEAD' | 'LOST'; error?: string }

interface Totals extends JobSummary { errors: number }
const emptyTotals = (): Totals => ({ candidateCount: 0, acceptedCount: 0, rejectedCount: 0, reviewCount: 0, duplicateCount: 0, truncated: false, errors: 0 })

function tally(t: Totals, o: IngestOutcome) {
  if (o.outcome === 'UNCHANGED') return
  t.candidateCount++
  if (o.outcome === 'PUBLISHED' || o.outcome === 'LINKED') t.acceptedCount++
  else if (o.outcome === 'REJECTED' || o.outcome === 'INVALID') t.rejectedCount++
  else if (o.outcome === 'REVIEW') t.reviewCount++
  if (o.duplicateBand === 'MEDIUM' || o.duplicateBand === 'HIGH') if (o.outcome !== 'LINKED') t.duplicateCount++
}

function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout>
  const timeout = new Promise<never>((_, rej) => { timer = setTimeout(() => rej(new AdapterError(`Source did not respond within ${ms} ms`, 'RETRYABLE')), ms) })
  return Promise.race([p, timeout]).finally(() => clearTimeout(timer))
}

interface CursorState { c: unknown; t: Totals }
const readCursor = (raw: unknown): CursorState => {
  const r = raw as Partial<CursorState> | null
  return r && typeof r === 'object' && 't' in r ? { c: r.c ?? null, t: { ...emptyTotals(), ...(r.t as Totals) } } : { c: null, t: emptyTotals() }
}

/**
 * Runs one claimed job to completion, one page at a time.
 * - Progress (cursor + counters) is saved after every page, so a retry RESUMES instead of starting over.
 * - Every write is guarded by lease ownership: a paused, cancelled or recovered job is never overwritten by a stale worker.
 * - A single bad record is isolated and counted; it never fails the whole job.
 * - Any thrown error is classified and handed to the retry policy.
 */
export async function runJob(exec: SqlExecutor, job: JobRow, deps: WorkerDeps): Promise<RunResult> {
  const clock = deps.clock ?? systemClock
  const workerId = job.lockedBy ?? deps.workerId ?? 'worker'
  try {
    const policy = await loadSourcePolicyById(exec, job.dataSourceId)
    if (!policy) throw new AdapterError('Source no longer exists', 'PERMANENT')
    const config = await loadSourceConfig(exec, job.dataSourceId)
    const adapter = config ? deps.registry.get(config.adapterKey) : null
    if (!config || !adapter) throw new AdapterError(`Adapter "${config?.adapterKey ?? 'unknown'}" is not registered`, 'PERMANENT')
    const gate = canRunSource(policy, config, clock())
    if (!gate.ok) throw new AdapterError(gate.reason, 'POLICY_BLOCKED')
    const avail = adapter.availability()
    if (!avail.available) throw new AdapterError(avail.reason ?? 'Adapter unavailable', 'POLICY_BLOCKED')

    const cov = (await exec.all<{ pincode: string | null; locality: string | null; city: string | null; district: string | null; state: string | null; latitude: number | null; longitude: number | null; resolutionQuality: GeoArea['resolutionQuality']; geoKey: string; radiusKm: number }>(
      `SELECT "pincode","locality","city","district","state","latitude","longitude","resolutionQuality"::text AS "resolutionQuality","geoKey","radiusKm" FROM "discovery_coverages" WHERE "id" = $1`, [job.coverageId]))[0]
    if (!cov) throw new AdapterError('Coverage row is missing', 'PERMANENT')
    const area: GeoArea = { ...cov, note: 'from coverage' }
    const category = await loadSearchCategory(exec, job.categoryId, adapter.descriptor.mappingSourceKey)
    if (!category) throw new AdapterError('Category no longer exists', 'PERMANENT')

    const state = readCursor(job.cursor)
    let cursor = state.c
    const totals = state.t
    let pagesDone = job.pagesDone
    let recordsSeen = job.recordsSeen
    let truncated = false

    for (;;) {
      if (!(await heartbeat(exec, job.id, workerId, clock()))) return { jobId: job.id, outcome: 'STOPPED' }

      const budget = await checkSourceBudget(exec, job.dataSourceId, config, clock())
      if (!budget.ok) {
        await deferJob(exec, job, workerId, budget.retryAt, budget.errorClass, budget.reason, clock())
        return { jobId: job.id, outcome: 'DEFERRED', error: budget.reason }
      }

      const started = Date.now()
      let page: SearchPage
      try {
        page = await withTimeout(adapter.search({ area, radiusKm: cov.radiusKm, category, cursor, pageSize: config.pageSize }), deps.adapterTimeoutMs ?? 20_000)
      } catch (e) {
        await logRequest(exec, { jobId: job.id, dataSourceId: job.dataSourceId, ok: false, durationMs: Date.now() - started, resultCount: 0, httpStatus: e instanceof AdapterError ? e.httpStatus ?? null : null, errorClass: e instanceof AdapterError ? e.errorClass : 'RETRYABLE', errorMessage: e instanceof Error ? e.message : String(e) }, clock())
        throw e
      }
      await logRequest(exec, { jobId: job.id, dataSourceId: job.dataSourceId, ok: true, durationMs: Date.now() - started, resultCount: page.records.length, httpStatus: page.meta.httpStatus ?? null, fieldMask: page.meta.fieldMask ?? null, costPaise: page.meta.costPaise ?? null, quotaRemaining: page.meta.quotaRemaining ?? null }, clock())

      for (const rec of page.records) {
        try {
          tally(totals, await ingestRecord(exec, rec, { policy, descriptor: adapter.descriptor, area, radiusKm: cov.radiusKm, coverageId: job.coverageId, jobId: job.id, now: clock() }))
        } catch (e) {
          totals.errors++
          await logJobEvent(exec, job.id, 'warn', 'record_error', e instanceof Error ? e.message.slice(0, 300) : String(e), { externalId: (rec as { externalId?: string })?.externalId ?? null })
        }
      }

      pagesDone++
      recordsSeen += page.records.length
      cursor = page.nextCursor
      if (!(await saveProgress(exec, job.id, workerId, { cursor: { c: cursor, t: totals }, pagesDone, recordsSeen }, clock()))) return { jobId: job.id, outcome: 'STOPPED' }

      if (cursor == null) { truncated = !!page.truncated; break }
      if (pagesDone >= config.maxPagesPerJob) { truncated = true; break }
    }

    const { errors: _errors, ...summary } = totals
    void _errors
    summary.truncated = truncated
    const done = await completeJob(exec, job, workerId, clock(), summary, computeNextRefresh(clock(), config, policy))
    return done ? { jobId: job.id, outcome: 'SUCCEEDED', summary } : { jobId: job.id, outcome: 'STOPPED' }
  } catch (e) {
    const outcome = await failJob(exec, job, workerId, e, clock(), deps.random)
    return { jobId: job.id, outcome, error: e instanceof Error ? e.message : String(e) }
  }
}

export interface TickOptions extends WorkerDeps {
  concurrency?: number
  maxJobs?: number
  budgetMs?: number
}

export interface TickSummary { workerId: string; recovered: { requeued: number; dead: number }; ran: number; results: RunResult[]; purged: { candidatePayloads: number; candidatesScrubbed: number; sourceRecords: number } }

/**
 * One bounded unit of worker activity: recover abandoned jobs, claim runnable jobs (respecting per-source limits), run them with
 * bounded concurrency, then purge expired source data. Safe to call from cron, a CLI loop, or the admin "process now" button.
 */
export async function runWorkerTick(exec: SqlExecutor, o: TickOptions): Promise<TickSummary> {
  const clock = o.clock ?? systemClock
  const workerId = o.workerId ?? `worker-${randomUUID().slice(0, 8)}`
  const recovered = await recoverStaleJobs(exec, clock(), o.random)
  const results: RunResult[] = []
  const started = Date.now()
  const maxJobs = o.maxJobs ?? 10
  const budgetMs = o.budgetMs ?? 25_000
  while (results.length < maxJobs && Date.now() - started < budgetMs) {
    const claimed = await claimJobs(exec, { workerId, limit: Math.min(o.concurrency ?? 2, maxJobs - results.length), now: clock() })
    if (!claimed.length) break
    results.push(...(await Promise.all(claimed.map((j) => runJob(exec, j, { ...o, workerId })))))
  }
  const purged = await purgeExpiredSourceData(exec, clock())
  return { workerId, recovered, ran: results.length, results, purged }
}
