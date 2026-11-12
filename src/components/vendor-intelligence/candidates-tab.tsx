'use client'

import { useState } from 'react'
import { toast } from 'sonner'
import { Check, GitMerge, Pencil, RefreshCw, ShieldOff, X } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Card } from '@/components/ui/card'
import { Input, Modal, Select, Textarea } from '@/components/ui'
import { DemoBadge, ErrorNote, Loading, Pager, StatusBadge, Td, TableWrap, Th, api, fmt, post, useAsync } from './shared'

/* eslint-disable @typescript-eslint/no-explicit-any */

const CODE_LABEL: Record<string, string> = {
  AUTO_PUBLISH_ELIGIBLE: 'Auto-publish eligible', UNMAPPED_CATEGORY: 'Unrecognised category', DUPLICATE_HIGH: 'Likely duplicate', DUPLICATE_MEDIUM: 'Possible duplicate',
  DUPLICATE_PENDING_CANDIDATE: 'Duplicate of another candidate', GEO_UNCERTAIN: 'Location uncertain', GEO_NOT_VERIFIED: 'Distance not verified', NO_CONTACT: 'No phone or website',
  NO_ADDRESS: 'No address', BELOW_AUTO_THRESHOLD: 'Quality below auto-publish bar', SOURCE_NOT_AUTOPUBLISHABLE: 'Source not auto-publishable', NO_IDENTITY: 'No usable name',
  OUTSIDE_AREA: 'Outside searched area', IRRELEVANT_CATEGORY: 'Not construction', LOW_QUALITY: 'Low quality', POLICY_NO_PUBLIC_DISPLAY: 'Source forbids display', SOURCE_ID_MATCH: 'Already known',
  INVALID_RECORD: 'Malformed record', ADMIN_APPROVED: 'Approved by admin', ADMIN_REJECTED: 'Rejected by admin', ADMIN_MERGED: 'Merged by admin', ADMIN_SUPPRESSED: 'Suppressed by admin',
}
const Codes = ({ codes }: { codes: string[] }) => <div className="flex flex-wrap gap-1">{codes.slice(0, 4).map((c) => <span key={c} className="rounded bg-zinc-100 px-1.5 py-0.5 text-[11px] text-zinc-700 dark:bg-zinc-800 dark:text-zinc-300">{CODE_LABEL[c] ?? c}</span>)}</div>

const Field = ({ k, v }: { k: string; v: React.ReactNode }) => <div><p className="text-[11px] uppercase text-zinc-500">{k}</p><div className="break-words text-sm font-medium">{v || <span className="text-zinc-400">-</span>}</div></div>

function Compare({ cand, dup }: { cand: any; dup: any }) {
  const r = dup.record ?? {}
  const ev = dup.evidence
  const rows: [string, any, any][] = [['Name', cand.name, r.name], ['Phone', cand.phone, r.phone], ['Website', cand.website, r.website], ['Locality', cand.locality, r.locality], ['City / PIN', `${cand.city ?? '-'} ${cand.pincode ?? ''}`, `${r.city ?? '-'} ${r.pincode ?? ''}`]]
  return (
    <div className="rounded-xl border border-zinc-200 p-3 dark:border-zinc-800">
      <div className="mb-2 flex flex-wrap items-center gap-2"><StatusBadge status={dup.band} label={`${dup.band.toLowerCase()} confidence`} /><span className="text-xs text-zinc-500">{dup.kind === 'BUSINESS' ? 'Existing listing' : 'Another candidate'}{r.isFixture ? ' · demo' : ''}</span>
        <span className="text-xs text-zinc-500">score {dup.score}</span></div>
      <div className="flex flex-wrap gap-1.5 pb-2 text-[11px]">
        {ev.phoneMatch && <span className="rounded bg-red-100 px-1.5 py-0.5 text-red-800 dark:bg-red-900/30 dark:text-red-300">same phone</span>}
        {ev.domainMatch && <span className="rounded bg-red-100 px-1.5 py-0.5 text-red-800 dark:bg-red-900/30 dark:text-red-300">same website</span>}
        <span className="rounded bg-zinc-100 px-1.5 py-0.5 dark:bg-zinc-800">name similarity {Math.round(ev.nameSimilarity * 100)}%</span>
        {ev.distanceKm !== null && <span className="rounded bg-zinc-100 px-1.5 py-0.5 dark:bg-zinc-800">{(ev.distanceKm * 1000).toFixed(0)} m apart</span>}
        {ev.samePincode && <span className="rounded bg-zinc-100 px-1.5 py-0.5 dark:bg-zinc-800">same PIN</span>}</div>
      <table className="w-full text-xs"><thead><tr><th className="w-20 text-left text-zinc-500" /><th className="text-left text-zinc-500">This candidate</th><th className="text-left text-zinc-500">{dup.kind === 'BUSINESS' ? 'Existing listing' : 'Other candidate'}</th></tr></thead>
        <tbody>{rows.map(([k, a, b]) => <tr key={k} className="border-t border-zinc-100 dark:border-zinc-800"><td className="py-1 text-zinc-500">{k}</td><td className="py-1">{a || '-'}</td><td className={`py-1 ${a && b && String(a) === String(b) ? 'font-semibold text-red-600 dark:text-red-400' : ''}`}>{b || '-'}</td></tr>)}</tbody></table>
    </div>
  )
}

type Mode = null | 'approve' | 'reject' | 'suppress' | 'merge' | 'edit'

function CandidateModal({ id, onClose, onChanged }: { id: string; onClose: () => void; onChanged: () => void }) {
  const { data, error, loading, reload } = useAsync(() => api(`/api/admin/vendor-intelligence/candidates/${id}`), [id])
  const [mode, setMode] = useState<Mode>(null)
  const [reason, setReason] = useState('')
  const [confirmNotDup, setConfirmNotDup] = useState(false)
  const [mergeTo, setMergeTo] = useState('')
  const [edit, setEdit] = useState<Record<string, string>>({})
  const [busy, setBusy] = useState(false)

  async function submit(body: Record<string, unknown>, ok: string) {
    setBusy(true)
    try { await post(`/api/admin/vendor-intelligence/candidates/${id}/action`, body); toast.success(ok); setMode(null); setReason(''); await reload(); onChanged() }
    catch (e) { toast.error(e instanceof Error ? e.message : 'Failed') } finally { setBusy(false) }
  }
  const c = data?.candidate, a = data?.actions
  const bizDups = (data?.duplicates ?? []).filter((d: any) => d.kind === 'BUSINESS')
  const editable = ['name', 'phone', 'website', 'locality', 'city', 'pincode']

  function sendEdit() {
    const changes: Record<string, string | null> = {}
    for (const k of editable) if (edit[k] !== undefined && edit[k] !== (c[k] ?? '')) changes[k] = edit[k].trim() === '' ? null : edit[k].trim()
    if (!Object.keys(changes).length) return toast.error('Change at least one field')
    submit({ action: 'edit', reason, changes }, 'Candidate updated')
  }

  return (
    <Modal open onClose={onClose} title={c?.name ?? 'Candidate'} size="lg">
      {loading && !data && <Loading />}<ErrorNote message={error} />
      {data && c && (
        <div className="space-y-5">
          <div className="flex flex-wrap items-center gap-2"><StatusBadge status={c.status} />{c.isFixture && <DemoBadge />}<StatusBadge status={c.duplicateBand} label={`duplicates: ${c.duplicateBand.toLowerCase()}`} />
            <span className="text-xs text-zinc-500">Quality {c.qualityScore ?? '-'}/100 · from {c.sourceKey}</span></div>

          <div className="grid grid-cols-2 gap-3 sm:grid-cols-3">
            <Field k="Phone" v={c.phone} /><Field k="Website" v={c.website} /><Field k="Distance" v={c.distanceKm != null ? `${c.distanceKm} km` : null} />
            <Field k="Address" v={[c.addressLine1, c.locality].filter(Boolean).join(', ')} /><Field k="City / state" v={[c.city, c.state].filter(Boolean).join(', ')} /><Field k="PIN" v={c.pincode} />
            <Field k="Categories" v={data.categories.map((x: any) => x.name).join(', ')} /><Field k="Source categories" v={c.sourceCategories.join(', ')} /><Field k="Seen" v={fmt(c.lastSeenAt)} />
          </div>

          <section><p className="mb-1 text-xs font-semibold uppercase text-zinc-500">Why this decision</p><Codes codes={c.decisionCodes} /><p className="mt-1 text-sm text-zinc-600 dark:text-zinc-400">{c.decisionReason}</p></section>

          <section className="rounded-xl bg-zinc-50 p-3 text-xs dark:bg-zinc-900">
            <p className="mb-1 font-semibold uppercase text-zinc-500">Source and permissions</p>
            <p><b>{data.source.name}</b> · policy <StatusBadge status={data.source.policyReviewStatus} /> · public display {data.source.publicDisplayAllowed ? 'allowed' : 'NOT allowed'} · permitted fields: {data.source.permittedFields.join(', ') || 'none'}</p>
            {data.source.licenceBasis && <p className="mt-1 text-zinc-500">{data.source.licenceBasis}</p>}{data.source.attributionText && <p className="mt-1">Attribution required: {data.source.attributionText}</p>}
          </section>

          {data.duplicates.length > 0 && <section><p className="mb-2 text-xs font-semibold uppercase text-zinc-500">Possible duplicates</p><div className="space-y-2">{data.duplicates.map((d: any) => <Compare key={d.id} cand={c} dup={d} />)}</div></section>}

          {data.provenance && <section><p className="mb-1 text-xs font-semibold uppercase text-zinc-500">Provenance of the published listing</p>
            <TableWrap><thead><tr><Th>Field</Th><Th>Source</Th><Th>Origin</Th><Th>Display</Th><Th>Retain until</Th></tr></thead><tbody className="divide-y divide-zinc-200 dark:divide-zinc-800">
              {data.provenance.fields.map((f: any) => <tr key={f.fieldName + f.sourceKey}><Td>{f.fieldName}</Td><Td>{f.sourceKey}</Td><Td>{f.origin}</Td><Td>{f.displayPolicy}</Td><Td>{fmt(f.retainUntil)}</Td></tr>)}</tbody></TableWrap></section>}

          <section><p className="mb-1 text-xs font-semibold uppercase text-zinc-500">History</p>
            {data.history.length === 0 ? <p className="text-sm text-zinc-500">No admin actions yet.</p> : <ul className="space-y-1">{data.history.map((h: any) => <li key={h.id} className="rounded border border-zinc-200 px-2 py-1 text-xs dark:border-zinc-800"><b>{h.action}</b> · {h.actorName ?? 'system'} · {fmt(h.createdAt)}{h.reason ? ` · "${h.reason}"` : ''}</li>)}</ul>}</section>

          {mode && (
            <section className="space-y-3 rounded-xl border border-brand-300 p-3 dark:border-brand-700">
              {mode === 'approve' && (<>
                <p className="text-sm">Publish as a new listing. It will be <b>unverified</b> and {c.isFixture ? 'labelled demo data' : 'shown to homeowners'}.</p>
                {c.duplicateBand === 'HIGH' && <label className="flex items-start gap-2 text-sm"><input type="checkbox" className="mt-1" checked={confirmNotDup} onChange={(e) => setConfirmNotDup(e.target.checked)} />I have checked the duplicate comparison and this is a different business.</label>}
              </>)}
              {mode === 'merge' && (bizDups.length ? <Select label="Merge into" value={mergeTo} onChange={(e) => setMergeTo(e.target.value)} options={[{ label: 'Choose a listing...', value: '' }, ...bizDups.map((d: any) => ({ label: `${d.name} (${d.band.toLowerCase()})`, value: d.id }))]} /> : <p className="text-sm text-zinc-500">No existing listing to merge into.</p>)}
              {mode === 'edit' && <div className="grid grid-cols-2 gap-3">{editable.map((k) => <Input key={k} label={k} defaultValue={c[k] ?? ''} onChange={(e) => setEdit((s) => ({ ...s, [k]: e.target.value }))} />)}</div>}
              {mode !== 'approve' && <Textarea label="Reason (recorded in the audit history)" value={reason} onChange={(e) => setReason(e.target.value)} />}
              <div className="flex gap-2">
                <Button loading={busy} disabled={(mode !== 'approve' && reason.trim().length < 3) || (mode === 'approve' && c.duplicateBand === 'HIGH' && !confirmNotDup) || (mode === 'merge' && !mergeTo)}
                  onClick={() => {
                    if (mode === 'approve') submit({ action: 'approve', confirmNotDuplicate: confirmNotDup }, 'Published')
                    else if (mode === 'reject') submit({ action: 'reject', reason }, 'Rejected')
                    else if (mode === 'suppress') submit({ action: 'suppress', reason }, 'Suppressed. It will not come back.')
                    else if (mode === 'merge') submit({ action: 'merge', businessId: mergeTo, reason }, 'Merged')
                    else sendEdit()
                  }}>Confirm {mode}</Button>
                <Button variant="ghost" onClick={() => setMode(null)}>Cancel</Button>
              </div>
            </section>)}

          {!mode && (
            <div className="flex flex-wrap gap-2 border-t border-zinc-200 pt-3 dark:border-zinc-800">
              <Button disabled={!a.canApprove} onClick={() => setMode('approve')} leftIcon={<Check className="h-4 w-4" />}>Approve</Button>
              <Button variant="secondary" disabled={!a.canMerge || !bizDups.length} onClick={() => setMode('merge')} leftIcon={<GitMerge className="h-4 w-4" />}>Merge</Button>
              <Button variant="outline" disabled={!a.canEdit} onClick={() => setMode('edit')} leftIcon={<Pencil className="h-4 w-4" />}>Edit</Button>
              <Button variant="outline" disabled={!a.canEdit} onClick={() => submit({ action: 'reevaluate' }, 'Re-evaluated')} leftIcon={<RefreshCw className="h-4 w-4" />}>Re-evaluate</Button>
              <Button variant="destructive" disabled={!a.canReject} onClick={() => setMode('reject')} leftIcon={<X className="h-4 w-4" />}>Reject</Button>
              <Button variant="ghost" disabled={!a.canSuppress} onClick={() => setMode('suppress')} leftIcon={<ShieldOff className="h-4 w-4" />}>Suppress</Button>
              {!a.canApprove && c.status === 'NEEDS_REVIEW' && <p className="w-full text-xs text-zinc-500">Approve is unavailable: {!c.name ? 'no name' : c.categoryIds.length === 0 ? 'no mapped category (map it on the Mappings tab, or edit the candidate)' : 'the source does not permit public display'}.</p>}
            </div>)}
        </div>)}
    </Modal>
  )
}

export function CandidatesTab({ initial }: { initial?: Record<string, string> }) {
  const [f, setF] = useState({ status: initial?.status ?? 'NEEDS_REVIEW', band: '', sourceKey: '', q: '' })
  const [page, setPage] = useState(1)
  const [open, setOpen] = useState<string | null>(null)
  const qs = new URLSearchParams({ page: String(page), limit: '15', ...(f.status && { status: f.status }), ...(f.band && { band: f.band }), ...(f.sourceKey && { sourceKey: f.sourceKey }), ...(f.q && { q: f.q }) })
  const list = useAsync(() => api(`/api/admin/vendor-intelligence/candidates?${qs}`), [qs.toString()])
  const set = (k: string, v: string) => { setF((s) => ({ ...s, [k]: v })); setPage(1) }

  return (
    <Card>
      <div className="mb-4 grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
        <Select label="Status" value={f.status} onChange={(e) => set('status', e.target.value)} options={[{ label: 'All', value: '' }, ...['NEEDS_REVIEW', 'PUBLISHED', 'LINKED', 'REJECTED', 'SUPPRESSED'].map((s) => ({ label: s.replace('_', ' ').toLowerCase(), value: s }))]} />
        <Select label="Duplicate risk" value={f.band} onChange={(e) => set('band', e.target.value)} options={[{ label: 'Any', value: '' }, ...['HIGH', 'MEDIUM', 'LOW', 'NONE'].map((s) => ({ label: s.toLowerCase(), value: s }))]} />
        <Input label="Source key" placeholder="e.g. demo_fixture" value={f.sourceKey} onChange={(e) => set('sourceKey', e.target.value)} />
        <Input label="Search name" value={f.q} onChange={(e) => set('q', e.target.value)} />
      </div>
      <ErrorNote message={list.error} />
      {!list.data ? <Loading /> : list.data.candidates.length === 0 ? <p className="py-6 text-center text-sm text-zinc-500">Nothing matches these filters.</p> : (
        <TableWrap><thead><tr><Th>Business</Th><Th>Categories</Th><Th>Where</Th><Th>Quality</Th><Th>Duplicates</Th><Th>Why</Th><Th>Status</Th></tr></thead>
          <tbody className="divide-y divide-zinc-200 dark:divide-zinc-800">{list.data.candidates.map((c: any) => (
            <tr key={c.id} onClick={() => setOpen(c.id)} className="cursor-pointer hover:bg-zinc-50 dark:hover:bg-zinc-900/60">
              <Td><p className="font-medium">{c.name ?? <i className="text-zinc-400">no name</i>}</p><div className="mt-0.5 flex items-center gap-1.5 text-xs text-zinc-500">{c.sourceKey}{c.isFixture && <DemoBadge />}</div></Td>
              <Td className="max-w-[10rem] text-xs">{c.categories.map((x: any) => x.name).join(', ') || <span className="text-amber-600">{c.sourceCategories.join(', ') || '-'} (unmapped)</span>}</Td>
              <Td className="text-xs">{c.locality ?? '-'}<br />{c.pincode ?? c.city ?? ''}{c.distanceKm != null ? ` · ${c.distanceKm} km` : ''}</Td>
              <Td>{c.qualityScore ?? '-'}</Td><Td><StatusBadge status={c.duplicateBand} /></Td><Td><Codes codes={c.decisionCodes} /></Td><Td><StatusBadge status={c.status} /></Td></tr>))}</tbody></TableWrap>)}
      {list.data && <Pager page={page} totalPages={list.data.totalPages} onChange={setPage} />}
      {open && <CandidateModal id={open} onClose={() => setOpen(null)} onChanged={() => list.reload()} />}
    </Card>
  )
}
