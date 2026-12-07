import { readFileSync } from 'node:fs'
import { checkoutCommand, commitCommand, logCommand, rmCommand } from './commands/history'
import { diffCommand } from './commands/diff'
import { exportCommand } from './commands/export'
import { infoCommand } from './commands/info'
import { initCommand } from './commands/init'
import { migrateCommand } from './commands/migrate'
import { purgeCommand } from './commands/purge'
import { pushCommand } from './commands/push'
import { resetCommand } from './commands/reset'
import { seedCommand } from './commands/seed'

const VERSION: string = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version

const INTRO = `dbfreeze v${VERSION} — database snapshot CLI for Prisma 7.10.1

  Export your database to NDJSON, save it as commits (data + schema + migrations),
  diff between commits, then push the structure and seed the data to a remote database.

  Run "dbfreeze help" to read the full command documentation.

  Note: This project is for personal use. The developer (mdikifahriza) is not
  responsible for any losses arising from the use of dbfreeze.
`

const HELP = `dbfreeze v${VERSION} — database snapshots for Prisma 7.10.1

  dbfreeze init [--yes]                 create config, install adapter, update .gitignore
  dbfreeze info [--tables a,b]          check setup, DB connection, and table row counts
  dbfreeze export [--tables a,b]        write all or selected tables to ndjson
  dbfreeze commit -m <name>             save data + schema + migrations to history
  dbfreeze log                          list commits
  dbfreeze rm <name...> [-y|--yes]      remove specific commit(s) from history
  dbfreeze rm -b <name> [-y|--yes]      remove all commits before <name>
  dbfreeze rm -o [-y|--yes]             remove all commits except the latest
  dbfreeze diff [a] [b]                 [--schema] [--data] [--stat] [--tables a,b] [--limit N]
  dbfreeze checkout <name> [--force]    restore local files to a commit (database is not touched)
  dbfreeze migrate -m <name>            prisma migrate dev --create-only + adjust ndjson
  dbfreeze push [--reset --yes]         sync database STRUCTURE (migrate deploy / migrate reset)
  dbfreeze seed --yes [--tables a,b]    empty tables, then load DATA from ndjson
  dbfreeze seed --check [--tables a,b]  validate ndjson and print insert order (no DB)
  dbfreeze seed --dry-run [--tables ..] run seed in a DB transaction, then roll back
  dbfreeze reset [-y|--yes]             empty data/ and restore config.json to defaults (library stays)
  dbfreeze purge [-y|--yes]             remove prisma/dbfreeze/ and its .gitignore line (y/n confirmation)
  dbfreeze version [-v|--version]       show dbfreeze version

  Note: This project is for personal use. The developer (mdikifahriza) is not responsible for any losses arising from the use of dbfreeze.
`

const BOOLEAN = new Set(['yes', 'reset', 'force', 'stat', 'schema', 'data', 'help', 'older', 'version', 'check', 'dry-run'])
const SHORT: Record<string, string> = { m: 'm', y: 'yes', h: 'help', b: 'before', o: 'older', v: 'version' }

function parse(argv: string[]) {
  const flags: Record<string, string | boolean> = {}
  const args: string[] = []
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a.startsWith('--') || (a.startsWith('-') && a.length === 2)) {
      const eq = a.indexOf('=')
      const raw = a.startsWith('--') ? (eq > 0 ? a.slice(2, eq) : a.slice(2)) : SHORT[a.slice(1)]
      if (!raw) throw new Error(`Unknown flag: ${a}`)
      if (BOOLEAN.has(raw)) flags[raw] = true
      else if (eq > 0) flags[raw] = a.slice(eq + 1)
      else if (i + 1 < argv.length) flags[raw] = argv[++i]
      else throw new Error(`Flag ${a} requires a value`)
    } else {
      args.push(a)
    }
  }
  return { flags, args }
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

  switch (cmd) {
    case 'init':
      return initCommand({ yes: bool('yes') })
    case 'info':
      return infoCommand({ tables: str('tables') })
    case 'export':
      return exportCommand({ tables: str('tables') })
    case 'commit':
      return commitCommand(str('m') ?? undefined)
    case 'log':
      return logCommand()
    case 'rm':
      return rmCommand(args, { before: str('before'), older: bool('older'), yes: bool('yes') })
    case 'diff': {
      const limit = str('limit') === null ? 20 : Number(str('limit'))
      if (!Number.isInteger(limit) || limit < 0) throw new Error('--limit must be an integer >= 0')
      return diffCommand(args, { tables: str('tables'), schema: bool('schema'), data: bool('data'), stat: bool('stat'), limit })
    }
    case 'checkout':
      return checkoutCommand(args[0], { force: bool('force') })
    case 'migrate':
      return migrateCommand(str('m') ?? undefined)
    case 'push':
      return pushCommand({ reset: bool('reset'), yes: bool('yes') })
    case 'seed':
      return seedCommand({ yes: bool('yes'), tables: str('tables'), check: bool('check'), dryRun: bool('dry-run') })
    case 'reset':
      return resetCommand({ yes: bool('yes') })
    case 'purge':
      return purgeCommand({ yes: bool('yes') })
    default:
      throw new Error(`Unknown command: ${cmd}\n\n${HELP}`)
  }
}

main().catch((e) => {
  console.error(`Error: ${e instanceof Error ? e.message : String(e)}`)
  process.exit(1)
})
