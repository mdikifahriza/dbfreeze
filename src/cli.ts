#!/usr/bin/env node
import path from 'node:path'
import fs from 'node:fs'
import type { DbfreezeConfig, Row, TableConfig } from './types'
import type { ParsedPrismaSchema } from './index'
import { parseNdjsonLines } from './codec'

const CONFIG_CANDIDATES = [
  'dbfreeze.config.ts',
  'dbfreeze.config.mts',
  'dbfreeze.config.cts',
  'dbfreeze.config.js',
  'dbfreeze.config.cjs',
  'dbfreeze.config.mjs',
]

function findConfig(cwd: string): { file: string; ext: string } | null {
  for (const name of CONFIG_CANDIDATES) {
    const full = path.join(cwd, name)
    if (fs.existsSync(full)) return { file: full, ext: path.extname(name) }
  }
  return null
}

function printUsage() {
  console.log(`dbfreeze — snapshot export/seed for Prisma 7.10.1

Usage:
  npx dbfreeze generate [--schema <path>] [--out <path>]
                           Read schema.prisma and write the table list automatically
  npx dbfreeze export [--tables a,b] [--no-doc]
                           Dump all tables to NDJSON + manifest.json. --tables = partial export.
  npx dbfreeze info [--tables a,b]
                           Print the row count per table (no dump)
  npx dbfreeze doctor      Check the config, the DB connection, and that dataDir is writable
  npx dbfreeze seed       Restore the snapshot back into the DB (one transaction, rolled back on failure)
  npx dbfreeze seed --tables users,posts   Restore only specific tables (partial restore)
                           Note: other tables are NOT truncated and NOT restored
  npx dbfreeze seed --dry-run
                           Validate the snapshot (checksums, insert order) without touching the DB

Track data changes over time (commit history):
  npx dbfreeze commit -m <nama>
                            Bandingkan DB saat ini dengan snapshot terakhir, catat insert/update/delete
                            ke data-history/<timestamp>_<slug>/, lalu perbarui snapshot data/.
                            Tidak menulis apa pun bila tidak ada perubahan.
  npx dbfreeze commit -m <nama> --skip-snapshot
                            Hanya catat riwayat ke data-history/, tidak menimpa .ndjson.
                            Tandai pending — jalankan dbfreeze catchup setelahnya.
  npx dbfreeze catchup      Terapkan perubahan tertinggal: tulis .ndjson dari DB,
                            hapus tanda pending di manifest.
  npx dbfreeze rollback <nama>
                            Kembalikan data ke entri riwayat tertentu dengan membalik
                            semua operasi setelahnya (insert→delete, update→before, delete→insert).
  npx dbfreeze verify       Verifikasi rantai hash semua entri data-history (tidak ada entri yang rusak
                            atau disisipkan di tengah).
  npx dbfreeze status       Cek apakah file .ndjson, database, dan riwayat sinkron.

Adjust snapshot for schema changes (Fase 2):
  npx dbfreeze schema [--apply]
                            Bandingkan schema.prisma dengan snapshot terakhir,
                            tampilkan perubahan kolom/tabel, dan opsi menyesuaikan
                            file .ndjson (hapus/tambah/rename kolom). Tanpa --apply
                            hanya menampilkan rencana (dry-run).

Migrasi lengkap (Fase 3):
  npx dbfreeze migrate -m <nama>
                            Jalankan \`prisma migrate dev --create-only\`, sesuaikan
                            .ndjson dengan perubahan skema, catat riwayat commit,
                            terapkan migrasi ke database, lalu verifikasi hash (M5).

Edit data through files (for AI / manual):
  npx dbfreeze push --check [--tables a,b]
                           Load data/*.ndjson files into the DB inside a transaction, then ALWAYS roll back.
                           Gives real errors from the DB (FK, UNIQUE, NOT NULL) without changing anything.
  npx dbfreeze push [--tables a,b] [--force]
                           Apply your edits of data/*.ndjson to the DB (one transaction), then manifest.json
                           automatically follows the files. Refuses if the DB contents changed since the last
                           export/push (that data would be lost); --force overwrites anyway.
  npx dbfreeze reseal [--tables a,b]
                           Recompute rows/sha256/columns in manifest.json from the files (no DB),
                           so hand-made edits are accepted by \`seed\`.

  Before touching the DB, seed prints the connection target (host/port/database, no credentials).

Default --schema: ./prisma/schema.prisma
Default --out:    ./dbfreeze.tables.generated.ts

Requires a "dbfreeze.config.ts" (or .js) file in the project root:

  import { defineConfig, createPrismaAdapter } from 'dbfreeze'
  import { tables, deferredColumns } from './dbfreeze.tables.generated'
  import { prisma } from './src/db'   // your PrismaClient (prisma 7.10.1)

  export default defineConfig({
    adapter: createPrismaAdapter({ prisma }),
    tables,
    deferredColumns,
    dataDir: './data',
  })

Generate the table list with \`npx dbfreeze generate\`.
`)
}

type LoadedConfig = DbfreezeConfig & { tables: TableConfig[] }

async function loadConfig(cwd: string): Promise<LoadedConfig> {
  const found = findConfig(cwd)
  if (!found) {
    console.error(`❌ Could not find dbfreeze.config.(ts|js) in ${cwd}`)
    printUsage()
    process.exit(1)
  }

  const isTs = found.ext === '.ts' || found.ext === '.mts' || found.ext === '.cts'
  if (isTs) {
    try {
      require('tsx/cjs')
    } catch {
      console.error('❌ The config is a .ts file but the "tsx" package is not installed.')
      console.error('   Run: npm install -D tsx')
      process.exit(1)
    }
  }

  const mod = require(found.file)
  const config: DbfreezeConfig = mod.default ?? mod
  if (!config?.adapter || !config?.dataDir) {
    console.error(`❌ ${path.basename(found.file)} must export { adapter, dataDir }`)
    process.exit(1)
  }
  if (!config.tables) {
    console.error(`❌ ${path.basename(found.file)}: \`tables\` is required. Run \`npx dbfreeze generate\`.`)
    process.exit(1)
  }
  return config as LoadedConfig
}

function flagValue(name: string, fallback: string): string {
  const i = process.argv.indexOf(name)
  return i !== -1 && process.argv[i + 1] ? process.argv[i + 1] : fallback
}

async function runGenerate(cwd: string) {
  const schemaPath = path.resolve(cwd, flagValue('--schema', 'prisma/schema.prisma'))
  const outPath = path.resolve(cwd, flagValue('--out', 'dbfreeze.tables.generated.ts'))

  if (!fs.existsSync(schemaPath)) {
    console.error(`❌ schema.prisma not found at ${schemaPath}`)
    console.error('   Use --schema <path> if it is not located at prisma/schema.prisma')
    process.exit(1)
  }

  const { readPrismaTables, detectDeferredColumns } = await import('./introspect/prisma')
  const tables = readPrismaTables(schemaPath)

  if (tables.length === 0) {
    console.error(`⚠️  No "model" found in ${schemaPath}`)
    process.exit(1)
  }

  const { deferredColumns, warnings } = detectDeferredColumns(schemaPath)

  const content = `// Auto-generated by \`npx dbfreeze generate\` — DO NOT edit manually.
// Source: ${path.relative(cwd, schemaPath)}
// Re-run this command every time schema.prisma changes.

import type { TableConfig, DeferredColumns } from 'dbfreeze'

export const tables: TableConfig[] = ${JSON.stringify(tables, null, 2)}

// dependsOn = parent tables (FK) that must be inserted first; seed orders them automatically.
// FK columns that are part of a circular reference (detected automatically through
// graph analysis of the relations between models — see the README section "Circular FK detection").
// Double-check the result; columns listed here are set to null first on insert, then
// restored after all tables have been loaded.
export const deferredColumns: DeferredColumns = ${JSON.stringify(deferredColumns, null, 2)}
`
  fs.writeFileSync(outPath, content)
  console.log(`✓ ${tables.length} tables written to ${path.relative(cwd, outPath)}`)
  for (const t of tables) console.log(`  - ${t.key} → ${t.file}.ndjson${t.dependsOn?.length ? ` (after: ${t.dependsOn.join(', ')})` : ''}`)

  const deferredCount = Object.keys(deferredColumns).length
  if (deferredCount > 0) {
    console.log(`\n🔁 ${deferredCount} tables with circular FK columns detected:`)
    for (const [table, cols] of Object.entries(deferredColumns)) {
      console.log(`  - ${table}: ${cols.join(', ')}`)
    }
  }
  if (warnings.length > 0) {
    console.log(`\n⚠️  ${warnings.length} warnings:`)
    for (const w of warnings) console.log(`  - ${w}`)
  }
}

function loadDotEnv(cwd: string) {
  const load = (process as any).loadEnvFile as ((p: string) => void) | undefined
  if (!load) return
  for (const f of ['.env', '.env.local']) {
    const p = path.join(cwd, f)
    if (!fs.existsSync(p)) continue
    try {
      const before = { ...process.env }
      load(p)
      Object.assign(process.env, before)
    } catch {
    }
  }
}

function detectSeedTarget() {
  const { parseDatabaseUrl } = require('./core/guard')
  return parseDatabaseUrl(process.env.DATABASE_URL ?? '')
}

async function runInfoCommand(cwd: string) {
  loadDotEnv(cwd)
  const config = await loadConfig(cwd)
  const adapter = config.adapter
  try {
    const excluded = new Set(config.exclude ?? [])
    const onlyRaw = flagValue('--tables', '')
    const only = onlyRaw ? new Set(onlyRaw.split(',').map((s) => s.trim()).filter(Boolean)) : null
    const all = (config.tables ?? []).filter((t) => !excluded.has(t.file))
    const shown = all.filter((t) => !only || only.has(t.file))

    console.log(`Exclude  : ${excluded.size ? [...excluded].join(', ') : '(none)'}`)
    console.log(`Tables   : ${shown.length}${only ? ` (of ${all.length})` : ''}`)

    for (const t of shown) {
      try {
        const rows = typeof adapter.count === 'function' ? await adapter.count(t.key) : (await adapter.findMany(t.key)).length
        console.log(`  - ${t.file} — ${rows} rows`)
      } catch {
        console.log(`  - ${t.file} — (failed to read row count)`)
      }
    }
  } finally {
    await config.adapter.close?.()
  }
}

async function runDoctorCommand(cwd: string) {
  const checks: { label: string; ok: boolean; detail?: string }[] = []
  const add = (label: string, ok: boolean, detail?: string) => checks.push({ label, ok, detail })

  loadDotEnv(cwd)
  let config: LoadedConfig | null = null
  try {
    config = await loadConfig(cwd)
    add('config', true, 'dbfreeze.config.* found and parsed correctly')
  } catch (err) {
    add('config', false, err instanceof Error ? err.message : String(err))
  }

  if (config) {
    try {
      const first = config.tables?.[0]
      if (!first) throw new Error('`tables` is empty')
      const n = typeof config.adapter.count === 'function' ? await config.adapter.count(first.key) : (await config.adapter.findMany(first.key)).length
      add('database', true, `connected, ${first.key}: ${n} rows`)
    } catch (err) {
      add('database', false, err instanceof Error ? err.message : String(err))
    }

    try {
      fs.mkdirSync(path.resolve(cwd, config.dataDir), { recursive: true })
      const probe = path.resolve(cwd, config.dataDir, `.dbfreeze-doctor-${process.pid}`)
      fs.writeFileSync(probe, 'ok')
      fs.unlinkSync(probe)
      add('dataDir', true, `${config.dataDir} is writable`)
    } catch (err) {
      add('dataDir', false, err instanceof Error ? err.message : String(err))
    }

    try { await config.adapter.close?.() } catch { }
  }

  for (const c of checks) {
    console.log(`${c.ok ? '✓' : '❌'} ${c.label}${c.detail ? ': ' + c.detail : ''}`)
  }
  const bad = checks.filter((c) => !c.ok).length
  process.exit(bad === 0 ? 0 : 1)
}

async function main() {
  const command = process.argv[2]
  if (command !== 'export' && command !== 'seed' && command !== 'generate' && command !== 'info' && command !== 'doctor' && command !== 'push' && command !== 'reseal' && command !== 'commit' && command !== 'verify' && command !== 'schema' && command !== 'migrate' && command !== 'status' && command !== 'catchup' && command !== 'rollback') {
    printUsage()
    process.exit(command ? 1 : 0)
  }

  if (command === 'doctor') {
    await runDoctorCommand(process.cwd())
    return
  }

  if (command === 'info') {
    await runInfoCommand(process.cwd())
    return
  }

  if (command === 'generate') {
    await runGenerate(process.cwd())
    return
  }

  if (command === 'verify') {
    loadDotEnv(process.cwd())
    const config = await loadConfig(process.cwd())
    const { verifyHistory } = await import('./index')
    const result = await verifyHistory(config.dataDir)
    if (result.valid) {
      console.log(`✅ History valid: ${result.entries} entry(ies), hash chain intact.`)
    } else {
      console.error(`❌ History invalid: ${result.entries} entry(ies), ${result.problems.length} problem(s):`)
      for (const p of result.problems) console.error(`  - ${p}`)
      process.exit(1)
    }
    return
  }

  if (command === 'schema') {
    const apply = process.argv.includes('--apply')
    const schemaPath = path.resolve(process.cwd(), flagValue('--schema', 'prisma/schema.prisma'))
    if (!fs.existsSync(schemaPath)) {
      console.error(`❌ schema.prisma not found at ${schemaPath}`)
      process.exit(1)
    }
    const config = await loadConfig(process.cwd())
    if (!config.tables) {
      console.error('❌ `tables` is required in dbfreeze.config for schema adjustment. Run `npx dbfreeze generate` first.')
      process.exit(1)
    }
    const { parsePrismaSchema, diffSchemas, planSchemaChange, updateSnapshotAfterSchemaChange } = await import('./index')
    const currentSchema = parsePrismaSchema(fs.readFileSync(schemaPath, 'utf8'))

    const prevSchemaPath = path.join(config.dataDir, '.schema-prisma.json')
    let beforeSchema: ParsedPrismaSchema | null = null
    if (fs.existsSync(prevSchemaPath)) {
      beforeSchema = JSON.parse(fs.readFileSync(prevSchemaPath, 'utf8')) as ParsedPrismaSchema
    }

    if (!beforeSchema) {
      fs.mkdirSync(config.dataDir, { recursive: true })
      fs.writeFileSync(prevSchemaPath, JSON.stringify(currentSchema, null, 2) + '\n')
      console.log(`✅ Schema baseline stored at ${prevSchemaPath}. No previous schema to diff.`)
      return
    }

    const changes = diffSchemas(beforeSchema, currentSchema)
    const plan = planSchemaChange(changes, {})

    console.log(`\n📋 Schema changes detected: ${changes.length}`)
    if (changes.length === 0) {
      console.log('   (no changes)')
    } else {
      for (const raw of changes) {
        const c = raw as any
        console.log(`   - ${c.kind}: ${c.table}${c.column ? `.${c.column}` : ''}${c.oldName ? ` → ${c.newName}` : ''}${c.oldType ? ` (${c.oldType} → ${c.newType})` : ''}`)
      }
    }

    if (plan.blocked.length > 0) {
      console.log(`\n🚫 Blocked (${plan.blocked.length}):`)
      for (const b of plan.blocked) console.log(`   - ${b}`)
    }

    if (!apply) {
      console.log('\n🔍 Dry-run only. Re-run with --apply to adjust .ndjson files.')
      return
    }

    if (!plan.canProceed) {
      console.error('\n❌ Cannot apply — blocked changes above must be resolved first.')
      process.exit(1)
    }

    const currentRows: Record<string, Row[]> = {}
    for (const table of config.tables) {
      const ndjson = path.join(config.dataDir, `${table.file}.ndjson`)
      if (fs.existsSync(ndjson)) {
        const raw = fs.readFileSync(ndjson, 'utf8')
        const parsed = parseNdjsonLines(raw, `${table.file}.ndjson`)
        currentRows[table.file] = parsed.map((p) => p.row)
      }
    }

    const result = await updateSnapshotAfterSchemaChange({
      dataDir: config.dataDir,
      tables: config.tables,
      beforeSchema,
      afterSchema: currentSchema,
      currentRows,
      downDir: path.join(config.dataDir, 'down'),
      log: (m) => console.log(m),
    })

    fs.writeFileSync(prevSchemaPath, JSON.stringify(currentSchema, null, 2) + '\n')
    return
  }

  if (command === 'migrate') {
    const message = flagValue('-m', '')
    if (!message) {
      console.error('❌ -m <nama> is required for migrate')
      process.exit(1)
    }
    loadDotEnv(process.cwd())
    const config = await loadConfig(process.cwd())
    if (!config.tables) {
      console.error('❌ `tables` is required in dbfreeze.config for migrate. Run `npx dbfreeze generate` first.')
      process.exit(1)
    }
    const { runMigrate } = await import('./index')
    await runMigrate({
      adapter: config.adapter,
      tables: config.tables,
      dataDir: config.dataDir,
      message,
      deferredColumns: config.deferredColumns,
      batchSize: config.batchSize,
      log: (m) => console.log(m),
    })
    return
  }

  if (command === 'status') {
    loadDotEnv(process.cwd())
    const config = await loadConfig(process.cwd())
    const { checkStatus, formatStatus } = await import('./index')
    const result = await checkStatus({
      adapter: config.adapter,
      tables: config.tables,
      dataDir: config.dataDir,
      deferredColumns: config.deferredColumns,
      batchSize: config.batchSize,
      log: (m) => console.log(m),
    })
    console.log(formatStatus(result))
    process.exit(result.ok ? 0 : 1)
    return
  }

  if (command === 'catchup') {
    loadDotEnv(process.cwd())
    const config = await loadConfig(process.cwd())
    const { catchup } = await import('./index')
    const result = await catchup({
      adapter: config.adapter,
      tables: config.tables,
      dataDir: config.dataDir,
      batchSize: config.batchSize,
      log: (m) => console.log(m),
    })
    return
  }

  if (command === 'rollback') {
    const targetName = flagValue('-m', '') || process.argv[3]
    if (!targetName) {
      console.error('❌ -m <nama> or positional argument is required for rollback')
      process.exit(1)
    }
    loadDotEnv(process.cwd())
    const config = await loadConfig(process.cwd())
    const { rollbackData } = await import('./index')
    await rollbackData({
      adapter: config.adapter,
      tables: config.tables,
      dataDir: config.dataDir,
      targetName,
      batchSize: config.batchSize,
      log: (m) => console.log(m),
    })
    return
  }

  loadDotEnv(process.cwd())
  const config = await loadConfig(process.cwd())
  const { exportSnapshot, seedFromSnapshot, pushFromFiles, resealManifest, commitData } = await import('./index')
  const { formatTarget } = await import('./core/guard')

  const target = detectSeedTarget()
  if ((command === 'seed' || command === 'push') && target) {
    console.log(`Target: ${formatTarget(target)}\n`)
  }

  try {
    if (command === 'export') {
      const only = flagValue('--tables', '')
      await exportSnapshot({
        adapter: config.adapter,
        tables: config.tables,
        dataDir: config.dataDir,
        exclude: config.exclude,
        deferredColumns: config.deferredColumns,
        batchSize: config.batchSize,
        only: only ? only.split(',').map((x) => x.trim()).filter(Boolean) : undefined,
        writeSchemaDoc: !process.argv.includes('--no-doc'),
      })
    } else if (command === 'reseal') {
      const only = flagValue('--tables', '')
      const res = resealManifest({
        dataDir: config.dataDir,
        files: only ? only.split(',').map((x) => x.trim()).filter(Boolean) : undefined,
        log: (m) => console.log(m),
      })
      console.log(res.updated.length ? `\n✅ Manifest synced: ${res.updated.join(', ')}` : '\n✅ Manifest already matches the files.')
    } else if (command === 'push') {
      const onlyRaw = flagValue('--tables', '')
      await pushFromFiles({
        adapter: config.adapter,
        tables: config.tables,
        dataDir: config.dataDir,
        exclude: config.exclude,
        deferredColumns: config.deferredColumns,
        batchSize: config.batchSize,
        onlyTables: onlyRaw ? onlyRaw.split(',').map((x) => x.trim()).filter(Boolean) : undefined,
        check: process.argv.includes('--check'),
        force: process.argv.includes('--force'),
      })
    } else if (command === 'commit') {
      const message = flagValue('-m', '')
      if (!message) {
        console.error('❌ -m <nama> is required for commit')
        process.exit(1)
      }
      const skipSnapshot = process.argv.includes('--skip-snapshot')
      await commitData({
        adapter: config.adapter,
        tables: config.tables,
        dataDir: config.dataDir,
        message,
        deferredColumns: config.deferredColumns,
        batchSize: config.batchSize,
        writeSnapshot: !skipSnapshot,
        pendingMarker: skipSnapshot,
        log: (m) => console.log(m),
      })
    } else {
      const dryRun = process.argv.includes('--dry-run')
      const onlyRaw = flagValue('--tables', '')
      const onlyTables = onlyRaw ? onlyRaw.split(',').map((x) => x.trim()).filter(Boolean) : undefined
      await seedFromSnapshot({
        adapter: config.adapter,
        tables: config.tables,
        dataDir: config.dataDir,
        deferredColumns: config.deferredColumns,
        dryRun,
        onlyTables,
      })
    }
  } finally {
    await config.adapter.close?.()
  }
}

main().catch((err) => {
  console.error('\n❌ ' + (err instanceof Error ? err.message : String(err)))
  if (process.env.DBFREEZE_DEBUG && err instanceof Error) console.error(err.stack)
  else console.error('   (set DBFREEZE_DEBUG=1 for the stack trace)')
  process.exit(1)
})
