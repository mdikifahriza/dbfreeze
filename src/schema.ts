import { existsSync, readFileSync } from 'node:fs'
import type { Paths } from './paths'

export const SCALARS = ['String', 'Boolean', 'Int', 'BigInt', 'Float', 'Decimal', 'DateTime', 'Json', 'Bytes']
export const PROVIDERS = ['postgresql', 'mysql', 'sqlite'] as const
export type Provider = (typeof PROVIDERS)[number]

export interface Relation {
  name: string
  fields: string[]
  references: string[]
}

export interface Field {
  name: string
  type: string
  isList: boolean
  optional: boolean
  kind: 'scalar' | 'enum' | 'relation' | 'unsupported'
  default: string | null
  updatedAt: boolean
  map: string | null
  relation: Relation | null
}

export interface Key {
  fields: string[]
  name: string | null
}

export interface Model {
  name: string
  table: string
  fields: Field[]
  key: Key | null
  uniqueKeys: Key[]
}

export interface Generator {
  output: string | null
  ext: string
}

export interface Schema {
  provider: Provider
  generator: Generator | null
  enums: Map<string, Set<string>>
  models: Map<string, Model>
}

export function loadSchema(p: Paths): Schema {
  if (!existsSync(p.schema)) throw new Error('prisma/schema.prisma not found')
  return parseSchema(readFileSync(p.schema, 'utf8'))
}

export function scalarFields(m: Model): Field[] {
  return m.fields.filter((f) => f.kind === 'scalar' || f.kind === 'enum')
}

export function lowerFirst(s: string): string {
  return s.charAt(0).toLowerCase() + s.slice(1)
}

function stripComment(line: string): string {
  let q = false
  for (let i = 0; i < line.length; i++) {
    const c = line[i]
    if (c === '\\' && q) {
      i++
      continue
    }
    if (c === '"') q = !q
    else if (!q && c === '/' && line[i + 1] === '/') return line.slice(0, i)
  }
  return line
}

function delimiterDelta(text: string): { paren: number; bracket: number } {
  let paren = 0
  let bracket = 0
  let q = false
  for (let i = 0; i < text.length; i++) {
    const c = text[i]
    if (c === '\\' && q) {
      i++
      continue
    }
    if (c === '"') {
      q = !q
    } else if (!q) {
      if (c === '(') paren++
      else if (c === ')') paren--
      else if (c === '[') bracket++
      else if (c === ']') bracket--
    }
  }
  return { paren, bracket }
}

function attr(text: string, token: string): string | null {
  const esc = token.replace(/[@]/g, '\\@')
  const m = new RegExp(`(?<![@\\w.])${esc}(?![\\w.])`).exec(text)
  if (!m) return null
  const start = m.index + m[0].length
  if (text[start] !== '(') return ''
  let depth = 0
  let q = false
  for (let j = start; j < text.length; j++) {
    const c = text[j]
    if (c === '\\' && q) {
      j++
      continue
    }
    if (c === '"') q = !q
    else if (!q) {
      if (c === '(') depth++
      else if (c === ')') {
        depth--
        if (depth === 0) return text.slice(start + 1, j)
      }
    }
  }
  throw new Error(`Incomplete attribute ${token}: ${text}`)
}

function list(s: string): string[] {
  return s
    .replace(/\([^)]*\)/g, '')
    .split(',')
    .map((x) => x.trim())
    .filter(Boolean)
}

function str(arg: string | null): string | null {
  if (arg === null) return null
  const m = /^\s*"((?:[^"\\]|\\.)*)"/.exec(arg)
  return m ? m[1] : null
}

function prop(body: string, key: string): string | null {
  const m = new RegExp(`^\\s*${key}\\s*=\\s*(.+?)\\s*$`, 'm').exec(body)
  return m ? m[1] : null
}

function literal(v: string | null): string | null {
  if (v === null) return null
  const m = /^"((?:[^"\\]|\\.)*)"$/.exec(v)
  return m ? m[1] : null
}

interface Block {
  kind: string
  name: string
  lines: string[]
}

function blocks(text: string): Block[] {
  const out: Block[] = []
  let cur: Block | null = null
  let pending = ''
  let parenDepth = 0
  let bracketDepth = 0

  for (const raw of text.split(/\r?\n/)) {
    const line = stripComment(raw).trim()
    if (!cur) {
      const m = /^(model|view|enum|type|datasource|generator)\s+(\w+)\s*\{\s*$/.exec(line)
      if (m) {
        cur = { kind: m[1], name: m[2], lines: [] }
        pending = ''
        parenDepth = 0
        bracketDepth = 0
      }
      continue
    }

    if (line === '}' && parenDepth <= 0 && bracketDepth <= 0) {
      if (pending) cur.lines.push(pending)
      out.push(cur)
      cur = null
      pending = ''
      parenDepth = 0
      bracketDepth = 0
      continue
    }

    if (!line) continue
    pending = pending ? `${pending} ${line}` : line
    const d = delimiterDelta(line)
    parenDepth += d.paren
    bracketDepth += d.bracket
    if (parenDepth <= 0 && bracketDepth <= 0) {
      cur.lines.push(pending)
      pending = ''
      parenDepth = 0
      bracketDepth = 0
    }
  }
  return out
}

export function parseSchema(text: string): Schema {
  const all = blocks(text)

  const ds = all.find((b) => b.kind === 'datasource')
  if (!ds) throw new Error('datasource not found in schema.prisma')
  let provider = literal(prop(ds.lines.join('\n'), 'provider'))
  if (provider === 'postgres') provider = 'postgresql'
  if (!provider || !(PROVIDERS as readonly string[]).includes(provider)) {
    throw new Error(`Provider "${provider}" is not supported (only postgresql, mysql, sqlite)`)
  }

  let generator: Generator | null = null
  for (const b of all.filter((x) => x.kind === 'generator')) {
    const body = b.lines.join('\n')
    if (literal(prop(body, 'provider')) === 'prisma-client') {
      generator = {
        output: literal(prop(body, 'output')),
        ext: literal(prop(body, 'generatedFileExtension')) ?? 'ts',
      }
      break
    }
  }

  const enums = new Map<string, Set<string>>()
  for (const b of all.filter((x) => x.kind === 'enum')) {
    const members = new Set<string>()
    for (const line of b.lines) {
      if (line.startsWith('@@')) continue
      const m = /^([A-Za-z_]\w*)\b/.exec(line)
      if (m) members.add(m[1])
    }
    enums.set(b.name, members)
  }

  const modelBlocks = all.filter((b) => b.kind === 'model')
  const modelNames = new Set(modelBlocks.map((b) => b.name))

  const models = new Map<string, Model>()
  for (const b of modelBlocks) {
    const fields: Field[] = []
    let table = b.name
    let blockId: Key | null = null
    let fieldId: string | null = null
    const uniqueKeys: Key[] = []

    for (const line of b.lines) {
      if (line.startsWith('@@')) {
        const map = str(attr(line, '@@map'))
        if (map) table = map
        const id = attr(line, '@@id')
        if (id !== null && !blockId) {
          const m = /^\s*\[([^\]]*)\]/.exec(id)
          if (m) blockId = { fields: list(m[1]), name: str(/name:\s*("(?:[^"\\]|\\.)*")/.exec(id)?.[1] ?? null) }
        }
        const uq = attr(line, '@@unique')
        if (uq !== null) {
          const m = /^\s*\[([^\]]*)\]/.exec(uq)
          if (m) uniqueKeys.push({ fields: list(m[1]), name: str(/name:\s*("(?:[^"\\]|\\.)*")/.exec(uq)?.[1] ?? null) })
        }
        continue
      }

      const m = /^([A-Za-z_]\w*)\s+([A-Za-z_]\w*)(\([^)]*\))?(\[\])?(\?)?\s*(.*)$/.exec(line)
      if (!m) throw new Error(`Unrecognized line in model ${b.name}: ${line}`)
      const [, name, type, , listMark, optMark, rest] = m

      let kind: Field['kind']
      if (SCALARS.includes(type)) kind = 'scalar'
      else if (enums.has(type)) kind = 'enum'
      else if (modelNames.has(type)) kind = 'relation'
      else if (type === 'Unsupported') kind = 'unsupported'
      else throw new Error(`Unknown type "${type}" on ${b.name}.${name}`)

      let relation: Relation | null = null
      const rel = attr(rest, '@relation')
      if (rel !== null) {
        const f = /fields:\s*\[([^\]]*)\]/.exec(rel)
        const r = /references:\s*\[([^\]]*)\]/.exec(rel)
        const nm = /name:\s*("(?:[^"\\]|\\.)*")/.exec(rel)?.[1] ?? /^\s*("(?:[^"\\]|\\.)*")/.exec(rel)?.[1] ?? null
        relation = { name: str(nm) ?? '', fields: f ? list(f[1]) : [], references: r ? list(r[1]) : [] }
      }

      if (attr(rest, '@id') !== null) fieldId = name
      if (attr(rest, '@unique') !== null) uniqueKeys.push({ fields: [name], name: null })
      const def = attr(rest, '@default')

      fields.push({
        name,
        type,
        isList: listMark === '[]',
        optional: optMark === '?',
        kind,
        default: def === null || def === '' ? null : def.trim(),
        updatedAt: attr(rest, '@updatedAt') !== null,
        map: str(attr(rest, '@map')),
        relation,
      })
    }

    let key: Key | null = null
    if (fieldId) key = { fields: [fieldId], name: null }
    else if (blockId) key = blockId
    else if (uniqueKeys.length > 0) key = uniqueKeys[0]

    models.set(b.name, { name: b.name, table, fields, key, uniqueKeys })
  }

  return { provider: provider as Provider, generator, enums, models }
}

export function keyWhere(m: Model, data: Record<string, unknown>): Record<string, unknown> {
  const k = m.key
  if (!k) throw new Error(`Model ${m.name} has no @id/@unique`)
  if (k.fields.length === 1) return { [k.fields[0]]: data[k.fields[0]] }
  return { [k.name ?? k.fields.join('_')]: Object.fromEntries(k.fields.map((f) => [f, data[f]])) }
}

export function activeModels(schema: Schema, exclude: string[]): Model[] {
  for (const e of exclude) {
    if (!schema.models.has(e)) throw new Error(`exclude: model "${e}" does not exist in schema.prisma`)
  }
  const out = [...schema.models.values()].filter((m) => !exclude.includes(m.name))
  for (const m of out) {
    if (m.fields.some((f) => f.kind === 'unsupported')) {
      throw new Error(`Model ${m.name} has an Unsupported(...) column; add it to exclude in config.json`)
    }
  }
  return out
}
