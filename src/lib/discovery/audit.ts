import type { SqlExecutor } from '../directory/sql-executor'
import type { DiscoveryAuditAction } from './types'

/** Writes to the Phase 1 business_audit_logs table. `actorId` must be a real user id or null (system). */
export async function writeAudit(
  exec: SqlExecutor,
  e: { actorId: string | null; action: DiscoveryAuditAction; entityType: string; entityId?: string | null; businessId?: string | null; before?: unknown; after?: unknown; reason?: string | null }
): Promise<void> {
  await exec.run(
    `INSERT INTO "business_audit_logs" ("id","businessId","actorId","action","entityType","entityId","before","after","reason","createdAt")
     VALUES (gen_random_uuid()::text, $1, $2, $3, $4, $5, $6::jsonb, $7::jsonb, $8, (now() AT TIME ZONE 'UTC'))`,
    [e.businessId ?? null, e.actorId, e.action, e.entityType, e.entityId ?? null,
      e.before === undefined ? null : JSON.stringify(e.before), e.after === undefined ? null : JSON.stringify(e.after), e.reason ?? null]
  )
}
