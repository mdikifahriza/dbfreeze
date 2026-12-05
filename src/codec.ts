import type { Row } from './types'

function isPlainObject(v: unknown): v is Record<string, unknown> {
  if (v === null || typeof v !== 'object') return false
  const proto = Object.getPrototypeOf(v)
  return proto === Object.prototype || proto === null
}

function hasDollarKey(v: unknown): boolean {
  if (Array.isArray(v)) return v.some(hasDollarKey)
  if (isPlainObject(v)) {
    return Object.entries(v).some(([k, val]) => k.startsWith('$') || hasDollarKey(val))
  }
  return false
}

function isDecimalLike(v: object): v is { toFixed(): string } {
  return (v as any).constructor?.name === 'Decimal' && typeof (v as any).toFixed === 'function'
}

export function encodeValue(v: unknown): unknown {
  if (v === null || v === undefined) return null
  switch (typeof v) {
    case 'string':
    case 'boolean':
      return v
    case 'number':
      if (!Number.isFinite(v)) throw new Error(`Unsupported number value: ${v}`)
      return v
    case 'bigint':
      return { $bigint: v.toString() }
    case 'object': {
      if (v instanceof Date) {
        if (Number.isNaN(v.getTime())) throw new Error('Invalid date (e.g. 0000-00-00 from MySQL)')
        return { $date: v.toISOString() }
      }
      if (v instanceof Uint8Array) return { $bytes: Buffer.from(v).toString('base64') }
      if (isDecimalLike(v)) return { $decimal: v.toFixed() }
      if (hasDollarKey(v)) return { $json: v }
      return v
    }
    default:
      throw new Error(`Unsupported value type: ${typeof v}`)
  }
}

export function decodeValue(v: unknown): unknown {
  if (!isPlainObject(v)) return v
  const keys = Object.keys(v)
  if (keys.length !== 1) return v
  const [tag] = keys
  const val = v[tag]
  switch (tag) {
    case '$date':
      return new Date(val as string)
    case '$bigint':
      return BigInt(val as string)
    case '$decimal':
      return String(val)
    case '$bytes':
      return Buffer.from(val as string, 'base64')
    case '$json':
      return val
    default:
      return v
  }
}

export function encodeRow(row: Row): Row {
  const out: Row = {}
  for (const [k, v] of Object.entries(row)) out[k] = encodeValue(v)
  return out
}

export function decodeRow(row: Row): Row {
  const out: Row = {}
  for (const [k, v] of Object.entries(row)) out[k] = decodeValue(v)
  return out
}

export function typeOfValue(v: unknown): string {
  if (v === null || v === undefined) return 'null'
  switch (typeof v) {
    case 'string':
      return 'string'
    case 'boolean':
      return 'bool'
    case 'number':
      return Number.isInteger(v) ? 'int' : 'float'
    case 'bigint':
      return 'bigint'
    default:
      if (v instanceof Date) return 'datetime'
      if (v instanceof Uint8Array) return 'bytes'
      if (isDecimalLike(v as object)) return 'decimal'
      return 'json'
  }
}

function compareId(a: unknown, b: unknown): number {
  if ((typeof a === 'number' || typeof a === 'bigint') && (typeof b === 'number' || typeof b === 'bigint')) {
    return a < b ? -1 : a > b ? 1 : 0
  }
  const sa = String(a)
  const sb = String(b)
  return sa < sb ? -1 : sa > sb ? 1 : 0
}

export interface SerializedTable {
  content: string
  rows: number
  columns: Record<string, string[]>
}

export function serializeRows(rows: Row[]): SerializedTable {
  const columns: Record<string, Set<string>> = {}
  const entries = rows.map((row) => {
    for (const [k, v] of Object.entries(row)) (columns[k] ??= new Set()).add(typeOfValue(v))
    return { id: row.id, line: JSON.stringify(encodeRow(row)) }
  })

  const allHaveId = entries.every((e) => e.id !== undefined && e.id !== null)
  entries.sort((a, b) => {
    if (allHaveId) {
      const c = compareId(a.id, b.id)
      if (c !== 0) return c
    }
    return a.line < b.line ? -1 : a.line > b.line ? 1 : 0
  })

  const sortedColumns = Object.fromEntries(
    Object.keys(columns)
      .sort()
      .map((k) => [k, [...columns[k]].sort()]),
  )
  return {
    content: entries.length ? entries.map((e) => e.line).join('\n') + '\n' : '',
    rows: entries.length,
    columns: sortedColumns,
  }
}

export interface ParsedLine {
  row: Row
  line: number
}

export function parseNdjsonLines(text: string, label: string): ParsedLine[] {
  const out: ParsedLine[] = []
  const lines = text.split('\n')
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim()
    if (!line) continue
    let parsed: unknown
    try {
      parsed = JSON.parse(line)
    } catch (err) {
      throw new Error(`${label}: line ${i + 1} is not valid JSON (${(err as Error).message}). Each line must contain one complete JSON object (no pretty-printing).`)
    }
    if (!isPlainObject(parsed)) throw new Error(`${label}: line ${i + 1} is not an object`)
    out.push({ row: decodeRow(parsed), line: i + 1 })
  }
  return out
}

export function parseNdjson(text: string, label: string): Row[] {
  return parseNdjsonLines(text, label).map((p) => p.row)
}
