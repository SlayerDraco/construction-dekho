import type { SqlExecutor } from '../directory/sql-executor'
import { PIN_REGEX } from './geo'

export interface PincodeInputRow { pincode: string; locality: string | null; city: string; district: string | null; state: string; latitude: number | null; longitude: number | null }

/** Minimal RFC-4180-style CSV parser (quotes, escaped quotes, CRLF). No dependency needed for a flat reference file. */
export function parseCsv(text: string): string[][] {
  const rows: string[][] = []
  let row: string[] = [], field = '', quoted = false
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]
    if (quoted) {
      if (ch === '"') { if (text[i + 1] === '"') { field += '"'; i++ } else quoted = false } else field += ch
    } else if (ch === '"') quoted = true
    else if (ch === ',') { row.push(field); field = '' }
    else if (ch === '\n' || ch === '\r') { if (ch === '\r' && text[i + 1] === '\n') i++; row.push(field); field = ''; if (row.some((c) => c.trim() !== '')) rows.push(row); row = [] }
    else field += ch
  }
  row.push(field)
  if (row.some((c) => c.trim() !== '')) rows.push(row)
  return rows
}

export interface ImportIssue { line: number; reason: string }

/** Expects a header row with: pincode, city, state (required) and locality, district, latitude, longitude (optional). */
export function validatePincodeRows(table: string[][]): { rows: PincodeInputRow[]; issues: ImportIssue[] } {
  const issues: ImportIssue[] = []
  if (!table.length) return { rows: [], issues: [{ line: 1, reason: 'File is empty' }] }
  const header = table[0].map((h) => h.trim().toLowerCase())
  const col = (n: string) => header.indexOf(n)
  for (const need of ['pincode', 'city', 'state']) if (col(need) < 0) return { rows: [], issues: [{ line: 1, reason: `Missing required column "${need}"` }] }
  const seen = new Set<string>()
  const rows: PincodeInputRow[] = []
  table.slice(1).forEach((r, idx) => {
    const line = idx + 2
    const get = (n: string) => (col(n) >= 0 ? (r[col(n)] ?? '').trim() : '')
    const pin = get('pincode').replace(/\s/g, '')
    if (!PIN_REGEX.test(pin)) return issues.push({ line, reason: `Invalid PIN "${get('pincode')}"` })
    if (seen.has(pin)) return issues.push({ line, reason: `Duplicate PIN ${pin} in file` })
    if (!get('city') || !get('state')) return issues.push({ line, reason: 'city and state are required' })
    const latS = get('latitude'), lngS = get('longitude')
    let lat: number | null = null, lng: number | null = null
    if (latS || lngS) {
      lat = Number(latS); lng = Number(lngS)
      if (!latS || !lngS || !Number.isFinite(lat) || !Number.isFinite(lng) || lat < -90 || lat > 90 || lng < -180 || lng > 180) return issues.push({ line, reason: 'Invalid or incomplete coordinates' })
      // A rough sanity bound for India. Catches swapped lat/lng, a very common dataset error.
      if (lat < 6 || lat > 38 || lng < 67 || lng > 98) return issues.push({ line, reason: `Coordinates ${lat}, ${lng} are outside India (swapped latitude/longitude?)` })
    }
    seen.add(pin)
    rows.push({ pincode: pin, locality: get('locality') || null, city: get('city'), district: get('district') || null, state: get('state'), latitude: lat, longitude: lng })
  })
  return { rows, issues }
}

/**
 * Loads PIN reference data you are licensed to use. `accuracy` is declared by YOU for the whole file (EXACT only if the dataset gives
 * true PIN-level centroids). Existing rows are updated; fixture rows are replaced by real data.
 */
export async function importPincodes(exec: SqlExecutor, rows: PincodeInputRow[], meta: { source: string; licenceNote: string; accuracy: 'EXACT' | 'APPROXIMATE' }): Promise<{ upserted: number }> {
  let upserted = 0
  for (let i = 0; i < rows.length; i += 500) {
    upserted += await exec.run(
      `INSERT INTO "pincode_references" ("pincode","locality","city","district","state","latitude","longitude","accuracy","source","isFixture","licenceNote","updatedAt")
       SELECT m.pincode, m.locality, m.city, m.district, m.state, m.latitude, m.longitude, CASE WHEN m.latitude IS NULL THEN NULL ELSE $2::"PincodeAccuracy" END, $3, false, $4, (now() AT TIME ZONE 'UTC')
       FROM jsonb_to_recordset($1::jsonb) AS m(pincode text, locality text, city text, district text, state text, latitude float8, longitude float8)
       ON CONFLICT ("pincode") DO UPDATE SET "locality" = EXCLUDED."locality", "city" = EXCLUDED."city", "district" = EXCLUDED."district", "state" = EXCLUDED."state",
         "latitude" = EXCLUDED."latitude", "longitude" = EXCLUDED."longitude", "accuracy" = EXCLUDED."accuracy", "source" = EXCLUDED."source", "isFixture" = false,
         "licenceNote" = EXCLUDED."licenceNote", "updatedAt" = EXCLUDED."updatedAt"`,
      [JSON.stringify(rows.slice(i, i + 500)), meta.accuracy, meta.source, meta.licenceNote])
  }
  return { upserted }
}
