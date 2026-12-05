#!/usr/bin/env node
import path from 'node:path'
import fs from 'node:fs'
import type { DbfreezeConfig } from './types'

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
  console.log(`dbfreeze — snapshot export/seed, ORM & DB agnostic

Usage:
  npx dbfreeze init [--db postgres|mysql] [--dir ./data] [--force]
                           Create an initial dbfreeze.config.(ts|cjs).
  npx dbfreeze generate [--schema <path>] [--out <path>]
                           Read schema.prisma and write the table list automatically
  npx dbfreeze export [--tables a,b] [--no-doc]
                           Dump all tables to NDJSON + manifest.json (+ _schema.json, SCHEMA.md
                           if the adapter can read the DB structure). --tables = partial export.
  npx dbfreeze info [--tables a,b]
                           Print the engine, connection, and row count per table (no dump)
  npx dbfreeze doctor      Check the config, the DB connection, and that dataDir is writable
  npx dbfreeze seed       Restore the snapshot back into the DB (one transaction, rolled back on failure)
  npx dbfreeze seed --tables users,posts   Restore only specific tables (partial restore)
                           Note: other tables are NOT truncated and NOT restored
  npx dbfreeze seed --dry-run
                           Validate the snapshot (checksums, insert order) without touching the DB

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

Requires a "dbfreeze.config.ts" (or .js) file in the project root. SQL mode (no ORM, tables read from the DB):

  import { defineConfig, createSqlAdapter, pgClient } from 'dbfreeze'
  import { Pool } from 'pg'

  export default defineConfig({
    adapter: createSqlAdapter({ client: pgClient(new Pool({ connectionString: process.env.DATABASE_URL })) }),
    dataDir: './data',
  })

ORM mode: also set \`tables\` (see \`npx dbfreeze generate\` for Prisma).
`)
}

async function loadConfig(cwd: string): Promise<DbfreezeConfig> {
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
  if (!config.tables && typeof config.adapter.introspect !== 'function') {
    console.error(`❌ ${path.basename(found.file)}: set \`tables\`, or use an adapter that can read the DB structure (createSqlAdapter).`)
    process.exit(1)
  }
  return config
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

  const { readPrismaTables, detectDeferredColumns, detectSensitiveFields } = await import('./introspect/prisma')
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

  const sensitive = detectSensitiveFields(schemaPath)
  if (sensitive.length > 0) {
    console.log(`\n🕶️  ${sensitive.length} columns look sensitive (password/token/secret/email/phone):`)
    for (const f of sensitive) console.log(`  - ${f}`)
    console.log('   The snapshot stores real data. Do not commit it to a shared repository.')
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

async function runInitCommand(cwd: string) {
  const { runInit } = await import('./init')
  const db = flagValue('--db', '')
  if (db && db !== 'postgres' && db !== 'mysql') {
    console.error('❌ --db must be postgres or mysql')
    process.exit(1)
  }
  try {
    const result = runInit({
      cwd,
      dialect: (db || undefined) as 'postgres' | 'mysql' | undefined,
      dataDir: flagValue('--dir', './data'),
      force: process.argv.includes('--force'),
      log: (l) => console.log(l),
    })
    for (const w of result.warnings) console.log(`⚠️  ${w}`)
    console.log('\nNext steps:')
    console.log('  1. Make sure DATABASE_URL is correct (seed OVERWRITES the table contents in that DB)')
    console.log('  2. npx dbfreeze export')
    console.log('  3. npx dbfreeze seed --dry-run')
  } catch (err) {
    console.error('❌', err instanceof Error ? err.message : err)
    process.exit(1)
  }
}

async function runInfoCommand(cwd: string) {
  loadDotEnv(cwd)
  const config = await loadConfig(cwd)
  const adapter = config.adapter
  if (typeof adapter.introspect !== 'function') {
    console.error('❌ The adapter cannot read the DB structure (it needs createSqlAdapter or an adapter that has an introspect() method).')
    process.exit(1)
  }
  try {
    const { MIGRATION_TABLES } = await import('./core/resolve')
    const schema = await adapter.introspect()
    const excluded = new Set([...(config.exclude ?? [])])
    const onlyRaw = flagValue('--tables', '')
    const only = onlyRaw ? new Set(onlyRaw.split(',').map((s) => s.trim()).filter(Boolean)) : null

    const tableNames = Object.keys(schema.tables).filter((n) => !MIGRATION_TABLES.includes(n) && !excluded.has(n)).sort()
    const shown = tableNames.filter((n) => !only || only.has(n))

    console.log(`Engine   : ${schema.dialect}`)
    console.log(`Exclude  : ${[...excluded].length ? [...excluded].join(', ') : '(none)'}`)
    console.log(`Tables   : ${shown.length}${only ? ` (of ${tableNames.length})` : ''}`)

    for (const name of shown) {
      const pk: string[] = (schema.tables as any)[name]?.primaryKey ?? []
      try {
        const rows = typeof adapter.count === 'function' ? await adapter.count(name) : '?'
        console.log(`  - ${name}${pk.length ? ' [PK: ' + pk.join(', ') + ']' : ''} — ${rows} rows`)
      } catch {
        console.log(`  - ${name}${pk.length ? ' [PK: ' + pk.join(', ') + ']' : ''} — (failed to read row count)`)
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
  let config: DbfreezeConfig | null = null
  try {
    config = await loadConfig(cwd)
    add('config', true, 'dbfreeze.config.* found and parsed correctly')
  } catch (err) {
    add('config', false, err instanceof Error ? err.message : String(err))
  }

  if (config) {
    try {
      const { MIGRATION_TABLES } = await import('./core/resolve')
      if (typeof config.adapter.introspect !== 'function') {
        add('introspect', false, 'the adapter has no introspect() method — use createSqlAdapter for a full diagnosis')
      } else {
        const schema = await config.adapter.introspect()
        add('introspect', true, `dialect: ${schema.dialect}, ${Object.keys(schema.tables).length} tables read`)
        const excluded = new Set(config.exclude ?? [])
        const missing = MIGRATION_TABLES.filter((t) => !schema.tables[t])
        add('table_migrations', true, missing.length === MIGRATION_TABLES.length ? 'no rewrite needed' : 'ok')
        if (excluded.size > 0) {
          add('exclude', true, [...excluded].join(', '))
        }
      }
    } catch (err) {
      add('introspect', false, err instanceof Error ? err.message : String(err))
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

    try { config.adapter.close?.() } catch { }
  }

  for (const c of checks) {
    console.log(`${c.ok ? '✓' : '❌'} ${c.label}${c.detail ? ': ' + c.detail : ''}`)
  }
  const bad = checks.filter((c) => !c.ok).length
  process.exit(bad === 0 ? 0 : 1)
}

async function main() {
  const command = process.argv[2]
  if (command !== 'export' && command !== 'seed' && command !== 'generate' && command !== 'init' && command !== 'info' && command !== 'doctor' && command !== 'push' && command !== 'reseal') {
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

  if (command === 'init') {
    await runInitCommand(process.cwd())
    return
  }

  if (command === 'generate') {
    await runGenerate(process.cwd())
    return
  }

  loadDotEnv(process.cwd())
  const config = await loadConfig(process.cwd())
  const { exportSnapshot, seedFromSnapshot, pushFromFiles, resealManifest } = await import('./index')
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
