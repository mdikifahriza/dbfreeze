import type { SnapshotAdapter, TruncateStrategy } from '../types'
import { postgresTruncate } from '../truncate/postgres'

export interface DrizzleAdapterOptions {
  db: any
  schema: Record<string, any>
  truncateStrategy?: TruncateStrategy
  resolveTableName?: (key: string) => string
}

export function createDrizzleAdapter({
  db,
  schema,
  truncateStrategy = postgresTruncate,
  resolveTableName = (key) => key,
}: DrizzleAdapterOptions): SnapshotAdapter {
  const run = async (query: string) => {
    const { sql } = await import('drizzle-orm')
    const stmt = sql.raw(query)
    if (typeof db.execute === 'function') await db.execute(stmt)
    else await db.run(stmt)
  }
  const names = (keys: string[]) => keys.map(resolveTableName)

  return {
    findMany: (key) => db.select().from(schema[key]),

    insertMany: async (key, rows) => {
      await db.insert(schema[key]).values(rows)
    },

    update: async (key, id, data) => {
      const { eq } = await import('drizzle-orm')
      await db.update(schema[key]).set(data).where(eq(schema[key].id, id))
    },

    count: async (key) => {
      const { sql } = await import('drizzle-orm')
      const rows = await db.select({ c: sql`count(*)` }).from(schema[key])
      return Number(rows[0].c)
    },

    truncateAll: (keys) => truncateStrategy.truncateAll(run, names(keys)),

    resetSequences: async (keys) => {
      await truncateStrategy.resetSequences?.(run, names(keys))
    },

    transaction: (fn) =>
      db.transaction((tx: any) => fn(createDrizzleAdapter({ db: tx, schema, truncateStrategy, resolveTableName }))),
  }
}
