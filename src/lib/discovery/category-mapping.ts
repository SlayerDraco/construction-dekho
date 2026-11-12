import type { SqlExecutor } from '../directory/sql-executor'

export async function mapSourceCategories(exec: SqlExecutor, mappingSourceKey: string, codes: string[]): Promise<{ categoryIds: string[]; unmappedCodes: string[] }> {
  if (!codes.length) return { categoryIds: [], unmappedCodes: [] }
  const rows = await exec.all<{ externalCode: string; categoryId: string }>(
    `SELECT m."externalCode", m."categoryId" FROM "business_category_external_mappings" m
     JOIN "business_categories" c ON c."id" = m."categoryId" AND c."isActive"
     WHERE m."sourceKey" = $1 AND m."externalCode" = ANY($2::text[])`, [mappingSourceKey, codes])
  const mapped = new Set(rows.map((r) => r.externalCode))
  return { categoryIds: Array.from(new Set(rows.map((r) => r.categoryId))), unmappedCodes: codes.filter((c) => !mapped.has(c)) }
}

export interface SearchCategory { id: string; slug: string; name: string; discoveryTerms: string[]; externalCodes: string[] }

export async function loadSearchCategory(exec: SqlExecutor, categoryId: string, mappingSourceKey: string): Promise<SearchCategory | null> {
  const rows = await exec.all<{ id: string; slug: string; name: string; discoveryTerms: string[] }>(
    `SELECT "id","slug","name","discoveryTerms" FROM "business_categories" WHERE "id" = $1`, [categoryId])
  if (!rows[0]) return null
  const codes = await exec.all<{ externalCode: string }>(
    `SELECT "externalCode" FROM "business_category_external_mappings" WHERE "categoryId" = $1 AND "sourceKey" = $2 ORDER BY "externalCode"`, [categoryId, mappingSourceKey])
  return { ...rows[0], externalCodes: codes.map((c) => c.externalCode) }
}
