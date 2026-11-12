import type { PGlite } from '@electric-sql/pglite'
import { Prisma } from '@prisma/client'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { applyDirectoryConstraints } from '../../src/lib/directory/constraints'
import { DISCOVERY_CONSTRAINTS } from '../../src/lib/discovery/constraints'
import { insertUser, legacyDb, MIGRATION_SQL } from '../directory/helpers'
import { migratedP2Db, P2_DDL_ONLY, P2_ROLLBACK_SQL, P2_SQL, pgliteExecutor } from './helpers'
import { readFileSync } from 'node:fs'
import path from 'node:path'

const P2_TABLES = ['pincode_references', 'discovery_source_configs', 'discovery_coverages', 'discovery_jobs', 'discovery_job_events', 'discovery_request_logs', 'discovery_candidates', 'business_dedupe_keys', 'business_merge_records']

async function shape(db: PGlite, tables?: string[]) {
  const list = tables ?? (await db.query<{ tablename: string }>(`SELECT tablename FROM pg_tables WHERE schemaname = 'public' ORDER BY 1`)).rows.map((r) => r.tablename).filter((t) => !P2_TABLES.includes(t) && t !== 'houses')
  const cols = await db.query(`SELECT table_name, column_name, data_type, is_nullable, column_default FROM information_schema.columns WHERE table_name = ANY($1) ORDER BY table_name, ordinal_position`, [list])
  const cons = await db.query(`SELECT conrelid::regclass::text AS tbl, conname, pg_get_constraintdef(oid) AS def FROM pg_constraint WHERE conrelid::regclass::text = ANY($1) ORDER BY 1, 2`, [list])
  const idx = await db.query(`SELECT tablename, indexname, indexdef FROM pg_indexes WHERE tablename = ANY($1) ORDER BY 1, 2`, [list])
  return JSON.stringify([cols.rows, cons.rows, idx.rows])
}

async function phase1Db() { const db = await legacyDb(); await db.exec(MIGRATION_SQL); return db }

describe('Phase 2 migration is additive', () => {
  it('leaves every pre-existing table unchanged, except one new nullable column on houses', async () => {
    const before = await phase1Db()
    const after = await migratedP2Db()
    expect(await shape(after)).toBe(await shape(before))   // all Phase 1 + legacy tables other than houses

    const cols = async (db: PGlite) => (await db.query<{ column_name: string; is_nullable: string; data_type: string }>(`SELECT column_name, is_nullable, data_type FROM information_schema.columns WHERE table_name = 'houses' ORDER BY ordinal_position`)).rows
    const b = await cols(before), a = await cols(after)
    expect(a.filter((c) => !b.some((x) => x.column_name === c.column_name))).toEqual([{ column_name: 'pincode', is_nullable: 'YES', data_type: 'text' }])
    expect(b.every((c) => a.some((x) => x.column_name === c.column_name && x.data_type === c.data_type && x.is_nullable === c.is_nullable))).toBe(true)
    await before.close(); await after.close()
  })

  it('preserves existing rows (houses get a NULL pin)', async () => {
    const db = await phase1Db()
    await insertUser(db, 'u1', 'a@example.com')
    await db.query(`INSERT INTO house_types (id, name) VALUES ('ht','HT')`)
    await db.query(`INSERT INTO houses (id, "ownerId", "projectName", city, state, "houseTypeId", "updatedAt") VALUES ('h1','u1','P','Ludhiana','Punjab','ht', now())`)
    await db.exec(P2_SQL)
    const r = await db.query<{ id: string; pincode: string | null; city: string }>(`SELECT id, pincode, city FROM houses`)
    expect(r.rows).toEqual([{ id: 'h1', pincode: null, city: 'Ludhiana' }])
    await db.close()
  })

  it('contains no destructive statements and touches only houses among existing tables', () => {
    const sql = P2_SQL.split('\n').filter((l) => !l.trim().startsWith('--')).join('\n')
    for (const bad of [/\bDROP\b/i, /\bTRUNCATE\b/i, /\bDELETE\s+FROM\b/i, /\bRENAME\b/i, /(^|;)\s*UPDATE\s+"/im]) expect(sql).not.toMatch(bad)
    for (const m of sql.matchAll(/ALTER TABLE "([^"]+)"/g)) {
      const t = m[1]
      expect(P2_TABLES.includes(t) || t === 'houses', `${t}`).toBe(true)
    }
    for (const m of sql.matchAll(/ALTER TABLE "houses" ([A-Z ]+)/g)) expect(m[1].trim()).toMatch(/^ADD (COLUMN|CONSTRAINT)/)
  })
})

describe('Phase 2 migration matches prisma/schema.prisma', () => {
  const dm = Prisma.dmmf.datamodel
  const models = dm.models.filter((m) => /^(Pincode|Discovery|BusinessDedupeKey|BusinessMergeRecord)/.test(m.name))
  const enums = dm.enums.filter((e) => ['PincodeAccuracy', 'GeoResolutionQuality', 'DiscoveryCoverageStatus', 'DiscoveryJobStatus', 'DiscoveryJobTrigger', 'DiscoveryErrorClass', 'DiscoveryCandidateStatus', 'DuplicateBand', 'DedupeKeyType'].includes(e.name))
  const schemaText = readFileSync(path.resolve(__dirname, '../../prisma/schema.prisma'), 'utf8')
  const typeMap: Record<string, string> = { String: 'text', Int: 'integer', Float: 'double precision', Boolean: 'boolean', DateTime: 'timestamp without time zone', Json: 'jsonb' }
  let db: PGlite
  beforeAll(async () => { db = await migratedP2Db() })
  afterAll(async () => { await db.close() })

  it('covers all 9 models and 9 enums', () => { expect(models.map((m) => m.dbName).sort()).toEqual([...P2_TABLES].sort()); expect(enums).toHaveLength(9) })

  it('has every column with the right type and nullability, and no extras', async () => {
    for (const m of [...models, dm.models.find((x) => x.name === 'House')!]) {
      const { rows } = await db.query<{ column_name: string; data_type: string; udt_name: string; is_nullable: string }>(`SELECT column_name, data_type, udt_name, is_nullable FROM information_schema.columns WHERE table_name = $1`, [m.dbName])
      const byName = new Map(rows.map((r) => [r.column_name, r]))
      const fields = m.fields.filter((f) => f.kind !== 'object')
      for (const f of fields) {
        const col = byName.get(f.dbName ?? f.name)
        expect(col, `${m.dbName}.${f.name}`).toBeTruthy()
        if (f.kind === 'enum') expect(col!.udt_name, `${m.dbName}.${f.name}`).toBe(f.type)
        else if (f.isList) expect(col!.data_type).toBe('ARRAY')
        else expect(col!.data_type, `${m.dbName}.${f.name}`).toBe(typeMap[f.type])
        expect(col!.is_nullable === 'NO', `${m.dbName}.${f.name} required`).toBe(f.isRequired && !f.isList)
      }
      expect(rows.length, `${m.dbName} column count`).toBe(fields.length)
    }
  })

  it('has every enum with exactly the Prisma values', async () => {
    for (const e of enums) {
      const { rows } = await db.query<{ enumlabel: string }>(`SELECT e.enumlabel FROM pg_enum e JOIN pg_type t ON t.oid = e.enumtypid WHERE t.typname = $1 ORDER BY e.enumsortorder`, [e.name])
      expect(rows.map((r) => r.enumlabel), e.name).toEqual(e.values.map((v) => v.name))
    }
  })

  it('has every index and unique constraint Prisma expects, with its exact name', async () => {
    const have = new Set((await db.query<{ indexname: string }>(`SELECT indexname FROM pg_indexes WHERE schemaname = 'public'`)).rows.map((r) => r.indexname))
    for (const m of [...models, dm.models.find((x) => x.name === 'House')!]) {
      const block = schemaText.split(new RegExp(`^model ${m.name} \\{`, 'm'))[1].split(/^\}/m)[0]
      const expected: string[] = [`${m.dbName}_pkey`]
      for (const f of m.fields.filter((f) => f.isUnique && !f.isId)) expected.push(`${m.dbName}_${f.name}_key`)
      for (const mm of block.matchAll(/@@unique\(\[([^\]]+)\](?:,\s*map:\s*"([^"]+)")?\)/g)) expected.push(mm[2] ?? `${m.dbName}_${mm[1].split(',').map((x) => x.trim()).join('_')}_key`)
      for (const mm of block.matchAll(/@@index\(\[([^\]]+)\](?:,\s*map:\s*"([^"]+)")?\)/g)) expected.push(mm[2] ?? `${m.dbName}_${mm[1].split(',').map((x) => x.trim()).join('_')}_idx`)
      for (const name of expected) expect(have.has(name), name).toBe(true)
    }
  })

  it('has every foreign key with the declared delete behaviour', async () => {
    const have = new Map((await db.query<{ constraint_name: string; delete_rule: string }>(`SELECT constraint_name, delete_rule FROM information_schema.referential_constraints`)).rows.map((r) => [r.constraint_name, r.delete_rule]))
    const rule: Record<string, string> = { Cascade: 'CASCADE', SetNull: 'SET NULL', Restrict: 'RESTRICT' }
    let n = 0
    for (const m of models) for (const f of m.fields.filter((f) => f.kind === 'object' && f.relationFromFields?.length)) {
      const name = `${m.dbName}_${f.relationFromFields!.join('_')}_fkey`
      expect(have.get(name), name).toBe(rule[f.relationOnDelete ?? ''] ?? (f.isRequired ? 'RESTRICT' : 'SET NULL')); n++
    }
    expect(n).toBe(17)
  })

  it('keeps every identifier within 63 characters', () => {
    for (const id of P2_SQL.match(/"[A-Za-z0-9_]+"/g) ?? []) expect(id.length - 2, id).toBeLessThanOrEqual(63)
  })
})

describe('Phase 2 database constraints', () => {
  let db: PGlite
  beforeAll(async () => {
    db = await migratedP2Db()
    await insertUser(db, 'u1', 'a@example.com')
    await db.query(`INSERT INTO business_data_sources (id, key, name, kind, "permittedFields", "updatedAt") VALUES ('ds','k','K','FIXTURE','{}', now())`)
    await db.query(`INSERT INTO business_categories (id, slug, name, synonyms, "discoveryTerms", "updatedAt") VALUES ('c','c','C','{}','{}', now())`)
    await db.query(`INSERT INTO discovery_coverages (id, "geoKey", "resolutionQuality", "radiusKm", "categoryId", "dataSourceId", "updatedAt") VALUES ('cv','pin:1','EXACT',50,'c','ds', now())`)
  })
  afterAll(async () => { await db.close() })
  const bad = (sql: string, p: unknown[] = []) => expect(db.query(sql, p)).rejects.toThrow()

  it('validates PIN format on houses and PIN references', async () => {
    await db.query(`INSERT INTO house_types (id, name) VALUES ('ht','HT')`)
    const house = (pin: string | null) => db.query(`INSERT INTO houses (id, "ownerId", "projectName", city, state, "houseTypeId", pincode, "updatedAt") VALUES (gen_random_uuid()::text,'u1','P','c','s','ht',$1, now())`, [pin])
    await house(null); await house('141001')
    for (const p of ['014001', '1410', 'abcdef', '1410011']) await expect(house(p), p).rejects.toThrow()
    await bad(`INSERT INTO pincode_references (pincode, city, state, source, "updatedAt") VALUES ('12','c','s','x', now())`)
  })

  it('keeps PIN reference coordinates and accuracy consistent (never half-set)', async () => {
    const ins = (cols: string, vals: string) => `INSERT INTO pincode_references (pincode, city, state, source, ${cols}, "updatedAt") VALUES ('${Math.floor(100000 + Math.random() * 800000)}','c','s','x', ${vals}, now())`
    await bad(ins('latitude', '30'))
    await bad(ins('latitude, longitude', '30, 75'))             // coords without accuracy
    await bad(ins('accuracy', `'EXACT'`))                        // accuracy without coords
    await bad(ins('latitude, longitude, accuracy', `91, 75, 'EXACT'`))
    await db.query(ins('latitude, longitude, accuracy', `30.9, 75.8, 'APPROXIMATE'`))
    await db.query(ins('latitude', 'NULL').replace('latitude', 'locality'))
  })

  it('bounds source configuration and coverage', async () => {
    const cfg = (set: string) => `INSERT INTO discovery_source_configs ("dataSourceId","adapterKey",${set.split('=')[0]},"updatedAt") VALUES ('ds','a',${set.split('=')[1]}, now())`
    await bad(cfg('"maxConcurrency"=0')); await bad(cfg('"maxConcurrency"=99')); await bad(cfg('"requestsPerMinute"=0')); await bad(cfg('"pageSize"=500')); await bad(cfg('"maxAttempts"=0'))
    await bad(`INSERT INTO discovery_coverages (id, "geoKey", "resolutionQuality", "radiusKm", "categoryId", "dataSourceId", "updatedAt") VALUES ('x','k','EXACT',0,'c','ds', now())`)
    await bad(`INSERT INTO discovery_coverages (id, "geoKey", "resolutionQuality", "radiusKm", "categoryId", "dataSourceId", "updatedAt") VALUES ('x','k2','EXACT',501,'c','ds', now())`)
    await bad(`UPDATE discovery_coverages SET "candidateCount" = -1 WHERE id = 'cv'`)
    await bad(`UPDATE discovery_coverages SET latitude = 30 WHERE id = 'cv'`)
  })

  it('requires a RUNNING job to have an owner, and bounds attempts', async () => {
    const job = (extra: string, vals: string) => `INSERT INTO discovery_jobs (id,"coverageId","dataSourceId","categoryId","idempotencyKey","trigger",params, ${extra},"updatedAt") VALUES (gen_random_uuid()::text,'cv','ds','c',gen_random_uuid()::text,'ADMIN','{}', ${vals}, now())`
    await bad(job('status', `'RUNNING'`))
    await db.query(job('status, "lockedBy"', `'RUNNING','w1'`))
    await bad(job('attempts', '-1'))
    await bad(job('"maxAttempts"', '0'))
  })

  it('keeps candidate scores and publication links coherent', async () => {
    const cand = (set: string, vals: string) => `INSERT INTO discovery_candidates (id,"dataSourceId","externalId", ${set},"updatedAt") VALUES (gen_random_uuid()::text,'ds',gen_random_uuid()::text, ${vals}, now())`
    await bad(cand('"qualityScore"', '101')); await bad(cand('"qualityScore"', '-1'))
    await bad(cand('latitude', '30'))
    await db.query(`INSERT INTO business_listings (id, slug, name, "updatedAt") VALUES ('b','b','B', now())`)
    await bad(cand('"publishedBusinessId", status', `'b','NEEDS_REVIEW'`))        // a business link requires PUBLISHED or LINKED
    await bad(cand('"publishedBusinessId", status', `'b','REJECTED'`))
    await db.query(cand('"publishedBusinessId", status', `'b','PUBLISHED'`))
    await db.query(cand('"publishedBusinessId", status', `'b','LINKED'`))
  })

  it('never stores a negative cost, and keeps unknown cost as NULL (not zero)', async () => {
    await bad(`INSERT INTO discovery_request_logs (id,"dataSourceId",ok,"costPaise") VALUES (gen_random_uuid()::text,'ds',true,-1)`)
    await db.query(`INSERT INTO discovery_request_logs (id,"dataSourceId",ok) VALUES ('rl','ds',true)`)
    expect((await db.query(`SELECT "costPaise" FROM discovery_request_logs WHERE id = 'rl'`)).rows[0]).toEqual({ costPaise: null })
  })

  it('keeps one coverage per (location, category, source, radius) and one dedupe key per business/type/value', async () => {
    await bad(`INSERT INTO discovery_coverages (id, "geoKey", "resolutionQuality", "radiusKm", "categoryId", "dataSourceId", "updatedAt") VALUES ('dup','pin:1','EXACT',50,'c','ds', now())`)
    await db.query(`INSERT INTO business_dedupe_keys (id,"businessId","keyType","keyValue") VALUES ('k1','b','PHONE','9')`)
    await bad(`INSERT INTO business_dedupe_keys (id,"businessId","keyType","keyValue") VALUES ('k2','b','PHONE','9')`)
  })

  it('applyDirectoryConstraints brings a DDL-only (db push style) database to the same guards, idempotently', async () => {
    const names = async (d: PGlite) => (await d.query<{ conname: string }>(`SELECT conname FROM pg_constraint WHERE conname LIKE '%\\_chk' ESCAPE '\\' ORDER BY 1`)).rows.map((r) => r.conname)
    const pushed = await legacyDb(); await pushed.exec(MIGRATION_SQL); await pushed.exec(P2_DDL_ONLY)
    const exec = pgliteExecutor(pushed)
    const first = await applyDirectoryConstraints(exec, DISCOVERY_CONSTRAINTS)
    expect(first.sort()).toEqual(DISCOVERY_CONSTRAINTS.map((c) => c.name).sort())
    expect(await applyDirectoryConstraints(exec, DISCOVERY_CONSTRAINTS)).toEqual([])
    const full = (await names(db)).filter((n) => DISCOVERY_CONSTRAINTS.some((c) => c.name === n))
    expect((await names(pushed)).filter((n) => DISCOVERY_CONSTRAINTS.some((c) => c.name === n))).toEqual(full)
    await pushed.close()
  })
})

describe('Phase 2 rollback', () => {
  it('removes every Phase 2 object including houses.pincode, leaves Phase 1 and legacy data intact, and re-applies cleanly', async () => {
    const db = await phase1Db()
    await insertUser(db, 'u1', 'a@example.com')
    await db.query(`INSERT INTO house_types (id, name) VALUES ('ht','HT')`)
    await db.query(`INSERT INTO houses (id, "ownerId", "projectName", city, state, "houseTypeId", "updatedAt") VALUES ('h1','u1','P','L','S','ht', now())`)
    await db.query(`INSERT INTO business_listings (id, slug, name, "updatedAt") VALUES ('b1','b1','Keep', now())`)
    const before = await shape(db)
    const housesBefore = JSON.stringify((await db.query(`SELECT column_name FROM information_schema.columns WHERE table_name = 'houses' ORDER BY ordinal_position`)).rows)

    await db.exec(P2_SQL)
    await db.query(`UPDATE houses SET pincode = '141001'`)
    await db.exec(P2_ROLLBACK_SQL)

    const left = await db.query<{ n: number }>(`SELECT count(*)::int AS n FROM pg_tables WHERE tablename = ANY($1)`, [P2_TABLES])
    expect(left.rows[0].n).toBe(0)
    expect((await db.query<{ n: number }>(`SELECT count(*)::int AS n FROM pg_type WHERE typname IN ('PincodeAccuracy','GeoResolutionQuality','DiscoveryCoverageStatus','DiscoveryJobStatus','DiscoveryJobTrigger','DiscoveryErrorClass','DiscoveryCandidateStatus','DuplicateBand','DedupeKeyType')`)).rows[0].n).toBe(0)
    expect(JSON.stringify((await db.query(`SELECT column_name FROM information_schema.columns WHERE table_name = 'houses' ORDER BY ordinal_position`)).rows)).toBe(housesBefore)
    expect(await shape(db)).toBe(before)
    expect((await db.query(`SELECT id, city FROM houses`)).rows).toEqual([{ id: 'h1', city: 'L' }])
    expect((await db.query(`SELECT id FROM business_listings`)).rows).toEqual([{ id: 'b1' }])

    await db.exec(P2_SQL) // forward again
    expect((await db.query(`SELECT pincode FROM houses`)).rows).toEqual([{ pincode: null }])
    await db.close()
  })
})
