import fs from 'node:fs'
import path from 'node:path'
import { parseNdjson, serializeRows } from '../codec'
import type { DbSchema } from '../sql/types'
import { sha256, writeIfChanged } from '../utils'
import { MANIFEST_FILE, readManifest, type Manifest, type ManifestTable } from './manifest'

export function listNdjsonTables(dataDir: string): string[] {
  if (!fs.existsSync(dataDir)) return []
  return fs
    .readdirSync(dataDir)
    .filter((f) => f.endsWith('.ndjson') && !f.startsWith('_') && !f.startsWith('.'))
    .map((f) => f.slice(0, -'.ndjson'.length))
    .sort()
}

export interface ResealOptions {
  dataDir: string
  files?: string[]
  schema?: DbSchema
  keyOf?: (file: string) => string
  dbState?: Record<string, string | null | undefined>
  log?: (msg: string) => void
}

export interface ResealResult {
  updated: string[]
  missing: string[]
}

export function resealManifest({ dataDir, files, schema, keyOf = (f) => f, dbState, log = () => {} }: ResealOptions): ResealResult {
  const previous = readManifest(dataDir)
  const manifest: Manifest = {
    version: 2,
    format: 'ndjson',
    ...(schema ? { dialect: schema.dialect } : previous?.dialect ? { dialect: previous.dialect } : {}),
    tables: { ...(previous?.tables ?? {}) },
  }

  const names = files ?? [...new Set([...listNdjsonTables(dataDir), ...Object.keys(previous?.tables ?? {})])]
  const updated: string[] = []
  const missing: string[] = []

  for (const file of names) {
    const target = path.join(dataDir, `${file}.ndjson`)
    if (!fs.existsSync(target)) {
      missing.push(file)
      log(`⚠️  ${file}.ndjson not found — manifest entry left as is.`)
      continue
    }
    const raw = fs.readFileSync(target)
    const rows = parseNdjson(raw.toString('utf8'), `${file}.ndjson`)
    const old: ManifestTable | undefined = manifest.tables[file]

    const schemaTable = schema?.tables[keyOf(file)]
    let columns: Record<string, string[]>
    if (schemaTable) {
      columns = Object.fromEntries(
        schemaTable.columns
          .filter((c) => !c.generated)
          .map((c): [string, string[]] => [c.name, [c.type]])
          .sort((a, b) => (a[0] < b[0] ? -1 : 1)),
      )
    } else {
      const observed = serializeRows(rows).columns
      columns = Object.fromEntries(Object.entries(observed).map(([name, types]) => [name, old?.columns[name] ?? types]))
    }

    const state = dbState && file in dbState ? dbState[file] : old?.dbState
    const entry: ManifestTable = {
      rows: rows.length,
      sha256: sha256(raw),
      columns,
      ...(old?.redacted?.length ? { redacted: old.redacted } : {}),
      ...(state ? { dbState: state } : {}),
    }
    if (JSON.stringify(entry) !== JSON.stringify(old)) updated.push(file)
    manifest.tables[file] = entry
  }

  if (writeIfChanged(path.join(dataDir, MANIFEST_FILE), JSON.stringify(manifest, null, 2) + '\n')) {
    log(`  ✓ ${MANIFEST_FILE} updated (${updated.length ? updated.join(', ') : 'no entry changes'})`)
  }
  return { updated, missing }
}
