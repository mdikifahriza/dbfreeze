import fs from 'node:fs'
import path from 'node:path'
import type { DeferredColumns, Row, SnapshotAdapter, TableConfig } from '../types'
import { assertSafeFileName, sha256, writeIfChanged } from '../utils'
import { serializeRows, parseNdjsonLines } from '../codec'
import { readManifest, type Manifest } from './manifest'


export interface PrismaColumn {
  name: string
  type: string
  isNullable: boolean
  hasDefault: boolean
  defaultValue?: string
  isId: boolean
  isUnique: boolean
  isGenerated: boolean
  isEnum?: boolean
  enumValues?: string[]
}

export interface PrismaTable {
  name: string
  file: string
  columns: Record<string, PrismaColumn>
}

export interface ParsedPrismaSchema {
  tables: Record<string, PrismaTable>
  enums: Record<string, string[]>
}


export type SchemaChange =
  | { kind: 'table_added'; table: string }
  | { kind: 'table_removed'; table: string }
  | { kind: 'column_added'; table: string; column: PrismaColumn }
  | { kind: 'column_removed'; table: string; column: PrismaColumn }
  | { kind: 'column_renamed'; table: string; oldName: string; newName: string; column: PrismaColumn }
  | { kind: 'column_type_changed'; table: string; column: string; oldType: string; newType: string }
  | { kind: 'column_nullability_changed'; table: string; column: string; oldNullable: boolean; newNullable: boolean }
  | { kind: 'column_default_changed'; table: string; column: string; oldDefault?: string; newDefault?: string }

export interface SchemaChangePlan {
  changes: SchemaChange[]
  blocked: string[]
  canProceed: boolean
}

export interface ApplySchemaChangeOptions {
  dataDir: string
  tables: TableConfig[]
  changes: SchemaChange[]
  downDir?: string
  log?: (msg: string) => void
}

export interface ApplySchemaChangeResult {
  applied: SchemaChange[]
  skipped: string[]
  written: string[]
  downFiles: string[]
}

export interface UpdateSnapshotAfterSchemaOptions {
  dataDir: string
  tables: TableConfig[]
  beforeSchema: ParsedPrismaSchema
  afterSchema: ParsedPrismaSchema
  currentRows: Record<string, Row[]>
  downDir?: string
  log?: (msg: string) => void
}

export interface UpdateSnapshotAfterSchemaResult {
  plan: SchemaChangePlan
  applied: ApplySchemaChangeResult
}

/| Parsing helpers (minimal, regex-based like existing introspect)    */

interface ParsedModel {
  name: string
  file: string
  body: string
}

function parseModels(schema: string): ParsedModel[] {
  const models: ParsedModel[] = []
  const modelRegex = /model\s+(\w+)\s*\{([\s\S]*?)\s*\}/g
  let match: RegExpExecArray | null
  while ((match = modelRegex.exec(schema))) {
    const [, name, body] = match
    const mapMatch = body.match(/@@map\(\s*"([^"]+)"\s*\)/)
    models.push({ name, file: mapMatch ? mapMatch[1] : name, body })
  }
  return models
}

function parseEnums(schema: string): Record<string, string[]> {
  const enums: Record<string, string[]> = {}
  const enumRegex = /enum\s+(\w+)\s*\{([\s\S]*?)\s*\}/g
  let match: RegExpExecArray | null
  while ((match = enumRegex.exec(schema))) {
    const [, name, body] = match
    const values: string[] = []
    for (const line of body.split('\n')) {
      const m = line.match(/^\s*(\w+)\s*[=,]?\s*$/i)
      if (m) values.push(m[1])
    }
    enums[name] = values
  }
  return enums
}

function extractParenContent(text: string, start: number): { content: string; end: number } | null {
  if (start >= text.length || text[start] !== '(') return null
  let depth = 0
  for (let i = start; i < text.length; i++) {
    if (text[i] === '(') depth++
    else if (text[i] === ')') {
      depth--
      if (depth === 0) return { content: text.slice(start + 1, i), end: i }
    }
  }
  return null
}

function parseAttributes(attrStr: string): { hasDefault: boolean; defaultValue?: string; isId: boolean; isUnique: boolean; isGenerated: boolean } {
  const hasDefault = /@default\s*\(/i.test(attrStr)
  let defaultValue: string | undefined
  const defaultMatch = attrStr.match(/@default\s*\(/i)
  if (defaultMatch) {
    const paren = extractParenContent(attrStr, defaultMatch.index! + defaultMatch[0].length - 1)
    if (paren) {
      defaultValue = paren.content.trim()
      if ((defaultValue.startsWith('"') && defaultValue.endsWith('"')) ||
          (defaultValue.startsWith("'") && defaultValue.endsWith("'"))) {
        defaultValue = defaultValue.slice(1, -1)
      }
    }
  }
  const isId = /@id\b/i.test(attrStr)
  const isUnique = /@unique\b/i.test(attrStr)
  const isGenerated =
    /@default\(autoincrement\)/i.test(attrStr) ||
    /@default\(dbgenerated/i.test(attrStr) ||
    /@default\(uuid\)/i.test(attrStr) ||
    /@default\(cuid\)/i.test(attrStr) ||
    /@default\(nanoid\)/i.test(attrStr)

  return { hasDefault, defaultValue, isId, isUnique, isGenerated }
}

function parseColumns(modelBody: string): PrismaColumn[] {
  const columns: PrismaColumn[] = []
  for (const rawLine of modelBody.split('\n')) {
    const line = rawLine.trim()
    if (!line || line.startsWith('//') || line.startsWith('@@')) continue

    const m = line.match(/^\s*(\w+)\s+(\w+)(\??)\s*([\s\S]*)\s*$/)
    if (!m) continue

    const [, name, type, optionalMark, attrStr] = m
    const isNullable = optionalMark === '?'
    const { hasDefault, defaultValue, isId, isUnique, isGenerated } = parseAttributes(attrStr)

    columns.push({
      name,
      type,
      isNullable,
      hasDefault,
      defaultValue,
      isId,
      isUnique,
      isGenerated,
    })
  }
  return columns
}

export function parsePrismaSchema(schema: string): ParsedPrismaSchema {
  const models = parseModels(schema)
  const enums = parseEnums(schema)
  const enumNames = new Set(Object.keys(enums))

  const tables: Record<string, PrismaTable> = {}
  for (const model of models) {
    const columns = parseColumns(model.body)
    for (const col of columns) {
      if (enumNames.has(col.type)) {
        col.isEnum = true
        col.enumValues = enums[col.type]
      }
    }
    tables[model.file] = {
      name: model.name,
      file: model.file,
      columns: Object.fromEntries(columns.map((c) => [c.name, c])),
    }
  }

  return { tables, enums }
}


export function diffSchemas(before: ParsedPrismaSchema, after: ParsedPrismaSchema): SchemaChange[] {
  const changes: SchemaChange[] = []

  const beforeTables = new Set(Object.keys(before.tables))
  const afterTables = new Set(Object.keys(after.tables))

  for (const t of afterTables) if (!beforeTables.has(t)) changes.push({ kind: 'table_added', table: t })
  for (const t of beforeTables) if (!afterTables.has(t)) changes.push({ kind: 'table_removed', table: t })

  for (const table of [...beforeTables].filter((t) => afterTables.has(t))) {
    const beforeCols = before.tables[table].columns
    const afterCols = after.tables[table].columns

    const beforeColNames = new Set(Object.keys(beforeCols))
    const afterColNames = new Set(Object.keys(afterCols))

    for (const colName of afterColNames) {
      if (!beforeColNames.has(colName)) {
        changes.push({ kind: 'column_added', table, column: afterCols[colName] })
      }
    }
    for (const colName of beforeColNames) {
      if (!afterColNames.has(colName)) {
        changes.push({ kind: 'column_removed', table, column: beforeCols[colName] })
      }
    }

    for (const colName of [...beforeColNames].filter((c) => afterColNames.has(c))) {
      const bc = beforeCols[colName]
      const ac = afterCols[colName]

      if (bc.type !== ac.type) {
        changes.push({ kind: 'column_type_changed', table, column: colName, oldType: bc.type, newType: ac.type })
      }
      if (bc.isNullable !== ac.isNullable) {
        changes.push({ kind: 'column_nullability_changed', table, column: colName, oldNullable: bc.isNullable, newNullable: ac.isNullable })
      }
      if (bc.defaultValue !== ac.defaultValue) {
        changes.push({ kind: 'column_default_changed', table, column: colName, oldDefault: bc.defaultValue, newDefault: ac.defaultValue })
      }
    }

    const removedCols = [...beforeColNames].filter((c) => !afterColNames.has(c))
    const addedCols = [...afterColNames].filter((c) => !beforeColNames.has(c))
    for (const oldName of removedCols) {
      const bc = beforeCols[oldName]
      for (const newName of addedCols) {
        const ac = afterCols[newName]
        if (bc.type === ac.type && bc.isNullable === ac.isNullable) {
          changes.push({ kind: 'column_renamed', table, oldName, newName, column: ac })
        }
      }
    }
  }

  return changes
}

export function planSchemaChange(changes: SchemaChange[], currentRows: Record<string, Row[]>): SchemaChangePlan {
  const blocked: string[] = []
  const filtered: SchemaChange[] = []

  for (const change of changes) {
    switch (change.kind) {
      case 'table_added':
      case 'table_removed':
        blocked.push(`Tabel "${change.table}" ${change.kind === 'table_added' ? 'ditambahkan' : 'dihapus'} — belum didukung (M11). Gunakan \`prisma migrate\` terlebih dahulu, lalu \`dbfreeze export\` untuk menyegarkan snapshot.`)
        break

      case 'column_added':
        if (!change.column.isNullable && !change.column.hasDefault && !change.column.isGenerated) {
          const rows = currentRows[change.table] ?? []
          if (rows.length > 0) {
            blocked.push(`Kolom "${change.column.name}" pada tabel "${change.table}" wajib (NOT NULL) tanpa default dan tabel berisi ${rows.length} baris — tidak bisa menambah (M1). Beri default atau biarkan nullable.`)
          }
        }
        filtered.push(change)
        break

      case 'column_removed':
        filtered.push(change)
        break

      case 'column_renamed':
        filtered.push(change)
        break

      case 'column_type_changed':
        if (!isClearTypeConversion(change.oldType, change.newType)) {
          blocked.push(`Ubah tipe kolom "${change.column}" pada tabel "${change.table}" dari ${change.oldType} ke ${change.newType} — konversi tidak jelas (M10). Tolak.`)
        } else {
          filtered.push(change)
        }
        break

      case 'column_nullability_changed':
        filtered.push(change)
        break

      case 'column_default_changed':
        filtered.push(change)
        break
    }
  }

  return {
    changes: filtered,
    blocked,
    canProceed: blocked.length === 0,
  }
}

function isClearTypeConversion(oldType: string, newType: string): boolean {
  const clear: Record<string, string[]> = {
    String: ['String', 'Text'],
    Int: ['Int', 'BigInt', 'Float', 'Decimal'],
    BigInt: ['BigInt', 'Int', 'Float', 'Decimal'],
    Float: ['Float', 'Decimal'],
    Decimal: ['Decimal', 'Float'],
    Boolean: ['Boolean'],
    DateTime: ['DateTime'],
    Bytes: ['Bytes'],
    Json: ['Json'],
  }
  return clear[oldType]?.includes(newType) ?? false
}


export async function applySchemaChange(options: ApplySchemaChangeOptions): Promise<ApplySchemaChangeResult> {
  const { dataDir, tables, changes, downDir = path.join(dataDir, 'down'), log = console.log } = options

  const applied: SchemaChange[] = []
  const skipped: string[] = []
  const written: string[] = []
  const downFiles: string[] = []

  fs.mkdirSync(downDir, { recursive: true })

  const byTable = new Map<string, SchemaChange[]>()
  for (const change of changes) {
    const t = change.table
    if (!byTable.has(t)) byTable.set(t, [])
    byTable.get(t)!.push(change)
  }

  for (const table of tables) {
    const tableChanges = byTable.get(table.file)
    if (!tableChanges?.length) continue

    const ndjson = path.join(dataDir, `${table.file}.ndjson`)
    if (!fs.existsSync(ndjson)) {
      log(`⚠️  ${table.file}.ndjson not found — skipping schema adjustment`)
      continue
    }

    const raw = fs.readFileSync(ndjson, 'utf8')
    const parsed = parseNdjsonLines(raw, `${table.file}.ndjson`)
    let rows = parsed.map((p) => p.row)

    const downEntries: { table: string; column: string; key: string; value: unknown }[] = []

    for (const change of tableChanges) {
      switch (change.kind) {
        case 'column_added': {
          const col = change.column
          const defaultVal = col.defaultValue ?? (col.isNullable ? null : undefined)
          for (const row of rows) {
            row[col.name] = defaultVal
          }
          applied.push(change)
          break
        }

        case 'column_removed': {
          const col = change.column
          for (const row of rows) {
            if (row[col.name] !== undefined && row[col.name] !== null) {
              const pk = row.id ?? row[Object.keys(row)[0]]
              downEntries.push({ table: table.file, column: col.name, key: String(pk), value: row[col.name] })
            }
            delete row[col.name]
          }
          applied.push(change)
          break
        }

        case 'column_renamed': {
          for (const row of rows) {
            if (row[change.oldName] !== undefined) {
              row[change.newName] = row[change.oldName]
              delete row[change.oldName]
            }
          }
          applied.push(change)
          break
        }

        case 'column_type_changed': {
          for (const row of rows) {
            const v = row[change.column]
            if (v !== null && v !== undefined) {
              row[change.column] = convertValue(v, change.oldType, change.newType)
            }
          }
          applied.push(change)
          break
        }

        case 'column_nullability_changed':
          applied.push(change)
          break

        case 'column_default_changed':
          applied.push(change)
          break

        default:
          skipped.push(`${change.kind} on ${change.table}`)
      }
    }

    const { content } = serializeRows(rows)
    if (writeIfChanged(ndjson, content)) written.push(`${table.file}.ndjson`)

    if (downEntries.length > 0) {
      const downFile = path.join(downDir, `${table.file}.ndjson`)
      const downContent = downEntries
        .map((e) => JSON.stringify(e))
        .join('\n') + '\n'
      if (writeIfChanged(downFile, downContent)) downFiles.push(`${table.file}.ndjson`)
      log(`  ↳ ${downEntries.length} removed-column value(s) saved to down/${table.file}.ndjson`)
    }

    log(`  ✓ ${table.file}.ndjson adjusted for ${tableChanges.length} change(s)`)
  }

  return { applied, skipped, written, downFiles }
}

function convertValue(v: unknown, oldType: string, newType: unknown): unknown {
  if (v === null || v === undefined) return v

  const to = String(newType)
  if (oldType === 'Int' && to === 'BigInt') return BigInt(Math.trunc(Number(v)))
  if (oldType === 'BigInt' && to === 'Int') return Number(v)
  if (oldType === 'Int' && to === 'Float') return Number(v)
  if (oldType === 'Float' && to === 'Int') return Math.trunc(Number(v))
  if (oldType === 'String' && to === 'DateTime') return new Date(String(v))
  if (oldType === 'DateTime' && to === 'String') return String(v)
  if (oldType === 'Int' && to === 'Decimal') return String(v)
  if (oldType === 'Decimal' && to === 'Float') return Number(v)
  return v
}


export async function updateSnapshotAfterSchemaChange(options: UpdateSnapshotAfterSchemaOptions): Promise<UpdateSnapshotAfterSchemaResult> {
  const { dataDir, tables, beforeSchema, afterSchema, currentRows, downDir, log = console.log } = options

  const changes = diffSchemas(beforeSchema, afterSchema)
  const plan = planSchemaChange(changes, currentRows)

  if (!plan.canProceed) {
    for (const b of plan.blocked) log(`❌ ${b}`)
    return { plan, applied: { applied: [], skipped: plan.blocked, written: [], downFiles: [] } }
  }

  const applied = await applySchemaChange({ dataDir, tables, changes: plan.changes, downDir, log })

  const manifest: Manifest = { version: 2, format: 'ndjson', tables: {} }
  for (const table of tables) {
    const ndjson = path.join(dataDir, `${table.file}.ndjson`)
    if (!fs.existsSync(ndjson)) continue
    const raw = fs.readFileSync(ndjson, 'utf8')
    const parsed = parseNdjsonLines(raw, `${table.file}.ndjson`)
    const rows = parsed.map((p) => p.row)
    const { content } = serializeRows(rows)
    const columns: Record<string, string[]> = {}
    for (const row of rows) {
      for (const [k, v] of Object.entries(row)) {
        if (!columns[k]) columns[k] = []
        const t = typeof v === 'bigint' ? 'bigint' : v instanceof Date ? 'datetime' : Array.isArray(v) ? 'array' : typeof v
        if (!columns[k].includes(t)) columns[k].push(t)
      }
    }
    manifest.tables[table.file] = {
      rows: rows.length,
      sha256: sha256(content),
      columns,
    }
  }
  writeIfChanged(path.join(dataDir, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n')

  log(`✅ Schema change applied: ${applied.applied.length} applied, ${applied.skipped.length} skipped, ${applied.written.length} files written.`)

  return { plan, applied }
}
