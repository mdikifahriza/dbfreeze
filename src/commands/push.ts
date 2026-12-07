import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { paths } from '../paths'
import { describeTarget, readDatabaseUrl, runPrisma } from '../runtime'
import { loadSchema } from '../schema'

function checkMigrationLock(migrationsDir: string, schemaProvider: string): void {
  const lockFile = join(migrationsDir, 'migration_lock.toml')
  if (!existsSync(lockFile)) return
  const m = /^\s*provider\s*=\s*"([^"]+)"/m.exec(readFileSync(lockFile, 'utf8'))
  if (!m) return
  const lockProvider = m[1] === 'postgres' ? 'postgresql' : m[1]
  if (lockProvider !== schemaProvider) {
    throw new Error(
      `prisma/migrations/ is locked to "${lockProvider}", but schema.prisma uses "${schemaProvider}". Recreate prisma/migrations/ for ${schemaProvider} first.`,
    )
  }
}

export async function pushCommand(flags: { reset: boolean; yes: boolean }): Promise<void> {
  const p = paths()
  if (existsSync(p.schema)) checkMigrationLock(p.migrations, loadSchema(p).provider)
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
