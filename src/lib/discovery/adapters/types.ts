import type { RawSourceRecord } from '../normalize'
import type { GeoArea } from '../types'

export interface AdapterDescriptor {
  /** Stored in discovery_source_configs.adapterKey. */
  key: string
  /** Key in business_data_sources (the policy registry). */
  sourceKey: string
  /** Key used in business_category_external_mappings.sourceKey (Phase 1 uses 'osm' for OpenStreetMap). */
  mappingSourceKey: string
  name: string
  /** Source category codes that are definitely NOT construction (used to reject, not to review). */
  irrelevantCategoryCodes: string[]
  attribution?: string
}

export interface SearchRequest {
  area: GeoArea
  radiusKm: number
  category: { id: string; slug: string; name: string; discoveryTerms: string[]; externalCodes: string[] }
  cursor: unknown | null
  pageSize: number
}

export interface SearchPage {
  records: RawSourceRecord[]
  nextCursor: unknown | null
  /** The source had more results than we are allowed to fetch. Coverage is then recorded as partial. */
  truncated?: boolean
  meta: { fieldMask?: string; costPaise?: number | null; quotaRemaining?: number | null; httpStatus?: number }
}

export interface Availability { available: boolean; reason?: string }

export interface SourceAdapter {
  descriptor: AdapterDescriptor
  /** Static readiness (env vars, files). Policy/enablement is checked separately by the engine. */
  availability(): Availability
  /** Throw AdapterError to classify failures; any other throw is treated as RETRYABLE. */
  search(req: SearchRequest): Promise<SearchPage>
}
