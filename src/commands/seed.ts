import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { decodeRow } from '../codec'
import { readNdjson } from '../lib/ndjson'
import { plan } from '../order'
import { paths } from '../paths'
import { assertStructureMatches, describeTarget, openClient, readConfig, readDatabaseUrl } from '../runtime'
import { type Field, type Key, type Model, type Schema, activeModels, keyWhere, loadSchema, lowerFirst, parseSchema, scalarFields } from '../schema'

const MAX_ERRORS = 25
const BASE64 = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/

class DryRunRollback extends Error {}

function validateScalar(m: Model, f: Field, v: unknown, line: number, schema: Schema, errors: string[]): void {
  if (f.kind === 'enum') {
    if (typeof v !== 'string' || !schema.enums.get(f.type)?.has(v)) {
      errors.push(`${m.name}:${line} column "${f.name}" has value "${String(v)}", which is not in enum ${f.type}`)
    }
    return
  }
  switch (f.type) {
    case 'String':
      if (typeof v !== 'string') errors.push(`${m.name}:${line} column "${f.name}" must be a String`)
      else if (schema.provider === 'postgresql' && v.includes('\0')) {
        errors.push(`${m.name}:${line} column "${f.name}" contains a null byte (\\u0000), which PostgreSQL rejects`)
      }
      return
    case 'Boolean':
      if (typeof v !== 'boolean') errors.push(`${m.name}:${line} column "${f.name}" must be a Boolean`)
      return
    case 'Int':
      if (typeof v !== 'number' || !Number.isInteger(v)) errors.push(`${m.name}:${line} column "${f.name}" must be an Int`)
      return
    case 'Float':
      if (typeof v !== 'number' || !Number.isFinite(v)) errors.push(`${m.name}:${line} column "${f.name}" must be a finite Float`)
      return
    case 'BigInt':
      if (!((typeof v === 'string' && /^-?\d+$/.test(v)) || (typeof v === 'number' && Number.isInteger(v)))) {
        errors.push(`${m.name}:${line} column "${f.name}" must be a BigInt string/integer`)
      }
      return
    case 'Decimal':
      if (!((typeof v === 'string' && /^-?\d+(\.\d+)?$/.test(v)) || (typeof v === 'number' && Number.isFinite(v)))) {
        errors.push(`${m.name}:${line} column "${f.name}" must be a Decimal string/number`)
      }
      return
    case 'DateTime':
      if (typeof v !== 'string' || Number.isNaN(Date.parse(v))) {
        errors.push(`${m.name}:${line} column "${f.name}" must be an ISO DateTime string`)
      }
      return
    case 'Bytes':
      if (typeof v !== 'string' || !BASE64.test(v)) {
        errors.push(`${m.name}:${line} column "${f.name}" must be a valid base64 Bytes string`)
      }
      return
    case 'Json':
      if (schema.provider === 'postgresql' && JSON.stringify(v).includes('\\u0000')) {
        errors.push(`${m.name}:${line} column "${f.name}" contains a null byte (\\u0000), which PostgreSQL rejects`)
      }
      return
  }
}

async function validateFile(m: Model, file: string, schema: Schema, errors: string[]): Promise<number> {
  if (!existsSync(file)) {
    errors.push(`${m.name}: file ${m.name}.ndjson does not exist`)
    return 0
  }
  const fields = scalarFields(m)
  const known = new Set(fields.map((f) => f.name))

  const keysToCheck: Key[] = []
  const keySig = new Set<string>()
  for (const k of [...(m.key ? [m.key] : []), ...m.uniqueKeys]) {
    const sig = k.fields.join(',')
    if (!keySig.has(sig)) {
      keySig.add(sig)
      keysToCheck.push(k)
    }
  }
  const trackers = keysToCheck.map((key) => ({ key, seen: new Set<string>() }))

  let count = 0
  for await (const { row, line } of readNdjson(file)) {
    count++
    for (const k of Object.keys(row)) {
      if (!known.has(k)) errors.push(`${m.name}:${line} unknown column "${k}"`)
    }
    for (const f of fields) {
      const v = row[f.name]
      if (v === null || v === undefined) {
        const absent = v === undefined
        const hasDefault = f.default !== null || f.updatedAt
        if (!f.optional && !f.isList && !(absent && hasDefault)) {
          errors.push(`${m.name}:${line} required column "${f.name}" is empty`)
        }
        continue
      }
      if (f.isList) {
        if (!Array.isArray(v)) errors.push(`${m.name}:${line} column "${f.name}" must be an array`)
        else for (const item of v) validateScalar(m, f, item, line, schema, errors)
      } else {
        validateScalar(m, f, v, line, schema, errors)
      }
    }
    for (const t of trackers) {
      if (t.key.fields.some((f) => row[f] === null || row[f] === undefined)) continue
      const k = JSON.stringify(t.key.fields.map((f) => row[f]))
      if (t.seen.has(k)) errors.push(`${m.name}:${line} duplicate key (${t.key.fields.join(',')}): ${k}`)
      else t.seen.add(k)
    }
    if (errors.length >= MAX_ERRORS) return count
  }
  return count
}

function warnCrossDb(baselinePath: string, schema: Schema): void {
  if (!existsSync(baselinePath)) return
  let baseline: Schema
  try {
    baseline = parseSchema(readFileSync(baselinePath, 'utf8'))
  } catch {
    return
  }
  if (baseline.provider === schema.provider) return
  console.warn(`Warning: snapshot was exported from "${baseline.provider}", while target schema uses "${schema.provider}".`)
  if (schema.provider === 'postgresql') {
    console.warn('  Check for case-sensitive foreign keys and recreate prisma/migrations/ for postgresql if needed.')
  } else if (schema.provider === 'mysql') {
    console.warn('  Check for case-insensitive @unique conflicts and unsupported scalar arrays.')
  } else {
    console.warn('  Check for unsupported scalar arrays and SQLite dialect differences.')
  }
  console.warn('  Tip: run "dbfreeze seed --dry-run" first to verify DB constraints in a rolled-back transaction.')
}

const quote = (s: string) => `"${s.replace(/"/g, '""')}"`
const lit = (s: string) => `'${s.replace(/'/g, "''")}'`

export async function seedCommand(flags: {
  yes: boolean
  tables: string | null
  check: boolean
  dryRun: boolean
}): Promise<void> {
  if (flags.check && flags.dryRun) throw new Error('Specify only one of --check or --dry-run')
  if (!flags.check && !flags.dryRun && !flags.yes) {
    throw new Error('seed clears table contents in the target database. Pass --yes')
  }

  const p = paths()
  const cfg = readConfig(p)
  const schema = loadSchema(p)
  const models = activeModels(schema, cfg.exclude)
  const pl = plan(models, schema.models)
  const byName = new Map(models.map((m) => [m.name, m]))

  warnCrossDb(p.baseline, schema)

  let selected = new Set(pl.order)
  if (flags.tables) {
    selected = new Set(flags.tables.split(',').map((s) => s.trim()).filter(Boolean))
    for (const n of selected) {
      if (!byName.has(n)) throw new Error(`--tables: model "${n}" does not exist or is excluded`)
    }
    for (const e of pl.edges) {
      if (selected.has(e.to) && !selected.has(e.from)) {
        throw new Error(`${e.from} references ${e.to}. Include ${e.from} in --tables so it is not deleted by cascade or blocked by FK`)
      }
    }
  }
  const order = pl.order.filter((n) => selected.has(n))

  for (const other of schema.models.values()) {
    if (byName.has(other.name)) continue
    for (const f of other.fields) {
      if (f.kind === 'relation' && f.relation && f.relation.fields.length > 0 && selected.has(f.type)) {
        console.warn(`Warning: excluded model "${other.name}" references "${f.type}"; deleteMany may fail if "${other.name}" has rows in the database.`)
      }
    }
  }

  for (const n of order) {
    const def = pl.deferred.get(n)
    if (def && def.size > 0 && !byName.get(n)!.key) {
      throw new Error(`Model ${n} has deferred FK column(s) (${[...def].join(', ')}) and requires an @id or @unique to be seeded.`)
    }
  }

  const file = (n: string) => join(p.data, `${n}.ndjson`)
  const errors: string[] = []
  const plannedCounts = new Map<string, number>()
  for (const n of order) {
    plannedCounts.set(n, await validateFile(byName.get(n)!, file(n), schema, errors))
    if (errors.length >= MAX_ERRORS) break
  }
  if (errors.length > 0) throw new Error(`Invalid ndjson:\n${errors.join('\n')}`)

  if (flags.check) {
    console.log('Seed check (offline validation only; database was not touched):')
    console.log('Insert order:')
    for (const n of order) {
      const def = pl.deferred.get(n)
      const note = def && def.size > 0 ? ` (deferred: ${[...def].join(', ')})` : ''
      console.log(`  ${n}: ${plannedCounts.get(n)} row(s)${note}`)
    }
    console.log('All ndjson files are valid.')
    return
  }

  const url = await readDatabaseUrl(p)
  console.log(`Target: ${describeTarget(url)}`)
  assertStructureMatches(p)

  const { prisma, Prisma, provider } = await openClient(p, schema, url)
  const paramLimit = provider === 'sqlite' ? 900 : 30000
  try {
    await prisma.$transaction(
      async (tx: any) => {
        const d = (n: string) => tx[lowerFirst(n)]

        for (const n of order) {
          const cols = pl.deferred.get(n)
          if (cols && cols.size > 0) {
            await d(n).updateMany({ data: Object.fromEntries([...cols].map((c) => [c, null])) })
          }
        }
        for (const n of [...order].reverse()) await d(n).deleteMany({})

        const later: { n: string; where: Record<string, unknown>; data: Record<string, unknown> }[] = []
        const counts = new Map<string, number>()
        for (const n of order) {
          const m = byName.get(n)!
          const cols = pl.deferred.get(n) ?? new Set<string>()
          const size = Math.max(1, Math.min(1000, Math.floor(paramLimit / Math.max(1, scalarFields(m).length))))
          let batch: Record<string, unknown>[] = []
          let total = 0
          const flush = async () => {
            if (batch.length === 0) return
            await d(n).createMany({ data: batch })
            total += batch.length
            batch = []
          }
          for await (const { row } of readNdjson(file(n))) {
            const data = decodeRow(m, row, Prisma)
            if (cols.size > 0) {
              const patch: Record<string, unknown> = {}
              for (const c of cols) if (data[c] !== null && data[c] !== undefined) patch[c] = data[c]
              if (Object.keys(patch).length > 0) later.push({ n, where: keyWhere(m, data), data: patch })
              for (const c of cols) data[c] = null
            }
            batch.push(data)
            if (batch.length >= size) await flush()
          }
          await flush()
          counts.set(n, total)
        }

        for (const l of later) await d(l.n).update({ where: l.where, data: l.data })

        for (const n of order) {
          const c = await d(n).count()
          if (c !== counts.get(n)) throw new Error(`${n}: row count ${c} does not match ndjson (${counts.get(n)})`)
        }

        if (!flags.dryRun && provider === 'postgresql') {
          for (const n of order) {
            const m = byName.get(n)!
            for (const f of scalarFields(m)) {
              if (f.default !== 'autoincrement()') continue
              const t = quote(m.table)
              const col = f.map ?? f.name
              const c = quote(col)
              await tx.$queryRawUnsafe(
                `SELECT setval(pg_get_serial_sequence(${lit(t)}, ${lit(col)}), COALESCE((SELECT MAX(${c}) FROM ${t}), 1), (SELECT MAX(${c}) IS NOT NULL FROM ${t}))`,
              )
            }
          }
        }

        for (const n of order) console.log(`${n}: ${counts.get(n)} row(s)`)
        if (flags.dryRun) throw new DryRunRollback()
      },
      { timeout: 3_600_000, maxWait: 60_000 },
    )
  } catch (err) {
    if (err instanceof DryRunRollback) {
      console.log('Dry run completed — transaction rolled back, database was not modified.')
      return
    }
    throw err
  } finally {
    await prisma.$disconnect()
  }
  console.log('Seed completed')
}
