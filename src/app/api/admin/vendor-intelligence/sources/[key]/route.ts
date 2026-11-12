import { NextResponse } from 'next/server'
import { updateSourceConfig } from '@/lib/discovery/admin'
import { db, guardAdmin, isResponse, parseBody, safe } from '@/lib/discovery/http'
import { sourceConfigSchema } from '@/lib/discovery/schemas'

/** Enable/disable and tune limits for a source. Enabling does not bypass the policy gate: an unreviewed source still cannot run. */
export const PATCH = safe(async (req, { params }: { params: Promise<{ key: string }> }) => {
  const g = await guardAdmin('source-config', 30)
  if (isResponse(g)) return g
  return NextResponse.json(await updateSourceConfig(db(), (await params).key, await parseBody(sourceConfigSchema, req), g.userId, new Date()))
})
