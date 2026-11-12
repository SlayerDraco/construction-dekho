import { DirectoryError } from '../directory/errors'
import type { SqlExecutor } from '../directory/sql-executor'
import { writeAudit } from './audit'
import { getOrCreateCoverage } from './coverage'
import { AdapterError, type ErrorClass, type GeoArea, type JobStatus, type JobTrigger } from './types'

const ts = (d: Date) => d.toISOString()

export const LEASE_MS = 120_000
export const CIRCUIT_BREAKER_THRESHOLD = 5
export const CIRCUIT_BREAKER_PAUSE_MS = 15 * 60_000

export interface JobParams { pincode: string | null; city: string | null; state: string | null; radiusKm: number; resolutionQuality: string; categorySlug?: string }

export interface JobRow {
  id: string; coverageId: string; dataSourceId: string; categoryId: string; idempotencyKey: string
  status: JobStatus; trigger: JobTrigger; priority: number; attempts: number; maxAttempts: number
  runAfter: Date; lockedBy: string | null; lockedAt: Date | null; lockExpiresAt: Date | null
  cursor: unknown; pagesDone: number; recordsSeen: number; params: JobParams
  houseId: string | null; requestedById: string | null; errorClass: ErrorClass | null; lastError: string | null
  startedAt: Date | null; finishedAt: Date | null; createdAt: Date; updatedAt: Date
}

export async function logJobEvent(exec: SqlExecutor, jobId: string, level: 'info' | 'warn' | 'error', event: string, message?: string | null, data?: unknown) {
  await exec.run(
    `INSERT INTO "discovery_job_events" ("id","jobId","level","event","message","data","createdAt") VALUES (gen_random_uuid()::text,$1,$2,$3,$4,$5::jsonb,(now() AT TIME ZONE 'UTC'))`,
    [jobId, level, event, message ?? null, data === undefined ? null : JSON.stringify(data)])
}

/** Exponential backoff with +/-20% jitter, capped. `random` is injectable so tests are deterministic. */
export function computeBackoffMs(attempt: number, opts: { baseMs?: number; capMs?: number; random?: () => number } = {}): number {
  const base = opts.baseMs ?? 30_000, cap = opts.capMs ?? 3_600_000, random = opts.random ?? Math.random
  const raw = Math.min(cap, base * 2 ** Math.max(0, attempt - 1))
  return Math.round(raw * (0.8 + 0.4 * random()))
}

const nextUtcMidnight = (now: Date) => new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1, 0, 1, 0))

// ---------------------------------------------------------------------------------------------------------------------
// Enqueue (idempotent)
// ---------------------------------------------------------------------------------------------------------------------

export interface EnqueueInput {
  area: GeoArea
  radiusKm: number
  categoryId: string
  categorySlug?: string
  dataSourceId: string
  maxAttempts: number
  trigger: JobTrigger
  priority?: number
  houseId?: string | null
  requestedById?: string | null
}

export interface EnqueueResult { coverageId: string; jobId: string | null; created: boolean; reason?: 'ACTIVE_JOB_EXISTS' | 'WINDOW_ALREADY_HAS_JOB' }

/**
 * Creates the job that will fulfil a coverage, at most once per coverage at a time. The coverage row is locked for the
 * duration, so concurrent triggers (two page loads, a refresh and a user) collapse into one job. Cheap: a handful of indexed writes.
 */
export async function enqueueDiscoveryJob(exec: SqlExecutor, input: EnqueueInput, now: Date): Promise<EnqueueResult> {
  return exec.transaction(async (tx) => {
    const cov = await getOrCreateCoverage(tx, { area: input.area, radiusKm: input.radiusKm, categoryId: input.categoryId, dataSourceId: input.dataSourceId })

    const active = await tx.all<{ id: string }>(
      `SELECT "id" FROM "discovery_jobs" WHERE "coverageId" = $1 AND "status" IN ('QUEUED','RUNNING','PAUSED') LIMIT 1`, [cov.id])
    if (active[0]) return { coverageId: cov.id, jobId: active[0].id, created: false, reason: 'ACTIVE_JOB_EXISTS' as const }

    const seq = (await tx.all<{ n: number }>(`SELECT count(*)::int AS n FROM "discovery_jobs" WHERE "coverageId" = $1`, [cov.id]))[0].n
    const key = `${cov.id}:${seq}`
    const params: JobParams = {
      pincode: input.area.pincode, city: input.area.city, state: input.area.state, radiusKm: input.radiusKm,
      resolutionQuality: input.area.resolutionQuality, categorySlug: input.categorySlug,
    }
    const ins = await tx.all<{ id: string }>(
      `INSERT INTO "discovery_jobs" ("id","coverageId","dataSourceId","categoryId","idempotencyKey","status","trigger","priority","attempts","maxAttempts","runAfter","params","houseId","requestedById","createdAt","updatedAt")
       VALUES (gen_random_uuid()::text,$1,$2,$3,$4,'QUEUED',$5::"DiscoveryJobTrigger",$6,0,$7,$8::timestamp,$9::jsonb,$10,$11,$8::timestamp,$8::timestamp)
       ON CONFLICT ("idempotencyKey") DO NOTHING RETURNING "id"`,
      [cov.id, input.dataSourceId, input.categoryId, key, input.trigger, input.priority ?? 0, input.maxAttempts, ts(now), JSON.stringify(params), input.houseId ?? null, input.requestedById ?? null])
    if (!ins[0]) return { coverageId: cov.id, jobId: null, created: false, reason: 'WINDOW_ALREADY_HAS_JOB' as const }

    await tx.run(`UPDATE "discovery_coverages" SET "status" = 'PENDING', "errorCode" = NULL, "errorMessage" = NULL, "updatedAt" = $2::timestamp WHERE "id" = $1`, [cov.id, ts(now)])
    await logJobEvent(tx, ins[0].id, 'info', 'queued', `Queued by ${input.trigger}`, { priority: input.priority ?? 0 })
    return { coverageId: cov.id, jobId: ins[0].id, created: true }
  })
}

// ---------------------------------------------------------------------------------------------------------------------
// Claim / lease / recover
// ---------------------------------------------------------------------------------------------------------------------

interface ConfigLock { enabled: boolean; maxConcurrency: number; pausedUntil: Date | null }

/**
 * Claims up to `limit` runnable jobs. Uses FOR UPDATE SKIP LOCKED so concurrent workers never take the same job, and
 * serialises per-source decisions by locking that source's config row, so maxConcurrency holds across workers.
 * Short transaction, no session state: safe behind a transaction-mode pooler such as Neon's.
 */
export async function claimJobs(exec: SqlExecutor, o: { workerId: string; limit: number; leaseMs?: number; now: Date }): Promise<JobRow[]> {
  const lease = o.leaseMs ?? LEASE_MS
  return exec.transaction(async (tx) => {
    const cands = await tx.all<{ id: string; dataSourceId: string }>(
      `SELECT "id","dataSourceId" FROM "discovery_jobs" WHERE "status" = 'QUEUED' AND "runAfter" <= $1::timestamp
       ORDER BY "priority" DESC, "runAfter" ASC, "createdAt" ASC LIMIT 50 FOR UPDATE SKIP LOCKED`, [ts(o.now)])
    const claimed: JobRow[] = []
    for (const c of cands) {
      if (claimed.length >= o.limit) break
      const cfg = (await tx.all<ConfigLock>(`SELECT "enabled","maxConcurrency","pausedUntil" FROM "discovery_source_configs" WHERE "dataSourceId" = $1 FOR UPDATE`, [c.dataSourceId]))[0]
      if (!cfg || !cfg.enabled) continue
      if (cfg.pausedUntil && cfg.pausedUntil.getTime() > o.now.getTime()) continue
      const running = (await tx.all<{ n: number }>(`SELECT count(*)::int AS n FROM "discovery_jobs" WHERE "dataSourceId" = $1 AND "status" = 'RUNNING'`, [c.dataSourceId]))[0].n
      if (running >= cfg.maxConcurrency) continue
      const rows = await tx.all<JobRow>(
        `UPDATE "discovery_jobs" SET "status" = 'RUNNING', "lockedBy" = $2, "lockedAt" = $3::timestamp, "lockExpiresAt" = $4::timestamp, "attempts" = "attempts" + 1,
           "startedAt" = COALESCE("startedAt", $3::timestamp), "updatedAt" = $3::timestamp
         WHERE "id" = $1 AND "status" = 'QUEUED' RETURNING *`,
        [c.id, o.workerId, ts(o.now), ts(new Date(o.now.getTime() + lease))])
      if (!rows[0]) continue
      await tx.run(`UPDATE "discovery_coverages" SET "status" = 'RUNNING', "lastAttemptAt" = $2::timestamp, "updatedAt" = $2::timestamp WHERE "id" = $1`, [rows[0].coverageId, ts(o.now)])
      await logJobEvent(tx, rows[0].id, 'info', 'claimed', `Attempt ${rows[0].attempts}/${rows[0].maxAttempts} by ${o.workerId}`)
      claimed.push(rows[0])
    }
    return claimed
  })
}

/** Extends the lease. Returns false when this worker no longer owns a RUNNING job (paused, cancelled, or lease lost). */
export async function heartbeat(exec: SqlExecutor, jobId: string, workerId: string, now: Date, leaseMs = LEASE_MS): Promise<boolean> {
  const n = await exec.run(
    `UPDATE "discovery_jobs" SET "lockExpiresAt" = $3::timestamp, "updatedAt" = $4::timestamp WHERE "id" = $1 AND "lockedBy" = $2 AND "status" = 'RUNNING'`,
    [jobId, workerId, ts(new Date(now.getTime() + leaseMs)), ts(now)])
  return n === 1
}

export async function saveProgress(exec: SqlExecutor, jobId: string, workerId: string, p: { cursor: unknown; pagesDone: number; recordsSeen: number }, now: Date): Promise<boolean> {
  const n = await exec.run(
    `UPDATE "discovery_jobs" SET "cursor" = $3::jsonb, "pagesDone" = $4, "recordsSeen" = $5, "lockExpiresAt" = $6::timestamp, "updatedAt" = $7::timestamp
     WHERE "id" = $1 AND "lockedBy" = $2 AND "status" = 'RUNNING'`,
    [jobId, workerId, JSON.stringify(p.cursor ?? null), p.pagesDone, p.recordsSeen, ts(new Date(now.getTime() + LEASE_MS)), ts(now)])
  return n === 1
}

/** Jobs whose worker vanished (lease expired) go back to the queue, or to DEAD when attempts are exhausted. */
export async function recoverStaleJobs(exec: SqlExecutor, now: Date, random?: () => number): Promise<{ requeued: number; dead: number }> {
  return exec.transaction(async (tx) => {
    const stale = await tx.all<{ id: string; attempts: number; maxAttempts: number; coverageId: string }>(
      `SELECT "id","attempts","maxAttempts","coverageId" FROM "discovery_jobs" WHERE "status" = 'RUNNING' AND "lockExpiresAt" < $1::timestamp FOR UPDATE SKIP LOCKED`, [ts(now)])
    let requeued = 0, dead = 0
    for (const j of stale) {
      if (j.attempts >= j.maxAttempts) {
        await tx.run(`UPDATE "discovery_jobs" SET "status" = 'DEAD', "errorClass" = 'RETRYABLE', "lastError" = 'Worker lease expired and attempts are exhausted', "lockedBy" = NULL, "lockExpiresAt" = NULL, "finishedAt" = $2::timestamp, "updatedAt" = $2::timestamp WHERE "id" = $1`, [j.id, ts(now)])
        await tx.run(`UPDATE "discovery_coverages" SET "status" = 'FAILED', "errorCode" = 'DEAD', "errorMessage" = 'Worker lease expired and attempts are exhausted', "updatedAt" = $2::timestamp WHERE "id" = $1`, [j.coverageId, ts(now)])
        await logJobEvent(tx, j.id, 'error', 'dead', 'Lease expired and attempts are exhausted')
        dead++
      } else {
        const runAfter = new Date(now.getTime() + computeBackoffMs(j.attempts, { random }))
        await tx.run(`UPDATE "discovery_jobs" SET "status" = 'QUEUED', "lockedBy" = NULL, "lockExpiresAt" = NULL, "runAfter" = $2::timestamp, "lastError" = 'Worker lease expired', "updatedAt" = $3::timestamp WHERE "id" = $1`, [j.id, ts(runAfter), ts(now)])
        await tx.run(`UPDATE "discovery_coverages" SET "status" = 'PENDING', "updatedAt" = $2::timestamp WHERE "id" = $1`, [j.coverageId, ts(now)])
        await logJobEvent(tx, j.id, 'warn', 'lease_expired', 'Worker lease expired; job re-queued', { runAfter })
        requeued++
      }
    }
    return { requeued, dead }
  })
}

// ---------------------------------------------------------------------------------------------------------------------
// Completion / failure
// ---------------------------------------------------------------------------------------------------------------------

export interface JobSummary { candidateCount: number; acceptedCount: number; rejectedCount: number; reviewCount: number; duplicateCount: number; truncated: boolean }

export async function completeJob(exec: SqlExecutor, job: JobRow, workerId: string, now: Date, s: JobSummary, nextRefreshAt: Date): Promise<boolean> {
  return exec.transaction(async (tx) => {
    const done = await tx.run(
      `UPDATE "discovery_jobs" SET "status" = 'SUCCEEDED', "lockedBy" = NULL, "lockExpiresAt" = NULL, "errorClass" = NULL, "lastError" = NULL, "finishedAt" = $3::timestamp, "updatedAt" = $3::timestamp
       WHERE "id" = $1 AND "lockedBy" = $2 AND "status" = 'RUNNING'`, [job.id, workerId, ts(now)])
    if (done !== 1) return false // lost ownership (paused/cancelled/recovered): write nothing else
    await tx.run(
      `UPDATE "discovery_coverages" SET "status" = 'SUCCEEDED', "lastSuccessAt" = $2::timestamp, "nextRefreshAt" = $3::timestamp, "resultsTruncated" = $4,
         "candidateCount" = $5, "acceptedCount" = $6, "rejectedCount" = $7, "reviewCount" = $8, "duplicateCount" = $9, "errorCode" = NULL, "errorMessage" = NULL, "updatedAt" = $2::timestamp
       WHERE "id" = $1`, [job.coverageId, ts(now), ts(nextRefreshAt), s.truncated, s.candidateCount, s.acceptedCount, s.rejectedCount, s.reviewCount, s.duplicateCount])
    await tx.run(`UPDATE "discovery_source_configs" SET "consecutiveFailures" = 0, "updatedAt" = $2::timestamp WHERE "dataSourceId" = $1`, [job.dataSourceId, ts(now)])
    await logJobEvent(tx, job.id, 'info', 'succeeded', `${s.candidateCount} records processed`, s)
    return true
  })
}

export type FailureOutcome = 'REQUEUED' | 'RATE_LIMITED' | 'QUOTA_DEFERRED' | 'FAILED' | 'DEAD' | 'LOST'

/** Classifies a failure and applies the retry policy. Rate limits and quota never consume an attempt. */
export async function failJob(exec: SqlExecutor, job: JobRow, workerId: string, err: unknown, now: Date, random?: () => number): Promise<FailureOutcome> {
  const cls: ErrorClass = err instanceof AdapterError ? err.errorClass : 'RETRYABLE'
  const message = (err instanceof Error ? err.message : String(err)).slice(0, 500)
  return exec.transaction(async (tx) => {
    const own = await tx.all<{ attempts: number }>(`SELECT "attempts" FROM "discovery_jobs" WHERE "id" = $1 AND "lockedBy" = $2 AND "status" = 'RUNNING' FOR UPDATE`, [job.id, workerId])
    if (!own[0]) return 'LOST'
    const attempts = own[0].attempts

    const requeue = async (runAfter: Date, refund: boolean, event: string, level: 'warn' | 'error' = 'warn') => {
      await tx.run(
        `UPDATE "discovery_jobs" SET "status" = 'QUEUED', "lockedBy" = NULL, "lockExpiresAt" = NULL, "runAfter" = $2::timestamp, "attempts" = $3, "errorClass" = $4::"DiscoveryErrorClass", "lastError" = $5, "updatedAt" = $6::timestamp WHERE "id" = $1`,
        [job.id, ts(runAfter), refund ? Math.max(0, attempts - 1) : attempts, cls, message, ts(now)])
      await tx.run(`UPDATE "discovery_coverages" SET "status" = 'PENDING', "updatedAt" = $2::timestamp WHERE "id" = $1`, [job.coverageId, ts(now)])
      await logJobEvent(tx, job.id, level, event, message, { errorClass: cls, runAfter, attempts })
    }
    const terminal = async (status: 'FAILED' | 'DEAD') => {
      await tx.run(
        `UPDATE "discovery_jobs" SET "status" = $2::"DiscoveryJobStatus", "lockedBy" = NULL, "lockExpiresAt" = NULL, "errorClass" = $3::"DiscoveryErrorClass", "lastError" = $4, "finishedAt" = $5::timestamp, "updatedAt" = $5::timestamp WHERE "id" = $1`,
        [job.id, status, cls, message, ts(now)])
      await tx.run(`UPDATE "discovery_coverages" SET "status" = 'FAILED', "errorCode" = $2, "errorMessage" = $3, "updatedAt" = $4::timestamp WHERE "id" = $1`, [job.coverageId, cls, message, ts(now)])
      await logJobEvent(tx, job.id, 'error', status === 'DEAD' ? 'dead' : 'failed', message, { errorClass: cls, attempts })
    }
    const countFailure = async () => {
      const r = await tx.all<{ consecutiveFailures: number }>(
        `UPDATE "discovery_source_configs" SET "consecutiveFailures" = "consecutiveFailures" + 1, "updatedAt" = $2::timestamp WHERE "dataSourceId" = $1 RETURNING "consecutiveFailures"`, [job.dataSourceId, ts(now)])
      if (r[0] && r[0].consecutiveFailures >= CIRCUIT_BREAKER_THRESHOLD) {
        await tx.run(
          `UPDATE "discovery_source_configs" SET "pausedUntil" = $2::timestamp, "pausedReason" = $3 WHERE "dataSourceId" = $1`,
          [job.dataSourceId, ts(new Date(now.getTime() + CIRCUIT_BREAKER_PAUSE_MS)), `Auto-paused after ${r[0].consecutiveFailures} consecutive failures`])
        await logJobEvent(tx, job.id, 'warn', 'circuit_open', 'Source auto-paused after repeated failures')
      }
    }

    if (cls === 'RATE_LIMITED') {
      const wait = err instanceof AdapterError && err.retryAfterMs ? err.retryAfterMs : 60_000
      await requeue(new Date(now.getTime() + wait), true, 'rate_limited')
      return 'RATE_LIMITED'
    }
    if (cls === 'QUOTA_EXHAUSTED') {
      await requeue(nextUtcMidnight(now), true, 'quota_deferred')
      return 'QUOTA_DEFERRED'
    }
    if (cls === 'PERMANENT' || cls === 'POLICY_BLOCKED') {
      await terminal('FAILED')
      if (cls === 'PERMANENT') await countFailure()
      return 'FAILED'
    }
    // RETRYABLE
    await countFailure()
    if (attempts >= job.maxAttempts) { await terminal('DEAD'); return 'DEAD' }
    await requeue(new Date(now.getTime() + computeBackoffMs(attempts, { random })), false, 'retry_scheduled')
    return 'REQUEUED'
  })
}

/** Gives the job back without counting an attempt (used when a per-source budget is spent). */
export async function deferJob(exec: SqlExecutor, job: JobRow, workerId: string, runAfter: Date, errorClass: 'RATE_LIMITED' | 'QUOTA_EXHAUSTED', message: string, now: Date): Promise<boolean> {
  return exec.transaction(async (tx) => {
    const n = await tx.run(
      `UPDATE "discovery_jobs" SET "status" = 'QUEUED', "lockedBy" = NULL, "lockExpiresAt" = NULL, "runAfter" = $3::timestamp, "attempts" = GREATEST("attempts" - 1, 0), "errorClass" = $4::"DiscoveryErrorClass", "lastError" = $5, "updatedAt" = $6::timestamp
       WHERE "id" = $1 AND "lockedBy" = $2 AND "status" = 'RUNNING'`, [job.id, workerId, ts(runAfter), errorClass, message, ts(now)])
    if (n !== 1) return false
    await tx.run(`UPDATE "discovery_coverages" SET "status" = 'PENDING', "updatedAt" = $2::timestamp WHERE "id" = $1`, [job.coverageId, ts(now)])
    await logJobEvent(tx, job.id, 'warn', errorClass === 'RATE_LIMITED' ? 'rate_limited' : 'quota_deferred', message, { runAfter })
    return true
  })
}

// ---------------------------------------------------------------------------------------------------------------------
// Per-source request budget
// ---------------------------------------------------------------------------------------------------------------------

export async function logRequest(
  exec: SqlExecutor,
  r: { jobId: string | null; dataSourceId: string; ok: boolean; durationMs: number; resultCount: number; httpStatus?: number | null; fieldMask?: string | null; costPaise?: number | null; quotaRemaining?: number | null; errorClass?: ErrorClass | null; errorMessage?: string | null },
  now: Date
) {
  await exec.run(
    `INSERT INTO "discovery_request_logs" ("id","jobId","dataSourceId","requestedAt","durationMs","ok","httpStatus","resultCount","fieldMask","costPaise","quotaRemaining","errorClass","errorMessage")
     VALUES (gen_random_uuid()::text,$1,$2,$3::timestamp,$4,$5,$6,$7,$8,$9,$10,$11::"DiscoveryErrorClass",$12)`,
    [r.jobId, r.dataSourceId, ts(now), r.durationMs, r.ok, r.httpStatus ?? null, r.resultCount, r.fieldMask ?? null, r.costPaise ?? null, r.quotaRemaining ?? null, r.errorClass ?? null, r.errorMessage?.slice(0, 500) ?? null])
}

export type Budget = { ok: true } | { ok: false; errorClass: 'RATE_LIMITED' | 'QUOTA_EXHAUSTED'; retryAt: Date; reason: string }

/** Checks the source's requests-per-minute and daily quota from the request log. Both are enforced by us, not assumed. */
export async function checkSourceBudget(exec: SqlExecutor, dataSourceId: string, cfg: { requestsPerMinute: number; dailyRequestQuota: number | null }, now: Date): Promise<Budget> {
  const minute = await exec.all<{ n: number; oldest: Date | null }>(
    `SELECT count(*)::int AS n, min("requestedAt") AS oldest FROM "discovery_request_logs" WHERE "dataSourceId" = $1 AND "requestedAt" > $2::timestamp`,
    [dataSourceId, ts(new Date(now.getTime() - 60_000))])
  if (minute[0].n >= cfg.requestsPerMinute) {
    const retryAt = new Date((minute[0].oldest ?? now).getTime() + 60_000 + 250)
    return { ok: false, errorClass: 'RATE_LIMITED', retryAt, reason: `Per-minute limit of ${cfg.requestsPerMinute} reached` }
  }
  if (cfg.dailyRequestQuota !== null) {
    const startOfDay = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()))
    const day = (await exec.all<{ n: number }>(`SELECT count(*)::int AS n FROM "discovery_request_logs" WHERE "dataSourceId" = $1 AND "requestedAt" >= $2::timestamp`, [dataSourceId, ts(startOfDay)]))[0].n
    if (day >= cfg.dailyRequestQuota) return { ok: false, errorClass: 'QUOTA_EXHAUSTED', retryAt: nextUtcMidnight(now), reason: `Daily quota of ${cfg.dailyRequestQuota} requests reached` }
  }
  return { ok: true }
}

// ---------------------------------------------------------------------------------------------------------------------
// Admin controls (every transition is guarded, evented and audited)
// ---------------------------------------------------------------------------------------------------------------------

export type JobAction = 'pause' | 'resume' | 'cancel' | 'retry'

const ACTIONS: Record<JobAction, { from: JobStatus[]; to: JobStatus; audit: 'DISCOVERY_JOB_PAUSED' | 'DISCOVERY_JOB_RESUMED' | 'DISCOVERY_JOB_CANCELLED' | 'DISCOVERY_JOB_RETRIED' }> = {
  pause: { from: ['QUEUED', 'RUNNING'], to: 'PAUSED', audit: 'DISCOVERY_JOB_PAUSED' },
  resume: { from: ['PAUSED'], to: 'QUEUED', audit: 'DISCOVERY_JOB_RESUMED' },
  cancel: { from: ['QUEUED', 'RUNNING', 'PAUSED'], to: 'CANCELLED', audit: 'DISCOVERY_JOB_CANCELLED' },
  retry: { from: ['FAILED', 'DEAD', 'CANCELLED'], to: 'QUEUED', audit: 'DISCOVERY_JOB_RETRIED' },
}

export async function controlJob(exec: SqlExecutor, jobId: string, action: JobAction, actorId: string, now: Date, reason?: string): Promise<{ id: string; status: JobStatus }> {
  const spec = ACTIONS[action]
  return exec.transaction(async (tx) => {
    const cur = (await tx.all<JobRow>(`SELECT * FROM "discovery_jobs" WHERE "id" = $1 FOR UPDATE`, [jobId]))[0]
    if (!cur) throw new DirectoryError(404, 'Job not found', 'NOT_FOUND')
    if (!spec.from.includes(cur.status)) throw new DirectoryError(409, `Cannot ${action} a job that is ${cur.status}`, 'INVALID_TRANSITION')

    if (action === 'retry') {
      const other = await tx.all(`SELECT 1 FROM "discovery_jobs" WHERE "coverageId" = $1 AND "id" <> $2 AND "status" IN ('QUEUED','RUNNING','PAUSED') LIMIT 1`, [cur.coverageId, cur.id])
      if (other.length) throw new DirectoryError(409, 'Another job is already active for this coverage', 'ACTIVE_JOB_EXISTS')
      await tx.run(
        `UPDATE "discovery_jobs" SET "status" = 'QUEUED', "attempts" = 0, "runAfter" = $2::timestamp, "errorClass" = NULL, "lastError" = NULL, "finishedAt" = NULL, "lockedBy" = NULL, "lockExpiresAt" = NULL, "updatedAt" = $2::timestamp WHERE "id" = $1`,
        [cur.id, ts(now)])
      await tx.run(`UPDATE "discovery_coverages" SET "status" = 'PENDING', "errorCode" = NULL, "errorMessage" = NULL, "updatedAt" = $2::timestamp WHERE "id" = $1`, [cur.coverageId, ts(now)])
    } else if (action === 'cancel') {
      await tx.run(`UPDATE "discovery_jobs" SET "status" = 'CANCELLED', "lockedBy" = NULL, "lockExpiresAt" = NULL, "finishedAt" = $2::timestamp, "updatedAt" = $2::timestamp WHERE "id" = $1`, [cur.id, ts(now)])
      await tx.run(`UPDATE "discovery_coverages" SET "status" = 'CANCELLED', "updatedAt" = $2::timestamp WHERE "id" = $1`, [cur.coverageId, ts(now)])
    } else if (action === 'pause') {
      await tx.run(`UPDATE "discovery_jobs" SET "status" = 'PAUSED', "lockedBy" = NULL, "lockExpiresAt" = NULL, "updatedAt" = $2::timestamp WHERE "id" = $1`, [cur.id, ts(now)])
    } else {
      await tx.run(`UPDATE "discovery_jobs" SET "status" = 'QUEUED', "runAfter" = $2::timestamp, "updatedAt" = $2::timestamp WHERE "id" = $1`, [cur.id, ts(now)])
    }

    await logJobEvent(tx, cur.id, 'info', action, reason ?? `Job ${action} by administrator`, { from: cur.status, to: spec.to, previousAttempts: cur.attempts })
    await writeAudit(tx, { actorId, action: spec.audit, entityType: 'DiscoveryJob', entityId: cur.id, before: { status: cur.status, attempts: cur.attempts }, after: { status: spec.to }, reason: reason ?? null })
    return { id: cur.id, status: spec.to }
  })
}
