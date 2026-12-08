import assert from 'node:assert/strict'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import { pushCommand } from '../../src/commands/push'
import { paths } from '../../src/paths'
import {
  assertStructureMatches,
  describeTarget,
  openClient,
  readConfig,
  readDatabaseUrl,
  structureStatus,
} from '../../src/runtime'
import { loadSchema } from '../../src/schema'
import { captureConsole, setupFakeNpx, withTempDir, writeFakePrismaEnv } from '../helpers'

describe('runtime.ts & push.ts', () => {
  it('loadDotEnv loads .env and .env.local without overwriting existing process.env', async () => {
    const savedA = process.env.DBF_TEST_A
    const savedB = process.env.DBF_TEST_B
    const savedC = process.env.DBF_TEST_C
    process.env.DBF_TEST_A = 'from-shell'
    delete process.env.DBF_TEST_B
    delete process.env.DBF_TEST_C

    try {
      await withTempDir(async (dir) => {
        writeFileSync(join(dir, '.env'), 'DBF_TEST_A=from-env\nDBF_TEST_B=from-env\n')
        writeFileSync(join(dir, '.env.local'), 'DBF_TEST_B=from-env-local\nDBF_TEST_C=from-local\n')
        writeFileSync(
          join(dir, 'prisma.config.mjs'),
          'export default { datasource: { url: `${process.env.DBF_TEST_A}|${process.env.DBF_TEST_B}|${process.env.DBF_TEST_C}` } }\n',
        )
        const url = await readDatabaseUrl(paths())
        assert.equal(url, 'from-shell|from-env|from-local')
      })
    } finally {
      if (savedA === undefined) delete process.env.DBF_TEST_A
      else process.env.DBF_TEST_A = savedA
      if (savedB === undefined) delete process.env.DBF_TEST_B
      else process.env.DBF_TEST_B = savedB
      if (savedC === undefined) delete process.env.DBF_TEST_C
      else process.env.DBF_TEST_C = savedC
    }
  })

  it('readConfig validates config.json and describeTarget formats URLs', async () => {
    await withTempDir((dir) => {
      assert.throws(() => readConfig(paths()), /does not exist/)
      mkdirSync(join(dir, 'prisma', 'dbfreeze'), { recursive: true })
      writeFileSync(join(dir, 'prisma', 'dbfreeze', 'config.json'), '{"exclude":[123]}')
      assert.throws(() => readConfig(paths()), /must be an array of model names/)
      writeFileSync(join(dir, 'prisma', 'dbfreeze', 'config.json'), '{"exclude":["Audit"]}')
      assert.deepEqual(readConfig(paths()), { exclude: ['Audit'] })
    })

    assert.equal(describeTarget('file:./dev.db'), 'file:./dev.db')
    assert.equal(describeTarget('postgresql://u:p@localhost:5432/mydb'), 'localhost:5432/mydb')
    assert.equal(describeTarget('mysql://u:p@db.host/mydb'), 'db.host/mydb')
    assert.equal(describeTarget('not a valid url'), '(unreadable URL)')
  })

  it('openClient warns when MySQL URL contains query string', async () => {
    await withTempDir(async (dir) => {
      writeFakePrismaEnv(dir, {
        provider: 'mysql',
        url: 'mysql://root:pass@localhost:3306/app?sslaccept=strict',
        schema: `
          datasource db {
            provider = "mysql"
          }
          generator client {
            provider = "prisma-client"
            output = "../src/generated/prisma"
            generatedFileExtension = "js"
          }
          model User {
            id Int @id
          }
        `,
        adapterPkg: '@prisma/adapter-mariadb',
        adapterCode: 'export class PrismaMariaDb { constructor(opts) { this.opts = opts } }',
        clientCode: `
          export const Prisma = { DbNull: null, JsonNull: null };
          export class PrismaClient { constructor({ adapter }) { this.adapter = adapter } }
        `,
      })
      const p = paths()
      const schema = loadSchema(p)
      const url = await readDatabaseUrl(p)
      const { warns } = await captureConsole(async () => {
        const client = await openClient(p, schema, url)
        assert.equal(client.provider, 'mysql')
      })
      assert.ok(warns.some((w) => w.includes('MySQL URL query parameters (?sslaccept=strict) are not forwarded')))
    })
  })

  it('structureStatus handles exit codes 0, 2, and non-0/2', async () => {
    await withTempDir((dir) => {
      const logFile = join(dir, 'npx-calls.log')
      const { restore } = setupFakeNpx(
        dir,
        `
        import { appendFileSync, readFileSync } from 'node:fs';
        const args = process.argv.slice(2);
        appendFileSync(${JSON.stringify(logFile)}, JSON.stringify(args) + '\\n');
        const mode = readFileSync(${JSON.stringify(join(dir, 'mode.txt'))}, 'utf8').trim();
        if (mode === 'match') process.exit(0);
        if (mode === 'diff') process.exit(2);
        process.stderr.write('boom');
        process.exit(1);
        `,
      )
      try {
        const p = paths()
        writeFileSync(join(dir, 'mode.txt'), 'match')
        assert.deepEqual(structureStatus(p), { match: true })
        assertStructureMatches(p)

        writeFileSync(join(dir, 'mode.txt'), 'diff')
        assert.deepEqual(structureStatus(p), { match: false })
        assert.throws(() => assertStructureMatches(p), /Database structure differs from schema\.prisma/)

        writeFileSync(join(dir, 'mode.txt'), 'err')
        const st = structureStatus(p)
        assert.equal(st.match, false)
        assert.match(st.error!, /prisma migrate diff failed:\nboom/)
        assert.throws(() => assertStructureMatches(p), /prisma migrate diff failed/)
      } finally {
        restore()
      }
    })
  })

  it('pushCommand checks migration_lock.toml (normalizing postgres -> postgresql) and requires --yes for --reset', async () => {
    await withTempDir(async (dir) => {
      const logFile = join(dir, 'npx-calls.log')
      writeFakePrismaEnv(dir, {
        provider: 'postgresql',
        url: 'postgresql://u:p@localhost:5432/db',
        schema: `
          datasource db {
            provider = "postgresql"
          }
          generator client {
            provider = "prisma-client"
            output = "../src/generated/prisma"
            generatedFileExtension = "js"
          }
          model User {
            id Int @id
          }
        `,
        adapterPkg: '@prisma/adapter-pg',
        adapterCode: 'export class PrismaPg {}',
        clientCode: 'export const Prisma = {}; export class PrismaClient {}',
      })
      mkdirSync(join(dir, 'prisma', 'migrations'), { recursive: true })

      const { restore } = setupFakeNpx(
        dir,
        `
        import { appendFileSync } from 'node:fs';
        appendFileSync(${JSON.stringify(logFile)}, JSON.stringify(process.argv.slice(2)) + '\\n');
        process.exit(0);
        `,
      )
      try {
        // Lock mismatch -> throws BEFORE invoking prisma
        writeFileSync(join(dir, 'prisma', 'migrations', 'migration_lock.toml'), 'provider = "mysql"\n')
        await assert.rejects(
          () => pushCommand({ reset: false, yes: false }),
          /locked to "mysql", but schema\.prisma uses "postgresql"/,
        )

        // Normalized "postgres" matches "postgresql"
        writeFileSync(join(dir, 'prisma', 'migrations', 'migration_lock.toml'), 'provider = "postgres"\n')

        // --reset without --yes -> rejected
        await assert.rejects(
          () => pushCommand({ reset: true, yes: false }),
          /push --reset deletes ALL data in the target database\. Pass --yes/,
        )

        await captureConsole(async () => {
          await pushCommand({ reset: false, yes: false })
          await pushCommand({ reset: true, yes: true })
        })

        const calls = readFileSync(logFile, 'utf8')
          .trim()
          .split('\n')
          .map((l) => JSON.parse(l))
        assert.deepEqual(calls, [
          ['prisma', 'migrate', 'deploy'],
          ['prisma', 'migrate', 'reset', '--force'],
        ])
      } finally {
        restore()
      }
    })
  })
})
