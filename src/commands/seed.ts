import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { checkColumns } from '../check'
import { decodeRow } from '../codec'
import { readNdjson } from '../lib/ndjson'
import { plan } from '../order'
import { paths } from '../paths'
import { assertStructureMatches, describeTarget, openClient, readDatabaseUrl } from '../runtime'
import { type Field, type Key, type Model, type Schema, activeModels, keyWhere, loadSchema, lowerFirst, scalarFields } from '../schema'

const MAX_ERRORS = 25
const BASE64 = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/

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

const quote = (s: string) => `"${s.replace(/"/g, '""')}"`
const lit = (s: string) => `'${s.replace(/'/g, "''")}'`

const reason = (e: unknown) => (e instanceof Error ? e.message : String(e)).trim().split('\n').filter(Boolean).slice(-4).join('\n')

export async function seedCommand(flags: { tables: string | null; check: boolean }): Promise<void> {
  const p = paths()
  const schema = loadSchema(p)
  const models = activeModels(schema)
  const pl = plan(models, schema.models)
  const byName = new Map(models.map((m) => [m.name, m]))

  let selected = new Set(pl.order)
  if (flags.tables) {
    selected = new Set(flags.tables.split(',').map((s) => s.trim()).filter(Boolean))
    for (const n of selected) {
      if (!byName.has(n)) throw new Error(`Model "${n}" does not exist`)
    }
    for (const e of pl.edges) {
      if (selected.has(e.to) && !selected.has(e.from)) {
        throw new Error(`${e.from} references ${e.to}. Include ${e.from} in --tables as well`)
      }
    }
  }
  const order = pl.order.filter((n) => selected.has(n))

  const mismatch = await checkColumns(p.data, order.map((n) => byName.get(n)!), !flags.tables)
  if (mismatch.length > 0) throw new Error(`ndjson does not match schema.prisma:\n${mismatch.join('\n')}`)
  if (flags.check) {
    console.log(`OK: tables and columns match (${order.length} table(s))`)
    return
  }

  for (const n of order) {
    const def = pl.deferred.get(n)
    if (def && def.size > 0 && !byName.get(n)!.key) {
      throw new Error(`Model ${n} has deferred FK column(s) (${[...def].join(', ')}) and requires an @id or @unique to be seeded.`)
    }
  }

  const url = await readDatabaseUrl(p)
  console.log(`Target: ${describeTarget(url)}`)
  assertStructureMatches(p)

  const { prisma, Prisma, provider } = await openClient(p, schema, url)
  const paramLimit = provider === 'sqlite' ? 900 : 30000
  const file = (n: string) => join(p.data, `${n}.ndjson`)
  const d = (n: string) => prisma[lowerFirst(n)]

  const truncate = async () => {
    if (order.length === 0) return
    if (provider === 'postgresql') {
      await prisma.$executeRawUnsafe(`TRUNCATE TABLE ${order.map((n) => quote(byName.get(n)!.table)).join(', ')} RESTART IDENTITY`)
      return
    }
    for (const n of order) {
      const cols = pl.deferred.get(n)
      if (cols && cols.size > 0) await d(n).updateMany({ data: Object.fromEntries([...cols].map((c) => [c, null])) })
    }
    for (const n of [...order].reverse()) await d(n).deleteMany({})
  }

  let at = ''
  try {
    await truncate()
    const later: { n: string; line: number; where: Record<string, unknown>; data: Record<string, unknown> }[] = []
    const counts = new Map<string, number>()
    for (const n of order) {
      const m = byName.get(n)!
      const cols = pl.deferred.get(n) ?? new Set<string>()
      const size = Math.max(1, Math.min(1000, Math.floor(paramLimit / Math.max(1, scalarFields(m).length))))
      let batch: { line: number; data: Record<string, unknown> }[] = []
      let total = 0
      const flush = async () => {
        if (batch.length === 0) return
        try {
          await d(n).createMany({ data: batch.map((b) => b.data) })
        } catch (err) {
          // Ulangi satu per satu untuk menemukan barisnya. Tabel akan di-truncate lagi.
          for (const b of batch) {
            at = `${n} line ${b.line}`
            await d(n).createMany({ data: [b.data] })
          }
          at = n
          throw err
        }
        total += batch.length
        batch = []
      }
      at = n
      for await (const { row, line } of readNdjson(file(n))) {
        at = `${n} line ${line}`
        const data = decodeRow(m, row, Prisma)
        if (cols.size > 0) {
          const patch: Record<string, unknown> = {}
          for (const c of cols) if (data[c] !== null && data[c] !== undefined) patch[c] = data[c]
          if (Object.keys(patch).length > 0) later.push({ n, line, where: keyWhere(m, data), data: patch })
          for (const c of cols) data[c] = null
        }
        batch.push({ line, data })
        at = n
        if (batch.length >= size) await flush()
      }
      await flush()
      counts.set(n, total)
    }

    for (const l of later) {
      at = `${l.n} line ${l.line}`
      await d(l.n).update({ where: l.where, data: l.data })
    }

    if (provider === 'postgresql') {
      for (const n of order) {
        at = n
        const m = byName.get(n)!
        for (const f of scalarFields(m)) {
          if (f.default !== 'autoincrement()') continue
          const t = quote(m.table)
          const col = f.map ?? f.name
          const c = quote(col)
          await prisma.$queryRawUnsafe(
            `SELECT setval(pg_get_serial_sequence(${lit(t)}, ${lit(col)}), COALESCE((SELECT MAX(${c}) FROM ${t}), 1), (SELECT MAX(${c}) IS NOT NULL FROM ${t}))`,
          )
        }
      }
    }

    for (const n of order) console.log(`${n}: ${counts.get(n)} row(s)`)
    console.log('Seed completed')
  } catch (err) {
    let after = 'Tables were truncated again. Fix the ndjson, then run seed again.'
    try {
      await truncate()
    } catch (e) {
      after = `Truncate after the error ALSO failed, tables may be partially filled: ${reason(e)}`
    }
    // Penjelasan nilai yang salah (tipe, null, enum, id dobel) dari isi ndjson.
    const details: string[] = []
    for (const n of order) {
      if (!existsSync(file(n))) continue
      try {
        await validateFile(byName.get(n)!, file(n), schema, details)
      } catch (e) {
        details.push(reason(e))
      }
      if (details.length >= MAX_ERRORS) break
    }
    const what = details.length > 0 ? details.join('\n') : `${at}: ${reason(err)}`
    throw new Error(`seed failed\n${what}\n${after}`)
  } finally {
    await prisma.$disconnect()
  }
}
