'use client'

import { useMemo, useState } from 'react'
import { toast } from 'sonner'
import { Eye, Pause, Play, RotateCcw, Rocket, Search, X } from 'lucide-react'
import { Card, CardHeader, CardTitle } from '@/components/ui/card'
import { Button } from '@/components/ui/button'
import { Input, Modal, Select } from '@/components/ui'
import { ErrorNote, Loading, Pager, StatusBadge, Td, TableWrap, Th, api, fmt, post, useAsync } from './shared'

interface Cat { id: string; name: string; slug: string; parentId: string | null }

function CategoryPicker({ selected, onChange }: { selected: string[]; onChange: (ids: string[]) => void }) {
  const { data } = useAsync(() => api<{ categories: Cat[] }>('/api/business-categories?view=flat&limit=200'), [])
  const [q, setQ] = useState('')
  const leaves = useMemo(() => (data?.categories ?? []).filter((c) => c.parentId), [data])
  const shown = leaves.filter((c) => c.name.toLowerCase().includes(q.toLowerCase()))
  const toggle = (id: string) => onChange(selected.includes(id) ? selected.filter((x) => x !== id) : [...selected, id])
  return (
    <div className="space-y-2">
      <div className="flex items-center justify-between"><label className="text-xs font-medium text-zinc-700 dark:text-zinc-300">Categories ({selected.length} selected)</label>
        {selected.length > 0 && <button className="text-xs text-brand-600 dark:text-accent" onClick={() => onChange([])}>Clear</button>}</div>
      <Input placeholder="Search categories..." value={q} onChange={(e) => setQ(e.target.value)} />
      <div className="max-h-44 overflow-y-auto rounded-lg border border-zinc-200 p-1 dark:border-zinc-800">
        {shown.map((c) => (
          <label key={c.id} className="flex cursor-pointer items-center gap-2 rounded px-2 py-1 text-sm hover:bg-zinc-100 dark:hover:bg-zinc-800">
            <input type="checkbox" checked={selected.includes(c.id)} onChange={() => toggle(c.id)} className="accent-[#1558C9]" />{c.name}
          </label>))}
        {!shown.length && <p className="p-2 text-sm text-zinc-500">No match.</p>}
      </div>
    </div>
  )
}

function JobModal({ id, onClose }: { id: string; onClose: () => void }) {
  const { data, error, loading } = useAsync(() => api(`/api/admin/vendor-intelligence/jobs/${id}`), [id])
  return (
    <Modal open onClose={onClose} title="Job details" size="lg">
      {loading && <Loading />}<ErrorNote message={error} />
      {data && (() => { const j = data.job; return (
        <div className="space-y-4 text-sm">
          <div className="grid grid-cols-2 gap-2 sm:grid-cols-3">
            {[['Category', j.category], ['Source', j.sourceKey], ['Status', <StatusBadge key="s" status={j.status} />], ['Location', `${j.pincode ?? j.city ?? '-'} (${j.resolutionQuality})`], ['Radius', `${j.radiusKm} km`], ['Trigger', j.trigger],
              ['Attempts', `${j.attempts}/${j.maxAttempts}`], ['Pages', j.pagesDone], ['Records seen', j.recordsSeen], ['Queued', fmt(j.createdAt)], ['Next run', fmt(j.runAfter)], ['Finished', fmt(j.finishedAt)]].map(([k, v]) => (
              <div key={String(k)}><p className="text-[11px] uppercase text-zinc-500">{k}</p><div className="font-medium">{v as React.ReactNode}</div></div>))}
          </div>
          {j.lastError && <p className="rounded-lg bg-red-50 p-2 text-xs text-red-700 dark:bg-red-900/20 dark:text-red-300">{j.errorClass}: {j.lastError}</p>}
          {j.resultsTruncated && <p className="text-xs text-amber-700 dark:text-amber-300">The source had more results than this job was allowed to fetch. Coverage is partial.</p>}
          <div><p className="mb-1 text-xs font-semibold uppercase text-zinc-500">Outcomes</p><p>{data.outcomes.map((o: any) => `${o.status}: ${o.n}`).join('  ·  ') || 'No candidates yet'}</p></div> {/* eslint-disable-line @typescript-eslint/no-explicit-any */}
          <div><p className="mb-1 text-xs font-semibold uppercase text-zinc-500">Source requests</p>
            {data.requests.length === 0 ? <p className="text-zinc-500">None.</p> : <TableWrap><thead><tr><Th>When</Th><Th>OK</Th><Th>Results</Th><Th>ms</Th><Th>Field mask</Th><Th>Cost</Th></tr></thead><tbody className="divide-y divide-zinc-200 dark:divide-zinc-800">
              {data.requests.map((r: any, i: number) => <tr key={i}><Td>{fmt(r.requestedAt)}</Td><Td>{r.ok ? 'yes' : r.errorClass}</Td><Td>{r.resultCount}</Td><Td>{r.durationMs}</Td><Td>{r.fieldMask ?? '-'}</Td><Td>{r.costPaise === null ? 'unreported' : `₹${r.costPaise / 100}`}</Td></tr>)}</tbody></TableWrap>}</div>
          <div><p className="mb-1 text-xs font-semibold uppercase text-zinc-500">History</p>
            <ul className="max-h-56 space-y-1 overflow-y-auto">{data.events.map((e: any) => <li key={e.id} className="rounded border border-zinc-200 px-2 py-1 text-xs dark:border-zinc-800"><b className={e.level === 'error' ? 'text-red-600' : e.level === 'warn' ? 'text-amber-600' : ''}>{e.event}</b> · {fmt(e.createdAt)}{e.message ? ` · ${e.message}` : ''}</li>)}</ul></div>
        </div>) })()}
    </Modal>
  )
}

export function DiscoveryTab({ initialStatus }: { initialStatus?: string }) {
  const [pincode, setPincode] = useState('141001')
  const [radius, setRadius] = useState('50')
  const [cats, setCats] = useState<string[]>([])
  const [preview, setPreview] = useState<any>(null) // eslint-disable-line @typescript-eslint/no-explicit-any
  const [picked, setPicked] = useState<string[] | null>(null)   // null = every source that can run
  const srcList = useAsync(() => api<{ sources: any[] }>('/api/admin/vendor-intelligence/sources'), []) // eslint-disable-line @typescript-eslint/no-explicit-any
  const runnable = (srcList.data?.sources ?? []).filter((s) => s.gate.ok && s.availability.available)
  const [busy, setBusy] = useState<string | null>(null)
  const [status, setStatus] = useState(initialStatus ?? '')
  const [page, setPage] = useState(1)
  const [openJob, setOpenJob] = useState<string | null>(null)

  const jobs = useAsync(() => api(`/api/admin/vendor-intelligence/jobs?page=${page}&limit=10${status ? `&status=${status}` : ''}`), [page, status], 4000)
  const cov = useAsync(() => api('/api/admin/vendor-intelligence/coverage?limit=10'), [], 8000)
  const body = () => ({ pincode, radiusKm: Number(radius), categoryIds: cats, ...(picked ? { sourceKeys: picked } : {}) })
  const valid = /^[1-9][0-9]{5}$/.test(pincode) && cats.length > 0 && (picked === null || picked.length > 0)

  async function run(kind: 'preview' | 'start') {
    setBusy(kind)
    try {
      const r = await post(`/api/admin/vendor-intelligence/discovery/${kind}`, body())
      if (kind === 'preview') setPreview(r)
      else { toast.success(r.status === 'OK' ? `Enqueued ${r.counts.enqueued} job(s); ${r.counts.fresh} already fresh, ${r.counts.inProgress} in progress.` : `Nothing enqueued: ${r.status}`); setPreview(null); jobs.reload(); cov.reload() }
    } catch (e) { toast.error(e instanceof Error ? e.message : 'Failed') } finally { setBusy(null) }
  }

  async function act(id: string, action: 'pause' | 'resume' | 'cancel' | 'retry') {
    if (action === 'cancel' && !window.confirm('Cancel this job? Already-ingested candidates are kept.')) return
    try { await post(`/api/admin/vendor-intelligence/jobs/${id}/action`, { action }); toast.success(`Job ${action} requested`); jobs.reload() }
    catch (e) { toast.error(e instanceof Error ? e.message : 'Failed') }
  }

  return (
    <div className="space-y-6">
      <Card>
        <CardHeader><CardTitle>Start discovery</CardTitle></CardHeader>
        <div className="grid gap-4 lg:grid-cols-2">
          <div className="space-y-3">
            <div className="grid grid-cols-2 gap-3">
              <Input label="PIN code" inputMode="numeric" maxLength={6} value={pincode} onChange={(e) => setPincode(e.target.value.replace(/\D/g, ''))} error={pincode && !/^[1-9][0-9]{5}$/.test(pincode) ? 'Invalid PIN' : undefined} />
              <Select label="Radius" value={radius} onChange={(e) => setRadius(e.target.value)} options={[25, 50, 100, 150].map((n) => ({ label: `${n} km`, value: String(n) }))} />
            </div>
            <div>
              <p className="mb-1 text-xs font-medium text-zinc-700 dark:text-zinc-300">Sources</p>
              {runnable.length === 0 ? <p className="text-xs text-zinc-500">No source can run right now. Enable one on the Sources tab.</p> : (
                <div className="flex flex-wrap gap-x-4 gap-y-1 text-sm">{runnable.map((s) => {
                  const on = picked ? picked.includes(s.policy.key) : true
                  return <label key={s.policy.key} className="flex items-center gap-1.5"><input type="checkbox" className="accent-[#1558C9]" checked={on}
                    onChange={(e) => { const all = runnable.map((x) => x.policy.key); const cur = picked ?? all; setPicked(e.target.checked ? Array.from(new Set([...cur, s.policy.key])) : cur.filter((k) => k !== s.policy.key)) }} />{s.policy.name}</label>
                })}</div>)}
              <p className="mt-1 text-xs text-zinc-500">Only sources that are enabled and policy-approved can be chosen.</p>
            </div>
            <p className="text-xs text-zinc-500 dark:text-zinc-400">Demo PINs with coordinates: 141001 (Ludhiana), 144001, 160017, 560001, 400001, 411001, 110001. Unknown PINs fall back to area matching and are flagged.</p>
            <div className="flex gap-2">
              <Button variant="outline" disabled={!valid} loading={busy === 'preview'} onClick={() => run('preview')} leftIcon={<Eye className="h-4 w-4" />}>Preview coverage</Button>
              <Button disabled={!valid} loading={busy === 'start'} onClick={() => run('start')} leftIcon={<Rocket className="h-4 w-4" />}>Start discovery</Button>
            </div>
          </div>
          <CategoryPicker selected={cats} onChange={setCats} />
        </div>
        {preview && (
          <div className="mt-5 space-y-3 border-t border-zinc-200 pt-4 dark:border-zinc-800">
            <p className="text-sm"><b>{preview.geo.city ?? 'Unknown area'}{preview.geo.state ? `, ${preview.geo.state}` : ''}</b> <StatusBadge status={preview.geo.resolutionQuality} /> <span className="text-xs text-zinc-500">{preview.geo.note}</span></p>
            <div className="flex flex-wrap gap-2">{preview.sources.map((s: any) => <span key={s.sourceKey} title={s.reason ?? ''} className="rounded-lg border border-zinc-200 px-2 py-1 text-xs dark:border-zinc-700">{s.sourceKey}: {s.runnable ? <b className="text-green-600">can run</b> : <b className="text-red-600">blocked</b>}{s.reason ? ` (${s.reason})` : ''}</span>)}</div>
            {preview.items.length ? <TableWrap><thead><tr><Th>Category</Th><Th>Source</Th><Th>State</Th><Th>Will enqueue</Th></tr></thead><tbody className="divide-y divide-zinc-200 dark:divide-zinc-800">
              {preview.items.map((i: any) => <tr key={i.categoryId + i.sourceKey}><Td>{i.categoryName}</Td><Td>{i.sourceKey}</Td><Td><StatusBadge status={i.state} /></Td><Td>{i.wouldEnqueue ? 'yes' : 'no'}</Td></tr>)}</tbody></TableWrap> : <p className="text-sm text-zinc-500">No runnable source for this location.</p>}
          </div>)}
      </Card>

      <Card>
        <CardHeader><CardTitle>Jobs</CardTitle></CardHeader>
        <div className="mb-3 flex items-center gap-2">
          <Select value={status} onChange={(e) => { setStatus(e.target.value); setPage(1) }} options={[{ label: 'All statuses', value: '' }, ...['QUEUED', 'RUNNING', 'PAUSED', 'SUCCEEDED', 'FAILED', 'DEAD', 'CANCELLED'].map((s) => ({ label: s, value: s }))]} />
          <span className="text-xs text-zinc-500">Refreshes every 4 s</span>
        </div>
        {jobs.error && <ErrorNote message={jobs.error} />}
        {!jobs.data ? <Loading /> : jobs.data.jobs.length === 0 ? <p className="text-sm text-zinc-500">No jobs.</p> : (
          <TableWrap><thead><tr><Th>Category</Th><Th>Source</Th><Th>Location</Th><Th>Status</Th><Th>Tries</Th><Th>Progress</Th><Th>Updated</Th><Th /></tr></thead>
            <tbody className="divide-y divide-zinc-200 dark:divide-zinc-800">{jobs.data.jobs.map((j: any) => (
              <tr key={j.id}><Td className="font-medium">{j.category}</Td><Td>{j.sourceKey}</Td><Td>{j.pincode ?? j.city ?? '-'} · {j.radiusKm} km</Td><Td><StatusBadge status={j.status} />{j.lastError && <p className="mt-1 max-w-[16rem] truncate text-xs text-red-600" title={j.lastError}>{j.lastError}</p>}</Td>
                <Td>{j.attempts}/{j.maxAttempts}</Td><Td>{j.pagesDone} pg · {j.recordsSeen} rec</Td><Td>{fmt(j.finishedAt ?? j.startedAt ?? j.createdAt)}</Td>
                <Td><div className="flex flex-wrap justify-end gap-1">
                  <Button size="sm" variant="ghost" onClick={() => setOpenJob(j.id)} aria-label="View job"><Search className="h-3.5 w-3.5" /></Button>
                  {['QUEUED', 'RUNNING'].includes(j.status) && <Button size="sm" variant="ghost" onClick={() => act(j.id, 'pause')} aria-label="Pause"><Pause className="h-3.5 w-3.5" /></Button>}
                  {j.status === 'PAUSED' && <Button size="sm" variant="ghost" onClick={() => act(j.id, 'resume')} aria-label="Resume"><Play className="h-3.5 w-3.5" /></Button>}
                  {['QUEUED', 'RUNNING', 'PAUSED'].includes(j.status) && <Button size="sm" variant="ghost" onClick={() => act(j.id, 'cancel')} aria-label="Cancel"><X className="h-3.5 w-3.5" /></Button>}
                  {['FAILED', 'DEAD', 'CANCELLED'].includes(j.status) && <Button size="sm" variant="ghost" onClick={() => act(j.id, 'retry')} aria-label="Retry"><RotateCcw className="h-3.5 w-3.5" /></Button>}
                </div></Td></tr>))}</tbody></TableWrap>)}
        {jobs.data && <Pager page={page} totalPages={jobs.data.totalPages} onChange={setPage} />}
      </Card>

      <Card>
        <CardHeader><CardTitle>Recent coverage</CardTitle></CardHeader>
        <p className="mb-3 text-xs text-zinc-500 dark:text-zinc-400">Each row is one location + category + source. An estimate of where we have looked, with when and what it found.</p>
        {!cov.data ? <Loading /> : cov.data.coverage.length === 0 ? <p className="text-sm text-zinc-500">No coverage recorded yet.</p> : (
          <TableWrap><thead><tr><Th>Location</Th><Th>Category</Th><Th>Source</Th><Th>Status</Th><Th>Found</Th><Th>Last success</Th><Th>Refresh after</Th></tr></thead>
            <tbody className="divide-y divide-zinc-200 dark:divide-zinc-800">{cov.data.coverage.map((c: any) => (
              <tr key={c.id}><Td>{c.pincode ?? c.city ?? c.geoKey} · {c.radiusKm} km<p className="text-[11px] text-zinc-500">{c.resolutionQuality}</p></Td><Td>{c.category}</Td><Td>{c.sourceKey}</Td>
                <Td><StatusBadge status={c.status} />{c.resultsTruncated && <p className="text-[11px] text-amber-600">partial</p>}</Td>
                <Td>{c.candidateCount} <span className="text-xs text-zinc-500">({c.acceptedCount} ok, {c.reviewCount} review, {c.rejectedCount} rej)</span></Td><Td>{fmt(c.lastSuccessAt)}</Td><Td>{fmt(c.nextRefreshAt)}</Td></tr>))}</tbody></TableWrap>)}
      </Card>
      {openJob && <JobModal id={openJob} onClose={() => setOpenJob(null)} />}
    </div>
  )
}
