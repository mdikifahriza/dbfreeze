import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { createInterface } from 'node:readline/promises'
import { paths } from '../paths'

const IGNORE_LINES = new Set(['prisma/dbfreeze', '/prisma/dbfreeze', 'prisma/dbfreeze/', '/prisma/dbfreeze/'])

async function ask(question: string): Promise<string> {
  const rl = createInterface({ input: process.stdin, output: process.stdout })
  const answer = await rl.question(question)
  rl.close()
  return answer.trim().toLowerCase()
}

export async function purgeCommand(flags: { yes: boolean }): Promise<void> {
  const p = paths()
  const gi = join(p.cwd, '.gitignore')
  const giLines = existsSync(gi) ? readFileSync(gi, 'utf8').split(/\r?\n/) : []
  const hasIgnore = giLines.some((l) => IGNORE_LINES.has(l.trim()))
  const hasHome = existsSync(p.home)

  if (!hasHome && !hasIgnore) {
    console.log('Already clean, nothing to remove.')
    return
  }

  console.log('Will be removed:')
  if (hasHome) {
    console.log('  - prisma/dbfreeze/            (everything inside)')
    if (existsSync(p.config)) console.log('      config.json')
    if (existsSync(p.data)) console.log('      data/')
    if (existsSync(p.history)) console.log('      history/')
  }
  if (hasIgnore) console.log('  - "prisma/dbfreeze/" line in .gitignore')
  console.log('\nNot touched: prisma/schema.prisma, prisma/migrations/, and the database.')
  console.log('Warning: this folder is git-ignored, so it cannot be recovered.\n')

  if (!flags.yes && (await ask('Continue? (y/n) ')) !== 'y') {
    console.log('Cancelled.')
    return
  }

  if (hasHome) rmSync(p.home, { recursive: true, force: true })
  if (hasIgnore) {
    writeFileSync(gi, giLines.filter((l) => !IGNORE_LINES.has(l.trim())).join('\n'))
  }
  console.log('Done. The project is clean of dbfreeze files.')
}
