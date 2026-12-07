import { paths } from '../paths'
import { describeTarget, readDatabaseUrl, runPrisma } from '../runtime'

export async function pushCommand(flags: { reset: boolean; yes: boolean }): Promise<void> {
  const p = paths()
  console.log(`Target: ${describeTarget(await readDatabaseUrl(p))}`)

  if (flags.reset) {
    if (!flags.yes) throw new Error('push --reset deletes ALL data in the target database. Pass --yes')
    const r = runPrisma(p, ['migrate', 'reset', '--force'])
    if (r.status !== 0) throw new Error('prisma migrate reset failed')
    return
  }

  const r = runPrisma(p, ['migrate', 'deploy'])
  if (r.status !== 0) throw new Error('prisma migrate deploy failed')
}
