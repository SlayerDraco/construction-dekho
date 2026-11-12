'use client'

import { useCallback, useEffect, useRef, useState } from 'react'
import { ChevronLeft, ChevronRight } from 'lucide-react'
import { Badge, Spinner } from '@/components/ui'
import { Button } from '@/components/ui/button'
import { cn } from '@/lib/utils'

/** fetch wrapper: JSON in/out, throws Error(message) using the API's { error } payload. */
export async function api<T = any>(url: string, init?: RequestInit): Promise<T> { // eslint-disable-line @typescript-eslint/no-explicit-any
  const res = await fetch(url, { ...init, headers: { 'Content-Type': 'application/json', ...(init?.headers ?? {}) } })
  const json = await res.json().catch(() => ({}))
  if (!res.ok) throw new Error(json?.error ?? `Request failed (${res.status})`)
  return json as T
}

export const post = <T = any>(url: string, body?: unknown) => api<T>(url, { method: 'POST', body: JSON.stringify(body ?? {}) }) // eslint-disable-line @typescript-eslint/no-explicit-any

/** Loads data, exposes reload(), and optionally polls. A newer request always wins over an older one. */
export function useAsync<T>(loader: () => Promise<T>, deps: unknown[], pollMs?: number) {
  const [data, setData] = useState<T | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [loading, setLoading] = useState(true)
  const seq = useRef(0)
  const loaderRef = useRef(loader)
  useEffect(() => { loaderRef.current = loader })        // always call the latest loader without making it a dependency
  const key = JSON.stringify(deps)                         // reload whenever the caller's inputs change
  const run = useCallback(async (silent = false) => {
    const id = ++seq.current
    if (!silent) setLoading(true)
    try { const d = await loaderRef.current(); if (id === seq.current) { setData(d); setError(null) } }
    catch (e) { if (id === seq.current) setError(e instanceof Error ? e.message : String(e)) }
    finally { if (id === seq.current) setLoading(false) }
  }, [key])
  // Fetch-on-change is the purpose of this hook; the state updates happen after the request, and `loading` is deliberately set when it starts.
  // eslint-disable-next-line react-hooks/set-state-in-effect
  useEffect(() => { run() }, [run])
  useEffect(() => {
    if (!pollMs) return
    const t = setInterval(() => run(true), pollMs)
    return () => clearInterval(t)
  }, [run, pollMs])
  return { data, error, loading, reload: () => run(true) }
}

export const fmt = (d?: string | Date | null) => (d ? new Date(d).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' }) : '-')

type Variant = 'default' | 'success' | 'warning' | 'danger' | 'info' | 'outline'
const STATUS_VARIANT: Record<string, Variant> = {
  SUCCEEDED: 'success', PUBLISHED: 'success', FRESH: 'success', COVERED: 'success', APPROVED: 'success', VERIFIED: 'success',
  RUNNING: 'info', QUEUED: 'info', PENDING: 'info', LINKED: 'info', IN_PROGRESS: 'info', DISCOVERING: 'info',
  PAUSED: 'warning', NEEDS_REVIEW: 'warning', STALE: 'warning', MISSING: 'warning', NEEDS_HUMAN_REVIEW: 'warning', MEDIUM: 'warning', LOW: 'default', NO_MAPPING: 'default',
  FAILED: 'danger', DEAD: 'danger', REJECTED: 'danger', CANCELLED: 'default', BLOCKED: 'danger', HIGH: 'danger', FAILED_RECENTLY: 'danger', SUPPRESSED: 'default', NONE: 'outline',
}
export function StatusBadge({ status, label }: { status: string; label?: string }) {
  return <Badge variant={STATUS_VARIANT[status] ?? 'default'}>{label ?? status.replace(/_/g, ' ').toLowerCase()}</Badge>
}

/** Synthetic fixture data must always be visibly labelled. */
export function DemoBadge() {
  return <span className="inline-flex items-center rounded-md border border-amber-400/60 bg-amber-50 px-1.5 py-0.5 text-[10px] font-semibold uppercase tracking-wide text-amber-800 dark:bg-amber-400/10 dark:text-amber-300">Demo data</span>
}

export function Pager({ page, totalPages, onChange }: { page: number; totalPages: number; onChange: (p: number) => void }) {
  if (totalPages <= 1) return null
  return (
    <div className="flex items-center justify-end gap-2 pt-3 text-xs text-zinc-500 dark:text-zinc-400">
      <Button size="sm" variant="outline" disabled={page <= 1} onClick={() => onChange(page - 1)} leftIcon={<ChevronLeft className="h-3.5 w-3.5" />}>Prev</Button>
      <span>Page {page} of {totalPages}</span>
      <Button size="sm" variant="outline" disabled={page >= totalPages} onClick={() => onChange(page + 1)} rightIcon={<ChevronRight className="h-3.5 w-3.5" />}>Next</Button>
    </div>
  )
}

export function Tabs<T extends string>({ tabs, value, onChange }: { tabs: { id: T; label: string; badge?: number }[]; value: T; onChange: (t: T) => void }) {
  return (
    <div role="tablist" className="flex gap-1 overflow-x-auto border-b border-zinc-200 dark:border-zinc-800">
      {tabs.map((t) => (
        <button key={t.id} role="tab" aria-selected={value === t.id} onClick={() => onChange(t.id)}
          className={cn('relative flex items-center gap-2 whitespace-nowrap px-4 py-2.5 text-sm font-medium transition-colors',
            value === t.id ? 'text-brand-700 dark:text-white' : 'text-zinc-500 hover:text-zinc-900 dark:text-zinc-400 dark:hover:text-white')}>
          {t.label}
          {!!t.badge && <span className="rounded-full bg-accent px-1.5 text-[10px] font-bold text-zinc-950">{t.badge}</span>}
          {value === t.id && <span className="absolute inset-x-0 -bottom-px h-0.5 bg-brand-600 dark:bg-accent" />}
        </button>
      ))}
    </div>
  )
}

export function Loading({ label = 'Loading' }: { label?: string }) {
  return <div className="flex items-center gap-2 py-8 text-sm text-zinc-500"><Spinner />{label}...</div>
}

export function ErrorNote({ message }: { message: string | null }) {
  return message ? <p role="alert" className="rounded-lg border border-red-300 bg-red-50 px-3 py-2 text-sm text-red-700 dark:border-red-900 dark:bg-red-900/20 dark:text-red-300">{message}</p> : null
}

export function Th({ children, className }: { children?: React.ReactNode; className?: string }) {
  return <th className={cn('px-3 py-2 text-left text-[11px] font-semibold uppercase tracking-wide text-zinc-500 dark:text-zinc-400', className)}>{children}</th>
}
export const Td = ({ children, className }: { children?: React.ReactNode; className?: string }) => <td className={cn('px-3 py-2.5 align-top text-sm', className)}>{children}</td>
export function TableWrap({ children }: { children: React.ReactNode }) {
  return <div className="overflow-x-auto rounded-xl border border-zinc-200 dark:border-zinc-800"><table className="w-full divide-y divide-zinc-200 dark:divide-zinc-800">{children}</table></div>
}
