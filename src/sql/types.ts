export type Dialect = 'postgres' | 'mysql'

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
