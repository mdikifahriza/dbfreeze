import { accessSync, constants, existsSync } from 'node:fs'
import { basename, join } from 'node:path'
import { readNdjson } from '../lib/ndjson'
import { type Paths, paths } from '../paths'
import {
  ADAPTERS,
  type Config,
  canResolve,
  clientEntry,
  describeTarget,
  findPrismaConfig,
  openClient,
  readConfig,
  readDatabaseUrl,
  structureStatus,
} from '../runtime'
import { type Model, type Schema, activeModels, loadSchema, lowerFirst } from '../schema'
import { dirSize, formatBytes, readCommits } from './history'

interface Check {
  label: string
  ok: boolean
  detail: string
}

async function countNdjsonRows(file: string): Promise<number | null> {
  if (!existsSync(file)) return null
  let count = 0
  for await (const _ of readNdjson(file)) count++
  return count
}

async function printTableStats(p: Paths, models: Model[], exclude: string[], prisma: any | null): Promise<void> {
  console.log(`Exclude  : ${exclude.length > 0 ? exclude.join(', ') : '(none)'}`)
  console.log(`Tables   : ${models.length}`)
  for (const m of models) {
    let localStr: string
    try {
      const local = await countNdjsonRows(join(p.data, `${m.name}.ndjson`))
      localStr = local === null ? 'not exported' : `${local} row(s)`
    } catch {
      localStr = 'invalid ndjson'
    }
    if (!prisma) {
      console.log(`  - ${m.name}: local=${localStr}`)
      continue
    }
    let dbStr: string
    try {
      const n = await prisma[lowerFirst(m.name)].count()
      dbStr = `${n} row(s)`
    } catch {
      dbStr = 'unreadable'
    }
    console.log(`  - ${m.name}: db=${dbStr}, local=${localStr}`)
  }
}

export async function infoCommand(flags: { tables: string | null }): Promise<void> {
  const p = paths()

  if (flags.tables !== null) {
    const names = [...new Set(flags.tables.split(',').map((s) => s.trim()).filter(Boolean))]
    if (names.length === 0) throw new Error('--tables requires at least one model name')
    const cfg = readConfig(p)
    const schema = loadSchema(p)
    const models = activeModels(schema, cfg.exclude)
    const byName = new Map(models.map((m) => [m.name, m]))
    for (const n of names) {
      if (!byName.has(n)) throw new Error(`--tables: model "${n}" does not exist or is excluded`)
    }
    const url = await readDatabaseUrl(p)
    console.log(`Target: ${describeTarget(url)}`)
    const { prisma } = await openClient(p, schema, url)
    try {
      await printTableStats(p, names.map((n) => byName.get(n)!), cfg.exclude, prisma)
    } finally {
      await prisma.$disconnect()
    }
    return
  }

  const checks: Check[] = []
  let schema: Schema | null = null
  let cfg: Config | null = null
  let url: string | null = null
  let clientOk = false
  let adapterOk = false
  let prisma: any | null = null

  try {
    schema = loadSchema(p)
    if (!schema.generator || !schema.generator.output) {
      checks.push({
        label: 'schema.prisma',
        ok: false,
        detail: `${schema.provider}, missing generator { provider = "prisma-client" output = "..." }`,
      })
    } else {
      checks.push({
        label: 'schema.prisma',
        ok: true,
        detail: `${schema.provider}, ${schema.models.size} model(s)`,
      })
    }
  } catch (err) {
    checks.push({ label: 'schema.prisma', ok: false, detail: err instanceof Error ? err.message : String(err) })
  }

  if (schema?.generator?.output) {
    const entry = clientEntry(p, schema)
    clientOk = existsSync(entry)
    checks.push({
      label: 'prisma client',
      ok: clientOk,
      detail: clientOk ? 'ready' : `${entry} missing (run \`npx prisma generate\`)`,
    })
  } else {
    checks.push({ label: 'prisma client', ok: false, detail: 'skipped (generator output not configured)' })
  }

  try {
    const cfgFile = findPrismaConfig(p)
    url = await readDatabaseUrl(p)
    checks.push({
      label: 'prisma.config',
      ok: true,
      detail: `${basename(cfgFile!)} (${describeTarget(url)})`,
    })
  } catch (err) {
    checks.push({ label: 'prisma.config', ok: false, detail: err instanceof Error ? err.message : String(err) })
  }

  if (schema) {
    const pkg = ADAPTERS[schema.provider]
    adapterOk = canResolve(p, pkg)
    checks.push({
      label: 'adapter',
      ok: adapterOk,
      detail: adapterOk ? pkg : `${pkg} is not installed (run \`dbfreeze init\`)`,
    })
  } else {
    checks.push({ label: 'adapter', ok: false, detail: 'skipped (schema.prisma unreadable)' })
  }

  try {
    cfg = readConfig(p)
    accessSync(p.home, constants.W_OK)
    checks.push({ label: 'dbfreeze config', ok: true, detail: 'config.json valid, prisma/dbfreeze/ writable' })
  } catch (err) {
    checks.push({
      label: 'dbfreeze config',
      ok: false,
      detail: err instanceof Error ? err.message : String(err),
    })
  }

  let models: Model[] = []
  if (schema) {
    try {
      models = activeModels(schema, cfg?.exclude ?? [])
    } catch (err) {
      checks.push({ label: 'models', ok: false, detail: err instanceof Error ? err.message : String(err) })
    }
  }

  if (schema && url && clientOk && adapterOk) {
    try {
      const opened = await openClient(p, schema, url)
      prisma = opened.prisma
      if (models.length > 0) await prisma[lowerFirst(models[0].name)].count()
      else await prisma.$connect()
      const st = structureStatus(p)
      if (st.match) {
        checks.push({ label: 'database', ok: true, detail: 'connected, structure matches schema.prisma' })
      } else {
        checks.push({
          label: 'database',
          ok: false,
          detail: st.error ?? 'connected, but structure differs from schema.prisma (run `dbfreeze push`)',
        })
      }
    } catch (err) {
      checks.push({ label: 'database', ok: false, detail: err instanceof Error ? err.message : String(err) })
    }
  } else {
    checks.push({ label: 'database', ok: false, detail: 'skipped (prerequisites failed)' })
  }

  try {
    for (const c of checks) {
      console.log(`${c.ok ? '✓' : '✗'} ${c.label}: ${c.detail}`)
    }

    if (schema && models.length > 0) {
      console.log('')
      await printTableStats(p, models, cfg?.exclude ?? [], prisma)
    }

    const commits = readCommits(p)
    console.log(`History  : ${commits.length} commit(s) (${formatBytes(dirSize(p.history))})`)
  } finally {
    await prisma?.$disconnect()
  }

  if (checks.some((c) => !c.ok)) process.exitCode = 1
}
