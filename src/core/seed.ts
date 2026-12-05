import fs from 'node:fs'
import path from 'node:path'
import type { DeferredColumns, Row, SnapshotAdapter, TableConfig } from '../types'
import { parseNdjsonLines } from '../codec'
import { assertSafeFileName, chunked, readLegacyJson, sha256 } from '../utils'
import { orderTables } from './order'
import { readManifest } from './manifest'
import { resolveTables } from './resolve'

export interface SeedOptions {
  adapter: SnapshotAdapter
  tables?: TableConfig[]
  dataDir: string
  deferredColumns?: DeferredColumns
  chunkSize?: number
  dryRun?: boolean
  onlyTables?: string[]
  log?: (msg: string) => void
}

const MAX_PARAMS_PER_INSERT = 20000

export interface LoadedTable {
  table: TableConfig
  rows: Row[]
  lines: number[]
  sha?: string
}

export interface LoadOptions {
  verify?: boolean
  missingFile?: 'empty' | 'error'
}

export function loadSnapshot(tables: TableConfig[], dataDir: string, log: (m: string) => void, { verify = true, missingFile = 'empty' }: LoadOptions = {}): LoadedTable[] {
  const manifest = readManifest(dataDir)
  if (!manifest && verify) {
    log('⚠️  manifest.json not found — file integrity cannot be verified (old snapshot / never exported).')
  }

  return tables.map((table) => {
    assertSafeFileName(table.file)
    const ndjson = path.join(dataDir, `${table.file}.ndjson`)
    const legacy = path.join(dataDir, `${table.file}.json`)
    const entry = manifest?.tables[table.file]

    if (verify && manifest && !entry) {
      throw new Error(`Table "${table.file}" is in the config but not in manifest.json. Re-run export or fix the config.`)
    }

    if (fs.existsSync(ndjson)) {
      const raw = fs.readFileSync(ndjson)
      const parsed = parseNdjsonLines(raw.toString('utf8'), `${table.file}.ndjson`)
      const rows = parsed.map((p) => p.row)
      if (verify && entry) {
        if (sha256(raw) !== entry.sha256) {
          throw new Error(
            `${table.file}.ndjson does not match the checksum in manifest.json (file changed/corrupted). Seed cancelled, the DB has not been touched. ` +
              'If this file was edited on purpose, use `npx dbfreeze push` (or `npx dbfreeze reseal` and then seed).',
          )
        }
        if (rows.length !== entry.rows) {
          throw new Error(`${table.file}.ndjson has ${rows.length} rows, but the manifest says ${entry.rows}. Seed cancelled, the DB has not been touched.`)
        }
      }
      return { table, rows, lines: parsed.map((p) => p.line), sha: sha256(raw) }
    }

    if (missingFile === 'error') {
      if (fs.existsSync(legacy)) {
        throw new Error(`${table.file}: only the old .json format exists. Run \`npx dbfreeze export\` first to migrate to .ndjson.`)
      }
      throw new Error(
        `${table.file}.ndjson not found in ${dataDir}. To empty the table, create an empty file ${table.file}.ndjson; ` +
          'to skip this table, do not include it in --tables.',
      )
    }

    if (fs.existsSync(legacy)) {
      log(`⚠️  ${table.file}: using the old .json format (no checksum verification). Re-run export to migrate to .ndjson.`)
      return { table, rows: readLegacyJson(legacy), lines: [] }
    }

    if (entry && entry.rows > 0) {
      throw new Error(`${table.file}.ndjson is missing, although the manifest records ${entry.rows} rows. Seed cancelled, the DB has not been touched.`)
    }
    log(`⚠️  ${table.file}: snapshot file not found — the table will be emptied without new content.`)
    return { table, rows: [], lines: [] }
  })
}

function chunkSizeFor(rows: Row[], max: number): number {
  let cols = 1
  for (const r of rows) cols = Math.max(cols, Object.keys(r).length)
  return Math.max(1, Math.min(max, Math.floor(MAX_PARAMS_PER_INSERT / cols)))
}

class CheckRollback extends Error {}

export function assertDeferredKeys(loaded: LoadedTable[], deferredColumns: DeferredColumns, keyColumns: (file: string) => string[] | undefined): void {
  for (const { table, rows } of loaded) {
    const cols = deferredColumns[table.file] ?? []
    if (cols.length === 0) continue
    const pk = keyColumns(table.file) ?? ['id']
    if (rows.some((r) => pk.some((k) => r[k] === undefined || r[k] === null))) {
      throw new Error(`Table "${table.file}" has deferredColumns but some rows have no value for the key column (${pk.join(', ')}) — it cannot be patched.`)
    }
  }
}

export interface ApplyOptions {
  adapter: SnapshotAdapter
  loaded: LoadedTable[]
  deferredColumns: DeferredColumns
  keyColumns: (file: string) => string[] | undefined
  chunkSize: number
  check?: boolean
  beforeTruncate?: (tx: SnapshotAdapter) => Promise<void>
  log: (msg: string) => void
}

export async function applySnapshot({ adapter, loaded, deferredColumns, keyColumns, chunkSize, check = false, beforeTruncate, log }: ApplyOptions): Promise<boolean> {
  const keys = loaded.map((l) => l.table.key)
  try {
    await adapter.transaction(async (tx) => {
      if (beforeTruncate) await beforeTruncate(tx)
      await tx.truncateAll(keys)
      log(`\n🧹 ${keys.length} tables emptied (inside the transaction)`)

      const patches: { key: string; items: { id: string; where?: Row; data: Row }[] }[] = []

      for (const { table, rows: original } of loaded) {
        if (original.length === 0) continue
        let rows = original

        const deferredCols = deferredColumns[table.file] ?? []
        if (deferredCols.length > 0) {
          const pk = keyColumns(table.file)
          const items = rows
            .map((row) => ({
              id: row.id as string,
              where: pk ? Object.fromEntries(pk.map((k) => [k, row[k]])) : undefined,
              data: Object.fromEntries(deferredCols.filter((col) => row[col] != null).map((col) => [col, row[col]])),
            }))
            .filter((item) => Object.keys(item.data).length > 0)
          if (items.length > 0) patches.push({ key: table.key, items })
          rows = rows.map((row) => ({ ...row, ...Object.fromEntries(deferredCols.map((col) => [col, null])) }))
        }

        for (const chunk of chunked(rows, chunkSizeFor(rows, chunkSize))) {
          await tx.insertMany(table.key, chunk)
        }
      }

      for (const { key, items } of patches) {
        for (const { id, where, data } of items) {
          if (where && tx.updateWhere) await tx.updateWhere(key, where, data)
          else await tx.update(key, id, data)
        }
      }

      if (tx.count) {
        for (const { table, rows } of loaded) {
          const actual = await tx.count(table.key)
          if (actual !== rows.length) {
            throw new Error(`Verification failed for "${table.file}": the DB has ${actual} rows, the snapshot has ${rows.length}. Transaction rolled back.`)
          }
        }
      }

      if (check) throw new CheckRollback()
    })
  } catch (err) {
    if (err instanceof CheckRollback) return false
    throw err
  }
  return true
}

export async function resyncSequences(adapter: SnapshotAdapter, keys: string[], log: (msg: string) => void): Promise<void> {
  if (!adapter.resetSequences) return
  try {
    await adapter.resetSequences(keys)
  } catch (err) {
    log(`⚠️  Data is already committed, but syncing the sequence/auto-increment failed: ${(err as Error).message}`)
    log('   New inserts with automatic ids may collide until the sequence is adjusted manually.')
  }
}

export async function seedFromSnapshot({
  adapter,
  tables: configuredTables,
  dataDir,
  deferredColumns: configuredDeferred,
  chunkSize = 1000,
  dryRun = false,
  onlyTables,
  log = console.log,
}: SeedOptions): Promise<void> {
  let only: string[] | undefined
  if (!configuredTables) {
    const manifest = readManifest(dataDir)
    if (!manifest) throw new Error('Without `tables` in the config, seed needs manifest.json to know which tables to restore.')
    only = Object.keys(manifest.tables)
  }
  if (onlyTables?.length) {
    const requested = onlyTables.map((s) => s.trim()).filter(Boolean)
    const base = only ?? configuredTables!.map((t) => t.file)
    const missing = requested.filter((r) => !base.includes(r))
    if (missing.length) throw new Error(`Tables not found in the snapshot: ${missing.join(', ')}`)
    only = requested
  }
  const resolved = await resolveTables({ adapter, tables: configuredTables, deferredColumns: configuredDeferred, only, log })
  const deferredColumns = resolved.deferredColumns

  if (onlyTables?.length) {
    log(`↺ Partial restore — only these tables are touched: ${onlyTables.map((s) => s.trim()).filter(Boolean).join(', ')}`)
    log('   Other tables in the DB are NOT truncated and NOT restored. Their state stays as it is now.')
  } else if (only?.length) {
    log(`   Seed all snapshot tables: ${only.join(', ')}`)
  }

  const ordered = orderTables(resolved.tables)
  const loaded = loadSnapshot(ordered, dataDir, log)

  const keyColumns = (file: string): string[] | undefined => (adapter.updateWhere ? resolved.primaryKeys[file] : undefined)
  assertDeferredKeys(loaded, deferredColumns, keyColumns)

  log(dryRun ? '🔎 DRY RUN — the database will not be changed\n' : '🌱 Starting seed from snapshot\n')
  log('Insert order:')
  for (const { table, rows } of loaded) {
    const d = deferredColumns[table.file]
    log(`  ${table.file}: ${rows.length} rows${d?.length ? ` (deferred: ${d.join(', ')})` : ''}`)
  }
  if (dryRun) {
    log('\n✅ Snapshot is valid. No changes were made to the database.')
    return
  }

  const keys = loaded.map((l) => l.table.key)
  await applySnapshot({ adapter, loaded, deferredColumns, keyColumns, chunkSize, log })

  for (const { table, rows } of loaded) log(`  ✓ ${table.file}: ${rows.length} rows`)

  await resyncSequences(adapter, keys, log)
  log('\n✅ Seed complete.')
}
