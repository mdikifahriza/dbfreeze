import type { DeferredColumns, SnapshotAdapter, TableConfig } from '../types'
import type { DbSchema } from '../sql/types'
import { analyzeForeignKeys, type FkEdge } from './graph'
import { assertSafeFileName } from '../utils'

export const MIGRATION_TABLES = [
  '_prisma_migrations',
  '__drizzle_migrations',
  'knex_migrations',
  'knex_migrations_lock',
  'schema_migrations',
  'flyway_schema_history',
  'SequelizeMeta',
  'alembic_version',
  'django_migrations',
  '__EFMigrationsHistory',
]

export interface ResolveOptions {
  adapter: SnapshotAdapter
  tables?: TableConfig[]
  deferredColumns?: DeferredColumns
  exclude?: readonly string[]
  only?: readonly string[]
  log?: (msg: string) => void
}

export interface Resolved {
  tables: TableConfig[]
  deferredColumns: DeferredColumns
  primaryKeys: Record<string, string[]>
  schema?: DbSchema
}

export async function resolveTables({ adapter, tables, deferredColumns, exclude, only, log = console.log }: ResolveOptions): Promise<Resolved> {
  const schema = adapter.introspect ? await adapter.introspect() : undefined

  if (tables) {
    const primaryKeys: Record<string, string[]> = {}
    if (schema) {
      for (const t of tables) {
        const pk = schema.tables[t.key]?.primaryKey
        if (pk?.length) primaryKeys[t.file] = pk
      }
    }
    return { tables, deferredColumns: deferredColumns ?? {}, primaryKeys, schema }
  }

  if (!schema) {
    throw new Error('`tables` is not set and the adapter cannot read the database structure. Set `tables` in the config, or use createSqlAdapter.')
  }

  const skip = new Set([...MIGRATION_TABLES, ...(exclude ?? [])])
  const names = only ? [...only].sort() : Object.keys(schema.tables).filter((n) => !skip.has(n)).sort()
  for (const n of names) {
    if (!schema.tables[n]) throw new Error(`Table "${n}" does not exist in the database (${schema.dialect}, active schema/database).`)
    assertSafeFileName(n)
  }

  const inSet = new Set(names)
  const edges: FkEdge[] = []
  for (const name of names) {
    for (const fk of schema.tables[name].foreignKeys) {
      if (inSet.has(fk.refTable)) edges.push({ from: name, to: fk.refTable, columns: fk.columns, optional: fk.optional })
    }
  }
  const analysis = analyzeForeignKeys(names, edges)
  for (const w of analysis.warnings) log(`⚠️  ${w}`)

  const primaryKeys: Record<string, string[]> = {}
  for (const n of names) if (schema.tables[n].primaryKey.length) primaryKeys[n] = schema.tables[n].primaryKey

  return {
    tables: names.map((n) => ({ key: n, file: n, ...(analysis.dependsOn[n]?.length ? { dependsOn: analysis.dependsOn[n] } : {}) })),
    deferredColumns: { ...analysis.deferredColumns, ...(deferredColumns ?? {}) },
    primaryKeys,
    schema,
  }
}
