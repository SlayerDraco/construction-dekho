import { NextResponse } from 'next/server'
import { addCategoryMapping } from '@/lib/discovery/admin'
import { db, getRegistry, guardAdmin, isResponse, parseBody, safe } from '@/lib/discovery/http'
import { mappingCreateSchema } from '@/lib/discovery/schemas'

export const POST = safe(async (req) => {
  const g = await guardAdmin('mapping-create', 60)
  if (isResponse(g)) return g
  return NextResponse.json(await addCategoryMapping(db(), getRegistry(), await parseBody(mappingCreateSchema, req), g.userId, new Date()), { status: 201 })
})
