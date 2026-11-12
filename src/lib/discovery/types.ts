/** Shared types and constants for the discovery engine. Framework-free; safe to import anywhere. */

export const DEFAULT_RADIUS_KM = 50
export const MAX_RADIUS_KM = 200
export const SYSTEM_ACTOR = 'SYSTEM'

export type Clock = () => Date
export const systemClock: Clock = () => new Date()

export type JobStatus = 'QUEUED' | 'RUNNING' | 'PAUSED' | 'SUCCEEDED' | 'FAILED' | 'DEAD' | 'CANCELLED'
export const ACTIVE_JOB_STATUSES: JobStatus[] = ['QUEUED', 'RUNNING', 'PAUSED']
export const TERMINAL_JOB_STATUSES: JobStatus[] = ['SUCCEEDED', 'FAILED', 'DEAD', 'CANCELLED']
export type JobTrigger = 'HOMEOWNER_PROJECT' | 'HOMEOWNER_SEARCH' | 'ADMIN' | 'SCHEDULED_REFRESH'

export type ErrorClass = 'RETRYABLE' | 'RATE_LIMITED' | 'QUOTA_EXHAUSTED' | 'PERMANENT' | 'POLICY_BLOCKED'

export type CandidateStatus = 'NEEDS_REVIEW' | 'PUBLISHED' | 'REJECTED' | 'SUPPRESSED' | 'LINKED'
export const TERMINAL_CANDIDATE_STATUSES: CandidateStatus[] = ['PUBLISHED', 'REJECTED', 'SUPPRESSED', 'LINKED']
export type DuplicateBand = 'NONE' | 'LOW' | 'MEDIUM' | 'HIGH'

export type ResolutionQuality = 'EXACT' | 'APPROXIMATE' | 'ADMIN_AREA_ONLY' | 'UNRESOLVED'

/** Where a search is centred. Coordinates are only present when a reference actually provided them. */
export interface GeoArea {
  pincode: string | null
  locality: string | null
  city: string | null
  district: string | null
  state: string | null
  latitude: number | null
  longitude: number | null
  resolutionQuality: ResolutionQuality
  geoKey: string
  /** Human-readable explanation of how this was resolved (shown in admin and logs). */
  note: string
}

/** A classified failure from a source adapter. The queue decides retry/backoff from this alone. */
export class AdapterError extends Error {
  constructor(
    message: string,
    public errorClass: ErrorClass,
    public retryAfterMs?: number,
    public httpStatus?: number
  ) {
    super(message)
    this.name = 'AdapterError'
  }
}

/** Audit action names written to business_audit_logs by this phase. */
export type DiscoveryAuditAction =
  | 'LISTING_PUBLISHED' | 'LISTING_REJECTED' | 'LISTING_MERGED'
  | 'CANDIDATE_SUPPRESSED' | 'CANDIDATE_EDITED' | 'CANDIDATE_REEVALUATED'
  | 'DISCOVERY_STARTED' | 'DISCOVERY_JOB_PAUSED' | 'DISCOVERY_JOB_RESUMED' | 'DISCOVERY_JOB_CANCELLED' | 'DISCOVERY_JOB_RETRIED'
  | 'SOURCE_CONFIG_CHANGED' | 'SOURCE_POLICY_REVIEWED' | 'CATEGORY_MAPPING_ADDED'
