import type { PrismaClient } from '@prisma/client'
import { applyDirectoryConstraints } from '../directory/constraints'
import { prismaExecutor } from '../directory/prisma-executor'
import { DISCOVERY_CONSTRAINTS } from './constraints'
import { seedDiscoveryFoundation, type DiscoverySeedReport } from './seed'

export interface DiscoveryFoundationReport { constraintsAdded: string[]; seed: DiscoverySeedReport }

/**
 * Applies the Phase 2 foundation to a database whose tables exist (via `prisma db push` or prisma/sql/002_discovery_engine.sql).
 * Idempotent. Prerequisite: the Phase 1 foundation (`runDirectoryFoundation`) has run.
 */
export async function runDiscoveryFoundation(prisma: PrismaClient): Promise<DiscoveryFoundationReport> {
  const exec = prismaExecutor(prisma)
  const constraintsAdded = await applyDirectoryConstraints(exec, DISCOVERY_CONSTRAINTS)
  const seed = await exec.transaction((tx) => seedDiscoveryFoundation(tx))
  return { constraintsAdded, seed }
}
