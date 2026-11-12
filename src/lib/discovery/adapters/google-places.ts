import { AdapterError } from '../types'
import { areaHasCoordinates } from '../geo'
import type { AdapterDescriptor, SearchPage, SearchRequest, SourceAdapter } from './types'

export const GOOGLE_ADAPTER_KEY = 'google_places'

/** Hard-coded on purpose: only the Place ID is requested. Never widen this without a documented compliance review. */
export const GOOGLE_FIELD_MASK = 'places.id'

/**
 * OPTIONAL and DISABLED by default. It runs only when ALL of these hold:
 *   1. GOOGLE_PLACES_ENABLED=true
 *   2. GOOGLE_PLACES_API_KEY is set
 *   3. GOOGLE_PLACES_COMPLIANCE_ACKNOWLEDGED=true  (a human confirmed the current terms/pricing for this use)
 * plus the engine's own gates: the source policy must be APPROVED and the source enabled in the admin module.
 *
 * Uses the official Places API (New) over HTTPS. No scraping, no unofficial endpoints. Only Place IDs are requested and
 * persisted (field mask above; registry permittedFields = ['place_id']), so no Google-owned content is stored here.
 *
 * STATUS: written to the documented REST contract but NOT verified against the live API in this repository.
 * A human must review the current terms and pricing before enabling it.
 */
export class GooglePlacesAdapter implements SourceAdapter {
  descriptor: AdapterDescriptor = {
    key: GOOGLE_ADAPTER_KEY, sourceKey: 'google_places', mappingSourceKey: 'google_places', name: 'Google Places (optional, IDs only)', irrelevantCategoryCodes: [],
  }

  constructor(
    private env: Record<string, string | undefined> = process.env,
    private fetchImpl: typeof fetch = fetch,
    private timeoutMs = 15_000
  ) {}

  availability() {
    if (this.env.GOOGLE_PLACES_ENABLED !== 'true') return { available: false, reason: 'GOOGLE_PLACES_ENABLED is not "true".' }
    if (!this.env.GOOGLE_PLACES_API_KEY) return { available: false, reason: 'GOOGLE_PLACES_API_KEY is not set.' }
    if (this.env.GOOGLE_PLACES_COMPLIANCE_ACKNOWLEDGED !== 'true') return { available: false, reason: 'GOOGLE_PLACES_COMPLIANCE_ACKNOWLEDGED is not "true" (terms and pricing must be reviewed by a human first).' }
    return { available: true }
  }

  async search(req: SearchRequest): Promise<SearchPage> {
    const a = this.availability()
    if (!a.available) throw new AdapterError(a.reason ?? 'Google Places is not available', 'POLICY_BLOCKED')

    const term = req.category.externalCodes[0] ?? req.category.discoveryTerms[0] ?? req.category.name
    const body: Record<string, unknown> = {
      textQuery: req.area.city ? `${term} in ${req.area.city}` : term,
      pageSize: Math.min(req.pageSize, 20),
      ...(typeof req.cursor === 'string' ? { pageToken: req.cursor } : {}),
      ...(areaHasCoordinates(req.area) ? { locationBias: { circle: { center: { latitude: req.area.latitude, longitude: req.area.longitude }, radius: Math.min(50_000, req.radiusKm * 1000) } } } : {}),
    }

    const ctl = new AbortController()
    const timer = setTimeout(() => ctl.abort(), this.timeoutMs)
    let res: Response
    try {
      res = await this.fetchImpl('https://places.googleapis.com/v1/places:searchText', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Goog-Api-Key': this.env.GOOGLE_PLACES_API_KEY!, 'X-Goog-FieldMask': GOOGLE_FIELD_MASK },
        body: JSON.stringify(body), signal: ctl.signal,
      })
    } catch (e) {
      throw new AdapterError(`Google Places request failed: ${(e as Error).message}`, 'RETRYABLE')
    } finally { clearTimeout(timer) }

    if (res.status === 429) {
      const ra = Number(res.headers.get('retry-after'))
      throw new AdapterError('Google Places rate limited', 'RATE_LIMITED', Number.isFinite(ra) && ra > 0 ? ra * 1000 : 60_000, 429)
    }
    if (res.status === 401 || res.status === 403) throw new AdapterError(`Google Places rejected the credentials or quota (HTTP ${res.status})`, 'PERMANENT', undefined, res.status)
    if (res.status >= 500) throw new AdapterError(`Google Places server error (HTTP ${res.status})`, 'RETRYABLE', undefined, res.status)
    if (!res.ok) throw new AdapterError(`Google Places request invalid (HTTP ${res.status})`, 'PERMANENT', undefined, res.status)

    const json = (await res.json()) as { places?: { id?: string }[]; nextPageToken?: string }
    return {
      records: (json.places ?? []).filter((p) => p.id).map((p) => ({ externalId: p.id as string, categories: [] })),
      nextCursor: json.nextPageToken ?? null,
      // Cost is unknown here: null means "not reported", never an estimate.
      meta: { fieldMask: GOOGLE_FIELD_MASK, httpStatus: res.status, costPaise: null },
    }
  }
}
