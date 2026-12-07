import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import type { DeferredColumns, Row, SnapshotAdapter, TableConfig } from '../types'
import { readManifest, type Manifest } from './manifest'
import { resolveTables } from './resolve'
import { verifyHistory } from './history'
import { hashDbTable } from './rowset'

export interface StatusResult {
  ok: boolean
  checks: StatusCheck[]
}

export interface StatusCheck {
  name: string
  ok: boolean
  detail?: string
}

export interface StatusOptions {
  adapter: SnapshotAdapter
  tables: TableConfig[]
  dataDir: string
  deferredColumns?: DeferredColumns
  batchSize?: number
  log?: (msg: string) => void
}

export async function checkStatus(options: StatusOptions): Promise<StatusResult> {
  const {
    adapter,
    tables,
    dataDir,
    deferredColumns,
    batchSize = 5000,
    log = console.log,
  } = options

  const checks: StatusCheck[] = []

  const manifest = readManifest(dataDir)
  if (!manifest) {
    checks.push({ name: 'manifest.json', ok: false, detail: 'not found — run `dbfreeze export` first' })
    return { ok: false, checks }
  }
  checks.push({ name: 'manifest.json', ok: true, detail: `${Object.keys(manifest.tables).length} table(s)` })

  let filesOk = true
  for (const table of tables) {
    const ndjson = path.join(dataDir, `${table.file}.ndjson`)
    if (!fs.existsSync(ndjson)) {
      checks.push({ name: `${table.file}.ndjson`, ok: false, detail: 'file not found' })
      filesOk = false
      continue
    }
    const entry = manifest.tables[table.file]
    if (!entry) {
      checks.push({ name: `${table.file}.ndjson`, ok: false, detail: 'not in manifest' })
      filesOk = false
      continue
    }
    const raw = fs.readFileSync(ndjson, 'utf8')
    const sha = crypto.createHash('sha256').update(raw).digest('hex')
    if (sha !== entry.sha256) {
      checks.push({ name: `${table.file}.ndjson`, ok: false, detail: 'checksum mismatch — file was edited' })
      filesOk = false
    } else {
      checks.push({ name: `${table.file}.ndjson`, ok: true, detail: `${entry.rows} rows` })
    }
  }

  const work = async (reader: SnapshotAdapter) => {
    for (const table of tables) {
      const entry = manifest.tables[table.file]
      if (!entry?.dbState) {
        checks.push({ name: `${table.file} (DB)`, ok: false, detail: 'no dbState in manifest — run `dbfreeze export` once' })
        filesOk = false
        continue
      }
      const dbHash = await hashDbTable(reader, table.key, batchSize)
      if (dbHash !== entry.dbState) {
        checks.push({ name: `${table.file} (DB)`, ok: false, detail: 'DB differs from last exported/pushed state' })
        filesOk = false
      } else {
        checks.push({ name: `${table.file} (DB)`, ok: true, detail: 'sinkron' })
      }
    }
  }

  try {
    if (adapter.readSnapshot) await adapter.readSnapshot(work)
    else await work(adapter)
  } catch (err) {
    checks.push({ name: 'database', ok: false, detail: (err as Error).message })
    filesOk = false
  }

  const historyValid = await verifyHistory(dataDir)
  if (!historyValid.valid) {
    checks.push({ name: 'data-history', ok: false, detail: `${historyValid.problems.length} problem(s)` })
    for (const p of historyValid.problems) checks.push({ name: '  ↳', ok: false, detail: p })
  } else {
    checks.push({ name: 'data-history', ok: true, detail: `${historyValid.entries} entri, rantai hash utuh` })
  }

  if (manifest.tables) {
    const manifestRaw = fs.readFileSync(path.join(dataDir, 'manifest.json'), 'utf8')
    const manifestJson = JSON.parse(manifestRaw) as Manifest & { pending?: boolean }
    if (manifestJson.pending) {
      checks.push({ name: 'pending changes', ok: false, detail: 'ada perubahan tertinggal — jalankan `dbfreeze catchup`' })
      filesOk = false
    } else {
      checks.push({ name: 'pending changes', ok: true, detail: 'tidak ada' })
    }
  }

  const ok = checks.every((c) => c.ok) && filesOk
  return { ok, checks }
}

export function formatStatus(result: StatusResult): string {
  const lines: string[] = []
  lines.push(result.ok ? '✅ Semua sinkron' : '❌ Ada masalah yang perlu diperbaiki')
  lines.push('')
  for (const c of result.checks) {
    const mark = c.ok ? '✓' : '✗'
    lines.push(`  ${mark} ${c.name}${c.detail ? ` — ${c.detail}` : ''}`)
  }
  return lines.join('\n')
}
