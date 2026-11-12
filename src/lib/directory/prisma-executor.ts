import type { Prisma, PrismaClient } from '@prisma/client'
import type { SqlExecutor } from './sql-executor'

type Client = PrismaClient | Prisma.TransactionClient

export function prismaExecutor(client: Client): SqlExecutor {
  const isRoot = '$transaction' in client
  return {
    all: <T>(sql: string, params: unknown[] = []) => client.$queryRawUnsafe<T[]>(sql, ...params),
    run: (sql: string, params: unknown[] = []) => client.$executeRawUnsafe(sql, ...params),
    transaction: <T>(fn: (tx: SqlExecutor) => Promise<T>) =>
      isRoot
        ? (client as PrismaClient).$transaction((tx) => fn(prismaExecutor(tx)), { timeout: 30_000, maxWait: 10_000 })
        : fn(prismaExecutor(client)), // already inside a transaction
  }
}
