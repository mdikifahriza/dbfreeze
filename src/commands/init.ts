import { spawnSync } from 'node:child_process'
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { createInterface } from 'node:readline/promises'
import { PRISMA_VERSION, paths } from '../paths'
import { ADAPTERS, canResolve } from '../runtime'
import { loadSchema } from '../schema'

const IGNORE_LINE = 'prisma/dbfreeze/'

async function ask(question: string): Promise<string> {
  const rl = createInterface({ input: process.stdin, output: process.stdout })
  const answer = await rl.question(question)
  rl.close()
  return answer.trim().toLowerCase()
}

function installCommand(cwd: string, pkg: string): [string, string[]] {
  const spec = `${pkg}@${PRISMA_VERSION}`
  if (existsSync(join(cwd, 'pnpm-lock.yaml'))) return ['pnpm', ['add', '--save-exact', spec]]
  if (existsSync(join(cwd, 'yarn.lock'))) return ['yarn', ['add', '--exact', spec]]
  if (existsSync(join(cwd, 'bun.lock')) || existsSync(join(cwd, 'bun.lockb'))) return ['bun', ['add', '--exact', spec]]
  return ['npm', ['install', '--save-exact', spec]]
}

export async function initCommand(flags: { yes: boolean }): Promise<void> {
  const p = paths()
  const schema = loadSchema(p)
  const pkg = ADAPTERS[schema.provider]
  console.log(`Provider: ${schema.provider}`)

  if (canResolve(p, pkg)) {
    console.log(`${pkg} is already installed`)
  } else {
    const yes = flags.yes || (await ask(`Install ${pkg}@${PRISMA_VERSION} now? (y/n) `)) === 'y'
    const [cmd, args] = installCommand(p.cwd, pkg)
    if (!yes) {
      console.log(`Skipped. Install manually: ${cmd} ${args.join(' ')}`)
    } else {
      const r = spawnSync(cmd, args, { cwd: p.cwd, stdio: 'inherit', shell: process.platform === 'win32' })
      if (r.status !== 0) throw new Error(`Failed to install ${pkg}`)
    }
  }

  mkdirSync(p.home, { recursive: true })
  if (existsSync(p.config)) {
    console.log('config.json already exists, left unchanged')
  } else {
    writeFileSync(p.config, JSON.stringify({ exclude: [] }, null, 2) + '\n')
    console.log('Created: prisma/dbfreeze/config.json')
  }

  const gi = join(p.cwd, '.gitignore')
  if (existsSync(gi)) {
    const text = readFileSync(gi, 'utf8')
    const has = text.split(/\r?\n/).some((l) => ['prisma/dbfreeze', '/prisma/dbfreeze', IGNORE_LINE, '/' + IGNORE_LINE].includes(l.trim()))
    if (has) {
      console.log('.gitignore already contains prisma/dbfreeze/')
    } else {
      appendFileSync(gi, (text.endsWith('\n') || text === '' ? '' : '\n') + IGNORE_LINE + '\n')
      console.log('.gitignore: added prisma/dbfreeze/')
    }
  } else {
    writeFileSync(gi, IGNORE_LINE + '\n')
    console.log('Created: .gitignore')
  }

  if (!schema.generator || !schema.generator.output) {
    console.warn('Warning: schema.prisma needs generator { provider = "prisma-client" output = "..." }')
  }
}
