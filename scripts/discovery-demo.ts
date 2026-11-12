/**
 * End-to-end demonstration of the discovery workflow, costing ₹0 (local demo fixtures only, no network):
 *   npm run discovery:demo [-- 141001]
 * 1) resolves the PIN, 2) enqueues discovery for several categories, 3) runs the worker until idle,
 * 4) prints what was published / held for review / rejected, 5) repeats the request to show coverage REUSE (no new jobs).
 */
import { PrismaClient } from '@prisma/client'
import { prismaExecutor } from '../src/lib/directory/prisma-executor'
import { createDefaultRegistry } from '../src/lib/discovery/adapters'
import { resolvePincode } from '../src/lib/discovery/geo'
import { requestDiscovery } from '../src/lib/discovery/trigger'
import { runWorkerTick } from '../src/lib/discovery/worker'

const prisma = new PrismaClient()
const exec = prismaExecutor(prisma)
const registry = createDefaultRegistry()
const pin = process.argv[2] ?? '141001'
const SLUGS = ['electrician', 'plumber', 'interior-painting', 'exterior-painting', 'hardware-store', 'general-contractor', 'architect', 'tiles-showroom']

async function main() {
  const area = await resolvePincode(exec, pin)
  console.log(`\n1) Location: PIN ${pin} -> ${area.city ?? '?'}, ${area.state ?? '?'}  [${area.resolutionQuality}]\n   ${area.note}`)
  const cats = await exec.all<{ id: string; slug: string }>(`SELECT "id","slug" FROM "business_categories" WHERE "slug" = ANY($1::text[])`, [SLUGS])
  const ids = cats.map((c) => c.id)

  const first = await requestDiscovery(exec, registry, { area, categoryIds: ids, trigger: 'ADMIN', now: new Date() })
  console.log(`\n2) Enqueued: ${JSON.stringify(first.counts)} (status ${first.status}). Nothing has run yet: requests only enqueue.`)

  let total = 0
  for (let i = 0; i < 20; i++) { const t = await runWorkerTick(exec, { registry, concurrency: 2, maxJobs: 10 }); total += t.ran; if (!t.ran) break }
  console.log(`\n3) Worker ran ${total} job(s).`)

  const byStatus = await exec.all<{ status: string; n: number }>(`SELECT "status"::text AS status, count(*)::int AS n FROM "discovery_candidates" WHERE "isFixture" GROUP BY 1 ORDER BY 1`)
  console.log('\n4) Candidates:', byStatus.map((r) => `${r.status}=${r.n}`).join('  '))
  const codes = await exec.all<{ code: string; n: number }>(`SELECT u."code", count(*)::int AS n FROM "discovery_candidates" c, LATERAL unnest(c."decisionCodes") AS u("code") WHERE c."status" IN ('NEEDS_REVIEW','REJECTED') GROUP BY 1 ORDER BY n DESC`)
  console.log('   Held back / rejected because:', codes.map((r) => `${r.code}(${r.n})`).join('  '))
  const pub = await exec.all<{ n: number }>(`SELECT count(*)::int AS n FROM "business_listings" WHERE "listingStatus" = 'PUBLISHED' AND "isFixture"`)
  console.log(`   Published demo listings: ${pub[0].n} (all UNVERIFIED, all flagged as demo data)`)

  const second = await requestDiscovery(exec, registry, { area, categoryIds: ids, trigger: 'ADMIN', now: new Date() })
  console.log(`\n5) Same request again: ${JSON.stringify(second.counts)}  -> fresh coverage is reused, no new jobs.`)
  const spend = await exec.all<{ r: number; c: number }>(`SELECT count(*)::int AS r, COALESCE(sum("costPaise"),0)::int AS c FROM "discovery_request_logs"`)
  console.log(`\nSource requests made: ${spend[0].r}. Reported cost: ₹${spend[0].c / 100}.\nOpen /admin/vendor-intelligence (as the admin profile) to review the candidates.\n`)
}
main().catch((e) => { console.error(e); process.exit(1) }).finally(() => prisma.$disconnect())
