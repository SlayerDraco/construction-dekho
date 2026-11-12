-- Discovery engine (Phase 2). ADDITIVE: new tables and enums, plus ONE nullable column on houses (houses.pincode).
-- No existing column is altered, renamed or dropped. Generated from prisma/schema.prisma (Prisma naming conventions), then reviewed.
-- See docs/phase2/MIGRATION_PLAN.md.

CREATE TYPE "PincodeAccuracy" AS ENUM ('EXACT', 'APPROXIMATE');
CREATE TYPE "GeoResolutionQuality" AS ENUM ('EXACT', 'APPROXIMATE', 'ADMIN_AREA_ONLY', 'UNRESOLVED');
CREATE TYPE "DiscoveryCoverageStatus" AS ENUM ('PENDING', 'RUNNING', 'SUCCEEDED', 'FAILED', 'CANCELLED');
CREATE TYPE "DiscoveryJobStatus" AS ENUM ('QUEUED', 'RUNNING', 'PAUSED', 'SUCCEEDED', 'FAILED', 'DEAD', 'CANCELLED');
CREATE TYPE "DiscoveryJobTrigger" AS ENUM ('HOMEOWNER_PROJECT', 'HOMEOWNER_SEARCH', 'ADMIN', 'SCHEDULED_REFRESH');
CREATE TYPE "DiscoveryErrorClass" AS ENUM ('RETRYABLE', 'RATE_LIMITED', 'QUOTA_EXHAUSTED', 'PERMANENT', 'POLICY_BLOCKED');
CREATE TYPE "DiscoveryCandidateStatus" AS ENUM ('NEEDS_REVIEW', 'PUBLISHED', 'REJECTED', 'SUPPRESSED', 'LINKED');
CREATE TYPE "DuplicateBand" AS ENUM ('NONE', 'LOW', 'MEDIUM', 'HIGH');
CREATE TYPE "DedupeKeyType" AS ENUM ('PHONE', 'DOMAIN', 'NAME_PIN');

CREATE TABLE "pincode_references" (
    "pincode" TEXT NOT NULL,
    "locality" TEXT,
    "city" TEXT NOT NULL,
    "district" TEXT,
    "state" TEXT NOT NULL,
    "latitude" DOUBLE PRECISION,
    "longitude" DOUBLE PRECISION,
    "accuracy" "PincodeAccuracy",
    "source" TEXT NOT NULL,
    "isFixture" BOOLEAN NOT NULL DEFAULT false,
    "licenceNote" TEXT,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "pincode_references_pkey" PRIMARY KEY ("pincode")
);

CREATE TABLE "discovery_source_configs" (
    "dataSourceId" TEXT NOT NULL,
    "adapterKey" TEXT NOT NULL,
    "enabled" BOOLEAN NOT NULL DEFAULT false,
    "maxConcurrency" INTEGER NOT NULL DEFAULT 1,
    "requestsPerMinute" INTEGER NOT NULL DEFAULT 30,
    "dailyRequestQuota" INTEGER,
    "maxPagesPerJob" INTEGER NOT NULL DEFAULT 5,
    "pageSize" INTEGER NOT NULL DEFAULT 25,
    "refreshIntervalDays" INTEGER NOT NULL DEFAULT 30,
    "maxAttempts" INTEGER NOT NULL DEFAULT 4,
    "consecutiveFailures" INTEGER NOT NULL DEFAULT 0,
    "pausedUntil" TIMESTAMP(3),
    "pausedReason" TEXT,
    "updatedById" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "discovery_source_configs_pkey" PRIMARY KEY ("dataSourceId")
);

CREATE TABLE "discovery_coverages" (
    "id" TEXT NOT NULL,
    "geoKey" TEXT NOT NULL,
    "pincode" TEXT,
    "locality" TEXT,
    "city" TEXT,
    "district" TEXT,
    "state" TEXT,
    "latitude" DOUBLE PRECISION,
    "longitude" DOUBLE PRECISION,
    "resolutionQuality" "GeoResolutionQuality" NOT NULL,
    "radiusKm" DOUBLE PRECISION NOT NULL,
    "categoryId" TEXT NOT NULL,
    "dataSourceId" TEXT NOT NULL,
    "status" "DiscoveryCoverageStatus" NOT NULL DEFAULT 'PENDING',
    "lastAttemptAt" TIMESTAMP(3),
    "lastSuccessAt" TIMESTAMP(3),
    "nextRefreshAt" TIMESTAMP(3),
    "resultsTruncated" BOOLEAN NOT NULL DEFAULT false,
    "candidateCount" INTEGER NOT NULL DEFAULT 0,
    "acceptedCount" INTEGER NOT NULL DEFAULT 0,
    "rejectedCount" INTEGER NOT NULL DEFAULT 0,
    "reviewCount" INTEGER NOT NULL DEFAULT 0,
    "duplicateCount" INTEGER NOT NULL DEFAULT 0,
    "errorCode" TEXT,
    "errorMessage" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "discovery_coverages_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "discovery_jobs" (
    "id" TEXT NOT NULL,
    "coverageId" TEXT NOT NULL,
    "dataSourceId" TEXT NOT NULL,
    "categoryId" TEXT NOT NULL,
    "idempotencyKey" TEXT NOT NULL,
    "status" "DiscoveryJobStatus" NOT NULL DEFAULT 'QUEUED',
    "trigger" "DiscoveryJobTrigger" NOT NULL,
    "priority" INTEGER NOT NULL DEFAULT 0,
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "maxAttempts" INTEGER NOT NULL DEFAULT 4,
    "runAfter" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "lockedBy" TEXT,
    "lockedAt" TIMESTAMP(3),
    "lockExpiresAt" TIMESTAMP(3),
    "cursor" JSONB,
    "pagesDone" INTEGER NOT NULL DEFAULT 0,
    "recordsSeen" INTEGER NOT NULL DEFAULT 0,
    "params" JSONB NOT NULL,
    "houseId" TEXT,
    "requestedById" TEXT,
    "errorClass" "DiscoveryErrorClass",
    "lastError" TEXT,
    "startedAt" TIMESTAMP(3),
    "finishedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "discovery_jobs_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "discovery_job_events" (
    "id" TEXT NOT NULL,
    "jobId" TEXT NOT NULL,
    "level" TEXT NOT NULL,
    "event" TEXT NOT NULL,
    "message" TEXT,
    "data" JSONB,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "discovery_job_events_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "discovery_request_logs" (
    "id" TEXT NOT NULL,
    "jobId" TEXT,
    "dataSourceId" TEXT NOT NULL,
    "requestedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "durationMs" INTEGER,
    "ok" BOOLEAN NOT NULL,
    "httpStatus" INTEGER,
    "resultCount" INTEGER NOT NULL DEFAULT 0,
    "fieldMask" TEXT,
    "costPaise" INTEGER,
    "quotaRemaining" INTEGER,
    "errorClass" "DiscoveryErrorClass",
    "errorMessage" TEXT,
    CONSTRAINT "discovery_request_logs_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "discovery_candidates" (
    "id" TEXT NOT NULL,
    "dataSourceId" TEXT NOT NULL,
    "coverageId" TEXT,
    "jobId" TEXT,
    "externalId" TEXT NOT NULL,
    "status" "DiscoveryCandidateStatus" NOT NULL DEFAULT 'NEEDS_REVIEW',
    "name" TEXT,
    "normalizedName" TEXT,
    "description" TEXT,
    "phone" TEXT,
    "phoneNormalized" TEXT,
    "website" TEXT,
    "websiteDomain" TEXT,
    "addressLine1" TEXT,
    "locality" TEXT,
    "city" TEXT,
    "district" TEXT,
    "state" TEXT,
    "pincode" TEXT,
    "latitude" DOUBLE PRECISION,
    "longitude" DOUBLE PRECISION,
    "distanceKm" DOUBLE PRECISION,
    "sourceCategories" TEXT[],
    "categoryIds" TEXT[],
    "sourceData" JSONB,
    "qualityScore" DOUBLE PRECISION,
    "qualityBreakdown" JSONB,
    "decisionCodes" TEXT[],
    "decisionReason" TEXT,
    "decidedBy" TEXT,
    "decidedAt" TIMESTAMP(3),
    "duplicateBand" "DuplicateBand" NOT NULL DEFAULT 'NONE',
    "duplicateScore" DOUBLE PRECISION,
    "duplicateBusinessId" TEXT,
    "duplicateEvidence" JSONB,
    "publishedBusinessId" TEXT,
    "isFixture" BOOLEAN NOT NULL DEFAULT false,
    "fieldEdits" JSONB,
    "fetchedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "lastSeenAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "retainUntil" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "discovery_candidates_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "business_dedupe_keys" (
    "id" TEXT NOT NULL,
    "businessId" TEXT NOT NULL,
    "keyType" "DedupeKeyType" NOT NULL,
    "keyValue" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "business_dedupe_keys_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "business_merge_records" (
    "id" TEXT NOT NULL,
    "survivorBusinessId" TEXT NOT NULL,
    "candidateId" TEXT,
    "mergedById" TEXT,
    "reason" TEXT,
    "fieldsApplied" JSONB,
    "candidateSnapshot" JSONB,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "business_merge_records_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "pincode_references_state_city_idx" ON "pincode_references"("state", "city");
CREATE UNIQUE INDEX "discovery_coverages_geo_cat_src_key" ON "discovery_coverages"("geoKey", "radiusKm", "categoryId", "dataSourceId");
CREATE INDEX "discovery_coverages_categoryId_dataSourceId_status_idx" ON "discovery_coverages"("categoryId", "dataSourceId", "status");
CREATE INDEX "discovery_coverages_latitude_longitude_idx" ON "discovery_coverages"("latitude", "longitude");
CREATE INDEX "discovery_coverages_state_city_idx" ON "discovery_coverages"("state", "city");
CREATE UNIQUE INDEX "discovery_jobs_idempotencyKey_key" ON "discovery_jobs"("idempotencyKey");
CREATE INDEX "discovery_jobs_queue_idx" ON "discovery_jobs"("status", "runAfter", "priority");
CREATE INDEX "discovery_jobs_dataSourceId_status_idx" ON "discovery_jobs"("dataSourceId", "status");
CREATE INDEX "discovery_jobs_coverageId_idx" ON "discovery_jobs"("coverageId");
CREATE INDEX "discovery_jobs_houseId_idx" ON "discovery_jobs"("houseId");
CREATE INDEX "discovery_job_events_jobId_createdAt_idx" ON "discovery_job_events"("jobId", "createdAt");
CREATE INDEX "discovery_request_logs_dataSourceId_requestedAt_idx" ON "discovery_request_logs"("dataSourceId", "requestedAt");
CREATE INDEX "discovery_request_logs_jobId_idx" ON "discovery_request_logs"("jobId");
CREATE UNIQUE INDEX "discovery_candidates_dataSourceId_externalId_key" ON "discovery_candidates"("dataSourceId", "externalId");
CREATE INDEX "discovery_candidates_status_createdAt_idx" ON "discovery_candidates"("status", "createdAt");
CREATE INDEX "discovery_candidates_coverageId_idx" ON "discovery_candidates"("coverageId");
CREATE INDEX "discovery_candidates_phoneNormalized_idx" ON "discovery_candidates"("phoneNormalized");
CREATE INDEX "discovery_candidates_websiteDomain_idx" ON "discovery_candidates"("websiteDomain");
CREATE INDEX "discovery_candidates_normalizedName_pincode_idx" ON "discovery_candidates"("normalizedName", "pincode");
CREATE INDEX "discovery_candidates_duplicateBand_idx" ON "discovery_candidates"("duplicateBand");
CREATE INDEX "discovery_candidates_publishedBusinessId_idx" ON "discovery_candidates"("publishedBusinessId");
CREATE UNIQUE INDEX "business_dedupe_keys_biz_type_val_key" ON "business_dedupe_keys"("businessId", "keyType", "keyValue");
CREATE INDEX "business_dedupe_keys_keyType_keyValue_idx" ON "business_dedupe_keys"("keyType", "keyValue");
CREATE INDEX "business_merge_records_survivorBusinessId_idx" ON "business_merge_records"("survivorBusinessId");
CREATE INDEX "business_merge_records_candidateId_idx" ON "business_merge_records"("candidateId");

ALTER TABLE "discovery_source_configs" ADD CONSTRAINT "discovery_source_configs_dataSourceId_fkey" FOREIGN KEY ("dataSourceId") REFERENCES "business_data_sources"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "discovery_coverages" ADD CONSTRAINT "discovery_coverages_categoryId_fkey" FOREIGN KEY ("categoryId") REFERENCES "business_categories"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "discovery_coverages" ADD CONSTRAINT "discovery_coverages_dataSourceId_fkey" FOREIGN KEY ("dataSourceId") REFERENCES "business_data_sources"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "discovery_jobs" ADD CONSTRAINT "discovery_jobs_coverageId_fkey" FOREIGN KEY ("coverageId") REFERENCES "discovery_coverages"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "discovery_jobs" ADD CONSTRAINT "discovery_jobs_dataSourceId_fkey" FOREIGN KEY ("dataSourceId") REFERENCES "business_data_sources"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "discovery_jobs" ADD CONSTRAINT "discovery_jobs_categoryId_fkey" FOREIGN KEY ("categoryId") REFERENCES "business_categories"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "discovery_job_events" ADD CONSTRAINT "discovery_job_events_jobId_fkey" FOREIGN KEY ("jobId") REFERENCES "discovery_jobs"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "discovery_request_logs" ADD CONSTRAINT "discovery_request_logs_jobId_fkey" FOREIGN KEY ("jobId") REFERENCES "discovery_jobs"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "discovery_request_logs" ADD CONSTRAINT "discovery_request_logs_dataSourceId_fkey" FOREIGN KEY ("dataSourceId") REFERENCES "business_data_sources"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "discovery_candidates" ADD CONSTRAINT "discovery_candidates_dataSourceId_fkey" FOREIGN KEY ("dataSourceId") REFERENCES "business_data_sources"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "discovery_candidates" ADD CONSTRAINT "discovery_candidates_coverageId_fkey" FOREIGN KEY ("coverageId") REFERENCES "discovery_coverages"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "discovery_candidates" ADD CONSTRAINT "discovery_candidates_jobId_fkey" FOREIGN KEY ("jobId") REFERENCES "discovery_jobs"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "discovery_candidates" ADD CONSTRAINT "discovery_candidates_duplicateBusinessId_fkey" FOREIGN KEY ("duplicateBusinessId") REFERENCES "business_listings"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "discovery_candidates" ADD CONSTRAINT "discovery_candidates_publishedBusinessId_fkey" FOREIGN KEY ("publishedBusinessId") REFERENCES "business_listings"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "business_dedupe_keys" ADD CONSTRAINT "business_dedupe_keys_businessId_fkey" FOREIGN KEY ("businessId") REFERENCES "business_listings"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "business_merge_records" ADD CONSTRAINT "business_merge_records_survivorBusinessId_fkey" FOREIGN KEY ("survivorBusinessId") REFERENCES "business_listings"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "business_merge_records" ADD CONSTRAINT "business_merge_records_candidateId_fkey" FOREIGN KEY ("candidateId") REFERENCES "discovery_candidates"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- The only change to an existing table: nullable, so every existing row stays valid.
ALTER TABLE "houses" ADD COLUMN "pincode" TEXT;
CREATE INDEX "houses_pincode_idx" ON "houses"("pincode");

-- Database-level guards (Prisma cannot express CHECK constraints). Also applied idempotently by `npm run db:seed-discovery`.
ALTER TABLE "houses" ADD CONSTRAINT "houses_pincode_format_chk" CHECK ("pincode" IS NULL OR "pincode" ~ '^[1-9][0-9]{5}$');
ALTER TABLE "pincode_references" ADD CONSTRAINT "pincode_references_pin_format_chk" CHECK ("pincode" ~ '^[1-9][0-9]{5}$');
ALTER TABLE "pincode_references" ADD CONSTRAINT "pincode_references_coords_chk" CHECK (("latitude" IS NULL) = ("longitude" IS NULL) AND ("latitude" IS NULL) = ("accuracy" IS NULL) AND ("latitude" IS NULL OR ("latitude" BETWEEN -90 AND 90 AND "longitude" BETWEEN -180 AND 180)));
ALTER TABLE "discovery_source_configs" ADD CONSTRAINT "discovery_source_configs_limits_chk" CHECK ("maxConcurrency" BETWEEN 1 AND 20 AND "requestsPerMinute" >= 1 AND "maxPagesPerJob" >= 1 AND "pageSize" BETWEEN 1 AND 100 AND "refreshIntervalDays" >= 1 AND "maxAttempts" BETWEEN 1 AND 10 AND ("dailyRequestQuota" IS NULL OR "dailyRequestQuota" >= 0));
ALTER TABLE "discovery_coverages" ADD CONSTRAINT "discovery_coverages_radius_chk" CHECK ("radiusKm" > 0 AND "radiusKm" <= 500);
ALTER TABLE "discovery_coverages" ADD CONSTRAINT "discovery_coverages_counts_chk" CHECK ("candidateCount" >= 0 AND "acceptedCount" >= 0 AND "rejectedCount" >= 0 AND "reviewCount" >= 0 AND "duplicateCount" >= 0);
ALTER TABLE "discovery_coverages" ADD CONSTRAINT "discovery_coverages_coords_chk" CHECK (("latitude" IS NULL) = ("longitude" IS NULL));
ALTER TABLE "discovery_jobs" ADD CONSTRAINT "discovery_jobs_attempts_chk" CHECK ("attempts" >= 0 AND "maxAttempts" >= 1);
ALTER TABLE "discovery_jobs" ADD CONSTRAINT "discovery_jobs_running_lock_chk" CHECK ("status" <> 'RUNNING' OR "lockedBy" IS NOT NULL);
ALTER TABLE "discovery_candidates" ADD CONSTRAINT "discovery_candidates_quality_chk" CHECK ("qualityScore" IS NULL OR "qualityScore" BETWEEN 0 AND 100);
ALTER TABLE "discovery_candidates" ADD CONSTRAINT "discovery_candidates_published_chk" CHECK ("publishedBusinessId" IS NULL OR "status" IN ('PUBLISHED','LINKED'));
ALTER TABLE "discovery_candidates" ADD CONSTRAINT "discovery_candidates_coords_chk" CHECK (("latitude" IS NULL) = ("longitude" IS NULL));
ALTER TABLE "discovery_request_logs" ADD CONSTRAINT "discovery_request_logs_cost_chk" CHECK ("costPaise" IS NULL OR "costPaise" >= 0);
