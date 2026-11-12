/* eslint-disable @typescript-eslint/no-require-imports -- dev-only CommonJS script */
/**
 * Dev tool: emits DDL (Prisma naming conventions) for a set of models taken from Prisma's own generated datamodel.
 * Used to produce prisma/sql/*.sql and the legacy test fixture, so the SQL cannot drift from schema.prisma.
 * The output is reviewed and committed; the drift test (tests/**) guards the result.
 *
 *   node scripts/generate-sql.cjs p2        > prisma/sql/002_discovery_engine.sql (without checks)
 *   node scripts/generate-sql.cjs legacy    > tests/directory/fixtures/legacy-schema.sql
 */
const fs = require('fs')
const path = require('path')
const root = path.resolve(__dirname, '..')
const { Prisma } = require(path.join(root, 'node_modules/@prisma/client'))
const dm = Prisma.dmmf.datamodel
const schema = fs.readFileSync(path.join(root, 'prisma/schema.prisma'), 'utf8')
const MODE = process.argv[2] || 'p2'

const P2_MODEL = /^(Pincode|Discovery|BusinessDedupeKey|BusinessMergeRecord)/
const LEGACY = ['User', 'HouseType', 'House', 'HouseStage', 'Stage', 'ServiceCategory', 'ServiceProvider', 'ServiceProviderCategory', 'ServiceArea', 'ClaimRequest']
const P2_ENUMS = new Set(['PincodeAccuracy', 'GeoResolutionQuality', 'DiscoveryCoverageStatus', 'DiscoveryJobStatus', 'DiscoveryJobTrigger', 'DiscoveryErrorClass', 'DiscoveryCandidateStatus', 'DuplicateBand', 'DedupeKeyType'])
const LEGACY_ENUMS = new Set(['UserRole', 'ProjectStatus', 'HouseStageStatus'])

const models = dm.models.filter((m) => (MODE === 'p2' ? P2_MODEL.test(m.name) : LEGACY.includes(m.name)))
const enums = dm.enums.filter((e) => (MODE === 'p2' ? P2_ENUMS : LEGACY_ENUMS).has(e.name))
const q = (s) => `"${s}"`
const tmap = { String: 'TEXT', Int: 'INTEGER', Float: 'DOUBLE PRECISION', Boolean: 'BOOLEAN', DateTime: 'TIMESTAMP(3)', Json: 'JSONB' }
const block = (m) => schema.split(new RegExp('^model ' + m.name + ' \\{', 'm'))[1].split(/^\}/m)[0]
// Legacy fixture must represent the app BEFORE Phase 2, so the new column is excluded there.
const skipField = (m, f) => MODE === 'legacy' && m.name === 'House' && f.name === 'pincode'

let out = MODE === 'p2'
  ? `-- Discovery engine (Phase 2). ADDITIVE: new tables and enums, plus ONE nullable column on houses (houses.pincode).\n-- No existing column is altered, renamed or dropped. Generated from prisma/schema.prisma (Prisma naming conventions), then reviewed.\n-- See docs/phase2/MIGRATION_PLAN.md.\n\n`
  : `-- TEST FIXTURE: pre-existing tables (the app before Phase 2), generated from prisma/schema.prisma.\n\n`
for (const e of enums) out += `CREATE TYPE ${q(e.name)} AS ENUM (${e.values.map((v) => `'${v.name}'`).join(', ')});\n`
out += '\n'

const idx = []
const fks = []
for (const m of models) {
  const cols = []
  for (const f of m.fields) {
    if (f.kind === 'object' || skipField(m, f)) continue
    let t = f.kind === 'enum' ? q(f.type) : tmap[f.type]
    if (f.isList) t += '[]'
    let c = `    ${q(f.dbName || f.name)} ${t}`
    if (f.isRequired && !f.isList) c += ' NOT NULL'
    if (f.hasDefaultValue && !f.isList) {
      const d = f.default
      if (typeof d === 'object' && d !== null && !Array.isArray(d)) { if (d.name === 'now') c += ' DEFAULT CURRENT_TIMESTAMP' }
      else if (typeof d === 'string') c += ` DEFAULT '${d}'`
      else if (typeof d === 'boolean' || typeof d === 'number') c += ` DEFAULT ${d}`
    }
    cols.push(c)
  }
  const pk = m.fields.find((f) => f.isId)
  cols.push(`    CONSTRAINT ${q(m.dbName + '_pkey')} PRIMARY KEY (${q(pk.dbName || pk.name)})`)
  out += `CREATE TABLE ${q(m.dbName)} (\n${cols.join(',\n')}\n);\n\n`

  for (const f of m.fields.filter((f) => f.isUnique && !f.isId)) idx.push(`CREATE UNIQUE INDEX ${q(m.dbName + '_' + f.name + '_key')} ON ${q(m.dbName)}(${q(f.name)});`)
  const named = {}
  for (const mm of block(m).matchAll(/@@unique\(\[([^\]]+)\](?:,\s*map:\s*"([^"]+)")?\)/g)) named[mm[1].split(',').map((x) => x.trim()).join('_')] = mm[2]
  for (const u of m.uniqueFields || []) idx.push(`CREATE UNIQUE INDEX ${q(named[u.join('_')] || m.dbName + '_' + u.join('_') + '_key')} ON ${q(m.dbName)}(${u.map(q).join(', ')});`)
  for (const mm of block(m).matchAll(/@@index\(\[([^\]]+)\](?:,\s*map:\s*"([^"]+)")?\)/g)) {
    const c = mm[1].split(',').map((x) => x.trim())
    if (MODE === 'legacy' && m.name === 'House' && c.includes('pincode')) continue
    idx.push(`CREATE INDEX ${q(mm[2] || m.dbName + '_' + c.join('_') + '_idx')} ON ${q(m.dbName)}(${c.map(q).join(', ')});`)
  }
  for (const f of m.fields.filter((f) => f.kind === 'object' && f.relationFromFields && f.relationFromFields.length)) {
    const target = dm.models.find((x) => x.name === f.type)
    if (MODE === 'legacy' && !models.some((x) => x.name === target.name)) continue
    const act = { Cascade: 'CASCADE', SetNull: 'SET NULL', Restrict: 'RESTRICT', NoAction: 'NO ACTION' }[f.relationOnDelete || ''] || (f.isRequired ? 'RESTRICT' : 'SET NULL')
    fks.push(`ALTER TABLE ${q(m.dbName)} ADD CONSTRAINT ${q(m.dbName + '_' + f.relationFromFields.join('_') + '_fkey')} FOREIGN KEY (${f.relationFromFields.map(q).join(', ')}) REFERENCES ${q(target.dbName)}(${f.relationToFields.map(q).join(', ')}) ON DELETE ${act} ON UPDATE CASCADE;`)
  }
}
out += idx.join('\n') + '\n\n' + fks.join('\n') + '\n'
if (MODE === 'p2') out += `\n-- The only change to an existing table: nullable, so every existing row stays valid.\nALTER TABLE "houses" ADD COLUMN "pincode" TEXT;\nCREATE INDEX "houses_pincode_idx" ON "houses"("pincode");\n`
process.stdout.write(out)
