import type { SnapshotAdapter, TruncateStrategy } from '../types'
import { postgresTruncate } from '../truncate/postgres'

export interface PrismaAdapterOptions {
  prisma: any
  truncateStrategy?: TruncateStrategy
  resolveTableName?: (delegateKey: string) => string
  transactionOptions?: { maxWait?: number; timeout?: number }
}

const DEFAULT_TX = { maxWait: 10_000, timeout: 600_000 }

export function createPrismaAdapter({
  prisma,
  truncateStrategy = postgresTruncate,
  resolveTableName = (key) => key,
  transactionOptions,
}: PrismaAdapterOptions): SnapshotAdapter {
  const run = (sql: string) => prisma.$executeRawUnsafe(sql).then(() => undefined)
  const names = (keys: string[]) => keys.map(resolveTableName)

  return {
    findMany: (key) => prisma[key].findMany(),

    insertMany: async (key, rows) => {
      await prisma[key].createMany({ data: rows })
    },

    update: async (key, id, data) => {
      await prisma[key].update({ where: { id }, data })
    },

    count: (key) => prisma[key].count(),

    truncateAll: (keys) => truncateStrategy.truncateAll(run, names(keys)),

    resetSequences: async (keys) => {
      await truncateStrategy.resetSequences?.(run, names(keys))
    },

    transaction: (fn) =>
      prisma.$transaction(
        (tx: any) => fn(createPrismaAdapter({ prisma: tx, truncateStrategy, resolveTableName, transactionOptions })),
        { ...DEFAULT_TX, ...transactionOptions },
      ),
  }
}
