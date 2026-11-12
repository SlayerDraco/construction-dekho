import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { NextRequest, NextResponse } from 'next/server'
import { categoryIds, discoverLudhiana, insertHouse, insertUser, makeClock, resetState, seededWorld, type World } from './helpers'

/* eslint-disable @typescript-eslint/no-explicit-any */
const h = vi.hoisted(() => ({
  db: null as any,
  queries: 0,
  after: [] as (() => Promise<void>)[],
  admin: (async () => ({ user: null, error: null })) as () => Promise<any>,
  auth: (async () => ({ user: null, error: null })) as () => Promise<any>,
  house: (async () => ({ user: null, error: null })) as (id: string, perm: string) => Promise<any>,
  failNext: false,
}))

vi.mock('@/lib/prisma', () => {
  const run = (q: any) => ({
    $queryRawUnsafe: async (sql: string, ...p: unknown[]) => { h.queries++; if (h.failNext) { h.failNext = false; throw new Error('SECRET connection string postgres://user:pw@host/db') } return (await q.query(sql, p)).rows },
    $executeRawUnsafe: async (sql: string, ...p: unknown[]) => { h.queries++; return (await q.query(sql, p)).affectedRows ?? 0 },
  })
  return { prisma: { ...run({ query: (...a: any[]) => h.db.query(...a) }), $transaction: async (fn: any) => h.db.transaction(async (tx: any) => fn(run(tx))) } }
})
vi.mock('@/lib/auth', () => ({
  requireAdmin: () => h.admin(), requireAuth: () => h.auth(), requireHouseAccess: (id: string, perm: string) => h.house(id, perm),
}))
vi.mock('next/server', async (orig) => ({ ...(await orig<typeof import('next/server')>()), after: (fn: () => Promise<void>) => { h.after.push(fn) } }))

import * as overview from '@/app/api/admin/vendor-intelligence/overview/route'
import * as coverage from '@/app/api/admin/vendor-intelligence/coverage/route'
import * as preview from '@/app/api/admin/vendor-intelligence/discovery/preview/route'
import * as start from '@/app/api/admin/vendor-intelligence/discovery/start/route'
import * as jobs from '@/app/api/admin/vendor-intelligence/jobs/route'
import * as jobDetail from '@/app/api/admin/vendor-intelligence/jobs/[id]/route'
import * as jobAction from '@/app/api/admin/vendor-intelligence/jobs/[id]/action/route'
import * as workerRun from '@/app/api/admin/vendor-intelligence/worker/run/route'
import * as candidates from '@/app/api/admin/vendor-intelligence/candidates/route'
import * as candidateDetail from '@/app/api/admin/vendor-intelligence/candidates/[id]/route'
import * as candidateAction from '@/app/api/admin/vendor-intelligence/candidates/[id]/action/route'
import * as sources from '@/app/api/admin/vendor-intelligence/sources/route'
import * as sourceCfg from '@/app/api/admin/vendor-intelligence/sources/[key]/route'
import * as policy from '@/app/api/admin/vendor-intelligence/sources/[key]/policy-review/route'
import * as unmapped from '@/app/api/admin/vendor-intelligence/mappings/unmapped/route'
import * as mappings from '@/app/api/admin/vendor-intelligence/mappings/route'
import * as search from '@/app/api/directory/search/route'
import * as dstatus from '@/app/api/directory/discovery-status/route'
import * as houseDiscovery from '@/app/api/houses/[houseId]/discovery/route'
import * as tick from '@/app/api/internal/discovery/tick/route'

let w: World
const UUID = '00000000-0000-4000-8000-000000000000'
const req = (url: string, method = 'GET', body?: unknown, headers: Record<string, string> = {}) =>
  new NextRequest(`http://localhost${url}`, { method, headers: { 'content-type': 'application/json', ...headers }, body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body) })
const ctx = <T extends Record<string, string>>(p: T) => ({ params: Promise.resolve(p) })
const HID = '11111111-1111-4111-8111-111111111111'   // project ids are UUIDs
const json = async (r: Response) => ({ status: r.status, body: await r.json().catch(() => null), headers: r.headers })

const unauth = () => ({ user: null, error: NextResponse.json({ error: 'Not authenticated' }, { status: 401 }) })
const forbidden = () => ({ user: null, error: NextResponse.json({ error: 'Forbidden' }, { status: 403 }) })
const asAnon = () => { h.admin = async () => unauth(); h.auth = async () => unauth(); h.house = async () => unauth() }
const asOwner = (id = 'owner1') => { h.admin = async () => forbidden(); h.auth = async () => ({ user: { id, role: 'OWNER' }, error: null }); h.house = async () => ({ user: { id }, error: null }) }
const asAdmin = (id = 'admin1') => { const ok = async () => ({ user: { id, role: 'ADMIN' }, error: null }); h.admin = ok; h.auth = ok; h.house = ok }

beforeAll(async () => { w = await seededWorld(); h.db = w.db; await insertUser(w.db, 'admin1', 'admin@example.com', 'ADMIN'); await insertUser(w.db, 'admin2', 'admin2@example.com', 'ADMIN'); await insertUser(w.db, 'owner1', 'owner@example.com') })
afterAll(async () => { await w.db.close() })
beforeEach(async () => { await resetState(w.db); h.after.length = 0; h.queries = 0; h.failNext = false; asAdmin(); delete process.env.CRON_SECRET; delete process.env.DIRECTORY_SHOW_DEMO_DATA; delete process.env.DISCOVERY_INLINE_WORKER })
afterEach(() => { vi.restoreAllMocks() })

const count = async (sql: string) => (await w.db.query<{ n: number }>(`SELECT count(*)::int AS n ${sql}`)).rows[0].n
const runBackground = async () => { for (const fn of h.after.splice(0)) await fn() }

describe('authorisation: every admin route', () => {
  const routes: [string, string, (r: NextRequest) => Promise<Response>][] = [
    ['GET overview', '/x', (r) => overview.GET(r, undefined)],
    ['GET coverage', '/x', (r) => coverage.GET(r, undefined)],
    ['GET jobs', '/x', (r) => jobs.GET(r, undefined)],
    ['GET job detail', '/x', (r) => jobDetail.GET(r, ctx({ id: UUID }))],
    ['POST job action', '/x', (r) => jobAction.POST(r, ctx({ id: UUID }))],
    ['POST worker run', '/x', (r) => workerRun.POST(r, undefined)],
    ['GET candidates', '/x', (r) => candidates.GET(r, undefined)],
    ['GET candidate detail', '/x', (r) => candidateDetail.GET(r, ctx({ id: UUID }))],
    ['POST candidate action', '/x', (r) => candidateAction.POST(r, ctx({ id: UUID }))],
    ['POST discovery preview', '/x', (r) => preview.POST(r, undefined)],
    ['POST discovery start', '/x', (r) => start.POST(r, undefined)],
    ['GET sources', '/x', (r) => sources.GET(r, undefined)],
    ['PATCH source config', '/x', (r) => sourceCfg.PATCH(r, ctx({ key: 'demo_fixture' }))],
    ['POST policy review', '/x', (r) => policy.POST(r, ctx({ key: 'demo_fixture' }))],
    ['GET unmapped', '/x', (r) => unmapped.GET(r, undefined)],
    ['POST mapping', '/x', (r) => mappings.POST(r, undefined)],
  ]
  for (const [name, , call] of routes) {
    it(`${name}: 401 when signed out, 403 for a non-admin, and never touches data`, async () => {
      const method = name.split(' ')[0]
      const body = method === 'GET' ? undefined : { action: 'approve' }
      asAnon(); h.queries = 0
      const a = await json(await call(req('/x?sourceKey=demo_fixture', method, body)))
      expect(a.status, 'anonymous').toBe(401)
      asOwner()
      const b = await json(await call(req('/x?sourceKey=demo_fixture', method, body)))
      expect(b.status, 'non-admin').toBe(403)
      expect(h.queries, 'no data was read or written before authorisation').toBe(0)
    })
  }
})

describe('admin reads', () => {
  it('serves the overview, jobs, coverage, candidates and sources', async () => {
    await discoverLudhiana(w, makeClock(), ['electrician', 'plumber'])
    const o = await json(await overview.GET(req('/x'), undefined)); expect(o.status).toBe(200); expect(o.body.listings.published).toBeGreaterThan(0); expect(o.body.externalSpend.knownPaise).toBe(0)
    const j = await json(await jobs.GET(req('/x?limit=1'), undefined)); expect(j.body.jobs).toHaveLength(1); expect(j.body.total).toBe(2); expect(j.body.totalPages).toBe(2)
    const d = await json(await jobDetail.GET(req('/x'), ctx({ id: j.body.jobs[0].id }))); expect(d.body.job.status).toBe('SUCCEEDED'); expect(d.body.events.length).toBeGreaterThan(2); expect(d.body.requests[0]).toMatchObject({ ok: true, costPaise: 0 })
    expect((await json(await coverage.GET(req('/x?pincode=141001'), undefined))).body.total).toBe(2)
    const c = await json(await candidates.GET(req('/x?status=NEEDS_REVIEW'), undefined)); expect(c.body.candidates.every((x: any) => x.status === 'NEEDS_REVIEW')).toBe(true)
    const s = await json(await sources.GET(req('/x'), undefined)); expect(s.body.sources).toHaveLength(3)
    const cd = await json(await candidateDetail.GET(req('/x'), ctx({ id: c.body.candidates[0].id }))); expect(cd.status).toBe(200); expect(cd.body.actions).toBeTruthy()
  })

  it('404s unknown ids and 400s malformed input with details, never a stack trace', async () => {
    expect((await json(await jobDetail.GET(req('/x'), ctx({ id: UUID })))).status).toBe(404)
    expect((await json(await candidateDetail.GET(req('/x'), ctx({ id: UUID })))).status).toBe(404)
    const bad = await json(await jobDetail.GET(req('/x'), ctx({ id: 'not-a-uuid' })))
    expect(bad.status).toBe(400); expect(bad.body.error).toBe('Validation failed'); expect(JSON.stringify(bad.body)).not.toMatch(/at .*\.ts|node_modules/)
    for (const [mod, qs] of [[jobs, 'limit=101'], [jobs, 'status=EXPLODED'], [jobs, 'page=0'], [coverage, 'pincode=12'], [candidates, 'band=EXTREME'], [candidates, 'limit=abc']] as const) {
      expect((await json(await mod.GET(req(`/x?${qs}`), undefined))).status, qs).toBe(400)
    }
  })
})

describe('discovery start is asynchronous', () => {
  const body = async () => ({ pincode: '141001', radiusKm: 50, categoryIds: await categoryIds(w.db, ['electrician', 'plumber']) })

  it('returns 202 immediately with jobs QUEUED, and the work happens only in the background', async () => {
    const r = await json(await start.POST(req('/x', 'POST', await body()), undefined))
    expect(r.status).toBe(202); expect(r.body.counts.enqueued).toBe(2)
    expect(await count(`FROM discovery_jobs WHERE status = 'QUEUED'`)).toBe(2)       // nothing has run when the response is sent
    expect(await count(`FROM discovery_candidates`)).toBe(0)
    expect(h.after).toHaveLength(1)                                                   // a background worker pass was scheduled, not awaited
    await runBackground()
    expect(await count(`FROM discovery_jobs WHERE status = 'SUCCEEDED'`)).toBe(2)
    expect(await count(`FROM business_listings`)).toBeGreaterThan(0)
  })

  it('schedules nothing when nothing needed doing, and respects DISCOVERY_INLINE_WORKER=false', async () => {
    await start.POST(req('/x', 'POST', await body()), undefined); await runBackground()
    h.after.length = 0
    const again = await json(await start.POST(req('/x', 'POST', await body()), undefined))
    expect(again.body.counts).toMatchObject({ enqueued: 0, fresh: 2 }); expect(h.after).toHaveLength(0)
    await resetState(w.db); process.env.DISCOVERY_INLINE_WORKER = 'false'
    await start.POST(req('/x', 'POST', await body()), undefined)
    expect(h.after).toHaveLength(0); expect(await count(`FROM discovery_jobs WHERE status = 'QUEUED'`)).toBe(2)   // left for the dedicated worker
  })

  it('validates input', async () => {
    const ok = await body()
    for (const bad of [{ ...ok, categoryIds: [] }, { ...ok, radiusKm: 999 }, { ...ok, pincode: '12' }, { categoryIds: ok.categoryIds }, { ...ok, categoryIds: ['nope'] }, 'not json{']) {
      expect((await json(await start.POST(req('/x', 'POST', bad as any), undefined))).status, JSON.stringify(bad)).toBe(400)
    }
    expect(await count(`FROM discovery_jobs`)).toBe(0)
  })

  it('previews without side effects', async () => {
    const r = await json(await preview.POST(req('/x', 'POST', await body()), undefined))
    expect(r.status).toBe(200); expect(r.body.items.every((i: any) => i.state === 'MISSING' && i.wouldEnqueue)).toBe(true)
    expect(await count(`FROM discovery_coverages`)).toBe(0); expect(h.after).toHaveLength(0)
  })

  it('"process queue now" returns 202 unless asked to wait, and reports what ran when it waits', async () => {
    await start.POST(req('/x', 'POST', await body()), undefined); h.after.length = 0
    const accepted = await json(await workerRun.POST(req('/x', 'POST', {}), undefined))
    expect(accepted.status).toBe(202); expect(h.after).toHaveLength(1); expect(await count(`FROM discovery_jobs WHERE status = 'SUCCEEDED'`)).toBe(0)
    const waited = await json(await workerRun.POST(req('/x?wait=true', 'POST', { maxJobs: 5 }), undefined))
    expect(waited.status).toBe(200); expect(waited.body.ran).toBe(2); expect(waited.body.results.map((x: any) => x.outcome)).toEqual(['SUCCEEDED', 'SUCCEEDED'])
  })
})

describe('job and candidate actions over HTTP', () => {
  it('pauses, resumes, cancels and retries with correct status codes and audit', async () => {
    await start.POST(req('/x', 'POST', { pincode: '141001', radiusKm: 50, categoryIds: await categoryIds(w.db, ['electrician']) }), undefined)
    const id = (await w.db.query<{ id: string }>(`SELECT id FROM discovery_jobs`)).rows[0].id
    const act = async (action: string, reason?: string) => json(await jobAction.POST(req('/x', 'POST', { action, reason }), ctx({ id })))
    expect((await act('resume')).status).toBe(409)
    expect(await act('pause')).toMatchObject({ status: 200, body: { status: 'PAUSED' } })
    expect((await act('cancel', 'no longer needed')).body.status).toBe('CANCELLED')
    expect((await act('retry')).body.status).toBe('QUEUED')
    expect((await json(await jobAction.POST(req('/x', 'POST', { action: 'explode' }), ctx({ id })))).status).toBe(400)
    expect((await json(await jobAction.POST(req('/x', 'POST', { action: 'pause' }), ctx({ id: UUID })))).status).toBe(404)
    expect((await w.db.query<{ actorId: string }>(`SELECT "actorId" FROM business_audit_logs WHERE "entityId" = $1`, [id])).rows.every((r) => r.actorId === 'admin1')).toBe(true)
  })

  it('approve / reject / merge / edit / suppress, attributing every decision to the signed-in admin', async () => {
    await discoverLudhiana(w, makeClock())
    const cid = async (x: string) => (await w.db.query<{ id: string }>(`SELECT id FROM discovery_candidates WHERE "externalId" = $1`, [x])).rows[0].id
    const act = async (x: string, body: unknown) => json(await candidateAction.POST(req('/x', 'POST', body as any), ctx({ id: await cid(x) })))
    asAdmin('admin2')
    expect((await act('demo-ldh-007', { action: 'approve' })).body).toMatchObject({ status: 'PUBLISHED' })
    expect((await act('demo-ldh-007', { action: 'approve' })).status).toBe(409)                                   // already decided
    expect((await act('demo-ldh-004', { action: 'approve' })).body.code).toBe('DUPLICATE_CONFIRMATION_REQUIRED')
    expect((await act('demo-ldh-004', { action: 'reject' })).status).toBe(400)                                    // a reason is mandatory
    expect((await act('demo-ldh-004', { action: 'reject', reason: 'x' })).status).toBe(400)                       // ...of a useful length
    const target = (await w.db.query<{ publishedBusinessId: string }>(`SELECT "publishedBusinessId" FROM discovery_candidates WHERE "externalId" = 'demo-ldh-001'`)).rows[0].publishedBusinessId
    expect((await act('demo-ldh-004', { action: 'merge', businessId: target, reason: 'Same phone, same shop' })).body.status).toBe('LINKED')
    expect((await act('demo-ldh-095', { action: 'edit', reason: 'Add the PIN', changes: { pincode: '141001', latitude: 30.9, longitude: 75.86 } })).status).toBe(200)
    expect((await act('demo-ldh-093', { action: 'edit', reason: 'bad pin', changes: { pincode: '12' } })).status).toBe(400)
    expect((await act('demo-ldh-093', { action: 'edit', reason: 'nothing', changes: {} })).status).toBe(400)
    expect((await act('demo-ldh-093', { action: 'suppress', reason: 'Not relevant to us' })).body.status).toBe('SUPPRESSED')
    expect((await act('demo-ldh-094', { action: 'reevaluate' })).status).toBe(200)
    expect((await json(await candidateAction.POST(req('/x', 'POST', { action: 'approve' }), ctx({ id: UUID })))).status).toBe(404)
    const actors = (await w.db.query<{ actorId: string | null; action: string }>(`SELECT "actorId", action FROM business_audit_logs WHERE action IN ('LISTING_PUBLISHED','LISTING_MERGED','CANDIDATE_EDITED','CANDIDATE_SUPPRESSED') AND "actorId" IS NOT NULL`)).rows
    expect(actors.length).toBe(4); expect(actors.every((a) => a.actorId === 'admin2')).toBe(true)
  })

  it('manages sources and mappings with validation', async () => {
    expect((await json(await sourceCfg.PATCH(req('/x', 'PATCH', { requestsPerMinute: 0 }), ctx({ key: 'demo_fixture' })))).status).toBe(400)
    expect((await json(await sourceCfg.PATCH(req('/x', 'PATCH', { maxConcurrency: 99 }), ctx({ key: 'demo_fixture' })))).status).toBe(400)
    expect((await json(await sourceCfg.PATCH(req('/x', 'PATCH', {}), ctx({ key: 'demo_fixture' })))).status).toBe(400)
    expect((await json(await sourceCfg.PATCH(req('/x', 'PATCH', { enabled: true }), ctx({ key: 'ghost' })))).status).toBe(404)
    expect(await json(await sourceCfg.PATCH(req('/x', 'PATCH', { requestsPerMinute: 90 }), ctx({ key: 'demo_fixture' })))).toMatchObject({ status: 200, body: { requestsPerMinute: 90 } })
    expect((await json(await policy.POST(req('/x', 'POST', { status: 'APPROVED', notes: 'short' }), ctx({ key: 'openstreetmap' })))).status).toBe(400)
    expect((await json(await policy.POST(req('/x', 'POST', { status: 'APPROVED', notes: 'Reviewed and approved with attribution.', permittedFields: ['name', 'secrets'] }), ctx({ key: 'openstreetmap' })))).status).toBe(400)
    expect((await json(await policy.POST(req('/x', 'POST', { status: 'APPROVED', notes: 'Reviewed and approved with attribution.' }), ctx({ key: 'openstreetmap' })))).body.policyReviewStatus).toBe('APPROVED')
    await discoverLudhiana(w, makeClock(), ['electrician'])
    const um = await json(await unmapped.GET(req('/x?sourceKey=demo_fixture'), undefined)); expect(um.body.unmapped.map((u: any) => u.code)).toEqual(expect.arrayContaining(['general_services', 'electric_vehicle_dealer']))
    expect((await json(await unmapped.GET(req('/x'), undefined))).status).toBe(400)
    expect((await json(await unmapped.GET(req('/x?sourceKey=ghost'), undefined))).status).toBe(404)
    const [cat] = await categoryIds(w.db, ['home-repair-handyman'])
    expect(await json(await mappings.POST(req('/x', 'POST', { sourceKey: 'demo_fixture', externalCode: 'general_services', categoryId: cat }), undefined))).toMatchObject({ status: 201, body: { created: true, reevaluated: 1 } })
    expect((await json(await mappings.POST(req('/x', 'POST', { sourceKey: 'demo_fixture', externalCode: 'x', categoryId: 'nope' }), undefined))).status).toBe(400)
  })
})

describe('safe error handling and rate limiting', () => {
  it('returns a generic 500 and logs privately when the database fails', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    h.failNext = true
    const r = await json(await overview.GET(req('/x'), undefined))
    expect(r.status).toBe(500); expect(r.body).toEqual({ error: 'Something went wrong' }); expect(JSON.stringify(r.body)).not.toMatch(/SECRET|postgres:/)
    expect(log).toHaveBeenCalled()
  })

  it('rate limits an admin who hammers an expensive endpoint, with Retry-After', async () => {
    asAdmin('hammer-admin')
    const codes: number[] = []
    for (let i = 0; i < 22; i++) codes.push((await workerRun.POST(req('/x', 'POST', {}), undefined)).status)
    expect(codes.filter((c) => c === 202)).toHaveLength(20); expect(codes.slice(20)).toEqual([429, 429])
    const limited = await workerRun.POST(req('/x', 'POST', {}), undefined)
    expect(Number(limited.headers.get('retry-after'))).toBeGreaterThan(0)
    asAdmin('someone-else'); expect((await workerRun.POST(req('/x', 'POST', {}), undefined)).status).toBe(202)   // limits are per admin
  })
})

describe('homeowner directory API', () => {
  beforeEach(async () => { await insertHouse(w.db, { id: HID, ownerId: 'owner1', pincode: '141001' }) })
  const url = async (extra = '') => `/x?houseId=${HID}&categoryId=${(await categoryIds(w.db, ['electrician']))[0]}${extra}`

  it('requires authentication and project access', async () => {
    asAnon(); expect((await json(await search.GET(req(await url()), undefined))).status).toBe(401)
    expect((await json(await dstatus.GET(req(await url()), undefined))).status).toBe(401)
    asOwner(); h.house = async () => forbidden()
    expect((await json(await search.GET(req(await url()), undefined))).status).toBe(403)
    expect((await json(await dstatus.GET(req(await url()), undefined))).status).toBe(403)
    expect((await json(await houseDiscovery.POST(req('/x', 'POST'), ctx({ houseId: HID })))).status).toBe(403)
  })

  it('answers immediately from what exists and starts discovery only AFTER the response', async () => {
    asOwner()
    const first = await json(await search.GET(req(await url()), undefined))
    expect(first.status).toBe(200)
    expect(first.body.results).toEqual([]); expect(first.body.discovery).toMatchObject({ status: 'DISCOVERING' })
    expect(first.body.discovery.message).toMatch(/new results may appear/i)
    expect(await count(`FROM discovery_jobs`)).toBe(0)                               // nothing was enqueued, let alone run, before replying
    expect(h.after).toHaveLength(1)
    await runBackground()
    expect(await count(`FROM discovery_jobs WHERE status = 'SUCCEEDED'`)).toBe(1)

    const second = await json(await search.GET(req(await url()), undefined))
    expect(second.body.results.length).toBeGreaterThan(3); expect(second.body.discovery.status).toBe('COVERED'); expect(h.after).toHaveLength(0)  // no repeat discovery
    for (const b of second.body.results) { expect(b.dataLabel).toBe('DEMO_DATA'); expect(b.isFixture).toBe(true) }
    expect(second.body.location).toMatchObject({ pincode: '141001', radiusKm: 50, resolutionQuality: 'APPROXIMATE' }); expect(second.body.demoDataVisible).toBe(true)
  })

  it('lets a homeowner search ANY category at ANY stage', async () => {
    asOwner()
    await w.db.query(`UPDATE house_stages SET status = 'COMPLETED' WHERE "houseId" = $1`, [HID])    // everything is finished...
    const painting = (await categoryIds(w.db, ['interior-painting']))[0]
    const r = await json(await search.GET(req(`/x?houseId=${HID}&categoryId=${painting}`), undefined))
    expect(r.status).toBe(200); expect(r.body.discovery.status).toBe('DISCOVERING')               // ...and a painter is still searchable and discoverable
    await runBackground()
    expect((await json(await search.GET(req(`/x?houseId=${HID}&categoryId=${painting}`), undefined))).body.results.length).toBeGreaterThan(0)
  })

  it('can hide demo data in production, and works by PIN without a project', async () => {
    asOwner(); await discoverLudhiana(w, makeClock(), ['electrician'])
    process.env.DIRECTORY_SHOW_DEMO_DATA = 'false'
    const hidden = await json(await search.GET(req(await url()), undefined))
    expect(hidden.body.results).toEqual([]); expect(hidden.body.demoDataVisible).toBe(false)
    delete process.env.DIRECTORY_SHOW_DEMO_DATA
    const byPin = await json(await search.GET(req('/x?pincode=141001'), undefined)); expect(byPin.status).toBe(200); expect(byPin.body.total).toBeGreaterThan(0); expect(byPin.body.discovery).toBeNull()
    expect((await json(await search.GET(req('/x'), undefined))).status).toBe(400)                  // needs a location
    expect((await json(await search.GET(req(`/x?houseId=${HID}&limit=500`), undefined))).status).toBe(400)
  })

  it('explains an unresolvable location instead of guessing', async () => {
    asOwner()
    const r = await json(await search.GET(req('/x?pincode=999999'), undefined))
    expect(r.status).toBe(200); expect(r.body.location.resolutionQuality).toBe('UNRESOLVED'); expect(r.body.results).toEqual([])
  })

  it('the status endpoint is read-only', async () => {
    asOwner()
    const r = await json(await dstatus.GET(req(await url()), undefined))
    expect(r.status).toBe(200); expect(r.body.status).toBe('NOT_STARTED')
    expect(await count(`FROM discovery_jobs`)).toBe(0); expect(await count(`FROM discovery_coverages`)).toBe(0); expect(h.after).toHaveLength(0)
    expect((await json(await dstatus.GET(req(`/x?houseId=${HID}`), undefined))).status).toBe(400)
    expect((await json(await dstatus.GET(req(`/x?houseId=${UUID}&categoryId=${UUID}`), undefined))).status).toBe(404)
  })

  it('"find businesses" for a project answers 202 and queues discovery; no PIN gives a clear 422', async () => {
    asOwner()
    const ok = await json(await houseDiscovery.POST(req('/x', 'POST'), ctx({ houseId: HID })))
    expect(ok.status).toBe(202); expect(ok.body).toMatchObject({ status: 'ACCEPTED', location: { pincode: '141001' } }); expect(h.after).toHaveLength(1); expect(await count(`FROM discovery_jobs`)).toBe(0)
    await runBackground(); expect(await count(`FROM discovery_jobs`)).toBeGreaterThan(0)
    await insertHouse(w.db, { id: 'nopin', ownerId: 'owner1', pincode: null })
    const no = await json(await houseDiscovery.POST(req('/x', 'POST'), ctx({ houseId: 'nopin' })))
    expect(no.status).toBe(422); expect(no.body.status).toBe('NO_PIN')
    expect((await json(await houseDiscovery.POST(req('/x', 'POST'), ctx({ houseId: 'ghost' })))).status).toBe(404)
  })
})

describe('scheduler tick endpoint', () => {
  it('is disabled without a secret, rejects wrong secrets, and runs with the right one', async () => {
    asAnon()                                                                                      // the scheduler is not a signed-in user
    expect((await json(await tick.POST(req('/x', 'POST'), undefined))).status).toBe(401)          // no CRON_SECRET configured
    process.env.CRON_SECRET = 'correct-horse'
    for (const auth of [undefined, 'Bearer wrong', 'Bearer correct-horse-extra', 'Bearer ', 'correct-hors']) {
      expect((await json(await tick.POST(req('/x', 'POST', undefined, auth ? { authorization: auth } : {}), undefined))).status, String(auth)).toBe(401)
    }
    await w.db.query(`SELECT 1`)
    await discoverLudhiana(w, makeClock(), ['electrician']) // leaves nothing queued
    const ok = await json(await tick.POST(req('/x', 'POST', undefined, { authorization: 'Bearer correct-horse' }), undefined))
    expect(ok).toMatchObject({ status: 200, body: { ran: 0 } })
    expect((await json(await tick.GET(req('/x', 'GET', undefined, { authorization: 'Bearer correct-horse' }), undefined))).status).toBe(200)
  })
})
