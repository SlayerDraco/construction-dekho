/**
 * Imports PIN reference data you are LICENSED to use (the app never fetches PIN data from the internet).
 *   npm run db:import-pincodes -- ./pincodes.csv --accuracy APPROXIMATE --source "India Post (data.gov.in)" --licence "Government Open Data License - India" [--dry-run]
 * CSV header: pincode,city,state[,locality,district,latitude,longitude]
 * Declare --accuracy EXACT only if the file has true PIN-level centroids; otherwise use APPROXIMATE.
 */
import { readFileSync } from 'node:fs'
import { PrismaClient } from '@prisma/client'
import { prismaExecutor } from '../src/lib/directory/prisma-executor'
import { importPincodes, parseCsv, validatePincodeRows } from '../src/lib/discovery/pincode-import'

const args = process.argv.slice(2)
const file = args.find((a) => !a.startsWith('--') && !args[args.indexOf(a) - 1]?.startsWith('--'))
const opt = (n: string) => { const i = args.indexOf(`--${n}`); return i >= 0 ? args[i + 1] : undefined }
if (!file || !opt('source') || !opt('licence') || !['EXACT', 'APPROXIMATE'].includes(opt('accuracy') ?? '')) {
  console.error('Usage: npm run db:import-pincodes -- <file.csv> --accuracy EXACT|APPROXIMATE --source "<name>" --licence "<licence note>" [--dry-run]')
  process.exit(1)
}
const { rows, issues } = validatePincodeRows(parseCsv(readFileSync(file, 'utf8')))
console.log(`Parsed ${rows.length} valid row(s), ${issues.length} issue(s).`)
issues.slice(0, 20).forEach((i) => console.warn(`  line ${i.line}: ${i.reason}`))
if (args.includes('--dry-run')) { console.log('Dry run: nothing written.'); process.exit(0) }
const prisma = new PrismaClient()
importPincodes(prismaExecutor(prisma), rows, { source: opt('source')!, licenceNote: opt('licence')!, accuracy: opt('accuracy') as 'EXACT' | 'APPROXIMATE' })
  .then((r) => console.log(`Imported ${r.upserted} PIN row(s).`))
  .catch((e) => { console.error(e); process.exit(1) })
  .finally(() => prisma.$disconnect())
