import type { DbSchema } from './sql/types'

export type Row = Record<string, unknown>

export interface SnapshotAdapter {
  findMany(tableKey: string): Promise<Row[]>

  insertMany(tableKey: string, rows: Row[]): Promise<void>

  update(tableKey: string, id: string, data: Row): Promise<void>

  truncateAll(tableKeys: string[]): Promise<void>

  count?(tableKey: string): Promise<number>

  resetSequences?(tableKeys: string[]): Promise<void>

  transaction<T>(fn: (tx: SnapshotAdapter) => Promise<T>): Promise<T>

  readSnapshot?<T>(fn: (reader: SnapshotAdapter) => Promise<T>): Promise<T>

  findBatches?(tableKey: string, batchSize: number): AsyncIterable<Row[]>

  updateWhere?(tableKey: string, where: Row, data: Row): Promise<void>

  introspect?(): Promise<DbSchema>

  close?(): Promise<void>
}

export interface TableConfig {
  key: string
  file: string
  dependsOn?: readonly string[]
}

export type DeferredColumns = Record<string, readonly string[]>

export interface TruncateStrategy {
  truncateAll(run: (sql: string) => Promise<void>, tableNames: string[]): Promise<void>
  resetSequences?(run: (sql: string) => Promise<void>, tableNames: string[]): Promise<void>
}

export interface DbfreezeConfig {
  adapter: SnapshotAdapter
  tables?: TableConfig[]
  exclude?: string[]
  dataDir: string
  deferredColumns?: DeferredColumns
  batchSize?: number
}

export function defineConfig(config: DbfreezeConfig): DbfreezeConfig {
  return config
}
