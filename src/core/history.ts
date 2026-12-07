import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import type { DeferredColumns, Row, SnapshotAdapter, TableConfig } from '../types'
import { encodeRow, decodeRow, parseNdjsonLines, serializeRows, type SerializedTable } from '../codec'
import { assertSafeFileName, sha256, writeIfChanged } from '../utils'
import { readManifest, type Manifest, type ManifestTable } from './manifest'
import { resolveTables } from './resolve'
import { orderTables } from './order'

export const HISTORY_DIR = 'data-history'
export const META_FILE = 'meta.json'
export const OPS_FILE = 'ops.ndjson'

export interface HistoryOp {
  op: 'insert' | 'update' | 'delete'
  table: string
  key: string
  before?: Row
  after?: Row
}

export interface HistoryMeta {
  version: 1
  type: 'data'
  name: string
  timestamp: string
  parent: string | null
  hash: string
  summary: Record<string, { insert: number; update: number; delete: number }>
  prismaMigration?: string
}

export interface CommitOptions {
  adapter: SnapshotAdapter
  tables: TableConfig[]
  dataDir: string
  message: string
  deferredColumns?: DeferredColumns
  batchSize?: number
  log?: (msg: string) => void
  prismaMigration?: string
  writeSnapshot?: boolean
  pendingMarker?: boolean
}

export interface CommitResult {
  changed: boolean
  entryDir: string
  hash: string
  ops: HistoryOp[]
  summary: Record<string, { insert: number; update: number; delete: number }>
}

export interface VerifyResult {
  valid: boolean
  entries: number
  problems: string[]
}

export interface HistoryEntry {
  meta: HistoryMeta
  ops: HistoryOp[]
  entryDir: string
}

const silent = () => {}

function sortKeysDeep(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(sortKeysDeep)
  if (v !== null && typeof v === 'object') {
    const o = v as Record<string, unknown>
    return Object.fromEntries(
      Object.keys(o)
        .sort()
        .map((k) => [k, sortKeysDeep(o[k])]),
    )
  }
  return v
}

function deepEncodeValue(v: unknown): unknown {
  if (v === null || v === undefined) return null
  if (v instanceof Date) return { $date: v.toISOString() }
  if (v instanceof Uint8Array) return { $bytes: Buffer.from(v).toString('base64') }
  if (typeof v === 'bigint') return { $bigint: v.toString() }
  if (Array.isArray(v)) return v.map(deepEncodeValue)
  if (typeof v === 'object') {
    const o = v as Record<string, unknown>
    const out: Record<string, unknown> = {}
    for (const [k, val] of Object.entries(o)) out[k] = deepEncodeValue(val)
    return out
  }
  return v
}

function encodeOp(op: HistoryOp): Record<string, unknown> {
  const out: Record<string, unknown> = { op: op.op, table: op.table, key: op.key }
  if (op.before !== undefined) out.before = deepEncodeValue(op.before)
  if (op.after !== undefined) out.after = deepEncodeValue(op.after)
  return out
}

function slugify(name: string): string {
  return name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 60) || 'commit'
}

function nowTimestamp(): string {
  const now = new Date()
  const pad = (n: number) => String(n).padStart(2, '0')
  return (
    now.getFullYear() +
    pad(now.getMonth() + 1) +
    pad(now.getDate()) +
    'T' +
    pad(now.getHours()) +
    pad(now.getMinutes()) +
    pad(now.getSeconds())
  )
}

function readNdjsonTable(dir: string, file: string): Row[] {
  const ndjson = path.join(dir, `${file}.ndjson`)
  if (!fs.existsSync(ndjson)) return []
  const raw = fs.readFileSync(ndjson, 'utf8')
  return parseNdjsonLines(raw, `${file}.ndjson`).map((p) => p.row)
}

function writeNdjsonTable(dir: string, file: string, rows: Row[]): void {
  const { content } = serializeRows(rows)
  fs.writeFileSync(path.join(dir, `${file}.ndjson`), content, 'utf8')
}

function loadPreviousSnapshot(dataDir: string, files: string[]): Record<string, Row[]> {
  const state: Record<string, Row[]> = {}
  for (const file of files) {
    state[file] = readNdjsonTable(dataDir, file)
  }
  return state
}

function rowKey(row: Row, keyColumns: string[]): string {
  return keyColumns
    .map((k) => {
      const v = row[k]
      if (v === null || v === undefined) return ''
      if (typeof v === 'bigint') return v.toString()
      if (v instanceof Date) return v.toISOString()
      return String(v)
    })
    .join('|')
}

function computeOps(
  before: Row[],
  after: Row[],
  tableFile: string,
  keyColumns: string[],
): HistoryOp[] {
  const beforeMap = new Map<string, Row>()
  for (const row of before) beforeMap.set(rowKey(row, keyColumns), row)

  const afterMap = new Map<string, Row>()
  for (const row of after) afterMap.set(rowKey(row, keyColumns), row)

  const ops: HistoryOp[] = []

  for (const [key, afterRow] of afterMap) {
    const beforeRow = beforeMap.get(key)
    if (!beforeRow) {
      ops.push({ op: 'insert', table: tableFile, key, after: afterRow })
    } else {
      const beforeCanonical = JSON.stringify(sortKeysDeep(encodeRow(beforeRow)))
      const afterCanonical = JSON.stringify(sortKeysDeep(encodeRow(afterRow)))
      if (beforeCanonical !== afterCanonical) {
        ops.push({ op: 'update', table: tableFile, key, before: beforeRow, after: afterRow })
      }
    }
  }

  for (const [key, beforeRow] of beforeMap) {
    if (!afterMap.has(key)) {
      ops.push({ op: 'delete', table: tableFile, key, before: beforeRow })
    }
  }

  return ops
}

function computeEntryHash(
  parent: string | null,
  metaWithoutHash: Omit<HistoryMeta, 'hash'>,
  opsContent: string,
): string {
  const content = (parent ?? '') + JSON.stringify(metaWithoutHash, Object.keys(metaWithoutHash).sort()) + opsContent
  return sha256(content)
}

function atomicWriteDir(targetDir: string, writeFn: (tmpDir: string) => void): void {
  const tmpDir = `${targetDir}.tmp-${process.pid}`
  if (fs.existsSync(tmpDir)) fs.rmSync(tmpDir, { recursive: true, force: true })
  fs.mkdirSync(tmpDir, { recursive: true })
  try {
    writeFn(tmpDir)
    if (fs.existsSync(targetDir)) fs.rmSync(targetDir, { recursive: true, force: true })
    fs.renameSync(tmpDir, targetDir)
  } catch (err) {
    if (fs.existsSync(tmpDir)) fs.rmSync(tmpDir, { recursive: true, force: true })
    throw err
  }
}

export async function commitData(options: CommitOptions): Promise<CommitResult> {
  const {
    adapter,
    tables,
    dataDir,
    message,
    deferredColumns,
    batchSize = 5000,
    log = console.log,
    prismaMigration,
    writeSnapshot = true,
    pendingMarker = false,
  } = options

  const ts = nowTimestamp()
  const slug = slugify(message)
  const entryName = `${ts}_${slug}`
  const entryDir = path.join(dataDir, HISTORY_DIR, entryName)

  const resolved = await resolveTables({ adapter, tables, deferredColumns, log: silent })
  const primaryKeys = resolved.primaryKeys

  const files = tables.map((t) => t.file)
  const beforeState = loadPreviousSnapshot(dataDir, files)

  const afterState: Record<string, Row[]> = {}
  const allOps: HistoryOp[] = []
  const summary: Record<string, { insert: number; update: number; delete: number }> = {}

  const work = async (reader: SnapshotAdapter) => {
    for (const table of tables) {
      const keyCols = primaryKeys[table.file]?.length ? primaryKeys[table.file] : ['id']
      const beforeRows = beforeState[table.file] ?? []
      const afterRows = await reader.findMany(table.key)
      afterState[table.file] = afterRows

      const ops = computeOps(beforeRows, afterRows, table.file, keyCols)
      allOps.push(...ops)

      summary[table.file] = {
        insert: ops.filter((o) => o.op === 'insert').length,
        update: ops.filter((o) => o.op === 'update').length,
        delete: ops.filter((o) => o.op === 'delete').length,
      }
    }
  }

  if (adapter.readSnapshot) await adapter.readSnapshot(work)
  else await work(adapter)

  const totalOps = allOps.length
  if (totalOps === 0) {
    log('✅ No changes since last commit. Nothing written.')
    return { changed: false, entryDir: '', hash: '', ops: [], summary }
  }

  const opsLines = allOps.map((op) => JSON.stringify(encodeOp(op)))
  const opsContent = opsLines.join('\n') + '\n'

  const historyDir = path.join(dataDir, HISTORY_DIR)
  let parentHash: string | null = null
  if (fs.existsSync(historyDir)) {
    const existing = fs
      .readdirSync(historyDir)
      .filter((d) => fs.statSync(path.join(historyDir, d)).isDirectory())
      .sort()
    if (existing.length > 0) {
      const lastMetaPath = path.join(historyDir, existing[existing.length - 1], META_FILE)
      if (fs.existsSync(lastMetaPath)) {
        const lastMeta = JSON.parse(fs.readFileSync(lastMetaPath, 'utf8')) as HistoryMeta
        parentHash = lastMeta.hash
      }
    }
  }

  const metaWithoutHash: Omit<HistoryMeta, 'hash'> = {
    version: 1,
    type: 'data',
    name: message,
    timestamp: ts,
    parent: parentHash,
    summary,
    ...(prismaMigration ? { prismaMigration } : {}),
  }

  const hash = computeEntryHash(parentHash, metaWithoutHash, opsContent)
  const meta: HistoryMeta = { ...metaWithoutHash, hash }

  atomicWriteDir(entryDir, (tmpDir) => {
    fs.writeFileSync(path.join(tmpDir, META_FILE), JSON.stringify(meta, null, 2) + '\n', 'utf8')
    fs.writeFileSync(path.join(tmpDir, OPS_FILE), opsContent, 'utf8')
  })

  log(`✅ Commit "${message}": ${totalOps} operation(s) → ${HISTORY_DIR}/${entryName}/`)

  const existingManifest = readManifest(dataDir)

  if (writeSnapshot) {
    for (const table of tables) {
      writeNdjsonTable(dataDir, table.file, afterState[table.file])
    }

    const manifest: Manifest = {
      version: 2,
      format: 'ndjson',
      ...(existingManifest?.dialect ? { dialect: existingManifest.dialect } : {}),
      tables: {},
    }
    for (const table of tables) {
      const rows = afterState[table.file]
      const serialized: SerializedTable = serializeRows(rows)
      manifest.tables[table.file] = {
        rows: serialized.rows,
        sha256: sha256(serialized.content),
        columns: serialized.columns,
      }
    }
    writeIfChanged(path.join(dataDir, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n')
  } else if (pendingMarker && existingManifest) {
    const manifestWithPending: Manifest & { pending?: boolean } = {
      ...existingManifest,
      pending: true,
    }
    writeIfChanged(path.join(dataDir, 'manifest.json'), JSON.stringify(manifestWithPending, null, 2) + '\n')
  }

  return { changed: true, entryDir, hash, ops: allOps, summary }
}

export async function verifyHistory(dataDir: string): Promise<VerifyResult> {
  const historyDir = path.join(dataDir, HISTORY_DIR)
  const problems: string[] = []

  if (!fs.existsSync(historyDir)) {
    return { valid: true, entries: 0, problems: [] }
  }

  const entries = fs
    .readdirSync(historyDir)
    .filter((d) => fs.statSync(path.join(historyDir, d)).isDirectory())
    .sort()

  let parentHash: string | null = null

  for (const entryName of entries) {
    const entryDir = path.join(historyDir, entryName)
    const metaPath = path.join(entryDir, META_FILE)
    const opsPath = path.join(entryDir, OPS_FILE)

    if (!fs.existsSync(metaPath)) {
      problems.push(`${entryName}: missing ${META_FILE}`)
      continue
    }
    if (!fs.existsSync(opsPath)) {
      problems.push(`${entryName}: missing ${OPS_FILE}`)
      continue
    }

    const meta = JSON.parse(fs.readFileSync(metaPath, 'utf8')) as HistoryMeta
    const opsContent = fs.readFileSync(opsPath, 'utf8')

    if (meta.parent !== parentHash) {
      problems.push(
        `${entryName}: parent hash mismatch (expected ${parentHash ?? 'null'}, got ${meta.parent ?? 'null'})`,
      )
    }

    const metaWithoutHash: Omit<HistoryMeta, 'hash'> = { ...meta }
    delete (metaWithoutHash as any).hash
    const expectedHash = computeEntryHash(meta.parent, metaWithoutHash, opsContent)
    if (meta.hash !== expectedHash) {
      problems.push(`${entryName}: hash mismatch (expected ${expectedHash}, got ${meta.hash})`)
    }

    parentHash = meta.hash
  }

  return { valid: problems.length === 0, entries: entries.length, problems }
}

export function readHistoryEntries(dataDir: string): HistoryEntry[] {
  const historyDir = path.join(dataDir, HISTORY_DIR)
  if (!fs.existsSync(historyDir)) return []

  const entries = fs
    .readdirSync(historyDir)
    .filter((d) => fs.statSync(path.join(historyDir, d)).isDirectory())
    .sort()

  return entries.map((entryName) => {
    const entryDir = path.join(historyDir, entryName)
    const meta = JSON.parse(fs.readFileSync(path.join(entryDir, META_FILE), 'utf8')) as HistoryMeta
    const opsRaw = fs.readFileSync(path.join(entryDir, OPS_FILE), 'utf8')
    const ops = parseNdjsonLines(opsRaw, `${entryName}/${OPS_FILE}`).map(
      (p) => p.row as unknown as HistoryOp,
    )
    return { meta, ops, entryDir }
  })
}


export interface CatchupOptions {
  adapter: SnapshotAdapter
  tables: TableConfig[]
  dataDir: string
  batchSize?: number
  log?: (msg: string) => void
}

export interface CatchupResult {
  cleared: boolean
  written: string[]
}

export async function catchup(options: CatchupOptions): Promise<CatchupResult> {
  const { adapter, tables, dataDir, batchSize = 5000, log = console.log } = options

  const manifest = readManifest(dataDir)
  if (!manifest) throw new Error('manifest.json not found — run `dbfreeze export` first')
  if (!manifest.pending) {
    log('✅ Tidak ada perubahan tertinggal.')
    return { cleared: false, written: [] }
  }

  const written: string[] = []
  const work = async (reader: SnapshotAdapter) => {
    for (const table of tables) {
      const rows = await reader.findMany(table.key)
      writeNdjsonTable(dataDir, table.file, rows)
      written.push(`${table.file}.ndjson`)
    }
  }

  if (adapter.readSnapshot) await adapter.readSnapshot(work)
  else await work(adapter)

  const manifestWithCleared: Manifest = { ...manifest }
  delete manifestWithCleared.pending

  const tablesWithHash: Record<string, ManifestTable> = {}
  for (const table of tables) {
    const ndjson = path.join(dataDir, `${table.file}.ndjson`)
    if (!fs.existsSync(ndjson)) continue
    const raw = fs.readFileSync(ndjson, 'utf8')
    const sha = crypto.createHash('sha256').update(raw).digest('hex')
    tablesWithHash[table.file] = {
      ...manifest.tables[table.file],
      sha256: sha,
    }
  }
  manifestWithCleared.tables = { ...manifest.tables, ...tablesWithHash }

  writeIfChanged(path.join(dataDir, 'manifest.json'), JSON.stringify(manifestWithCleared, null, 2) + '\n')

  log(`✅ Catch-up selesai: ${written.length} file ditulis, pending flag dihapus.`)

  return { cleared: true, written }
}


export interface RollbackOptions {
  adapter: SnapshotAdapter
  tables: TableConfig[]
  dataDir: string
  targetName: string
  batchSize?: number
  log?: (msg: string) => void
}

export interface RollbackResult {
  targetEntry: string
  reversedOps: number
  written: string[]
}

export async function rollbackData(options: RollbackOptions): Promise<RollbackResult> {
  const { adapter, tables, dataDir, targetName, batchSize = 5000, log = console.log } = options

  const entries = readHistoryEntries(dataDir)
  const targetEntry = entries.find((e) => e.meta.name === targetName)
  if (!targetEntry) {
    const available = entries.map((e) => e.meta.name).join(', ')
    throw new Error(`Entri riwayat "${targetName}" tidak ditemukan. Tersedia: ${available || '(kosong)'}`)
  }

  const targetIndex = entries.indexOf(targetEntry)

  const entriesAfter = entries.slice(targetIndex + 1)
  if (entriesAfter.length > 0) {
    log(`⚠️  Ada ${entriesAfter.length} entri setelah "${targetName}" — akan diabaikan (C4 pengaman).`)
    for (const e of entriesAfter) {
      log(`   ↳ ${e.meta.name} (${e.ops.length} operasi)`)
    }
  }

  const currentState: Record<string, Row[]> = {}
  for (const table of tables) {
    const ndjson = path.join(dataDir, `${table.file}.ndjson`)
    if (fs.existsSync(ndjson)) {
      const raw = fs.readFileSync(ndjson, 'utf8')
      const parsed = parseNdjsonLines(raw, `${table.file}.ndjson`)
      currentState[table.file] = parsed.map((p) => p.row)
    } else {
      currentState[table.file] = []
    }
  }

  const reversedOps: HistoryOp[] = []
  for (let i = entries.length - 1; i > targetIndex; i--) {
    for (const op of entries[i].ops) {
      reversedOps.push(reverseOp(op))
    }
  }

  log(`\n🔄 Membalik ${reversedOps.length} operasi untuk kembali ke "${targetName}"...`)

  const byTable = new Map<string, HistoryOp[]>()
  for (const op of reversedOps) {
    if (!byTable.has(op.table)) byTable.set(op.table, [])
    byTable.get(op.table)!.push(op)
  }

  for (const table of tables) {
    const ops = byTable.get(table.file)
    if (!ops) continue

    const rows = currentState[table.file]
    const keyIndex = new Map<string, number>()
    rows.forEach((row, idx) => {
      const key = row.id ?? row[Object.keys(row)[0]]
      if (key !== undefined) keyIndex.set(String(key), idx)
    })

    for (const op of ops) {
      switch (op.op) {
        case 'delete':
          if (op.key !== undefined && keyIndex.has(op.key)) {
            const idx = keyIndex.get(op.key)!
            rows.splice(idx, 1)
            keyIndex.clear()
            rows.forEach((r, idx2) => {
              const k = r.id ?? r[Object.keys(r)[0]]
              if (k !== undefined) keyIndex.set(String(k), idx2)
            })
          }
          break
        case 'insert':
          if (op.before) {
            rows.push(op.before)
            const key = op.before.id ?? op.before[Object.keys(op.before)[0]]
            if (key !== undefined) keyIndex.set(String(key), rows.length - 1)
          }
          break
        case 'update':
          if (op.after && op.key !== undefined && keyIndex.has(op.key)) {
            const idx = keyIndex.get(op.key)!
            rows[idx] = { ...rows[idx], ...op.after }
          }
          break
      }
    }
    currentState[table.file] = rows
  }

  const work = async (reader: SnapshotAdapter) => {
    const tableKeys = tables.map((t) => t.key)
    await reader.truncateAll(tableKeys)
    for (const table of tables) {
      const rows = currentState[table.file]
      if (rows.length > 0) {
        await reader.insertMany(table.key, rows)
      }
    }
  }

  if (adapter.readSnapshot) await adapter.readSnapshot(work)
  else await work(adapter)

  const written: string[] = []
  for (const table of tables) {
    writeNdjsonTable(dataDir, table.file, currentState[table.file])
    written.push(`${table.file}.ndjson`)
  }

  const existingManifest = readManifest(dataDir)
  if (!existingManifest) throw new Error('manifest.json not found — cannot refresh after rollback')
  const manifestWithRolled: Manifest = { ...existingManifest }
  delete manifestWithRolled.pending

  const tablesWithHash: Record<string, ManifestTable> = {}
  for (const table of tables) {
    const rows = currentState[table.file]
    const { content } = serializeRows(rows)
    const sha = crypto.createHash('sha256').update(content).digest('hex')
    tablesWithHash[table.file] = {
      rows: rows.length,
      sha256: sha,
      columns: Object.fromEntries(
        Object.keys(rows[0] ?? {}).sort().map((k) => [k, ['unknown']])
      ),
    }
  }
  manifestWithRolled.tables = { ...manifestWithRolled.tables, ...tablesWithHash }

  writeIfChanged(path.join(dataDir, 'manifest.json'), JSON.stringify(manifestWithRolled, null, 2) + '\n')

  log(`✅ Rollback selesai: kembali ke "${targetName}".`)

  return { targetEntry: targetEntry.meta.name, reversedOps: reversedOps.length, written }
}

function reverseOp(op: HistoryOp): HistoryOp {
  switch (op.op) {
    case 'insert':
      return { op: 'delete', table: op.table, key: op.key, before: op.after }
    case 'delete':
      return { op: 'insert', table: op.table, key: op.key, after: op.before }
    case 'update':
      return { op: 'update', table: op.table, key: op.key, before: op.after, after: op.before }
    default:
      return op
  }
}
