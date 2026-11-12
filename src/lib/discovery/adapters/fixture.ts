import { areaHasCoordinates, haversineKm } from '../geo'
import type { RawSourceRecord } from '../normalize'
import { FIXTURE_IRRELEVANT_CODES, FIXTURE_RECORDS, type FixtureRecord } from './fixture-data'
import type { AdapterDescriptor, SearchPage, SearchRequest, SourceAdapter } from './types'

export const FIXTURE_ADAPTER_KEY = 'demo_fixture'

/** Real sources bias results to a location rather than filter strictly. The fixture mimics that with a soft zone. */
const SOFT_ZONE_FACTOR = 1.6

const ieq = (a?: string | null, b?: string | null) => !!a && !!b && a.trim().toLowerCase() === b.trim().toLowerCase()

/**
 * ₹0 local adapter over clearly-marked synthetic records. Makes no network calls.
 * It behaves like a text/category search source: returns records matching the category's mapped codes or keyword tags,
 * biased (not limited) to the area, paginated by offset.
 */
export class FixtureAdapter implements SourceAdapter {
  descriptor: AdapterDescriptor = {
    key: FIXTURE_ADAPTER_KEY, sourceKey: 'demo_fixture', mappingSourceKey: 'demo_fixture',
    name: 'Local demo fixtures', irrelevantCategoryCodes: FIXTURE_IRRELEVANT_CODES,
  }
  constructor(private records: FixtureRecord[] = FIXTURE_RECORDS) {}

  availability() { return { available: true } }

  async search(req: SearchRequest): Promise<SearchPage> {
    const codes = new Set(req.category.externalCodes)
    const words = new Set([req.category.slug, ...req.category.discoveryTerms.flatMap((t) => t.toLowerCase().split(/\s+/))].map((w) => w.toLowerCase()))
    const keywordMatch = (r: FixtureRecord) => (r.tags ?? []).some((t) => words.has(t.toLowerCase()) || [...words].some((w) => w.startsWith(t.toLowerCase()) && t.length > 4))

    const matched = this.records.filter((r) => (r.categories ?? []).some((c) => codes.has(c)) || keywordMatch(r))
    const inArea = matched.filter((r) => {
      if (areaHasCoordinates(req.area) && r.latitude != null && r.longitude != null) {
        return haversineKm({ latitude: req.area.latitude, longitude: req.area.longitude }, { latitude: r.latitude, longitude: r.longitude }) <= req.radiusKm * SOFT_ZONE_FACTOR
      }
      return ieq(r.address?.city, req.area.city) || (!!req.area.pincode && r.address?.pincode === req.area.pincode)
    })

    const offset = typeof req.cursor === 'number' ? req.cursor : 0
    const page: RawSourceRecord[] = inArea.slice(offset, offset + req.pageSize).map(({ tags: _tags, ...rec }) => { void _tags; return rec })
    const next = offset + req.pageSize
    return { records: page, nextCursor: next < inArea.length ? next : null, meta: { costPaise: 0, httpStatus: 200 } }
  }
}
