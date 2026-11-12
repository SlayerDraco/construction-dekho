'use client'

import { useState } from 'react'
import { toast } from 'sonner'
import { Save, ShieldCheck } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Card, CardHeader, CardTitle } from '@/components/ui/card'
import { Input, Select, Textarea } from '@/components/ui'
import { DemoBadge, ErrorNote, Loading, StatusBadge, api, fmt, post, useAsync } from './shared'

/* eslint-disable @typescript-eslint/no-explicit-any */
const FIELDS = ['name', 'description', 'phone', 'website', 'address', 'location', 'categories', 'place_id'] as const

function SourceCard({ s, onChanged }: { s: any; onChanged: () => void }) {
  const [cfg, setCfg] = useState({ enabled: s.config.enabled as boolean, maxConcurrency: s.config.maxConcurrency, requestsPerMinute: s.config.requestsPerMinute, dailyRequestQuota: s.config.dailyRequestQuota ?? '', maxPagesPerJob: s.config.maxPagesPerJob, pageSize: s.config.pageSize, refreshIntervalDays: s.config.refreshIntervalDays, maxAttempts: s.config.maxAttempts })
  const [review, setReview] = useState({ status: s.policy.policyReviewStatus as string, notes: '', display: s.policy.publicDisplayAllowed as boolean, fields: s.policy.permittedFields as string[] })
  const [busy, setBusy] = useState<string | null>(null)
  const p = s.policy
  const paused = s.config.pausedUntil && new Date(s.config.pausedUntil) > new Date()

  async function saveConfig(extra: Record<string, unknown> = {}) {
    setBusy('cfg')
    try {
      await api(`/api/admin/vendor-intelligence/sources/${p.key}`, { method: 'PATCH', body: JSON.stringify({ ...cfg, dailyRequestQuota: cfg.dailyRequestQuota === '' ? null : Number(cfg.dailyRequestQuota), ...extra }) })
      toast.success('Settings saved'); onChanged()
    } catch (e) { toast.error(e instanceof Error ? e.message : 'Failed') } finally { setBusy(null) }
  }
  async function saveReview() {
    setBusy('review')
    try {
      await post(`/api/admin/vendor-intelligence/sources/${p.key}/policy-review`, { status: review.status, notes: review.notes, publicDisplayAllowed: review.display, permittedFields: review.fields })
      toast.success('Policy review recorded'); setReview((r) => ({ ...r, notes: '' })); onChanged()
    } catch (e) { toast.error(e instanceof Error ? e.message : 'Failed') } finally { setBusy(null) }
  }
  const num = (k: keyof typeof cfg) => ({ value: String(cfg[k]), onChange: (e: React.ChangeEvent<HTMLInputElement>) => setCfg((c) => ({ ...c, [k]: e.target.value === '' ? '' : Number(e.target.value) })), type: 'number' as const })
  const u = s.usage

  return (
    <Card className="space-y-5">
      <CardHeader className="flex-wrap">
        <div><CardTitle className="flex flex-wrap items-center gap-2">{p.name}{p.isFixture && <DemoBadge />}</CardTitle>
          <p className="mt-0.5 text-xs text-zinc-500">{p.key} · {p.kind} · adapter: {s.adapter?.name ?? 'not registered'}</p></div>
        <div className="flex flex-wrap items-center gap-2"><StatusBadge status={p.policyReviewStatus} label={`policy: ${p.policyReviewStatus.replace(/_/g, ' ').toLowerCase()}`} />
          <StatusBadge status={s.gate.ok ? 'APPROVED' : 'BLOCKED'} label={s.gate.ok ? 'can run' : 'blocked'} /></div>
      </CardHeader>

      {!s.gate.ok && <p className="rounded-lg bg-amber-50 p-2 text-sm text-amber-900 dark:bg-amber-400/10 dark:text-amber-200">Blocked: {s.gate.reason}</p>}
      {!s.availability.available && <p className="rounded-lg bg-zinc-100 p-2 text-sm dark:bg-zinc-800">Adapter unavailable: {s.availability.reason}</p>}
      {paused && <div className="flex items-center justify-between rounded-lg bg-red-50 p-2 text-sm text-red-800 dark:bg-red-900/20 dark:text-red-300"><span>Paused until {fmt(s.config.pausedUntil)}: {s.config.pausedReason}</span><Button size="sm" variant="outline" onClick={() => saveConfig({ clearPause: true })}>Resume source</Button></div>}

      <div className="grid gap-4 lg:grid-cols-2">
        <div className="space-y-3">
          <p className="text-xs font-semibold uppercase text-zinc-500">Runtime settings</p>
          <label className="flex items-center gap-2 text-sm"><input type="checkbox" checked={cfg.enabled} onChange={(e) => setCfg((c) => ({ ...c, enabled: e.target.checked }))} className="accent-[#1558C9]" />Enabled</label>
          <div className="grid grid-cols-2 gap-3">
            <Input label="Max concurrent jobs" {...num('maxConcurrency')} /><Input label="Requests / minute" {...num('requestsPerMinute')} />
            <Input label="Daily request quota" placeholder="no limit" {...num('dailyRequestQuota')} /><Input label="Max pages / job" {...num('maxPagesPerJob')} />
            <Input label="Page size" {...num('pageSize')} /><Input label="Refresh every (days)" {...num('refreshIntervalDays')} /><Input label="Max attempts" {...num('maxAttempts')} />
          </div>
          <Button loading={busy === 'cfg'} onClick={() => saveConfig()} leftIcon={<Save className="h-4 w-4" />}>Save settings</Button>
        </div>

        <div className="space-y-3">
          <p className="text-xs font-semibold uppercase text-zinc-500">Policy and compliance review</p>
          <div className="rounded-lg bg-zinc-50 p-2 text-xs dark:bg-zinc-900">
            {p.licenceBasis && <p>Licence: {p.licenceBasis}</p>}{p.attributionText && <p>Attribution: {p.attributionText}</p>}{p.rateLimitNotes && <p>Rate limits: {p.rateLimitNotes}</p>}
            {p.deletionObligations && <p>Deletion: {p.deletionObligations}</p>}{p.policyReviewedAt && <p>Last reviewed: {fmt(p.policyReviewedAt)}</p>}{p.notes && <p className="mt-1 whitespace-pre-line text-zinc-500">{p.notes}</p>}
          </div>
          <Select label="Decision" value={review.status} onChange={(e) => setReview((r) => ({ ...r, status: e.target.value }))} options={[{ label: 'Approved', value: 'APPROVED' }, { label: 'Needs human review', value: 'NEEDS_HUMAN_REVIEW' }, { label: 'Blocked', value: 'BLOCKED' }]} />
          <label className="flex items-center gap-2 text-sm"><input type="checkbox" checked={review.display} onChange={(e) => setReview((r) => ({ ...r, display: e.target.checked }))} className="accent-[#1558C9]" />Public display allowed</label>
          <div><p className="mb-1 text-xs font-medium">Fields we may store</p><div className="flex flex-wrap gap-x-3 gap-y-1 text-sm">
            {FIELDS.map((f) => <label key={f} className="flex items-center gap-1"><input type="checkbox" className="accent-[#1558C9]" checked={review.fields.includes('*') || review.fields.includes(f)} disabled={review.fields.includes('*')}
              onChange={(e) => setReview((r) => ({ ...r, fields: e.target.checked ? [...r.fields, f] : r.fields.filter((x) => x !== f) }))} />{f}</label>)}
            {review.fields.includes('*') && <span className="text-xs text-zinc-500">(all fields: set by registry)</span>}</div></div>
          <Textarea label="Reviewer notes (required, min 10 characters)" value={review.notes} onChange={(e) => setReview((r) => ({ ...r, notes: e.target.value }))} />
          <Button variant="secondary" loading={busy === 'review'} disabled={review.notes.trim().length < 10} onClick={saveReview} leftIcon={<ShieldCheck className="h-4 w-4" />}>Record review</Button>
        </div>
      </div>

      {u && <div className="grid grid-cols-2 gap-3 border-t border-zinc-200 pt-3 text-sm dark:border-zinc-800 sm:grid-cols-6">
        {[['Requests today', u.requestsToday], ['Requests total', u.requestsTotal], ['Results', u.results], ['Errors', u.errors], ['Rate-limited', u.rateLimited], ['Cost', u.costUnknown ? 'unreported' : `₹${u.costPaise / 100}`]].map(([k, v]) => <div key={String(k)}><p className="text-[11px] uppercase text-zinc-500">{k}</p><p className="font-semibold">{v}</p></div>)}
      </div>}
    </Card>
  )
}

export function SourcesTab() {
  const { data, error, loading, reload } = useAsync(() => api<{ sources: any[] }>('/api/admin/vendor-intelligence/sources'), [])
  if (loading && !data) return <Loading />
  return <div className="space-y-6"><ErrorNote message={error} />{data?.sources.map((s) => <SourceCard key={s.policy.key + s.policy.policyReviewedAt + s.config.updatedAt} s={s} onChanged={reload} />)}</div>
}
