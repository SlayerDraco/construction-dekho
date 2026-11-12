import type { SqlExecutor } from '../directory/sql-executor'

const ts = (d: Date) => d.toISOString()

/**
 * Enforces source retention limits (business_data_sources.maxRetentionDays -> retainUntil).
 * - raw payloads past their limit are deleted,
 * - candidates that never became listings have their content scrubbed,
 * - source records are marked STALE.
 * Published listing fields copied from a source carry the same retainUntil in business_field_provenance; the admin overview
 * reports how many have expired so they can be refreshed or removed. Sources with no stated limit are never purged here.
 */
export async function purgeExpiredSourceData(exec: SqlExecutor, now: Date): Promise<{ candidatePayloads: number; candidatesScrubbed: number; sourceRecords: number }> {
  return exec.transaction(async (tx) => {
    const candidatePayloads = await tx.run(`UPDATE "discovery_candidates" SET "sourceData" = NULL WHERE "retainUntil" < $1::timestamp AND "sourceData" IS NOT NULL`, [ts(now)])
    const candidatesScrubbed = await tx.run(
      `UPDATE "discovery_candidates" SET "name" = NULL, "normalizedName" = NULL, "description" = NULL, "phone" = NULL, "phoneNormalized" = NULL, "website" = NULL, "websiteDomain" = NULL,
         "addressLine1" = NULL, "locality" = NULL, "city" = NULL, "district" = NULL, "state" = NULL, "pincode" = NULL, "latitude" = NULL, "longitude" = NULL, "sourceData" = NULL,
         "decisionCodes" = array_append("decisionCodes", 'RETENTION_EXPIRED'), "updatedAt" = $1::timestamp
       WHERE "retainUntil" < $1::timestamp AND "status" IN ('NEEDS_REVIEW','REJECTED','SUPPRESSED') AND "name" IS NOT NULL`, [ts(now)])
    const sourceRecords = await tx.run(`UPDATE "business_source_records" SET "rawPayload" = NULL, "status" = 'STALE', "updatedAt" = $1::timestamp WHERE "retainUntil" < $1::timestamp AND ("rawPayload" IS NOT NULL OR "status" = 'ACTIVE')`, [ts(now)])
    return { candidatePayloads, candidatesScrubbed, sourceRecords }
  })
}
