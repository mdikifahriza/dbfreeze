import { readFileSync } from 'node:fs'
import { checkoutCommand, commitCommand, logCommand, rmCommand } from './commands/history'
import { diffCommand } from './commands/diff'
import { exportCommand } from './commands/export'
import { infoCommand } from './commands/info'
import { initCommand } from './commands/init'
import { migrateCommand } from './commands/migrate'
import { purgeCommand } from './commands/purge'
import { pushCommand } from './commands/push'
import { seedCommand } from './commands/seed'

const VERSION: string = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version

const INTRO = `dbfreeze v${VERSION} — database snapshot CLI for Prisma 7.10.1

  Export your database to NDJSON, save it as commits (data + schema),
  then push the structure and seed the data.

  Run "dbfreeze help" to read the full command documentation.

  Note: This project is for personal use. The developer (mdikifahriza) is not
  responsible for any losses arising from the use of dbfreeze.
`

const HELP = `dbfreeze v${VERSION} — database snapshots for Prisma 7.10.1

  dbfreeze init [-y|--yes]              install adapter, update .gitignore
  dbfreeze info [tables...]             check setup, DB connection, and table row counts
  dbfreeze export [--tables A B]        write all or selected tables to ndjson
  dbfreeze migrate                      adjust ndjson to schema.prisma (no database)
  dbfreeze commit <name>                check columns, then save schema + ndjson
  dbfreeze log                          list commits
  dbfreeze rm                           remove all commits except the latest
  dbfreeze rm <name>                    remove all commits before <name>
  dbfreeze diff [a] [b]                 [--schema] [--data] [--stat] [--tables a b] [--limit N]
  dbfreeze checkout <name> [--force]    restore local files to a commit (database is not touched)
  dbfreeze push                         DROP everything, rebuild structure from schema.prisma
  dbfreeze seed [--tables A B]          check, truncate, insert from ndjson
  dbfreeze seed -c                      check tables and columns only (no database)
  dbfreeze purge                        remove prisma/dbfreeze/ including history (no prompt)
  dbfreeze version [-v|--version]       show dbfreeze version

  Note: This project is for personal use. The developer (mdikifahriza) is not responsible for any losses arising from the use of dbfreeze.
`

const BOOLEAN = new Set(['yes', 'force', 'stat', 'schema', 'data', 'help', 'version', 'check'])
const MULTI = new Set(['tables'])
const SHORT: Record<string, string> = { y: 'yes', h: 'help', c: 'check', v: 'version' }
const ALLOWED: Record<string, string[]> = {
  init: ['yes'],
  export: ['tables'],
  seed: ['tables', 'check'],
  diff: ['schema', 'data', 'stat', 'tables', 'limit'],
  checkout: ['force'],
}

function isFlag(a: string): boolean {
  return a === '--' || a.startsWith('--') || (a.startsWith('-') && a.length === 2)
}

function parse(argv: string[]) {
  const flags: Record<string, string | boolean> = {}
  const args: string[] = []
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--') {
      args.push(...argv.slice(i + 1))
      break
    }
    if (a.startsWith('--') || (a.startsWith('-') && a.length === 2)) {
      const eq = a.indexOf('=')
      const raw = a.startsWith('--') ? (eq > 0 ? a.slice(2, eq) : a.slice(2)) : SHORT[a.slice(1)]
      if (!raw) throw new Error(`Unknown flag: ${a}`)
      if (BOOLEAN.has(raw)) {
        flags[raw] = true
      } else if (MULTI.has(raw)) {
        const vals: string[] = []
        if (eq > 0) vals.push(a.slice(eq + 1))
        while (i + 1 < argv.length && !isFlag(argv[i + 1])) vals.push(argv[++i])
        if (!vals.some((v) => v.trim() !== '')) throw new Error(`Flag ${a} requires a value`)
        const prev = typeof flags[raw] === 'string' ? [flags[raw] as string] : []
        flags[raw] = [...prev, ...vals].join(',')
      } else if (eq > 0) {
        flags[raw] = a.slice(eq + 1)
      } else if (i + 1 < argv.length) {
        flags[raw] = argv[++i]
      } else {
        throw new Error(`Flag ${a} requires a value`)
      }
    } else {
      args.push(a)
    }
  }
  return { flags, args }
}

function noArgs(cmd: string, args: string[]): void {
  if (args.length > 0) throw new Error(`Unexpected argument(s) for ${cmd}: ${args.join(' ')}`)
}

function tableArg(args: string[]): string | null {
  const list = args.flatMap((a) => a.split(',')).map((s) => s.trim()).filter(Boolean)
  return list.length > 0 ? list.join(',') : null
}

async function main(): Promise<void> {
  const [cmd, ...rest] = process.argv.slice(2)
  if (!cmd) {
    console.log(INTRO)
    return
  }
  if (cmd === 'help' || cmd === '--help' || cmd === '-h') {
    console.log(HELP)
    return
  }
  if (cmd === 'version' || cmd === '--version' || cmd === '-v') {
    console.log(`dbfreeze v${VERSION}`)
    return
  }
  const { flags, args } = parse(rest)
  const str = (k: string) => (typeof flags[k] === 'string' ? (flags[k] as string) : null)
  const bool = (k: string) => flags[k] === true

  for (const k of Object.keys(flags)) {
    if (!(ALLOWED[cmd] ?? []).includes(k)) throw new Error(`Unknown flag for ${cmd}: --${k}`)
  }

  switch (cmd) {
    case 'init':
      noArgs(cmd, args)
      return initCommand({ yes: bool('yes') })
    case 'info':
      return infoCommand({ tables: tableArg(args) })
    case 'export':
      noArgs(cmd, args)
      return exportCommand({ tables: str('tables') })
    case 'commit':
      return commitCommand(args.length > 0 ? args.join(' ') : undefined)
    case 'log':
      noArgs(cmd, args)
      return logCommand()
    case 'rm':
      return rmCommand(args.length > 0 ? args.join(' ') : undefined)
    case 'diff': {
      if (args.length > 2) throw new Error(`Unexpected argument(s) for diff: ${args.slice(2).join(' ')}`)
      const limit = str('limit') === null ? 20 : Number(str('limit'))
      if (!Number.isInteger(limit) || limit < 0) throw new Error('--limit must be an integer >= 0')
      return diffCommand(args, { tables: str('tables'), schema: bool('schema'), data: bool('data'), stat: bool('stat'), limit })
    }
    case 'checkout':
      return checkoutCommand(args.length > 0 ? args.join(' ') : undefined, { force: bool('force') })
    case 'migrate':
      return migrateCommand()
    case 'push':
      noArgs(cmd, args)
      return pushCommand()
    case 'seed':
      noArgs(cmd, args)
      return seedCommand({ tables: str('tables'), check: bool('check') })
    case 'purge':
      noArgs(cmd, args)
      return purgeCommand()
    default:
      throw new Error(`Unknown command: ${cmd}\n\n${HELP}`)
  }
}

main().catch((e) => {
  console.error(`Error: ${e instanceof Error ? e.message : String(e)}`)
  process.exit(1)
})
