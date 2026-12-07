export type { SnapshotAdapter, TableConfig, DeferredColumns, TruncateStrategy, DbfreezeConfig, Row } from './types'
export { defineConfig } from './types'

export { exportSnapshot } from './core/export'
export type { ExportOptions, ExportResult } from './core/export'

export { seedFromSnapshot } from './core/seed'
export type { SeedOptions } from './core/seed'

export { pushFromFiles, validateRows } from './core/push'
export type { PushOptions, PushResult } from './core/push'
export { resealManifest, listNdjsonTables } from './core/reseal'
export type { ResealOptions, ResealResult } from './core/reseal'
export { ensureGitattributes, ensureGitignore } from './core/gitattributes'

export { commitData, type CommitOptions, type CommitResult } from './core/history'
export { catchup, type CatchupOptions, type CatchupResult } from './core/history'
export { rollbackData, type RollbackOptions, type RollbackResult } from './core/history'
export { verifyHistory, type VerifyResult } from './core/history'
export { readHistoryEntries, type HistoryEntry, type HistoryOp, type HistoryMeta } from './core/history'
export { checkStatus, type StatusResult, type StatusCheck, formatStatus } from './core/status'
export const HISTORY_DIR = 'data-history'

export {
  parsePrismaSchema,
  diffSchemas,
  planSchemaChange,
  applySchemaChange,
  updateSnapshotAfterSchemaChange,
  type ParsedPrismaSchema,
  type PrismaColumn,
  type PrismaTable,
  type SchemaChange,
  type SchemaChangePlan,
  type ApplySchemaChangeOptions,
  type ApplySchemaChangeResult,
} from './core/schema-change'

export { runMigrate, type MigrateOptions, type MigrateResult } from './core/migrate'

export { orderTables } from './core/order'
export { resolveTables, MIGRATION_TABLES } from './core/resolve'
export type { ResolveOptions, Resolved } from './core/resolve'
export { analyzeForeignKeys } from './core/graph'
export type { FkEdge, GraphResult } from './core/graph'
export type { Manifest, ManifestTable } from './core/manifest'
export { buildSchemaJson, buildSchemaMarkdown } from './core/schema-doc'
export type { SchemaJson } from './core/schema-doc'

export { encodeValue, decodeValue } from './codec'

export type { DbSchema, TableSchema, ColumnSchema, ForeignKeySchema, CanonicalType, Dialect } from './sql/types'

export { createPrismaAdapter } from './adapters/prisma-adapter'
export type { PrismaAdapterOptions } from './adapters/prisma-adapter'

export { postgresTruncate } from './truncate/postgres'
export { mysqlTruncate, createMysqlTruncate } from './truncate/mysql'
export type { MysqlTruncateOptions } from './truncate/mysql'
export { sqliteTruncate } from './truncate/sqlite'
