-- ROLLBACK for 002_discovery_engine.sql. Removes ONLY what that migration created, including the single houses.pincode column.
-- Phase 1 tables and all pre-existing data are never touched. WARNING: permanently deletes all discovery data
-- (coverage, jobs, candidates, merge records, PIN reference rows) and any project PIN codes. Take a backup first.

BEGIN;
ALTER TABLE "houses" DROP CONSTRAINT IF EXISTS "houses_pincode_format_chk";
DROP INDEX IF EXISTS "houses_pincode_idx";
ALTER TABLE "houses" DROP COLUMN IF EXISTS "pincode";
DROP TABLE IF EXISTS "discovery_request_logs";
DROP TABLE IF EXISTS "discovery_job_events";
DROP TABLE IF EXISTS "business_merge_records";
DROP TABLE IF EXISTS "discovery_candidates";
DROP TABLE IF EXISTS "discovery_jobs";
DROP TABLE IF EXISTS "discovery_coverages";
DROP TABLE IF EXISTS "discovery_source_configs";
DROP TABLE IF EXISTS "business_dedupe_keys";
DROP TABLE IF EXISTS "pincode_references";
DROP TYPE IF EXISTS "DedupeKeyType";
DROP TYPE IF EXISTS "DuplicateBand";
DROP TYPE IF EXISTS "DiscoveryCandidateStatus";
DROP TYPE IF EXISTS "DiscoveryErrorClass";
DROP TYPE IF EXISTS "DiscoveryJobTrigger";
DROP TYPE IF EXISTS "DiscoveryJobStatus";
DROP TYPE IF EXISTS "DiscoveryCoverageStatus";
DROP TYPE IF EXISTS "GeoResolutionQuality";
DROP TYPE IF EXISTS "PincodeAccuracy";
COMMIT;
