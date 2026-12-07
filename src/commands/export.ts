import { appendFileSync, copyFileSync, mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { encodeRow } from '../codec'
import { paths } from '../paths'
import { openClient, readConfig, readDatabaseUrl } from '../runtime'
import { activeModels, loadSchema, lowerFirst } from '../schema'

const BATCH = 5000

export async function exportCommand(): Promise<void> {
  const p = paths()
  const cfg = readConfig(p)
  const schema = loadSchema(p)
  const models = activeModels(schema, cfg.exclude)
  const { prisma } = await openClient(p, schema, await readDatabaseUrl(p))

  const tmp = p.data + '.tmp'
  rmSync(tmp, { recursive: true, force: true })
  mkdirSync(tmp, { recursive: true })
  try {
    for (const m of models) {
      const file = join(tmp, `${m.name}.ndjson`)
      writeFileSync(file, '')
      const delegate = prisma[lowerFirst(m.name)]
      const orderBy = m.key ? m.key.fields.map((f) => ({ [f]: 'asc' })) : undefined
      let skip = 0
      for (;;) {
        const rows: any[] = await delegate.findMany({ skip, take: BATCH, orderBy })
        if (rows.length === 0) break
        appendFileSync(file, rows.map((r) => JSON.stringify(encodeRow(m, r))).join('\n') + '\n')
        skip += rows.length
        if (rows.length < BATCH) break
      }
      console.log(`${m.name}: ${skip} row(s)`)
    }
    copyFileSync(p.schema, join(tmp, '_schema.prisma'))
    rmSync(p.data, { recursive: true, force: true })
    renameSync(tmp, p.data)
  } finally {
    rmSync(tmp, { recursive: true, force: true })
    await prisma.$disconnect()
  }
  console.log(`Done: prisma/dbfreeze/data`)
}
