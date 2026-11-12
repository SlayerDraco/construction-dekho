import type { DirectoryConstraint } from '../directory/constraints'

/** CHECK constraints for the discovery tables (Prisma cannot express them). Applied idempotently and appended to the SQL migration. */
const PIN = `'^[1-9][0-9]{5}$'`

export const DISCOVERY_CONSTRAINTS: DirectoryConstraint[] = [
  { name: 'houses_pincode_format_chk', table: 'houses', check: `"pincode" IS NULL OR "pincode" ~ ${PIN}` },
  { name: 'pincode_references_pin_format_chk', table: 'pincode_references', check: `"pincode" ~ ${PIN}` },
  { name: 'pincode_references_coords_chk', table: 'pincode_references', check: `("latitude" IS NULL) = ("longitude" IS NULL) AND ("latitude" IS NULL) = ("accuracy" IS NULL) AND ("latitude" IS NULL OR ("latitude" BETWEEN -90 AND 90 AND "longitude" BETWEEN -180 AND 180))` },
  { name: 'discovery_source_configs_limits_chk', table: 'discovery_source_configs', check: `"maxConcurrency" BETWEEN 1 AND 20 AND "requestsPerMinute" >= 1 AND "maxPagesPerJob" >= 1 AND "pageSize" BETWEEN 1 AND 100 AND "refreshIntervalDays" >= 1 AND "maxAttempts" BETWEEN 1 AND 10 AND ("dailyRequestQuota" IS NULL OR "dailyRequestQuota" >= 0)` },
  { name: 'discovery_coverages_radius_chk', table: 'discovery_coverages', check: `"radiusKm" > 0 AND "radiusKm" <= 500` },
  { name: 'discovery_coverages_counts_chk', table: 'discovery_coverages', check: `"candidateCount" >= 0 AND "acceptedCount" >= 0 AND "rejectedCount" >= 0 AND "reviewCount" >= 0 AND "duplicateCount" >= 0` },
  { name: 'discovery_coverages_coords_chk', table: 'discovery_coverages', check: `("latitude" IS NULL) = ("longitude" IS NULL)` },
  { name: 'discovery_jobs_attempts_chk', table: 'discovery_jobs', check: `"attempts" >= 0 AND "maxAttempts" >= 1` },
  // A RUNNING job always has an owner. This is what makes lease-guarded writes meaningful.
  { name: 'discovery_jobs_running_lock_chk', table: 'discovery_jobs', check: `"status" <> 'RUNNING' OR "lockedBy" IS NOT NULL` },
  { name: 'discovery_candidates_quality_chk', table: 'discovery_candidates', check: `"qualityScore" IS NULL OR "qualityScore" BETWEEN 0 AND 100` },
  { name: 'discovery_candidates_published_chk', table: 'discovery_candidates', check: `"publishedBusinessId" IS NULL OR "status" IN ('PUBLISHED','LINKED')` },
  { name: 'discovery_candidates_coords_chk', table: 'discovery_candidates', check: `("latitude" IS NULL) = ("longitude" IS NULL)` },
  { name: 'discovery_request_logs_cost_chk', table: 'discovery_request_logs', check: `"costPaise" IS NULL OR "costPaise" >= 0` },
]
