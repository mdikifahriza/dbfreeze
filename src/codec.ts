import type { Field, Model } from './schema'
import { scalarFields } from './schema'

export type Row = Record<string, unknown>

function encodeOne(model: string, f: Field, v: unknown): unknown {
  if (f.kind === 'enum') return v
  switch (f.type) {
    case 'Float':
      if (typeof v === 'number' && !Number.isFinite(v)) {
        throw new Error(`${model}.${f.name}: non-finite Float (${String(v)}) cannot be serialized to JSON`)
      }
      return v
    case 'DateTime':
      return (v as Date).toISOString()
    case 'BigInt':
      return String(v)
    case 'Decimal':
      return (v as { toFixed(): string }).toFixed()
    case 'Bytes':
      return Buffer.from(v as Uint8Array).toString('base64')
    default:
      return v
  }
}

export function encodeRow(m: Model, row: Row): Row {
  const out: Row = {}
  for (const f of scalarFields(m)) {
    const v = row[f.name]
    if (v === null || v === undefined) out[f.name] = null
    else out[f.name] = f.isList ? (v as unknown[]).map((x) => encodeOne(m.name, f, x)) : encodeOne(m.name, f, v)
  }
  return out
}

function decodeOne(f: Field, v: unknown): unknown {
  if (f.kind === 'enum') return v
  switch (f.type) {
    case 'DateTime':
      return new Date(v as string)
    case 'BigInt':
      return BigInt(v as string)
    case 'Bytes':
      return Buffer.from(v as string, 'base64')
    default:
      return v
  }
}

export function decodeRow(m: Model, row: Row, Prisma: any): Row {
  const out: Row = {}
  for (const f of scalarFields(m)) {
    if (!(f.name in row)) continue
    const v = row[f.name]
    if (v === null) {
      out[f.name] = f.type === 'Json' && f.kind === 'scalar' ? (f.optional ? Prisma.DbNull : Prisma.JsonNull) : null
    } else if (f.isList) {
      out[f.name] = (v as unknown[]).map((x) => decodeOne(f, x))
    } else {
      out[f.name] = decodeOne(f, v)
    }
  }
  return out
}
