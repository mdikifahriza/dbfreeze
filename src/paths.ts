import { join } from 'node:path'

export const PRISMA_VERSION = '7.10.1'

export const SCHEMA_REL = 'prisma/schema.prisma'

export interface Paths {
  cwd: string
  schema: string
  migrations: string
  home: string
  config: string
  data: string
  baseline: string
  history: string
}

export function paths(): Paths {
  const cwd = process.cwd()
  const home = join(cwd, 'prisma', 'dbfreeze')
  const data = join(home, 'data')
  return {
    cwd,
    schema: join(cwd, 'prisma', 'schema.prisma'),
    migrations: join(cwd, 'prisma', 'migrations'),
    home,
    config: join(home, 'config.json'),
    data,
    baseline: join(data, '_schema.prisma'),
    history: join(home, 'history'),
  }
}
