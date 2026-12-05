export type Dialect = 'postgres' | 'mysql'

export interface SqlClient {
  readonly dialect: Dialect
  query(sql: string, params?: unknown[]): Promise<Record<string, unknown>[]>
  execute(sql: string, params?: unknown[]): Promise<void>
  transaction<T>(fn: (tx: SqlClient) => Promise<T>, options?: { mode?: 'read' | 'write' }): Promise<T>
  close?(): Promise<void>
}

export type CanonicalType =
  | 'int'
  | 'bigint'
  | 'decimal'
  | 'float'
  | 'bool'
  | 'text'
  | 'uuid'
  | 'enum'
  | 'datetime'
  | 'date'
  | 'time'
  | 'json'
  | 'bytes'
  | 'bit'
  | 'array'
  | 'unsupported'

export interface ColumnSchema {
  name: string
  type: CanonicalType
  dbType: string
  nullable: boolean
  generated: boolean
  identityAlways: boolean
}

export interface ForeignKeySchema {
  columns: string[]
  refTable: string
  refColumns: string[]
  optional: boolean
}

export interface TableSchema {
  name: string
  columns: ColumnSchema[]
  primaryKey: string[]
  foreignKeys: ForeignKeySchema[]
}

export interface DbSchema {
  dialect: Dialect
  tables: Record<string, TableSchema>
}
