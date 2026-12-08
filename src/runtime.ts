import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync, statSync } from 'node:fs'
import { createRequire, registerHooks } from 'node:module'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { type Paths, SCHEMA_REL } from './paths'
import type { Provider, Schema } from './schema'

export const ADAPTERS: Record<Provider, string> = {
  postgresql: '@prisma/adapter-pg',
  mysql: '@prisma/adapter-mariadb',
  sqlite: '@prisma/adapter-better-sqlite3',
}

const CONFIG_FILES = [
  'prisma.config.ts',
  'prisma.config.mts',
  'prisma.config.cts',
  'prisma.config.js',
  'prisma.config.mjs',
  'prisma.config.cjs',
]

export interface Config {
  exclude: string[]
}

export function readConfig(p: Paths): Config {
  if (!existsSync(p.config)) throw new Error('prisma/dbfreeze/config.json does not exist. Run `dbfreeze init`')
  const c = JSON.parse(readFileSync(p.config, 'utf8'))
  if (!Array.isArray(c.exclude) || c.exclude.some((x: unknown) => typeof x !== 'string')) {
    throw new Error('config.json: "exclude" must be an array of model names')
  }
  return { exclude: c.exclude }
}

function requireFromProject(p: Paths): NodeRequire {
  return createRequire(join(p.cwd, 'package.json'))
}

export function canResolve(p: Paths, pkg: string): boolean {
  try {
    requireFromProject(p).resolve(pkg)
    return true
  } catch {
    return false
  }
}

export function runPrisma(p: Paths, args: string[], capture = false) {
  const r = spawnSync('npx', ['prisma', ...args], {
    cwd: p.cwd,
    stdio: capture ? 'pipe' : 'inherit',
    encoding: 'utf8',
    shell: process.platform === 'win32',
  })
  if (r.error) throw r.error
  return { status: r.status ?? 1, stdout: r.stdout ?? '', stderr: r.stderr ?? '' }
}

export function findPrismaConfig(p: Paths): string | null {
  return CONFIG_FILES.map((f) => join(p.cwd, f)).find((f) => existsSync(f)) ?? null
}

function loadDotEnv(cwd: string): void {
  const load = (process as any).loadEnvFile as ((file: string) => void) | undefined
  if (!load) return
  for (const name of ['.env', '.env.local']) {
    const file = join(cwd, name)
    if (!existsSync(file)) continue
    const saved = { ...process.env }
    try {
      load(file)
      Object.assign(process.env, saved)
    } catch {
    }
  }
}

export async function readDatabaseUrl(p: Paths): Promise<string> {
  loadDotEnv(p.cwd)
  const file = findPrismaConfig(p)
  if (!file) throw new Error('prisma.config.* not found at the project root')
  const mod = await import(pathToFileURL(file).href)
  const url = mod.default?.datasource?.url
  if (typeof url !== 'string' || !url) throw new Error(`${file}: datasource.url could not be read as a string`)
  return url
}

export function describeTarget(url: string): string {
  if (url.startsWith('file:')) return url
  try {
    const u = new URL(url)
    return `${u.hostname}${u.port ? ':' + u.port : ''}${u.pathname}`
  } catch {
    return '(unreadable URL)'
  }
}

async function createAdapter(p: Paths, provider: Provider, url: string): Promise<unknown> {
  const pkg = ADAPTERS[provider]
  const req = requireFromProject(p)
  let file: string
  try {
    file = req.resolve(pkg)
  } catch {
    throw new Error(`${pkg} is not installed. Run \`dbfreeze init\``)
  }
  const mod: any = await import(pathToFileURL(file).href)
  if (provider === 'postgresql') return new mod.PrismaPg({ connectionString: url })
  if (provider === 'mysql') {
    const u = new URL(url)
    if (u.search) {
      console.warn(`Warning: MySQL URL query parameters (${u.search}) are not forwarded to @prisma/adapter-mariadb.`)
    }
    return new mod.PrismaMariaDb({
      host: u.hostname,
      port: Number(u.port || 3306),
      user: decodeURIComponent(u.username),
      password: decodeURIComponent(u.password),
      database: decodeURIComponent(u.pathname.slice(1)),
      connectionLimit: 5,
    })
  }
  return new mod.PrismaBetterSqlite3({ url })
}

export interface Client {
  prisma: any
  Prisma: any
  provider: Provider
}

export function clientEntry(p: Paths, schema: Schema): string {
  const g = schema.generator
  if (!g) throw new Error('schema.prisma must have a generator with provider = "prisma-client"')
  if (!g.output) throw new Error('generator "prisma-client" must have output set to a string literal')
  return resolve(dirname(p.schema), g.output, `client.${g.ext}`)
}

const hookedDirs = new Set<string>()
let hookInstalled = false

function ensureRelativeImportHook(entry: string): void {
  const dirUrl = pathToFileURL(dirname(entry)).href + '/'
  if (hookedDirs.has(dirUrl)) return
  hookedDirs.add(dirUrl)
  if (hookInstalled || typeof registerHooks !== 'function') return
  hookInstalled = true
  registerHooks({
    resolve(specifier, context, next) {
      if (context.parentURL && specifier.startsWith('.')) {
        for (const prefix of hookedDirs) {
          if (!context.parentURL.startsWith(prefix)) continue
          const base = resolve(dirname(fileURLToPath(context.parentURL)), specifier)
          for (const cand of [base, `${base}.ts`, `${base}.mts`, `${base}.js`, join(base, 'index.ts'), join(base, 'index.js')]) {
            if (existsSync(cand) && statSync(cand).isFile()) {
              return { url: pathToFileURL(cand).href, shortCircuit: true }
            }
          }
          break
        }
      }
      return next(specifier, context)
    },
  })
}

export async function openClient(p: Paths, schema: Schema, url: string): Promise<Client> {
  const entry = clientEntry(p, schema)
  if (!existsSync(entry)) throw new Error(`${entry} does not exist. Run \`npx prisma generate\``)
  ensureRelativeImportHook(entry)
  const adapter = await createAdapter(p, schema.provider, url)
  const mod: any = await import(pathToFileURL(entry).href)
  return { prisma: new mod.PrismaClient({ adapter }), Prisma: mod.Prisma, provider: schema.provider }
}

export function structureStatus(p: Paths): { match: boolean; error?: string } {
  const r = runPrisma(
    p,
    ['migrate', 'diff', '--from-config-datasource', '--to-schema', SCHEMA_REL, '--exit-code'],
    true,
  )
  if (r.status === 0) return { match: true }
  if (r.status === 2) return { match: false }
  return { match: false, error: `prisma migrate diff failed:\n${r.stderr || r.stdout}` }
}

export function assertStructureMatches(p: Paths): void {
  const s = structureStatus(p)
  if (s.match) return
  if (s.error) throw new Error(s.error)
  throw new Error('Database structure differs from schema.prisma. Run `dbfreeze push` first.')
}
