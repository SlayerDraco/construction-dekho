'use client'

import { useState } from 'react'
import { toast } from 'sonner'
import { Activity, AlertTriangle, BadgeCheck, Copy, Database, Inbox, ListChecks, Play, RefreshCw, XCircle } from 'lucide-react'
import { Card, CardHeader, CardTitle, StatCard } from '@/components/ui/card'
import { Button } from '@/components/ui/button'
import { ErrorNote, Loading, StatusBadge, Td, TableWrap, Th, fmt, post, useAsync, api } from './shared'

export function OverviewTab({ onOpen }: { onOpen: (tab: 'candidates' | 'discovery' | 'sources', filter?: Record<string, string>) => void }) {
  const { data, error, loading, reload } = useAsync(() => api('/api/admin/vendor-intelligence/overview'), [], 10_000)
  const [running, setRunning] = useState(false)

  async function processNow() {
    setRunning(true)
    try {
      const r = await post('/api/admin/vendor-intelligence/worker/run?wait=true', {})
      toast.success(r.ran ? `Ran ${r.ran} job(s): ${r.results.map((x: { outcome: string }) => x.outcome).join(', ')}` : 'Queue is empty. Nothing to run.')
      reload()
    } catch (e) { toast.error(e instanceof Error ? e.message : 'Failed') } finally { setRunning(false) }
  }

  if (loading && !data) return <Loading />
  if (error && !data) return <ErrorNote message={error} />
  if (!data) return null
  const d = data
  const jobs = d.jobs as Record<string, number>
  const cands = d.candidates as Record<string, number>
  const queued = (jobs.QUEUED ?? 0) + (jobs.RUNNING ?? 0) + (jobs.PAUSED ?? 0)
  const failed = (jobs.FAILED ?? 0) + (jobs.DEAD ?? 0)
  const totalCandidates = Object.values(cands).reduce((a, b) => a + b, 0)

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <p className="text-sm text-zinc-500 dark:text-zinc-400">Discovery runs in the background. Nothing here waits on a source.</p>
        <div className="flex gap-2">
          <Button size="sm" variant="outline" onClick={reload} leftIcon={<RefreshCw className="h-3.5 w-3.5" />}>Refresh</Button>
          <Button size="sm" onClick={processNow} loading={running} leftIcon={<Play className="h-3.5 w-3.5" />}>Process queue now</Button>
        </div>
      </div>

      <div className="grid grid-cols-2 gap-4 lg:grid-cols-4">
        <StatCard label="Total candidates" value={totalCandidates} sub="every record ever ingested" icon={Database} />
        <StatCard label="Rejected / suppressed" value={(cands.REJECTED ?? 0) + (cands.SUPPRESSED ?? 0)} sub={`${cands.REJECTED ?? 0} rejected, ${cands.SUPPRESSED ?? 0} suppressed`} icon={XCircle} />
        <StatCard label="Published" value={d.listings.published} sub={`${d.listings.demo} demo, ${d.listings.published - d.listings.demo} real`} icon={BadgeCheck} />
        <StatCard label="Needs review" value={cands.NEEDS_REVIEW ?? 0} sub="candidates awaiting a decision" icon={Inbox} />
        <StatCard label="Possible duplicates" value={d.review.duplicates} sub="medium / high confidence" icon={Copy} />
        <StatCard label="Jobs active" value={queued} sub={`${jobs.RUNNING ?? 0} running`} icon={Activity} />
        <StatCard label="Failed jobs" value={failed} sub="failed or dead" icon={AlertTriangle} />
        <StatCard label="External spend" value={`₹${(d.externalSpend.knownPaise / 100).toLocaleString('en-IN')}`} sub={d.externalSpend.requestsWithUnknownCost ? `${d.externalSpend.requestsWithUnknownCost} requests with unreported cost` : 'all reported costs counted'} icon={ListChecks} />
      </div>

      {(d.review.unmapped > 0 || d.provenanceExpired > 0) && (
        <div className="grid gap-3 sm:grid-cols-2">
          {d.review.unmapped > 0 && <button onClick={() => onOpen('candidates', { status: 'NEEDS_REVIEW' })} className="rounded-xl border border-amber-300 bg-amber-50 p-3 text-left text-sm text-amber-900 dark:border-amber-500/30 dark:bg-amber-400/10 dark:text-amber-200"><b>{d.review.unmapped}</b> candidate(s) have a source category we do not recognise. Map it on the Mappings tab.</button>}
          {d.provenanceExpired > 0 && <div className="rounded-xl border border-red-300 bg-red-50 p-3 text-sm text-red-800 dark:border-red-500/30 dark:bg-red-400/10 dark:text-red-200"><b>{d.provenanceExpired}</b> field(s) are past their source retention date and need a refresh or removal.</div>}
        </div>
      )}

      <div className="grid gap-6 lg:grid-cols-2">
        <Card>
          <CardHeader><CardTitle>Coverage by location</CardTitle></CardHeader>
          <p className="mb-3 text-xs text-zinc-500 dark:text-zinc-400">Coverage is an estimate of where we have looked, not proof that every business was found.</p>
          {d.coverageByLocation.length === 0 ? <p className="text-sm text-zinc-500">No discovery has run yet.</p> : (
            <TableWrap><thead><tr><Th>Location</Th><Th>Fresh</Th><Th>Stale</Th><Th>Active</Th><Th>Failed</Th></tr></thead>
              <tbody className="divide-y divide-zinc-200 dark:divide-zinc-800">{d.coverageByLocation.map((r: any) => ( // eslint-disable-line @typescript-eslint/no-explicit-any
                <tr key={r.location}><Td className="font-medium">{r.location}</Td><Td>{r.fresh}</Td><Td>{r.stale}</Td><Td>{r.running}</Td><Td>{r.failed}</Td></tr>))}</tbody></TableWrap>)}
        </Card>
        <Card>
          <CardHeader><CardTitle>Categories discovered</CardTitle></CardHeader>
          {d.coverageByCategory.length === 0 ? <p className="text-sm text-zinc-500">Nothing yet.</p> : (
            <TableWrap><thead><tr><Th>Category</Th><Th>Locations covered</Th></tr></thead>
              <tbody className="divide-y divide-zinc-200 dark:divide-zinc-800">{d.coverageByCategory.map((r: any) => <tr key={r.slug}><Td>{r.category}</Td><Td>{r.locations}</Td></tr>)}</tbody></TableWrap>)}
        </Card>
        <Card>
          <CardHeader><CardTitle>Source usage</CardTitle></CardHeader>
          <TableWrap><thead><tr><Th>Source</Th><Th>Today</Th><Th>Total</Th><Th>Results</Th><Th>Errors</Th><Th>Rate-limited</Th><Th>Cost</Th></tr></thead>
            <tbody className="divide-y divide-zinc-200 dark:divide-zinc-800">{d.usage.map((u: any) => (
              <tr key={u.sourceKey}><Td className="font-medium">{u.sourceKey}</Td><Td>{u.requestsToday}</Td><Td>{u.requestsTotal}</Td><Td>{u.results}</Td><Td>{u.errors}</Td><Td>{u.rateLimited}</Td>
                <Td>{u.costUnknown ? <span title="Cost was not reported by this source">unreported</span> : `₹${u.costPaise / 100}`}</Td></tr>))}</tbody></TableWrap>
        </Card>
        <Card>
          <CardHeader><CardTitle>Recent job failures</CardTitle></CardHeader>
          {d.recentFailures.length === 0 ? <p className="text-sm text-zinc-500">No failures.</p> : (
            <ul className="space-y-2">{d.recentFailures.map((f: any) => (
              <li key={f.id} className="rounded-lg border border-zinc-200 p-2.5 text-sm dark:border-zinc-800">
                <div className="flex items-center justify-between gap-2"><span className="font-medium">{f.category} <span className="text-zinc-500">· {f.sourceKey}</span></span><StatusBadge status={f.status} /></div>
                <p className="mt-1 text-xs text-zinc-500">{f.errorClass} · {fmt(f.finishedAt)}</p><p className="mt-0.5 break-words text-xs text-red-700 dark:text-red-300">{f.lastError}</p>
              </li>))}</ul>)}
          {failed > 0 && <Button size="sm" variant="outline" className="mt-3" onClick={() => onOpen('discovery', { status: 'DEAD' })}>Open jobs</Button>}
        </Card>
      </div>
      <p className="text-xs text-zinc-500 dark:text-zinc-400">{d.externalSpend.note}</p>
    </div>
  )
}
