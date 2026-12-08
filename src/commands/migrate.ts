import { appendFileSync, copyFileSync, existsSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { readNdjson } from '../lib/ndjson'
import { paths } from '../paths'
import { readConfig, runPrisma } from '../runtime'
import { type Field, type Model, type Schema, parseSchema, scalarFields } from '../schema'

const NAME = /^[A-Za-z0-9][A-Za-z0-9_-]*$/
const BATCH = 5000

const same = (v: unknown) => v
const CONVERSIONS: Record<string, (v: unknown) => unknown> = {
  'Int>BigInt': String,
  'Int>Float': same,
  'Int>Decimal': String,
  'Int>String': String,
  'BigInt>Decimal': same,
  'BigInt>String': same,
  'Float>Decimal': String,
  'Float>String': String,
  'Decimal>String': same,
  'Boolean>String': String,
  'DateTime>String': same,
  'enum>String': same,
}

interface Change {
  to: Field
  fn: (v: unknown) => unknown
  nowRequired: boolean
}

interface Step {
  kind: 'create' | 'drop' | 'alter'
  name: string
  added: Field[]
  removed: string[]
  changed: Change[]
}

function converter(model: string, from: Field, to: Field): (v: unknown) => unknown {
  if (from.kind === to.kind && from.type === to.type && from.isList === to.isList) return same
  const fail = () => new Error(`${model}.${to.name}: type change ${from.type}${from.isList ? '[]' : ''} -> ${to.type}${to.isList ? '[]' : ''} is not supported`)
  if (from.isList !== to.isList || to.kind !== 'scalar') throw fail()
  const fn = CONVERSIONS[`${from.kind === 'enum' ? 'enum' : from.type}>${to.type}`]
  if (!fn) throw fail()
  return to.isList ? (v) => (Array.isArray(v) ? v.map(fn) : v) : fn
}

type Resolved = { ok: true; value: unknown } | { ok: false }

function defaultOf(f: Field, index: number): Resolved {
  const d = f.default
  if (d === null) return { ok: false }
  if (d === 'now()') return { ok: true, value: new Date().toISOString() }
  if (d === 'autoincrement()') return { ok: true, value: f.type === 'BigInt' ? String(index + 1) : index + 1 }
  if (d === '[]' && f.isList) return { ok: true, value: [] }
  if (d === 'true' || d === 'false') return { ok: true, value: d === 'true' }
  if (/^-?\d+(\.\d+)?$/.test(d)) return { ok: true, value: f.type === 'BigInt' || f.type === 'Decimal' ? d : Number(d) }
  if (d.startsWith('"')) {
    try {
      const s = JSON.parse(d)
      if (f.type === 'Bytes') return { ok: false }
      return { ok: true, value: f.type === 'Json' ? JSON.parse(s) : s }
    } catch {
      return { ok: false }
    }
  }
  if (f.kind === 'enum' && /^\w+$/.test(d)) return { ok: true, value: d }
  return { ok: false }
}

function fillAdded(model: string, f: Field, index: number): unknown {
  const d = defaultOf(f, index)
  if (d.ok) return d.value
  if (f.optional) return null
  if (f.isList) return []
  throw new Error(
    `${model}.${f.name}: new required column without a computable default on a non-empty table. Add a static @default(...), or make it optional.`,
  )
}

function stepsFor(oldModels: Map<string, Model>, newModels: Map<string, Model>, exclude: Set<string>): Step[] {
  const steps: Step[] = []
  for (const [name, nm] of newModels) {
    if (exclude.has(name)) continue
    const om = oldModels.get(name)
    if (!om) {
      steps.push({ kind: 'create', name, added: [], removed: [], changed: [] })
      continue
    }
    const oldF = new Map(scalarFields(om).map((f) => [f.name, f]))
    const newF = new Map(scalarFields(nm).map((f) => [f.name, f]))
    const step: Step = { kind: 'alter', name, added: [], removed: [], changed: [] }
    for (const [n, f] of newF) {
      const o = oldF.get(n)
      if (!o) {
        step.added.push(f)
        continue
      }
      const typeChanged = o.type !== f.type || o.kind !== f.kind || o.isList !== f.isList
      const nowRequired = o.optional && !f.optional
      if (typeChanged || nowRequired) step.changed.push({ to: f, fn: converter(name, o, f), nowRequired })
    }
    for (const n of oldF.keys()) if (!newF.has(n)) step.removed.push(n)
    if (step.added.length + step.removed.length + step.changed.length > 0) steps.push(step)
  }
  for (const name of oldModels.keys()) {
    if (!newModels.has(name) && !exclude.has(name)) steps.push({ kind: 'drop', name, added: [], removed: [], changed: [] })
  }
  return steps
}

async function checkRemovedEnumValues(model: Model, file: string, newSchema: Schema, shrunkenEnums: Set<string>): Promise<void> {
  if (!existsSync(file)) return
  const enumFields = scalarFields(model).filter((f) => f.kind === 'enum' && shrunkenEnums.has(f.type))
  if (enumFields.length === 0) return
  for await (const { row, line } of readNdjson(file)) {
    for (const f of enumFields) {
      const v = row[f.name]
      if (v === null || v === undefined) continue
      const allowed = newSchema.enums.get(f.type)
      const vals = f.isList && Array.isArray(v) ? v : [v]
      for (const item of vals) {
        if (!allowed?.has(String(item))) {
          throw new Error(`${model.name}:${line} column "${f.name}" has value "${String(item)}", which is no longer in enum ${f.type}`)
        }
      }
    }
  }
}

async function transform(file: string, step: Step, write: boolean): Promise<void> {
  if (!existsSync(file)) return
  const tmp = file + '.tmp'
  let out: string[] = []
  let index = 0
  if (write) writeFileSync(tmp, '')
  for await (const { row, line } of readNdjson(file)) {
    for (const r of step.removed) delete row[r]
    for (const c of step.changed) {
      const v = row[c.to.name]
      if (v === null || v === undefined) {
        if (c.nowRequired) throw new Error(`${step.name}:${line} column "${c.to.name}" was made required but contains null`)
        row[c.to.name] = null
      } else {
        row[c.to.name] = c.fn(v)
      }
    }
    for (const f of step.added) row[f.name] = fillAdded(step.name, f, index)
    index++
    if (write) {
      out.push(JSON.stringify(row))
      if (out.length >= BATCH) {
        appendFileSync(tmp, out.join('\n') + '\n')
        out = []
      }
    }
  }
  if (write) {
    if (out.length > 0) appendFileSync(tmp, out.join('\n') + '\n')
    renameSync(tmp, file)
  }
}

export async function migrateCommand(name: string | undefined): Promise<void> {
  const p = paths()
  if (!name || !NAME.test(name)) throw new Error('Use `dbfreeze migrate <name>` (letters, numbers, underscores, hyphens)')
  if (!existsSync(p.baseline)) throw new Error('No data yet. Run `dbfreeze export` first')

  const exclude = new Set(readConfig(p).exclude)
  const oldSchema = parseSchema(readFileSync(p.baseline, 'utf8'))
  const newSchema = parseSchema(readFileSync(p.schema, 'utf8'))
  const steps = stepsFor(oldSchema.models, newSchema.models, exclude)
  const file = (n: string) => join(p.data, `${n}.ndjson`)

  const shrunkenEnums = new Set<string>()
  for (const [ename, oldMembers] of oldSchema.enums) {
    const nextMembers = newSchema.enums.get(ename)
    if (!nextMembers) continue
    for (const m of oldMembers) {
      if (!nextMembers.has(m)) {
        shrunkenEnums.add(ename)
        break
      }
    }
  }

  for (const s of steps) if (s.kind === 'alter') await transform(file(s.name), s, false)
  if (shrunkenEnums.size > 0) {
    for (const m of newSchema.models.values()) {
      if (!exclude.has(m.name)) await checkRemovedEnumValues(m, file(m.name), newSchema, shrunkenEnums)
    }
  }

  const destructive: string[] = []
  for (const s of steps) {
    const f = file(s.name)
    const hasData = existsSync(f) && statSync(f).size > 0
    if (!hasData) continue
    if (s.kind === 'drop') destructive.push(`drop model ${s.name}`)
    else if (s.removed.length > 0) destructive.push(`${s.name}: drop ${s.removed.join(', ')}`)
  }
  if (destructive.length > 0) {
    console.warn(`Warning: migration will remove snapshot data (${destructive.join('; ')}). Run \`dbfreeze commit\` first if you need a backup.`)
  }

  const before = existsSync(p.migrations) ? readdirSync(p.migrations) : []
  const r = runPrisma(p, ['migrate', 'dev', '--create-only', '--name', name])
  if (r.status !== 0) throw new Error('prisma migrate dev failed or was rejected. ndjson files were not modified')
  const created = (existsSync(p.migrations) ? readdirSync(p.migrations) : []).filter((x) => !before.includes(x))

  for (const s of steps) {
    if (s.kind === 'create') {
      if (!existsSync(file(s.name))) writeFileSync(file(s.name), '')
      console.log(`+ model ${s.name} (empty)`)
    } else if (s.kind === 'drop') {
      rmSync(file(s.name), { force: true })
      console.log(`- model ${s.name} removed`)
    } else {
      await transform(file(s.name), s, true)
      const parts = [
        ...s.added.map((f) => `+${f.name}`),
        ...s.removed.map((n) => `-${n}`),
        ...s.changed.map((c) => `~${c.to.name}`),
      ]
      console.log(`~ ${s.name}: ${parts.join(' ')}`)
    }
  }
  copyFileSync(p.schema, p.baseline)

  console.log(created.length > 0 ? `Migration created: ${created.join(', ')}` : 'No schema changes')
  console.log('Remote database is not touched. Run `dbfreeze commit <name>`, then `dbfreeze push`.')
}
