import { appendFileSync, copyFileSync, existsSync, mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { encodeRow } from '../codec'
import { sameFile } from '../lib/tree'
import { paths } from '../paths'
import { openClient, readConfig, readDatabaseUrl } from '../runtime'
import { type Model, activeModels, loadSchema, lowerFirst } from '../schema'

const BATCH = 5000

async function dumpModel(reader: any, m: Model, file: string): Promise<number> {
  writeFileSync(file, '')
  const delegate = reader[lowerFirst(m.name)]
  const orderBy = m.key ? m.key.fields.map((f) => ({ [f]: 'asc' })) : undefined
  let skip = 0
  for (;;) {
    const rows: any[] = await delegate.findMany({ skip, take: BATCH, orderBy })
    if (rows.length === 0) break
    appendFileSync(file, rows.map((r) => JSON.stringify(encodeRow(m, r))).join('\n') + '\n')
    skip += rows.length
    if (rows.length < BATCH) break
  }
  return skip
}

async function withSnapshotRead<T>(prisma: any, provider: string, fn: (reader: any) => Promise<T>): Promise<T> {
  if (provider === 'postgresql' || provider === 'mysql') {
    return prisma.$transaction((tx: any) => fn(tx), {
      isolationLevel: 'RepeatableRead',
      timeout: 3_600_000,
      maxWait: 60_000,
    })
  }
  return fn(prisma)
}

export async function exportCommand(flags: { tables: string | null } = { tables: null }): Promise<void> {
  const p = paths()
  const cfg = readConfig(p)
  const schema = loadSchema(p)
  const models = activeModels(schema, cfg.exclude)
  const byName = new Map(models.map((m) => [m.name, m]))

  let targets = models
  const partial = flags.tables !== null
  if (partial) {
    const names = [...new Set(flags.tables!.split(',').map((s) => s.trim()).filter(Boolean))]
    if (names.length === 0) throw new Error('--tables requires at least one model name')
    for (const n of names) {
      if (!byName.has(n)) throw new Error(`--tables: model "${n}" does not exist or is excluded`)
    }
    if (!existsSync(p.baseline)) {
      throw new Error('No existing snapshot found. Run `dbfreeze export` without --tables first')
    }
    if (!sameFile(p.baseline, p.schema)) {
      throw new Error('schema.prisma changed since the last export/migrate. Run `dbfreeze migrate` or `dbfreeze export` without --tables first')
    }
    targets = names.map((n) => byName.get(n)!)
  }

  const { prisma, provider } = await openClient(p, schema, await readDatabaseUrl(p))

  if (partial) {
    const temps: string[] = []
    try {
      await withSnapshotRead(prisma, provider, async (reader) => {
        for (const m of targets) {
          const dest = join(p.data, `${m.name}.ndjson`)
          const tmpFile = dest + '.tmp'
          temps.push(tmpFile)
          const count = await dumpModel(reader, m, tmpFile)
          renameSync(tmpFile, dest)
          console.log(`${m.name}: ${count} row(s)`)
        }
      })
    } finally {
      for (const t of temps) rmSync(t, { force: true })
      await prisma.$disconnect()
    }
    console.log('Done: prisma/dbfreeze/data (partial)')
    return
  }

  const tmp = p.data + '.tmp'
  rmSync(tmp, { recursive: true, force: true })
  mkdirSync(tmp, { recursive: true })
  try {
    await withSnapshotRead(prisma, provider, async (reader) => {
      for (const m of targets) {
        const count = await dumpModel(reader, m, join(tmp, `${m.name}.ndjson`))
        console.log(`${m.name}: ${count} row(s)`)
      }
    })
    copyFileSync(p.schema, join(tmp, '_schema.prisma'))
    rmSync(p.data, { recursive: true, force: true })
    renameSync(tmp, p.data)
  } finally {
    rmSync(tmp, { recursive: true, force: true })
    await prisma.$disconnect()
  }
  console.log('Done: prisma/dbfreeze/data')
}
