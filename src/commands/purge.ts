import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { paths } from '../paths'

const IGNORE_LINES = new Set(['prisma/dbfreeze', '/prisma/dbfreeze', 'prisma/dbfreeze/', '/prisma/dbfreeze/'])

export async function purgeCommand(): Promise<void> {
  const p = paths()
  const gi = join(p.cwd, '.gitignore')
  const giLines = existsSync(gi) ? readFileSync(gi, 'utf8').split(/\r?\n/) : []
  const hasIgnore = giLines.some((l) => IGNORE_LINES.has(l.trim()))
  const hasHome = existsSync(p.home)

  if (!hasHome && !hasIgnore) {
    console.log('Already clean, nothing to remove.')
    return
  }

  if (hasHome) rmSync(p.home, { recursive: true, force: true })
  if (hasIgnore) {
    writeFileSync(gi, giLines.filter((l) => !IGNORE_LINES.has(l.trim())).join('\n'))
  }
  console.log('Done. The project is clean of dbfreeze files.')
}
