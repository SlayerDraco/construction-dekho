/**
 * Standalone discovery worker. Polls the database queue and runs jobs. Recommended for anything beyond a quick demo:
 *   npm run worker            (keeps running; Ctrl+C stops gracefully after the current pass)
 *   npm run worker -- --once  (one pass, then exit; handy for cron)
 * Env: DISCOVERY_WORKER_POLL_MS (default 3000), DISCOVERY_WORKER_CONCURRENCY (default 2). Set DISCOVERY_INLINE_WORKER=false on the web app
 * so only this process runs jobs.
 */
import { PrismaClient } from '@prisma/client'
import { prismaExecutor } from '../src/lib/directory/prisma-executor'
import { createDefaultRegistry } from '../src/lib/discovery/adapters'
import { runWorkerTick } from '../src/lib/discovery/worker'

const prisma = new PrismaClient()
const exec = prismaExecutor(prisma)
const registry = createDefaultRegistry()
const once = process.argv.includes('--once')
const poll = Number(process.env.DISCOVERY_WORKER_POLL_MS ?? 3000)
const concurrency = Number(process.env.DISCOVERY_WORKER_CONCURRENCY ?? 2)
let stopping = false
for (const sig of ['SIGINT', 'SIGTERM'] as const) process.on(sig, () => { console.log(`\n${sig}: finishing the current pass, then stopping...`); stopping = true })
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

async function main() {
  console.log(`[worker] started (poll ${poll} ms, concurrency ${concurrency})`)
  do {
    try {
      const t = await runWorkerTick(exec, { registry, concurrency, maxJobs: 10, budgetMs: 25_000 })
      if (t.ran || t.recovered.requeued || t.recovered.dead) console.log(`[worker] ran ${t.ran} job(s): ${t.results.map((r) => r.outcome).join(', ') || 'none'}; recovered ${JSON.stringify(t.recovered)}`)
      if (!once && !stopping) await sleep(t.ran > 0 ? 250 : poll)
    } catch (e) {
      console.error('[worker] pass failed (will retry):', e)
      if (!once) await sleep(poll)
    }
  } while (!once && !stopping)
  console.log('[worker] stopped')
}
main().finally(() => prisma.$disconnect())
