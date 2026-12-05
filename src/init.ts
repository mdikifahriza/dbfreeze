import fs from 'node:fs'
import path from 'node:path'
import { ensureGitattributes } from './core/gitattributes'

export type InitDialect = 'postgres' | 'mysql'
export type ConfigFlavor = 'ts' | 'cjs'

export interface InitOptions {
  cwd: string
  dialect?: InitDialect
  dataDir?: string
  force?: boolean
  log?: (line: string) => void
}

export interface InitResult {
  configFile: string
  dialect: InitDialect
  flavor: ConfigFlavor
  warnings: string[]
}

interface PkgJson {
  type?: string
  dependencies?: Record<string, string>
  devDependencies?: Record<string, string>
}

function readPkg(cwd: string): PkgJson {
  try {
    return JSON.parse(fs.readFileSync(path.join(cwd, 'package.json'), 'utf8')) as PkgJson
  } catch {
    return {}
  }
}

function hasDep(pkg: PkgJson, name: string): boolean {
  return !!(pkg.dependencies?.[name] || pkg.devDependencies?.[name])
}

export function parseEnvUrl(text: string): string | null {
  const m = text.match(/^\s*(?:export\s+)?DATABASE_URL\s*=\s*(.+?)\s*$/m)
  if (!m) return null
  return m[1].replace(/^['"]|['"]$/g, '')
}

export function dialectFromUrl(url: string | null | undefined): InitDialect | null {
  if (!url) return null
  if (/^postgres(ql)?:/i.test(url)) return 'postgres'
  if (/^mysql2?:/i.test(url) || /^mariadb:/i.test(url)) return 'mysql'
  return null
}

export function detectDialect(cwd: string, explicit?: InitDialect): InitDialect | null {
  if (explicit) return explicit
  const pkg = readPkg(cwd)
  const pg = hasDep(pkg, 'pg')
  const my = hasDep(pkg, 'mysql2')
  if (pg && !my) return 'postgres'
  if (my && !pg) return 'mysql'
  const urls: Array<string | null> = [process.env.DATABASE_URL ?? null]
  for (const f of ['.env', '.env.local', '.env.development']) {
    const p = path.join(cwd, f)
    if (fs.existsSync(p)) urls.push(parseEnvUrl(fs.readFileSync(p, 'utf8')))
  }
  for (const u of urls) {
    const d = dialectFromUrl(u)
    if (d) return d
  }
  return null
}

export function detectFlavor(cwd: string): ConfigFlavor {
  const pkg = readPkg(cwd)
  if (fs.existsSync(path.join(cwd, 'tsconfig.json')) || hasDep(pkg, 'typescript') || hasDep(pkg, 'tsx')) return 'ts'
  return 'cjs'
}

export function renderConfig(dialect: InitDialect, flavor: ConfigFlavor, dataDir: string): string {
  const pg = dialect === 'postgres'
  const factory = pg ? 'pgClient' : 'mysql2Client'
  const pool = pg
    ? `new Pool({ connectionString: process.env.DATABASE_URL })`
    : `mysql.createPool({ uri: process.env.DATABASE_URL, charset: 'utf8mb4' })`
  const body = `  adapter: createSqlAdapter({ client: ${factory}(${pool}) }),
  dataDir: ${JSON.stringify(dataDir)},
  // Empty = all tables (except migration tables such as _prisma_migrations). Fill in to skip tables:
  exclude: [],
  // The snapshot contains REAL DATA. Before committing to git, mask sensitive columns:
  // redactSalt: process.env.DBFREEZE_SALT,
  // redact: { users: { email: 'fake-email', password_hash: 'hash' } },`

  if (flavor === 'ts') {
    return `import { defineConfig, createSqlAdapter, ${factory} } from 'dbfreeze'
${pg ? `import { Pool } from 'pg'` : `import mysql from 'mysql2/promise'`}

export default defineConfig({
${body}
})
`
  }
  return `const { defineConfig, createSqlAdapter, ${factory} } = require('dbfreeze')
${pg ? `const { Pool } = require('pg')` : `const mysql = require('mysql2/promise')`}

module.exports = defineConfig({
${body}
})
`
}

export function runInit(opts: InitOptions): InitResult {
  const { cwd } = opts
  const log = opts.log ?? (() => {})
  const dataDir = opts.dataDir ?? './data'
  const warnings: string[] = []

  const existing = ['ts', 'mts', 'cts', 'js', 'cjs', 'mjs'].map((e) => `dbfreeze.config.${e}`).find((n) => fs.existsSync(path.join(cwd, n)))
  if (existing && !opts.force) {
    throw new Error(`${existing} already exists. Use --force to overwrite.`)
  }

  const dialect = detectDialect(cwd, opts.dialect)
  if (!dialect) {
    throw new Error('Could not detect the database type. Run: npx dbfreeze init --db postgres  (or --db mysql)')
  }

  const flavor = detectFlavor(cwd)
  const configFile = path.join(cwd, `dbfreeze.config.${flavor === 'ts' ? 'ts' : 'cjs'}`)
  if (existing && existing !== path.basename(configFile)) fs.rmSync(path.join(cwd, existing))
  fs.writeFileSync(configFile, renderConfig(dialect, flavor, dataDir))
  log(`✓ ${path.basename(configFile)} created (${dialect}, dataDir ${dataDir})`)
  if (ensureGitattributes(path.resolve(cwd, dataDir))) log(`✓ ${path.join(dataDir, '.gitattributes')} created (LF line endings for *.ndjson)`)

  const pkg = readPkg(cwd)
  const driver = dialect === 'postgres' ? 'pg' : 'mysql2'
  if (!hasDep(pkg, driver)) warnings.push(`Driver is not installed. Run: npm install ${driver}`)
  if (flavor === 'ts' && !hasDep(pkg, 'tsx')) warnings.push('Config is a .ts file. Run: npm install -D tsx')
  if (!process.env.DATABASE_URL && !['.env', '.env.local'].some((f) => fs.existsSync(path.join(cwd, f)))) {
    warnings.push('DATABASE_URL is not set. Add it to .env or the environment.')
  }

  return { configFile, dialect, flavor, warnings }
}
