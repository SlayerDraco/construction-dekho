'use client'

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useRouter } from 'next/navigation'
import { toast } from 'sonner'
import { ExternalLink, MapPin, Phone, Search } from 'lucide-react'
import { Badge, Input, Spinner } from '@/components/ui'
import { Button } from '@/components/ui/button'
import { Card } from '@/components/ui/card'
import { DemoBadge } from '@/components/vendor-intelligence/shared'

/* eslint-disable @typescript-eslint/no-explicit-any */
interface Cat { id: string; slug: string; name: string; parentId: string | null; stageRelevance?: number }

async function getJson(url: string) {
  const res = await fetch(url)
  const json = await res.json().catch(() => ({}))
  if (!res.ok) throw new Error(json?.error ?? `Request failed (${res.status})`)
  return json
}

export function DirectoryView({ house, stage }: { house: { id: string; city: string; pincode: string | null; canEdit: boolean }; stage: { id: string; name: string } | null }) {
  const router = useRouter()
  const [cats, setCats] = useState<Cat[]>([])
  const [category, setCategory] = useState<Cat | null>(null)
  const [q, setQ] = useState('')
  const [data, setData] = useState<any>(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [pin, setPin] = useState('')
  const [open, setOpen] = useState<string | null>(null)
  const lastStatus = useRef<string | null>(null)

  useEffect(() => {
    getJson(`/api/business-categories?view=flat&limit=200${stage ? `&stageId=${stage.id}` : ''}`).then((r) => setCats(r.categories)).catch(() => {})
  }, [stage])

  const groups = useMemo(() => cats.filter((c) => !c.parentId), [cats])
  const suggested = useMemo(() => cats.filter((c) => c.parentId && (c.stageRelevance ?? 0) > 0).sort((a, b) => (b.stageRelevance ?? 0) - (a.stageRelevance ?? 0)).slice(0, 10), [cats])

  const search = useCallback(async (opts?: { quiet?: boolean }) => {
    if (!house.pincode) return
    if (!opts?.quiet) setLoading(true)
    try {
      const qs = new URLSearchParams({ houseId: house.id, limit: '30' })
      if (category) qs.set('categoryId', category.id)
      if (q.trim()) qs.set('q', q.trim())
      const r = await getJson(`/api/directory/search?${qs}`)
      setData(r); setError(null); lastStatus.current = r.discovery?.status ?? null
    } catch (e) { setError(e instanceof Error ? e.message : 'Could not load results') } finally { setLoading(false) }
  }, [house.id, house.pincode, category, q])

  useEffect(() => { const t = setTimeout(() => search(), q ? 300 : 0); return () => clearTimeout(t) }, [search, q])

  // While discovery runs, poll cheaply. When it finishes, refresh the list once and say so.
  const discovering = data?.discovery?.status === 'DISCOVERING'
  useEffect(() => {
    if (!discovering || !category) return
    const t = setInterval(async () => {
      try {
        const s = await getJson(`/api/directory/discovery-status?houseId=${house.id}&categoryId=${category.id}`)
        if (s.status !== 'DISCOVERING') { toast.success('Search finished. Results updated.'); search({ quiet: true }) }
      } catch { /* keep showing what we have */ }
    }, 4000)
    return () => clearInterval(t)
  }, [discovering, category, house.id, search])

  async function savePin() {
    const res = await fetch(`/api/houses/${house.id}`, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ pincode: pin }) })
    if (!res.ok) return toast.error((await res.json().catch(() => ({}))).error ?? 'Could not save PIN code')
    toast.success('PIN code saved. We will start looking for businesses near you.'); router.refresh()
  }

  if (!house.pincode) {
    return (
      <Card className="mx-auto max-w-md space-y-3">
        <h2 className="text-base font-semibold">Add your project PIN code</h2>
        <p className="text-sm text-zinc-500 dark:text-zinc-400">We use it to find construction businesses near {house.city}. It stays on your project and is not shared.</p>
        {house.canEdit ? (<>
          <Input label="PIN code" inputMode="numeric" maxLength={6} value={pin} onChange={(e) => setPin(e.target.value.replace(/\D/g, ''))} error={pin && !/^[1-9][0-9]{5}$/.test(pin) ? 'Enter a valid 6-digit PIN' : undefined} />
          <Button disabled={!/^[1-9][0-9]{5}$/.test(pin)} onClick={savePin}>Save PIN code</Button>
        </>) : <p className="text-sm">Ask the project owner to add the PIN code.</p>}
      </Card>
    )
  }

  const Chip = ({ c }: { c: Cat }) => (
    <button onClick={() => setCategory(category?.id === c.id ? null : c)} aria-pressed={category?.id === c.id}
      className={`rounded-full border px-3 py-1 text-sm transition-colors ${category?.id === c.id ? 'border-brand-600 bg-brand-600 text-white dark:border-accent dark:bg-accent dark:text-zinc-950' : 'border-zinc-200 hover:border-brand-500 dark:border-zinc-700'}`}>{c.name}</button>
  )

  return (
    <div className="space-y-6">
      <div className="relative">
        <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-zinc-400" />
        <input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search by business name..." aria-label="Search by business name"
          className="h-11 w-full rounded-xl border border-zinc-200 bg-white pl-10 pr-3 text-sm focus:outline-none focus:ring-2 focus:ring-brand-500 dark:border-zinc-700 dark:bg-zinc-900 dark:focus:ring-accent/70" />
      </div>

      {suggested.length > 0 && stage && (
        <section><p className="mb-2 text-xs font-semibold uppercase tracking-wide text-zinc-500">Often needed during {stage.name}</p><div className="flex flex-wrap gap-2">{suggested.map((c) => <Chip key={c.id} c={c} />)}</div></section>
      )}

      <section>
        <p className="mb-2 text-xs font-semibold uppercase tracking-wide text-zinc-500">All categories</p>
        <div className="space-y-1">
          {groups.map((g) => {
            const kids = cats.filter((c) => c.parentId === g.id)
            const isOpen = open === g.id || kids.some((k) => k.id === category?.id)
            return (
              <div key={g.id} className="rounded-xl border border-zinc-200 dark:border-zinc-800">
                <button onClick={() => setOpen(isOpen && open === g.id ? null : g.id)} aria-expanded={isOpen} className="flex w-full items-center justify-between px-3 py-2 text-left text-sm font-medium">{g.name}<span className="text-xs text-zinc-500">{kids.length}</span></button>
                {isOpen && <div className="flex flex-wrap gap-2 px-3 pb-3">{kids.map((c) => <Chip key={c.id} c={c} />)}</div>}
              </div>)
          })}
        </div>
      </section>

      <section aria-live="polite" className="space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h2 className="text-sm font-semibold">{category ? category.name : 'Businesses near you'}{data && <span className="ml-2 font-normal text-zinc-500">{data.total} found within {data.location.radiusKm} km</span>}</h2>
          {category && <button className="text-xs text-brand-600 dark:text-accent" onClick={() => setCategory(null)}>Clear category</button>}
        </div>

        {data?.discovery && (
          <div className={`flex items-start gap-2 rounded-xl border px-3 py-2 text-sm ${discovering ? 'border-brand-300 bg-brand-50 text-brand-900 dark:border-brand-700 dark:bg-brand-600/10 dark:text-brand-100' : 'border-zinc-200 text-zinc-600 dark:border-zinc-800 dark:text-zinc-400'}`}>
            {discovering && <Spinner className="mt-0.5" />}<span>{data.discovery.message}</span>
          </div>)}
        {data?.location?.resolutionQuality === 'ADMIN_AREA_ONLY' && <p className="text-xs text-amber-700 dark:text-amber-300">We could not place your PIN code exactly, so results are matched by city only.</p>}
        {error && <p role="alert" className="text-sm text-red-600">{error}</p>}

        {loading && !data ? <div className="flex items-center gap-2 py-6 text-sm text-zinc-500"><Spinner />Loading...</div> :
          data && data.results.length === 0 ? (
            <Card className="py-8 text-center text-sm text-zinc-500">{discovering ? 'Nothing yet. We are still searching your area.' : 'No businesses found here yet.'}</Card>) :
          <ul className="space-y-3">{data?.results.map((b: any) => (
            <li key={b.id}><Card className="space-y-2">
              <div className="flex flex-wrap items-start justify-between gap-2">
                <div><h3 className="text-base font-semibold">{b.name}</h3><div className="mt-1 flex flex-wrap items-center gap-1.5">
                  {b.isFixture && <DemoBadge />}
                  {b.categories.slice(0, 3).map((c: any) => <Badge key={c.id} variant="outline">{c.name}</Badge>)}
                  <Badge variant={b.verificationStatus === 'VERIFIED' ? 'success' : 'default'}>{b.verificationStatus === 'VERIFIED' ? 'Verified' : 'Not yet verified'}</Badge></div></div>
                {b.distanceKm !== null && <span className="text-sm text-zinc-500">{b.distanceKm} km away</span>}
              </div>
              {b.description && <p className="text-sm text-zinc-600 dark:text-zinc-400">{b.description}</p>}
              <div className="flex flex-wrap gap-x-4 gap-y-1 text-sm text-zinc-600 dark:text-zinc-400">
                {b.location && <span className="inline-flex items-center gap-1"><MapPin className="h-3.5 w-3.5" />{[b.location.locality, b.location.city, b.location.pincode].filter(Boolean).join(', ')}</span>}
                {b.phone && <span className="inline-flex items-center gap-1"><Phone className="h-3.5 w-3.5" />{b.phone}</span>}
                {b.website && <a href={b.website} target="_blank" rel="noopener noreferrer nofollow" className="inline-flex items-center gap-1 text-brand-600 hover:underline dark:text-accent"><ExternalLink className="h-3.5 w-3.5" />Website</a>}
              </div>
              {b.isFixture && <p className="text-xs text-amber-700 dark:text-amber-300">This is a demonstration record, not a real business.</p>}
            </Card></li>))}</ul>}
        {data && <p className="text-xs text-zinc-500">Results are limited to what we have found so far and may be incomplete. Businesses are not endorsed or rated by ConstructionDekho.</p>}
      </section>
    </div>
  )
}
