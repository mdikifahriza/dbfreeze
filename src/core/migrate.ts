import { execSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import type { DeferredColumns, Row, SnapshotAdapter, TableConfig } from '../types'
import { parsePrismaSchema, diffSchemas, planSchemaChange, applySchemaChange, updateSnapshotAfterSchemaChange, type ParsedPrismaSchema } from './schema-change'
import { commitData, verifyHistory } from './history'
import { hashDbTable, hashNdjsonFile } from './rowset'
import { parseNdjsonLines } from '../codec'

export interface MigrateOptions {
  adapter: SnapshotAdapter
  tables: TableConfig[]
  dataDir: string
  message: string
  prismaSchemaPath?: string
  prismaMigrationsDir?: string
  deferredColumns?: DeferredColumns
  batchSize?: number
  log?: (msg: string) => void
}

export interface MigrateResult {
  created: boolean
  migrationName: string | null
  applied: boolean
  hashMatch: boolean
  opsCount: number
}


export const REQUIRED_PRISMA_VERSION = '7.10.1'

function assertPrismaVersion(cwd: string): void {
  const need = (pkg: string) => {
    let file: string
    try {
      file = require.resolve(`${pkg}/package.json`, { paths: [cwd] })
    } catch {
      throw new Error(`Paket "${pkg}" tidak terpasang. dbfreeze hanya mendukung ${pkg}@${REQUIRED_PRISMA_VERSION}: npm install -D ${pkg}@${REQUIRED_PRISMA_VERSION} --save-exact`)
    }
    const version = JSON.parse(fs.readFileSync(file, 'utf8')).version as string
    if (version !== REQUIRED_PRISMA_VERSION) {
      throw new Error(`${pkg}@${version} terpasang, tetapi dbfreeze hanya mendukung ${pkg}@${REQUIRED_PRISMA_VERSION}.`)
    }
  }
  need('prisma')
  need('@prisma/client')
}

function runPrisma(args: string[], cwd: string): void {
  try {
    execSync(`npx --no-install prisma ${args.join(' ')}`, { cwd, stdio: 'inherit' })
  } catch (err) {
    throw new Error(`prisma CLI gagal: ${args.join(' ')}\n${(err as Error).message}`)
  }
}

function findPrismaMigrationDir(cwd: string): string | null {
  const candidates = [
    path.join(cwd, 'prisma', 'migrations'),
    path.join(cwd, 'migrations'),
  ]
  for (const c of candidates) {
    if (fs.existsSync(c)) return c
  }
  return null
}

function readLatestMigration(migrationsDir: string): { name: string; dir: string } | null {
  if (!fs.existsSync(migrationsDir)) return null
  const entries = fs.readdirSync(migrationsDir).filter((d) => {
    const full = path.join(migrationsDir, d)
    return fs.statSync(full).isDirectory() && /^\d{13}_/.test(d)
  })
  if (entries.length === 0) return null
  entries.sort()
  const name = entries[entries.length - 1]
  return { name, dir: path.join(migrationsDir, name) }
}


export async function runMigrate(options: MigrateOptions): Promise<MigrateResult> {
  const {
    adapter,
    tables,
    dataDir,
    message,
    prismaSchemaPath = path.join(process.cwd(), 'prisma', 'schema.prisma'),
    prismaMigrationsDir = findPrismaMigrationDir(process.cwd()) ?? path.join(process.cwd(), 'prisma', 'migrations'),
    deferredColumns,
    batchSize = 5000,
    log = console.log,
  } = options

  const cwd = process.cwd()

  assertPrismaVersion(cwd)

  const historyValid = await verifyHistory(dataDir)
  if (!historyValid.valid) {
    for (const p of historyValid.problems) log(`❌ ${p}`)
    throw new Error('Riwayat data-history tidak valid. Jalankan `dbfreeze verify` untuk melihat detail, lalu perbaiki sebelum migrate.')
  }

  const manifest = { version: 2, format: 'ndjson', tables: {} as Record<string, { rows: number; sha256: string }> }

  log('🔍 Pemeriksaan awal (M1–M4): riwayat valid dan sinkron.')


  if (!fs.existsSync(prismaSchemaPath)) {
    throw new Error(`schema.prisma tidak ditemukan di ${prismaSchemaPath}`)
  }

  log(`\n📦 Menjalankan \`prisma migrate dev --create-only --name ${message}\`...`)
  runPrisma(['migrate', 'dev', '--create-only', '--name', message], cwd)

  const migration = readLatestMigration(prismaMigrationsDir)
  if (!migration) {
    throw new Error('Tidak dapat menemukan direktori migrasi yang baru dibuat. Periksa output prisma CLI di atas.')
  }
  log(`   ✓ Migrasi dibuat: ${migration.name}`)


  const currentSchemaText = fs.readFileSync(prismaSchemaPath, 'utf8')
  const currentSchema = parsePrismaSchema(currentSchemaText)

  const prevSchemaPath = path.join(dataDir, '.schema-prisma.json')
  let beforeSchema: ParsedPrismaSchema | null = null
  if (fs.existsSync(prevSchemaPath)) {
    beforeSchema = JSON.parse(fs.readFileSync(prevSchemaPath, 'utf8')) as ParsedPrismaSchema
  }

  if (!beforeSchema) {
    fs.mkdirSync(dataDir, { recursive: true })
    fs.writeFileSync(prevSchemaPath, JSON.stringify(currentSchema, null, 2) + '\n')
    log('   ✓ Baseline skema disimpan. Tidak ada perubahan skema untuk diubah di .ndjson.')
  } else {
    const changes = diffSchemas(beforeSchema, currentSchema)
    const plan = planSchemaChange(changes, {})

    log(`\n📋 Perubahan skema terdeteksi: ${changes.length}`)
    for (const c of changes) {
      const ch = c as any
      log(`   - ${ch.kind}: ${ch.table}${ch.column ? `.${ch.column}` : ''}${ch.oldName ? ` → ${ch.newName}` : ''}${ch.oldType ? ` (${ch.oldType} → ${ch.newType})` : ''}`)
    }

    if (plan.blocked.length > 0) {
      log('\n🚫 Diblokir:')
      for (const b of plan.blocked) log(`   - ${b}`)
      throw new Error('Perubahan skema diblokir. Perbaiki schema.prisma lalu coba lagi.')
    }

    if (!plan.canProceed) {
      throw new Error('Tidak dapat melanjutkan — ada perubahan yang diblokir di atas.')
    }

    const currentRows: Record<string, Row[]> = {}
    for (const table of tables) {
      const ndjson = path.join(dataDir, `${table.file}.ndjson`)
      if (fs.existsSync(ndjson)) {
        const raw = fs.readFileSync(ndjson, 'utf8')
        const parsed = parseNdjsonLines(raw, `${table.file}.ndjson`)
        currentRows[table.file] = parsed.map((p: { row: Row }) => p.row)
      }
    }

    const result = await updateSnapshotAfterSchemaChange({
      dataDir,
      tables,
      beforeSchema,
      afterSchema: currentSchema,
      currentRows,
      downDir: path.join(dataDir, 'down'),
      log: (m) => log(`   ${m}`),
    })

    if (!result.plan.canProceed) {
      throw new Error('Tidak dapat menyesuaikan .ndjson — ada perubahan yang diblokir.')
    }

    log(`   ✓ .ndjson disesuaikan: ${result.applied.applied.length} diterapkan, ${result.applied.written.length} file ditulis.`)

    fs.writeFileSync(prevSchemaPath, JSON.stringify(currentSchema, null, 2) + '\n')
  }


  log('\n📝 Menulis riwayat commit...')
  const commitResult = await commitData({
    adapter,
    tables,
    dataDir,
    message,
    deferredColumns,
    batchSize,
    writeSnapshot: false,
    log: (m) => log(`   ${m}`),
  })

  if (commitResult.changed) {
    log(`   ✓ Commit "${message}": ${commitResult.ops.length} operasi data dicatat.`)
  } else {
    log(`   ✓ Tidak ada perubahan data sejak commit terakhir.`)
  }


  log(`\n🚀 Menerapkan migrasi ke database...`)
  runPrisma(['migrate', 'dev'], cwd)
  log(`   ✓ Migrasi diterapkan.`)


  log('\n🔐 Verifikasi hash (M5): database vs .ndjson...')

  const work = async (reader: SnapshotAdapter) => {
    for (const table of tables) {
      const dbHash = await hashDbTable(reader, table.key, batchSize)
      const ndjsonPath = path.join(dataDir, `${table.file}.ndjson`)
      if (!fs.existsSync(ndjsonPath)) {
        throw new Error(`${table.file}.ndjson tidak ditemukan setelah migrasi.`)
      }
      const { hash: fileHash, rows: fileRows } = await hashNdjsonFile(ndjsonPath)
      const match = dbHash === fileHash
      log(`   ${table.file}: DB=${dbHash.slice(0, 12)}... file=${fileHash.slice(0, 12)}... (${fileRows} baris) ${match ? '✓ cocok' : '✗ TIDAK COCOK'}`)
      if (!match) {
        throw new Error(`M5: Hash ${table.file} tidak cocok antara database dan .ndjson setelah migrasi.`)
      }
    }
  }

  if (adapter.readSnapshot) await adapter.readSnapshot(work)
  else await work(adapter)

  log('   ✓ Semua tabel cocok. Hash terverifikasi.')

  return {
    created: true,
    migrationName: migration?.name ?? null,
    applied: true,
    hashMatch: true,
    opsCount: commitResult.ops.length,
  }
}
