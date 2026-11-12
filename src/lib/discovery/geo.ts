import type { SqlExecutor } from '../directory/sql-executor'
import { slugify } from '../directory/slug'
import type { GeoArea, ResolutionQuality } from './types'

export const PIN_REGEX = /^[1-9][0-9]{5}$/
const EARTH_RADIUS_KM = 6371.0088

/** Accepts "141001", "141 001", " 141-001 ". Returns null for anything that is not a valid Indian PIN. */
export function normalizePincode(input: string | null | undefined): string | null {
  if (!input) return null
  const digits = String(input).replace(/[\s-]/g, '')
  return PIN_REGEX.test(digits) ? digits : null
}

export interface Point { latitude: number; longitude: number }

const rad = (d: number) => (d * Math.PI) / 180

export function haversineKm(a: Point, b: Point): number {
  const dLat = rad(b.latitude - a.latitude)
  const dLng = rad(b.longitude - a.longitude)
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(rad(a.latitude)) * Math.cos(rad(b.latitude)) * Math.sin(dLng / 2) ** 2
  return 2 * EARTH_RADIUS_KM * Math.asin(Math.min(1, Math.sqrt(h)))
}

export interface BoundingBox { minLat: number; maxLat: number; minLng: number; maxLng: number }

/**
 * Conservative box that always contains the circle. Used as the INDEXED prefilter; callers then apply exact
 * haversine. Never wraps the antimeridian (not relevant for India).
 */
export function boundingBox(center: Point, radiusKm: number): BoundingBox {
  const dLat = (radiusKm / EARTH_RADIUS_KM) * (180 / Math.PI)
  const cos = Math.max(0.01, Math.cos(rad(center.latitude)))
  const dLng = dLat / cos
  return {
    minLat: Math.max(-90, center.latitude - dLat), maxLat: Math.min(90, center.latitude + dLat),
    minLng: Math.max(-180, center.longitude - dLng), maxLng: Math.min(180, center.longitude + dLng),
  }
}

/** True when a circle (center, radius) fully contains the requested circle. Used to reuse wider coverage. */
export function circleContains(outer: Point & { radiusKm: number }, inner: Point & { radiusKm: number }): boolean {
  return haversineKm(outer, inner) + inner.radiusKm <= outer.radiusKm + 1e-9
}

/** Haversine as a SQL expression so range checks can run inside the database after the bbox prefilter. */
export function haversineSql(latCol: string, lngCol: string, latParam: string, lngParam: string): string {
  return `(2 * ${EARTH_RADIUS_KM} * asin(sqrt(least(1, power(sin(radians((${latCol} - ${latParam}) / 2)), 2) + cos(radians(${latParam})) * cos(radians(${latCol})) * power(sin(radians((${lngCol} - ${lngParam}) / 2)), 2)))))`
}

export function geoKeyFor(a: { pincode: string | null; city: string | null; state: string | null; hasCoordinates: boolean }): string {
  if (a.pincode && a.hasCoordinates) return `pin:${a.pincode}`
  if (a.city || a.state) return `area:${slugify(a.state ?? '', 40)}|${slugify(a.city ?? '', 40)}`
  if (a.pincode) return `pin-unresolved:${a.pincode}`
  return 'unknown'
}

interface PincodeRow {
  pincode: string; locality: string | null; city: string; district: string | null; state: string
  latitude: number | null; longitude: number | null; accuracy: 'EXACT' | 'APPROXIMATE' | null; isFixture: boolean
}

/**
 * Resolves a project PIN to an administrative area and coordinates using ONLY the local reference table.
 * - Known PIN with coordinates: EXACT or APPROXIMATE (as recorded by the dataset).
 * - Known PIN without coordinates, or unknown PIN with a project city/state: ADMIN_AREA_ONLY. No coordinates are invented.
 * - Nothing usable: UNRESOLVED.
 */
export async function resolvePincode(
  exec: SqlExecutor,
  rawPincode: string | null | undefined,
  hint: { city?: string | null; state?: string | null } = {}
): Promise<GeoArea> {
  const pincode = normalizePincode(rawPincode)
  const hintCity = hint.city?.trim() || null
  const hintState = hint.state?.trim() || null

  if (pincode) {
    const rows = await exec.all<PincodeRow>(
      `SELECT "pincode","locality","city","district","state","latitude","longitude","accuracy","isFixture" FROM "pincode_references" WHERE "pincode" = $1`,
      [pincode]
    )
    const r = rows[0]
    if (r) {
      const hasCoords = r.latitude !== null && r.longitude !== null
      const quality: ResolutionQuality = hasCoords ? (r.accuracy === 'EXACT' ? 'EXACT' : 'APPROXIMATE') : 'ADMIN_AREA_ONLY'
      return {
        pincode, locality: r.locality, city: r.city, district: r.district, state: r.state,
        latitude: hasCoords ? r.latitude : null, longitude: hasCoords ? r.longitude : null,
        resolutionQuality: quality,
        geoKey: geoKeyFor({ pincode, city: r.city, state: r.state, hasCoordinates: hasCoords }),
        note: hasCoords
          ? `PIN ${pincode} resolved from reference data (${r.accuracy === 'EXACT' ? 'exact' : 'approximate'} coordinates${r.isFixture ? ', DEMO fixture data' : ''}).`
          : `PIN ${pincode} found without coordinates; matching by administrative area only.`,
      }
    }
  }

  if (hintCity || hintState) {
    return {
      pincode, locality: null, city: hintCity, district: null, state: hintState,
      latitude: null, longitude: null, resolutionQuality: 'ADMIN_AREA_ONLY',
      geoKey: geoKeyFor({ pincode: null, city: hintCity, state: hintState, hasCoordinates: false }),
      note: pincode
        ? `PIN ${pincode} is not in the reference data. Falling back to the project's city/state; no coordinates assumed.`
        : 'No valid PIN supplied. Falling back to the project\'s city/state; no coordinates assumed.',
    }
  }

  return {
    pincode, locality: null, city: null, district: null, state: null, latitude: null, longitude: null,
    resolutionQuality: 'UNRESOLVED', geoKey: geoKeyFor({ pincode, city: null, state: null, hasCoordinates: false }),
    note: 'Location could not be resolved.',
  }
}

export function areaHasCoordinates(a: GeoArea): a is GeoArea & { latitude: number; longitude: number } {
  return a.latitude !== null && a.longitude !== null
}
