import { readFileSync, statSync } from 'node:fs'
import { areaHasCoordinates, haversineKm } from '../geo'
import type { RawSourceRecord } from '../normalize'
import { AdapterError } from '../types'
import type { AdapterDescriptor, SearchPage, SearchRequest, SourceAdapter } from './types'

export const OSM_ADAPTER_KEY = 'osm_extract'

interface OsmElement { type: string; id: number; lat?: number; lon?: number; center?: { lat: number; lon: number }; tags?: Record<string, string> }

const CATEGORY_KEYS = ['craft', 'shop', 'office', 'trade', 'amenity']
const IRRELEVANT = ['amenity=restaurant', 'amenity=cafe', 'amenity=bar', 'amenity=fast_food', 'amenity=school', 'amenity=bank', 'shop=clothes', 'shop=beauty', 'shop=hairdresser']

/**
 * Reads a LOCAL OpenStreetMap extract (Overpass-style JSON) that the operator supplies. It makes NO network calls, so it
 * cannot misuse the community Overpass/Nominatim endpoints (which prohibit bulk extraction).
 *
 * Licensing: OSM data is ODbL. Attribution ("© OpenStreetMap contributors") is carried on the source registry row, and the
 * share-alike implications for a derived directory are for a HUMAN to review: this source stays blocked until a reviewer sets
 * its policy to APPROVED in the admin module.
 *
 * Configure with OSM_EXTRACT_PATH=/path/to/extract.json
 */
export class OsmExtractAdapter implements SourceAdapter {
  descriptor: AdapterDescriptor = {
    key: OSM_ADAPTER_KEY, sourceKey: 'openstreetmap', mappingSourceKey: 'osm', name: 'OpenStreetMap (local extract)',
    irrelevantCategoryCodes: IRRELEVANT, attribution: '© OpenStreetMap contributors',
  }
  private cache: { path: string; mtimeMs: number; elements: OsmElement[] } | null = null

  constructor(private env: Record<string, string | undefined> = process.env) {}

  availability() {
    const path = this.env.OSM_EXTRACT_PATH
    if (!path) return { available: false, reason: 'OSM_EXTRACT_PATH is not set (a local extract file is required; no network access is used).' }
    try { statSync(path) } catch { return { available: false, reason: `OSM extract not readable at ${path}.` } }
    return { available: true }
  }

  private load(): OsmElement[] {
    const path = this.env.OSM_EXTRACT_PATH
    if (!path) throw new AdapterError('OSM_EXTRACT_PATH is not set', 'PERMANENT')
    let mtimeMs: number
    try { mtimeMs = statSync(path).mtimeMs } catch { throw new AdapterError(`OSM extract not readable at ${path}`, 'PERMANENT') }
    if (this.cache && this.cache.path === path && this.cache.mtimeMs === mtimeMs) return this.cache.elements
    let parsed: unknown
    try { parsed = JSON.parse(readFileSync(path, 'utf8')) } catch { throw new AdapterError('OSM extract is not valid JSON', 'PERMANENT') }
    const elements = (parsed as { elements?: OsmElement[] })?.elements
    if (!Array.isArray(elements)) throw new AdapterError('OSM extract has no "elements" array', 'PERMANENT')
    this.cache = { path, mtimeMs, elements }
    return elements
  }

  async search(req: SearchRequest): Promise<SearchPage> {
    const wanted = new Set(req.category.externalCodes)
    const hits = this.load().filter((el) => {
      const tags = el.tags ?? {}
      if (!tags.name) return false
      const codes = CATEGORY_KEYS.filter((k) => tags[k]).map((k) => `${k}=${tags[k]}`)
      if (!codes.some((c) => wanted.has(c))) return false
      const lat = el.lat ?? el.center?.lat, lon = el.lon ?? el.center?.lon
      if (areaHasCoordinates(req.area) && lat != null && lon != null) {
        return haversineKm({ latitude: req.area.latitude, longitude: req.area.longitude }, { latitude: lat, longitude: lon }) <= req.radiusKm * 1.2
      }
      return !!req.area.city && (tags['addr:city'] ?? '').toLowerCase() === req.area.city.toLowerCase()
    })

    const offset = typeof req.cursor === 'number' ? req.cursor : 0
    const records: RawSourceRecord[] = hits.slice(offset, offset + req.pageSize).map((el) => {
      const t = el.tags ?? {}
      return {
        externalId: `${el.type}/${el.id}`,
        name: t.name,
        phone: t.phone ?? t['contact:phone'] ?? null,
        website: t.website ?? t['contact:website'] ?? null,
        address: { line1: [t['addr:housenumber'], t['addr:street']].filter(Boolean).join(' ') || null, locality: t['addr:suburb'] ?? null, city: t['addr:city'] ?? null, state: t['addr:state'] ?? null, pincode: t['addr:postcode'] ?? null },
        latitude: el.lat ?? el.center?.lat ?? null, longitude: el.lon ?? el.center?.lon ?? null,
        categories: CATEGORY_KEYS.filter((k) => t[k]).map((k) => `${k}=${t[k]}`),
        payload: { osm: { type: el.type, id: el.id } },
      }
    })
    const next = offset + req.pageSize
    return { records, nextCursor: next < hits.length ? next : null, meta: { costPaise: 0 } }
  }
}
