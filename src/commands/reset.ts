import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createInterface } from 'node:readline/promises'
import { paths } from '../paths'

const DEFAULT_CONFIG = JSON.stringify({ exclude: [] }, null, 2) + '\n'

async function ask(question: string): Promise<string> {
  const rl = createInterface({ input: process.stdin, output: process.stdout })
  const answer = await rl.question(question)
  rl.close()
  return answer.trim().toLowerCase()
}

export async function resetCommand(flags: { yes: boolean }): Promise<void> {
  const p = paths()
  if (!existsSync(p.home)) {
    console.log('prisma/dbfreeze/ does not exist yet. Run "dbfreeze init" first.')
    return
  }

  const dataFiles = existsSync(p.data) ? readdirSync(p.data) : []
  const configDirty = !existsSync(p.config) || readFileSync(p.config, 'utf8') !== DEFAULT_CONFIG

  if (dataFiles.length === 0 && !configDirty) {
    console.log('Already in its initial state, nothing to reset.')
    return
  }

  console.log('Will be reset:')
  if (dataFiles.length > 0) {
    console.log(`  - prisma/dbfreeze/data/   (empty ${dataFiles.length} file(s))`)
    for (const f of dataFiles) console.log(`      ${f}`)
  }
  if (configDirty) console.log('  - prisma/dbfreeze/config.json   (back to { "exclude": [] })')
  console.log('\nNot touched: the dbfreeze library, history/, .gitignore, schema.prisma, migrations/, and the database.')
  console.log('Warning: data/ is git-ignored, so it cannot be recovered unless it was committed to history.\n')

  if (!flags.yes && (await ask('Continue? (y/n) ')) !== 'y') {
    console.log('Cancelled.')
    return
  }

  if (existsSync(p.data)) rmSync(p.data, { recursive: true, force: true })
  mkdirSync(p.data, { recursive: true })
  writeFileSync(p.config, DEFAULT_CONFIG)
  console.log('Done. data/ is emptied and config.json is restored to defaults.')
}
