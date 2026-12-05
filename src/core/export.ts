import path from 'node:path'
import fs from 'node:fs'
import crypto from 'node:crypto'
import type { Row, SnapshotAdapter, TableConfig } from '../types'
import { encodeRow, serializeRows } from '../codec'
import { assertSafeFileName, hashFile, sha256, writeIfChanged } from '../utils'
import { MANIFEST_FILE, SCHEMA_DOC_FILE, SCHEMA_FILE, readManifest, type Manifest } from './manifest'
import { resolveTables } from './resolve'
import { RowsetHasher } from './rowset'
import { ensureGitattributes } from './gitattributes'
import { buildSchemaJson, buildSchemaMarkdown } from './schema-doc'
import type { DeferredColumns } from '../types'

export interface ExportOptions {
  adapter: SnapshotAdapter
  tables?: TableConfig[]
  dataDir: string
  exclude?: string[]
  only?: string[]
  batchSize?: number
  writeSchemaDoc?: boolean
  deferredColumns?: DeferredColumns
  log?: (msg: string) => void
}

export interface ExportResult {
  changed: number
  unchanged: number
}

interface Written {
  rows: number
  sha: string
  changed: boolean
  columns: Record<string, string[]>
  dbState: string | null
}

async function writeStreaming(
  target: string,
  batches: AsyncIterable<Row[]>,
  hasher: RowsetHasher,
): Promise<{ rows: number; sha: string; changed: boolean }> {
  fs.mkdirSync(path.dirname(target), { recursive: true })
  const tmp = `${target}.tmp-${process.pid}`
  const fd = fs.openSync(tmp, 'w')
  const hash = crypto.createHash('sha256')
  let rows = 0
  try {
    for await (const batch of batches) {
      let chunk = ''
      for (const raw of batch) {
        hasher.add(raw)
        chunk += JSON.stringify(encodeRow(raw)) + '\n'
        rows++
      }
      if (chunk) {
        hash.update(chunk)
        fs.writeSync(fd, chunk)
      }
    }
  } catch (err) {
    fs.closeSync(fd)
    fs.rmSync(tmp, { force: true })
    throw err
  }
  fs.closeSync(fd)

  const sha = hash.digest('hex')
  const previous = fs.existsSync(target) ? await hashFile(target) : null
  if (previous === sha) {
    fs.rmSync(tmp, { force: true })
    return { rows, sha, changed: false }
  }
  fs.renameSync(tmp, target)
  return { rows, sha, changed: true }
}

export async function exportSnapshot(options: ExportOptions): Promise<ExportResult> {
  const { adapter, dataDir, only, batchSize = 5000, writeSchemaDoc = true, log = console.log } = options

  const resolved = await resolveTables({ adapter, tables: options.tables, deferredColumns: options.deferredColumns, exclude: options.exclude, log })
  const allTables = resolved.tables

  const seen = new Set<string>()
  for (const { file } of allTables) {
    assertSafeFileName(file)
    if (seen.has(file)) throw new Error(`Duplicate table file name in config: "${file}"`)
    seen.add(file)
  }

  let tables = allTables
  if (only?.length) {
    const unknown = only.filter((f) => !seen.has(f))
    if (unknown.length) throw new Error(`Partial export: unknown tables: ${unknown.join(', ')}`)
    tables = allTables.filter((t) => only.includes(t.file))
  }

  if (resolved.schema) {
    const sensitive = tables.flatMap((t) =>
      (resolved.schema!.tables[t.key]?.columns ?? [])
        .filter((c) => /password|passwd|secret|token|apikey|api_key|email|phone/i.test(c.name))
        .map((c) => `${t.file}.${c.name}`),
    )
    if (sensitive.length) {
      log(`⚠️  ${sensitive.length} columns look sensitive and are written to the snapshot as-is: ${sensitive.join(', ')}`)
      log('   Do not commit this snapshot to a shared repository.\n')
    }
  }

  fs.mkdirSync(dataDir, { recursive: true })
  if (ensureGitattributes(dataDir)) log('  ✓ .gitattributes (keeps LF line endings so checksums stay stable)')

  const previous = only?.length ? readManifest(dataDir) : null
  if (only?.length && !previous) {
    throw new Error('Partial export needs a previous full snapshot (manifest.json is missing). Run export without --tables first.')
  }
  const manifest: Manifest = {
    version: 2,
    format: 'ndjson',
    ...(resolved.schema ? { dialect: resolved.schema.dialect } : {}),
    tables: { ...(previous?.tables ?? {}) },
  }

  let changed = 0
  let unchanged = 0

  const work = async (reader: SnapshotAdapter) => {
    for (const { key, file } of tables) {
      const schemaTable = resolved.schema?.tables[key]
      const target = path.join(dataDir, `${file}.ndjson`)
      const hasher = new RowsetHasher()

      let written: Written
      if (reader.findBatches && schemaTable?.primaryKey.length) {
        const w = await writeStreaming(target, reader.findBatches(key, batchSize), hasher)
        written = { ...w, columns: {}, dbState: hasher.digest() }
      } else {
        const rows = await reader.findMany(key)
        for (const r of rows) hasher.add(r)
        const { content, rows: count, columns } = serializeRows(rows)
        written = { rows: count, sha: sha256(content), changed: writeIfChanged(target, content), columns, dbState: hasher.digest() }
      }

      const columns = schemaTable
        ? Object.fromEntries(
            schemaTable.columns
              .filter((c) => !c.generated)
              .map((c): [string, string[]] => [c.name, [c.type]])
              .sort((a, b) => (a[0] < b[0] ? -1 : 1)),
          )
        : written.columns

      manifest.tables[file] = {
        rows: written.rows,
        sha256: written.sha,
        columns,
        ...(written.dbState ? { dbState: written.dbState } : {}),
      }

      if (written.changed) {
        changed++
        log(`  ✓ ${file}.ndjson (${written.rows} rows)`)
      } else {
        unchanged++
      }
    }
  }

  if (adapter.readSnapshot) await adapter.readSnapshot(work)
  else await work(adapter)

  if (writeIfChanged(path.join(dataDir, MANIFEST_FILE), JSON.stringify(manifest, null, 2) + '\n')) {
    log(`  ✓ ${MANIFEST_FILE}`)
  }

  if (resolved.schema) {
    const schemaJson = buildSchemaJson(resolved.schema, allTables, resolved.deferredColumns)
    if (writeIfChanged(path.join(dataDir, SCHEMA_FILE), JSON.stringify(schemaJson, null, 2) + '\n')) log(`  ✓ ${SCHEMA_FILE}`)
    if (writeSchemaDoc && writeIfChanged(path.join(dataDir, SCHEMA_DOC_FILE), buildSchemaMarkdown(schemaJson, manifest))) {
      log(`  ✓ ${SCHEMA_DOC_FILE}`)
    }
  }

  log(`\nDone: ${changed} files updated, ${unchanged} unchanged.`)
  return { changed, unchanged }
}
