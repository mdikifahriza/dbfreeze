import { paths } from '../paths'
import { describeTarget, readDatabaseUrl, runPrisma } from '../runtime'

export async function pushCommand(): Promise<void> {
  const p = paths()
  console.log(`Target: ${describeTarget(await readDatabaseUrl(p))}`)
  if (runPrisma(p, ['db', 'push', '--force-reset']).status !== 0) throw new Error('prisma db push failed')
  if (runPrisma(p, ['generate']).status !== 0) throw new Error('Structure was pushed, but prisma generate failed')
}
