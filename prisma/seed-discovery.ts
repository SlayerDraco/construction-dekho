/**
 * Applies the Phase 2 foundation: CHECK constraints, demo fixture source, source configs, demo PIN references, fixture category mappings.
 * Idempotent. Run after `npm run db:seed-directory`.   npm run db:seed-discovery
 */
import { PrismaClient } from '@prisma/client'
import { runDiscoveryFoundation } from '../src/lib/discovery/run'

const prisma = new PrismaClient()
runDiscoveryFoundation(prisma)
  .then((r) => { console.log(JSON.stringify(r, null, 2)); r.seed.warnings.forEach((w) => console.warn('WARNING:', w)) })
  .catch((e) => { console.error(e); process.exit(1) })
  .finally(() => prisma.$disconnect())
