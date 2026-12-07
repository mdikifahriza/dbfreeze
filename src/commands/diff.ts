import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import type { Row } from '../codec'
import { diffLines, hunks } from '../lib/difftext'
import { readNdjson } from '../lib/ndjson'
import { type Paths, paths } from '../paths'
import { type Model, type Schema, parseSchema } from '../schema'
import { commitDir, readCommits } from './history'

interface Side {
  label: string
  schemaFile: string
  dataDir: string
}

const color = process.stdout.isTTY
const paint = (code: number, s: string) => (color ? `\x1b[${code}m${s}\x1b[0m` : s)

function sideOf(p: Paths, name: string | null): Side {
  if (name === null) return { label: 'working', schemaFile: p.schema, dataDir: p.data }
  const dir = commitDir(p, name)
  return { label: name, schemaFile: join(dir, 'schema.prisma'), dataDir: join(dir, 'data') }
}

function show(v: unknown): string {
  const s = JSON.stringify(v)
  return s.length > 80 ? s.slice(0, 77) + '...' : s
}

function canon(row: Row): string {
  return JSON.stringify(Object.keys(row).sort().map((k) => [k, row[k]]))
}

async function loadKeyed(file: string, m: Model): Promise<Map<string, Row>> {
  const out = new Map<string, Row>()
  if (!existsSync(file)) return out
  for await (const { row } of readNdjson(file)) out.set(JSON.stringify(m.key!.fields.map((f) => row[f])), row)
  return out
}

async function loadBag(file: string): Promise<Map<string, { row: Row; count: number }>> {
  const out = new Map<string, { row: Row; count: number }>()
  if (!existsSync(file)) return out
  for await (const { row } of readNdjson(file)) {
    const c = canon(row)
    const cur = out.get(c)
    if (cur) cur.count++
    else out.set(c, { row, count: 1 })
  }
  return out
}

function tables(dir: string): string[] {
  if (!existsSync(dir)) return []
  const out = new Set<string>()
  for (const f of readdirSync(dir)) {
    if (f.endsWith('.ndjson.gz')) out.add(f.slice(0, -'.ndjson.gz'.length))
    else if (f.endsWith('.ndjson')) out.add(f.slice(0, -'.ndjson'.length))
  }
  return [...out]
}

function ndjsonPath(dir: string, name: string): string {
  const plain = join(dir, `${name}.ndjson`)
  if (existsSync(plain)) return plain
  const gz = join(dir, `${name}.ndjson.gz`)
  return existsSync(gz) ? gz : plain
}

function keyLabel(m: Model, row: Row): string {
  return m.key!.fields.map((f) => `${f}=${show(row[f])}`).join(',')
}

async function diffTable(name: string, model: Model | undefined, l: Side, r: Side) {
  const lf = ndjsonPath(l.dataDir, name)
  const rf = ndjsonPath(r.dataDir, name)
  const lines: string[] = []
  let add = 0
  let del = 0
  let mod = 0

  if (model?.key) {
    const a = await loadKeyed(lf, model)
    const b = await loadKeyed(rf, model)
    for (const [k, rr] of b) {
      const lr = a.get(k)
      if (!lr) {
        add++
        lines.push(paint(32, `  + ${keyLabel(model, rr)}  ${show(rr)}`))
        continue
      }
      const cols = Object.keys(lr).filter((c) => c in rr && JSON.stringify(lr[c]) !== JSON.stringify(rr[c]))
      if (cols.length > 0) {
        mod++
        lines.push(`  ~ ${keyLabel(model, rr)}  ${cols.map((c) => `${c}: ${show(lr[c])} → ${show(rr[c])}`).join(', ')}`)
      }
    }
    for (const [k, lr] of a) {
      if (!b.has(k)) {
        del++
        lines.push(paint(31, `  - ${keyLabel(model, lr)}  ${show(lr)}`))
      }
    }
  } else {
    const a = await loadBag(lf)
    const b = await loadBag(rf)
    for (const [k, rr] of b) {
      const n = rr.count - (a.get(k)?.count ?? 0)
      if (n > 0) {
        add += n
        lines.push(paint(32, `  + ${show(rr.row)}${n > 1 ? ` (x${n})` : ''}`))
      }
    }
    for (const [k, lr] of a) {
      const n = lr.count - (b.get(k)?.count ?? 0)
      if (n > 0) {
        del += n
        lines.push(paint(31, `  - ${show(lr.row)}${n > 1 ? ` (x${n})` : ''}`))
      }
    }
  }
  return { add, del, mod, lines }
}

export async function diffCommand(
  args: string[],
  flags: { tables: string | null; schema: boolean; data: boolean; stat: boolean; limit: number },
): Promise<void> {
  const p = paths()
  let left: Side
  let right: Side
  if (args.length >= 2) {
    left = sideOf(p, args[0])
    right = sideOf(p, args[1])
  } else if (args.length === 1) {
    left = sideOf(p, args[0])
    right = sideOf(p, null)
  } else {
    const commits = readCommits(p)
    if (commits.length === 0) throw new Error('No commits to diff yet')
    left = sideOf(p, commits[commits.length - 1].name)
    right = sideOf(p, null)
  }

  const wantSchema = flags.schema || !flags.data
  const wantData = flags.data || !flags.schema
  let changed = false

  if (wantSchema) {
    const a = existsSync(left.schemaFile) ? readFileSync(left.schemaFile, 'utf8').split(/\r?\n/) : []
    const b = existsSync(right.schemaFile) ? readFileSync(right.schemaFile, 'utf8').split(/\r?\n/) : []
    const out = hunks(diffLines(a, b))
    if (out.length > 0) {
      changed = true
      if (!flags.stat) {
        console.log(paint(1, `--- ${left.label}/schema.prisma`))
        console.log(paint(1, `+++ ${right.label}/schema.prisma`))
        for (const l of out) {
          if (l.startsWith('@@')) console.log(paint(36, l))
          else if (l.startsWith('+')) console.log(paint(32, l))
          else if (l.startsWith('-')) console.log(paint(31, l))
          else console.log(l)
        }
      } else {
        console.log(`schema.prisma: ${out.filter((l) => l.startsWith('+')).length} line(s) added, ${out.filter((l) => l.startsWith('-')).length} removed`)
      }
    }
  }

  if (wantData) {
    const parse = (f: string): Schema | null => (existsSync(f) ? parseSchema(readFileSync(f, 'utf8')) : null)
    const ls = parse(left.schemaFile)
    const rs = parse(right.schemaFile)
    const only = flags.tables ? flags.tables.split(',').map((s) => s.trim()).filter(Boolean) : null
    const names = [...new Set([...tables(left.dataDir), ...tables(right.dataDir)])].sort().filter((n) => !only || only.includes(n))
    for (const name of names) {
      const model = rs?.models.get(name) ?? ls?.models.get(name)
      const r = await diffTable(name, model, left, right)
      if (r.add + r.del + r.mod === 0) continue
      changed = true
      console.log(paint(1, `${name}  +${r.add} -${r.del} ~${r.mod}`))
      if (flags.stat) continue
      for (const l of r.lines.slice(0, flags.limit)) console.log(l)
      if (r.lines.length > flags.limit) console.log(`  ... and ${r.lines.length - flags.limit} more change(s)`)
    }
  }

  if (!changed) console.log('No differences')
}
