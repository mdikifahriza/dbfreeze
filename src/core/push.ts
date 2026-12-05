import type { DeferredColumns, SnapshotAdapter, TableConfig } from '../types'
import type { DbSchema } from '../sql/types'
import { encodeValue } from '../codec'
import { orderTables } from './order'
import { readManifest } from './manifest'
import { MIGRATION_TABLES, resolveTables } from './resolve'
import { applySnapshot, assertDeferredKeys, loadSnapshot, resyncSequences, type LoadedTable } from './seed'
import { hashDbTable } from './rowset'
import { listNdjsonTables, resealManifest } from './reseal'

export interface PushOptions {
  adapter: SnapshotAdapter
  tables?: TableConfig[]
  dataDir: string
  exclude?: string[]
  deferredColumns?: DeferredColumns
  chunkSize?: number
  onlyTables?: string[]
  check?: boolean
  force?: boolean
  batchSize?: number
  log?: (msg: string) => void
}

export interface PushResult {
  committed: boolean
  check: boolean
  tables: { file: string; rows: number; edited: boolean }[]
}

const MAX_PROBLEMS = 25

function fail(header: string, problems: string[], footer?: string): never {
  const shown = problems.slice(0, MAX_PROBLEMS)
  const more = problems.length > shown.length ? `\n  … and ${problems.length - shown.length} more problems` : ''
  throw new Error(`${header}\n${shown.map((p) => `  - ${p}`).join('\n')}${more}${footer ? `\n${footer}` : ''}`)
}

export function validateRows(loaded: LoadedTable[], schema: DbSchema): string[] {
  const problems: string[] = []
  for (const { table, rows, lines } of loaded) {
    const t = schema.tables[table.key]
    if (!t) {
      problems.push(`${table.file}: table "${table.key}" does not exist in the database`)
      continue
    }
    const cols = new Map(t.columns.map((c) => [c.name, c]))
    const pk = t.primaryKey
    const seen = new Map<string, number>()

    rows.forEach((row, i) => {
      const where = `${table.file}.ndjson line ${lines[i] ?? i + 1}`
      for (const [name, value] of Object.entries(row)) {
        const col = cols.get(name)
        if (!col) {
          problems.push(`${where}: column "${name}" does not exist in the table (known columns: ${t.columns.map((c) => c.name).join(', ')})`)
        } else if (!col.generated && !col.nullable && (value === null || value === undefined)) {
          problems.push(`${where}: column "${name}" is NOT NULL but its value is null`)
        }
      }
      if (pk.length && pk.every((k) => row[k] !== undefined && row[k] !== null)) {
        const id = JSON.stringify(pk.map((k) => encodeValue(row[k])))
        const first = seen.get(id)
        if (first !== undefined) problems.push(`${where}: primary key (${pk.join(', ')}) is the same as line ${first}`)
        else seen.set(id, lines[i] ?? i + 1)
      }
    })
  }
  return problems
}

export async function pushFromFiles({
  adapter,
  tables: configuredTables,
  dataDir,
  exclude,
  deferredColumns: configuredDeferred,
  chunkSize = 1000,
  onlyTables,
  check = false,
  force = false,
  batchSize = 5000,
  log = console.log,
}: PushOptions): Promise<PushResult> {
  const manifest = readManifest(dataDir)

  let only: string[] | undefined
  let known: string[]
  if (configuredTables) {
    known = configuredTables.map((t) => t.file)
  } else {
    const skip = new Set([...MIGRATION_TABLES, ...(exclude ?? [])])
    known = [...new Set([...listNdjsonTables(dataDir), ...Object.keys(manifest?.tables ?? {})])].filter((n) => !skip.has(n)).sort()
    if (known.length === 0) throw new Error(`No .ndjson files found in ${dataDir}. Run \`npx dbfreeze export\` first.`)
    only = known
  }
  if (onlyTables?.length) {
    const requested = onlyTables.map((s) => s.trim()).filter(Boolean)
    const missing = requested.filter((r) => !known.includes(r))
    if (missing.length) throw new Error(`Tables not found in data: ${missing.join(', ')}`)
    only = requested
  }

  const resolved = await resolveTables({ adapter, tables: configuredTables, deferredColumns: configuredDeferred, only, log })
  const ordered = orderTables(only && configuredTables ? resolved.tables.filter((t) => only!.includes(t.file)) : resolved.tables)
  const deferredColumns = resolved.deferredColumns
  const keyOfFile = new Map(ordered.map((t) => [t.file, t.key]))

  const loaded = loadSnapshot(ordered, dataDir, log, { verify: false, missingFile: 'error' })

  const keyColumns = (file: string): string[] | undefined => (adapter.updateWhere ? resolved.primaryKeys[file] : undefined)
  assertDeferredKeys(loaded, deferredColumns, keyColumns)
  if (resolved.schema) {
    const problems = validateRows(loaded, resolved.schema)
    if (problems.length) fail(`${problems.length} problems in the snapshot files. The DB has not been touched.`, problems)
  }

  log(check ? '🔎 PUSH --check — everything is executed, then rolled back. The DB and manifest are unchanged\n' : '⬆️  Push .ndjson files to the database\n')
  log('Insert order:')
  const result: PushResult = { committed: false, check, tables: [] }
  for (const { table, rows, sha } of loaded) {
    const edited = manifest?.tables[table.file]?.sha256 !== sha
    const d = deferredColumns[table.file]
    result.tables.push({ file: table.file, rows: rows.length, edited })
    log(`  ${table.file}: ${rows.length} rows${edited ? ' (differs from manifest)' : ''}${d?.length ? ` (deferred: ${d.join(', ')})` : ''}`)
  }

  const guard = async (tx: SnapshotAdapter) => {
    if (force) return
    const stale: string[] = []
    const unknown: string[] = []
    for (const { table } of loaded) {
      const entry = manifest?.tables[table.file]
      if (entry?.dbState) {
        if ((await hashDbTable(tx, table.key, batchSize)) !== entry.dbState) stale.push(table.file)
      } else if (!entry && tx.count) {
        const n = await tx.count(table.key)
        if (n > 0) stale.push(`${table.file} (new table in the files, but the DB already contains ${n} rows)`)
      } else {
        unknown.push(table.file)
      }
    }
    if (stale.length) {
      throw new Error(
        `The DB differs from the last exported/pushed state: ${stale.join(', ')}.\n` +
          'Push would OVERWRITE those changes (TRUNCATE) and discard them. Options:\n' +
          '  1. Save your edits (commit/stash), run `npx dbfreeze export --tables <table>`, re-apply your edits on top of it, then push.\n' +
          '  2. Use --force if the contents of that DB can safely be discarded.\n' +
          'The DB was not changed.',
      )
    }
    if (unknown.length) {
      throw new Error(
        `Cannot confirm the DB is unchanged for: ${unknown.join(', ')} (manifest.json has not recorded the DB state — the snapshot was made by an older version, or the adapter cannot count rows).\n` +
          'Run `npx dbfreeze export` once first (before editing), or use --force if the DB contents may be overwritten. The DB was not changed.',
      )
    }
  }

  const committed = await applySnapshot({ adapter, loaded, deferredColumns, keyColumns, chunkSize, check, beforeTruncate: guard, log })

  if (!committed) {
    log('\n✅ Check passed: all file contents can be loaded into the DB. Nothing was changed. Run without --check to apply.')
    return result
  }

  result.committed = true
  for (const { table, rows } of loaded) log(`  ✓ ${table.file}: ${rows.length} rows`)

  const keys = loaded.map((l) => l.table.key)
  await resyncSequences(adapter, keys, log)

  const dbState: Record<string, string | null> = {}
  const readState = async (reader: SnapshotAdapter) => {
    for (const { table } of loaded) {
      dbState[table.file] = await hashDbTable(reader, table.key, batchSize)
    }
  }
  try {
    if (adapter.readSnapshot) await adapter.readSnapshot(readState)
    else await readState(adapter)
    resealManifest({
      dataDir,
      files: loaded.map((l) => l.table.file),
      schema: resolved.schema,
      keyOf: (f) => keyOfFile.get(f) ?? f,
      dbState,
      log,
    })
  } catch (err) {
    log(`⚠️  Data is already committed, but updating manifest.json failed: ${(err as Error).message}`)
    log('   Run `npx dbfreeze reseal` to bring it back in sync.')
  }

  log('\n✅ Push complete. manifest.json now matches the files.')
  return result
}
