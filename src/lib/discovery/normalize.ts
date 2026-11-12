import { normalizePincode } from './geo'

// ---------- Names ----------

/** Words that describe the trade rather than identify the business. They carry little weight when comparing names. */
const GENERIC_TOKENS = new Set([
  'electrical', 'electricals', 'electric', 'electricians', 'plumbing', 'plumbers', 'plumber', 'builders', 'builder', 'construction',
  'constructions', 'contractors', 'contractor', 'contracting', 'services', 'service', 'solutions', 'works', 'enterprises', 'enterprise',
  'traders', 'trading', 'agencies', 'agency', 'associates', 'company', 'co', 'and', 'the', 'pvt', 'private', 'ltd', 'limited', 'llp',
  'hardware', 'paints', 'paint', 'painters', 'tiles', 'interiors', 'interior', 'designers', 'designs', 'infra', 'engineers', 'engineering',
])

/** Lowercase, ASCII, no punctuation, no "(demo)" markers. Stable key for comparison. */
export function normalizeName(name: string | null | undefined): string {
  if (!name) return ''
  return name
    .normalize('NFKD').replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/\(\s*demo\s*\)/g, ' ')
    .replace(/&/g, ' and ')
    .replace(/[^a-z0-9]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

const tokens = (n: string) => (n ? n.split(' ').filter(Boolean) : [])

function editDistanceAtMostOne(a: string, b: string): boolean {
  if (a === b) return true
  if (Math.abs(a.length - b.length) > 1) return false
  let i = 0, j = 0, edits = 0
  while (i < a.length && j < b.length) {
    if (a[i] === b[j]) { i++; j++; continue }
    if (++edits > 1) return false
    if (a.length > b.length) i++
    else if (a.length < b.length) j++
    else { i++; j++ }
  }
  return edits + (a.length - i) + (b.length - j) <= 1
}

function sameToken(a: string, b: string): boolean {
  return a === b || (a.length >= 5 && b.length >= 5 && editDistanceAtMostOne(a, b))
}

/**
 * Weighted token similarity in [0, 1]. Trade words ("electricals", "works") count for little, so
 * "Sharma Electricals" vs "Verma Electricals" is LOW even though most characters match.
 * Tokens of length >= 5 tolerate a single typo.
 */
export function nameSimilarity(a: string | null | undefined, b: string | null | undefined): number {
  const na = normalizeName(a), nb = normalizeName(b)
  if (!na || !nb) return 0
  if (na === nb) return 1
  const ta = tokens(na), tb = tokens(nb)
  const w = (t: string) => (GENERIC_TOKENS.has(t) ? 0.3 : 1)
  const usedB = new Set<number>()
  let inter = 0
  let unmatched = 0
  for (const x of ta) {
    const j = tb.findIndex((y, idx) => !usedB.has(idx) && sameToken(x, y))
    if (j >= 0) { usedB.add(j); inter += Math.min(w(x), w(tb[j])) } // a matched pair counts once, at its lower weight (so a typo'd trade word is still a trade word)
    else unmatched += w(x)
  }
  tb.forEach((y, idx) => { if (!usedB.has(idx)) unmatched += w(y) })
  const union = inter + unmatched
  return union <= 0 ? 0 : Math.max(0, Math.min(1, inter / union))
}

// ---------- Phone / website / address ----------

/** Last 10 digits of a phone number, or null if fewer than 10 digits. Used for identity comparison only. */
export function normalizePhone(raw: string | null | undefined): string | null {
  if (!raw) return null
  const digits = String(raw).replace(/\D/g, '')
  if (digits.length < 10) return null
  return digits.slice(-10)
}

/** Domains that identify a platform, not a business. Never used as an identity signal. */
const SHARED_DOMAINS = new Set([
  'facebook.com', 'fb.com', 'instagram.com', 'linkedin.com', 'twitter.com', 'x.com', 'youtube.com', 'youtu.be', 'wa.me', 'whatsapp.com',
  'justdial.com', 'indiamart.com', 'sulekha.com', 'tradeindia.com', 'google.com', 'goo.gl', 'g.page', 'bit.ly', 'linktr.ee',
  'business.site', 'wixsite.com', 'blogspot.com', 'wordpress.com', 'weebly.com', 'github.io',
])

export function normalizeWebsite(raw: string | null | undefined): { url: string; domain: string | null } | null {
  if (!raw) return null
  const trimmed = String(raw).trim()
  if (!trimmed) return null
  let u: URL
  try { u = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`) } catch { return null }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return null
  if (!u.hostname.includes('.')) return null
  const host = u.hostname.toLowerCase().replace(/^www\./, '')
  const shared = [...SHARED_DOMAINS].some((d) => host === d || host.endsWith(`.${d}`))
  return { url: `${u.protocol}//${u.hostname}${u.pathname === '/' ? '' : u.pathname}`, domain: shared ? null : host }
}

export function addressTokens(...parts: (string | null | undefined)[]): string[] {
  return normalizeName(parts.filter(Boolean).join(' ')).split(' ').filter((t) => t.length > 1)
}

export function addressSimilarity(a: string[], b: string[]): number {
  if (!a.length || !b.length) return 0
  const sb = new Set(b)
  const inter = a.filter((t) => sb.has(t)).length
  return inter / (new Set([...a, ...b]).size)
}

// ---------- Raw source record -> normalised candidate ----------

export interface RawSourceRecord {
  externalId: string
  name?: string | null
  description?: string | null
  phone?: string | null
  website?: string | null
  address?: { line1?: string | null; locality?: string | null; city?: string | null; district?: string | null; state?: string | null; pincode?: string | null } | null
  latitude?: number | null
  longitude?: number | null
  /** The source's own category codes (e.g. "electrical_contractor"). Mapped separately. */
  categories?: string[]
  /** The original response object, kept only when the source policy allows persistence. */
  payload?: unknown
}

export interface NormalizedCandidate {
  externalId: string
  name: string | null
  normalizedName: string | null
  description: string | null
  phone: string | null
  phoneNormalized: string | null
  website: string | null
  websiteDomain: string | null
  addressLine1: string | null
  locality: string | null
  city: string | null
  district: string | null
  state: string | null
  pincode: string | null
  latitude: number | null
  longitude: number | null
  sourceCategories: string[]
  payload: unknown
}

export type ValidationResult = { ok: true; record: RawSourceRecord } | { ok: false; reason: string; externalId: string | null }

/** Validates the shape of what an adapter returned. A malformed record is rejected; it never throws. */
export function validateRawRecord(input: unknown): ValidationResult {
  if (!input || typeof input !== 'object') return { ok: false, reason: 'record is not an object', externalId: null }
  const r = input as Record<string, unknown>
  const externalId = typeof r.externalId === 'string' && r.externalId.trim() ? r.externalId.trim() : null
  if (!externalId) return { ok: false, reason: 'missing externalId', externalId: null }
  if (externalId.length > 200) return { ok: false, reason: 'externalId too long', externalId: externalId.slice(0, 60) }
  if (r.categories !== undefined && !Array.isArray(r.categories)) return { ok: false, reason: 'categories must be an array', externalId }
  return { ok: true, record: { ...(r as unknown as RawSourceRecord), externalId } }
}

const clean = (v: unknown, max: number): string | null => {
  if (typeof v !== 'string') return null
  const t = v.replace(/\s+/g, ' ').trim()
  return t ? t.slice(0, max) : null
}
const validCoord = (v: unknown, lo: number, hi: number): number | null => (typeof v === 'number' && Number.isFinite(v) && v >= lo && v <= hi ? v : null)

export function normalizeRecord(rec: RawSourceRecord): NormalizedCandidate {
  const name = clean(rec.name, 200)
  const lat = validCoord(rec.latitude, -90, 90)
  const lng = validCoord(rec.longitude, -180, 180)
  const paired = lat !== null && lng !== null
  const web = normalizeWebsite(rec.website)
  const phone = clean(rec.phone, 40)
  return {
    externalId: rec.externalId,
    name,
    normalizedName: name ? normalizeName(name) || null : null,
    description: clean(rec.description, 2000),
    phone,
    phoneNormalized: normalizePhone(phone),
    website: web?.url ?? null,
    websiteDomain: web?.domain ?? null,
    addressLine1: clean(rec.address?.line1, 200),
    locality: clean(rec.address?.locality, 120),
    city: clean(rec.address?.city, 120),
    district: clean(rec.address?.district, 120),
    state: clean(rec.address?.state, 120),
    pincode: normalizePincode(rec.address?.pincode ?? null),
    latitude: paired ? lat : null,
    longitude: paired ? lng : null,
    sourceCategories: Array.from(new Set((rec.categories ?? []).filter((c): c is string => typeof c === 'string').map((c) => c.trim()).filter(Boolean))).slice(0, 20),
    payload: rec.payload ?? null,
  }
}
