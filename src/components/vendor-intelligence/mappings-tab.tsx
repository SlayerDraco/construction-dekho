'use client'

import { useMemo, useState } from 'react'
import { toast } from 'sonner'
import { Button } from '@/components/ui/button'
import { Card, CardHeader, CardTitle } from '@/components/ui/card'
import { Select } from '@/components/ui'
import { ErrorNote, Loading, StatusBadge, Td, TableWrap, Th, api, post, useAsync } from './shared'

/* eslint-disable @typescript-eslint/no-explicit-any */
export function MappingsTab() {
  const sources = useAsync(() => api<{ sources: any[] }>('/api/admin/vendor-intelligence/sources'), [])
  const cats = useAsync(() => api<{ categories: any[] }>('/api/business-categories?view=flat&limit=200'), [])
  const [sourceKey, setSourceKey] = useState('demo_fixture')
  const unmapped = useAsync(() => api(`/api/admin/vendor-intelligence/mappings/unmapped?sourceKey=${encodeURIComponent(sourceKey)}`), [sourceKey])
  const [choice, setChoice] = useState<Record<string, string>>({})
  const [busy, setBusy] = useState<string | null>(null)
  const options = useMemo(() => [{ label: 'Choose a category...', value: '' }, ...(cats.data?.categories ?? []).filter((c) => c.parentId).map((c) => ({ label: c.name, value: c.id }))], [cats.data])

  async function map(code: string) {
    setBusy(code)
    try {
      const r = await post('/api/admin/vendor-intelligence/mappings', { sourceKey, externalCode: code, categoryId: choice[code] })
      toast.success(`Mapped. ${r.reevaluated} pending candidate(s) re-evaluated (they stay in review).`); unmapped.reload()
    } catch (e) { toast.error(e instanceof Error ? e.message : 'Failed') } finally { setBusy(null) }
  }

  return (
    <Card>
      <CardHeader><CardTitle>Unmapped source categories</CardTitle></CardHeader>
      <p className="mb-4 text-sm text-zinc-500 dark:text-zinc-400">Source categories we do not recognise hold candidates back for review. Map a code to a construction category once, and every pending candidate carrying it is re-evaluated.</p>
      <div className="mb-4 max-w-xs"><Select label="Source" value={sourceKey} onChange={(e) => setSourceKey(e.target.value)} options={(sources.data?.sources ?? []).map((s) => ({ label: s.policy.name, value: s.policy.key }))} /></div>
      <ErrorNote message={unmapped.error} />
      {!unmapped.data ? <Loading /> : unmapped.data.unmapped.length === 0 ? <p className="py-6 text-center text-sm text-zinc-500">No unmapped categories waiting for review.</p> : (
        <TableWrap><thead><tr><Th>Source code</Th><Th>Pending candidates</Th><Th>Map to</Th><Th /></tr></thead>
          <tbody className="divide-y divide-zinc-200 dark:divide-zinc-800">{unmapped.data.unmapped.map((u: any) => (
            <tr key={u.code}><Td className="font-mono text-xs">{u.code}{u.knownIrrelevant && <span className="ml-2"><StatusBadge status="REJECTED" label="known non-construction" /></span>}</Td><Td>{u.candidates}</Td>
              <Td><Select value={choice[u.code] ?? ''} onChange={(e) => setChoice((c) => ({ ...c, [u.code]: e.target.value }))} options={options} /></Td>
              <Td><Button size="sm" disabled={!choice[u.code]} loading={busy === u.code} onClick={() => map(u.code)}>Map</Button></Td></tr>))}</tbody></TableWrap>)}
      <p className="mt-3 text-xs text-zinc-500">Mapping source: <code>{unmapped.data?.mappingSourceKey ?? sourceKey}</code></p>
    </Card>
  )
}
