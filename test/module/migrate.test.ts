import assert from 'node:assert/strict'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import { migrateCommand } from '../../src/commands/migrate'
import { captureConsole, setupFakeNpx, withTempDir } from '../helpers'

function setupMigrateProject(
  dir: string,
  oldSchema: string,
  newSchema: string,
  dataFiles: Record<string, string>,
  exclude: string[] = [],
) {
  mkdirSync(join(dir, 'prisma', 'dbfreeze', 'data'), { recursive: true })
  mkdirSync(join(dir, 'prisma', 'migrations'), { recursive: true })
  writeFileSync(join(dir, 'prisma', 'dbfreeze', 'config.json'), JSON.stringify({ exclude }))
  writeFileSync(join(dir, 'prisma', 'dbfreeze', 'data', '_schema.prisma'), oldSchema)
  writeFileSync(join(dir, 'prisma', 'schema.prisma'), newSchema)
  for (const [model, content] of Object.entries(dataFiles)) {
    writeFileSync(join(dir, 'prisma', 'dbfreeze', 'data', `${model}.ndjson`), content)
  }
}

describe('module: migrate.ts', () => {
  it('applies all 12 CONVERSIONS (including list variants) and computes all defaultOf types', async () => {
    await withTempDir(async (dir) => {
      const oldSchema = `
        datasource db {
          provider = "postgresql"
        }
        enum Role {
          ADMIN
          USER
        }
        model Conv {
          id Int @id
          c1 Int
          c2 Int
          c3 Int
          c4 Int
          c5 BigInt
          c6 BigInt
          c7 Float
          c8 Float
          c9 Decimal
          c10 Boolean
          c11 DateTime
          c12 Role
          cList Int[]
          optToReq String?
        }
      `
      const newSchema = `
        datasource db {
          provider = "postgresql"
        }
        enum Role {
          ADMIN
          USER
        }
        model Conv {
          id Int @id
          c1 BigInt
          c2 Float
          c3 Decimal
          c4 String
          c5 Decimal
          c6 String
          c7 Decimal
          c8 String
          c9 String
          c10 String
          c11 String
          c12 String
          cList String[]
          optToReq String
          aNow DateTime @default(now())
          aSeq Int @default(autoincrement())
          aBigSeq BigInt @default(autoincrement())
          aArr String[] @default([])
          aBool Boolean @default(true)
          aNum Int @default(42)
          aBig BigInt @default(99)
          aStr String @default("hello")
          aJson Json @default("{\\"ok\\":true}")
          aEnum Role @default(USER)
          aOpt String?
          aList String[]
        }
        model NewModel {
          id Int @id
        }
      `
      const row = {
        id: 1,
        c1: 10,
        c2: 20,
        c3: 30,
        c4: 40,
        c5: '50',
        c6: '60',
        c7: 1.5,
        c8: 2.5,
        c9: '9.99',
        c10: true,
        c11: '2026-01-01T00:00:00.000Z',
        c12: 'ADMIN',
        cList: [1, 2],
        optToReq: 'ok',
      }
      setupMigrateProject(dir, oldSchema, newSchema, { Conv: JSON.stringify(row) + '\n' })

      const { restore } = setupFakeNpx(
        dir,
        `
        import { mkdirSync } from 'node:fs';
        import { join } from 'node:path';
        mkdirSync(join(process.cwd(), 'prisma', 'migrations', '20260101_init'), { recursive: true });
        process.exit(0);
        `,
      )
      try {
        const { logs } = await captureConsole(() => migrateCommand('conv_all'))
        assert.ok(logs.some((l) => l.includes('~ Conv:')))
        assert.ok(logs.some((l) => l.includes('+ model NewModel (empty)')))
        assert.ok(existsSync(join(dir, 'prisma', 'dbfreeze', 'data', 'NewModel.ndjson')))

        const updated = JSON.parse(readFileSync(join(dir, 'prisma', 'dbfreeze', 'data', 'Conv.ndjson'), 'utf8').trim())
        assert.equal(updated.c1, '10')
        assert.equal(updated.c2, 20)
        assert.equal(updated.c3, '30')
        assert.equal(updated.c4, '40')
        assert.equal(updated.c5, '50')
        assert.equal(updated.c6, '60')
        assert.equal(updated.c7, '1.5')
        assert.equal(updated.c8, '2.5')
        assert.equal(updated.c9, '9.99')
        assert.equal(updated.c10, 'true')
        assert.equal(updated.c11, '2026-01-01T00:00:00.000Z')
        assert.equal(updated.c12, 'ADMIN')
        assert.deepEqual(updated.cList, ['1', '2'])
        assert.equal(typeof updated.aNow, 'string')
        assert.equal(updated.aSeq, 1)
        assert.equal(updated.aBigSeq, '1')
        assert.deepEqual(updated.aArr, [])
        assert.equal(updated.aBool, true)
        assert.equal(updated.aNum, 42)
        assert.equal(updated.aBig, '99')
        assert.equal(updated.aStr, 'hello')
        assert.deepEqual(updated.aJson, { ok: true })
        assert.equal(updated.aEnum, 'USER')
        assert.equal(updated.aOpt, null)
        assert.deepEqual(updated.aList, [])
      } finally {
        restore()
      }
    })
  })

  it('rejects unsupported conversions, non-computable defaults, null optional->required, and removed enum values BEFORE calling prisma', async () => {
    const cases: Array<{ name: string; oldSchema: string; newSchema: string; data: string; match: RegExp }> = [
      {
        name: 'String -> Int',
        oldSchema: 'datasource db {\n  provider = "postgresql"\n}\nmodel T {\n  id Int @id\n  v String\n}',
        newSchema: 'datasource db {\n  provider = "postgresql"\n}\nmodel T {\n  id Int @id\n  v Int\n}',
        data: '{"id":1,"v":"abc"}\n',
        match: /type change String -> Int is not supported/,
      },
      {
        name: 'scalar -> list',
        oldSchema: 'datasource db {\n  provider = "postgresql"\n}\nmodel T {\n  id Int @id\n  v String\n}',
        newSchema: 'datasource db {\n  provider = "postgresql"\n}\nmodel T {\n  id Int @id\n  v String[]\n}',
        data: '{"id":1,"v":"abc"}\n',
        match: /type change String -> String\[\] is not supported/,
      },
      {
        name: 'uuid() default on required new column',
        oldSchema: 'datasource db {\n  provider = "postgresql"\n}\nmodel T {\n  id Int @id\n}',
        newSchema: 'datasource db {\n  provider = "postgresql"\n}\nmodel T {\n  id Int @id\n  tok String @default(uuid())\n}',
        data: '{"id":1}\n',
        match: /new required column without a computable default/,
      },
      {
        name: 'optional -> required with null row',
        oldSchema: 'datasource db {\n  provider = "postgresql"\n}\nmodel T {\n  id Int @id\n  bio String?\n}',
        newSchema: 'datasource db {\n  provider = "postgresql"\n}\nmodel T {\n  id Int @id\n  bio String\n}',
        data: '{"id":1,"bio":"ok"}\n{"id":2,"bio":null}\n',
        match: /T:2 column "bio" was made required but contains null/,
      },
      {
        name: 'removed enum value still in ndjson',
        oldSchema: 'datasource db {\n  provider = "postgresql"\n}\nenum Role {\n  ADMIN\n  USER\n}\nmodel T {\n  id Int @id\n  role Role\n}',
        newSchema: 'datasource db {\n  provider = "postgresql"\n}\nenum Role {\n  ADMIN\n}\nmodel T {\n  id Int @id\n  role Role\n}',
        data: '{"id":1,"role":"USER"}\n',
        match: /T:1 column "role" has value "USER", which is no longer in enum Role/,
      },
    ]

    for (const c of cases) {
      await withTempDir(async (dir) => {
        const prismaLog = join(dir, 'prisma-called.txt')
        setupMigrateProject(dir, c.oldSchema, c.newSchema, { T: c.data })
        const { restore } = setupFakeNpx(
          dir,
          `import { writeFileSync } from 'node:fs'; writeFileSync(${JSON.stringify(prismaLog)}, 'CALLED'); process.exit(0);`,
        )
        try {
          await assert.rejects(() => migrateCommand('bad'), c.match)
          assert.equal(existsSync(prismaLog), false, `prisma should NOT be called for: ${c.name}`)
          assert.equal(readFileSync(join(dir, 'prisma', 'dbfreeze', 'data', 'T.ndjson'), 'utf8'), c.data)
        } finally {
          restore()
        }
      })
    }
  })

  it('warns on destructive drop and leaves ndjson untouched if prisma migrate dev fails', async () => {
    await withTempDir(async (dir) => {
      const oldSchema = `
        datasource db {
          provider = "postgresql"
        }
        model T {
          id Int @id
          oldCol String
        }
        model OldModel {
          id Int @id
        }
      `
      const newSchema = `
        datasource db {
          provider = "postgresql"
        }
        model T {
          id Int @id
        }
      `
      setupMigrateProject(dir, oldSchema, newSchema, {
        T: '{"id":1,"oldCol":"keep"}\n',
        OldModel: '{"id":1}\n',
      })

      const { restore } = setupFakeNpx(dir, 'process.exit(1);')
      try {
        const { warns } = await captureConsole(async () => {
          await assert.rejects(() => migrateCommand('drop_stuff'), /prisma migrate dev failed/)
        })
        assert.ok(warns.some((w) => w.includes('T: drop oldCol') && w.includes('drop model OldModel')))
        assert.equal(readFileSync(join(dir, 'prisma', 'dbfreeze', 'data', 'T.ndjson'), 'utf8'), '{"id":1,"oldCol":"keep"}\n')
        assert.equal(existsSync(join(dir, 'prisma', 'dbfreeze', 'data', 'OldModel.ndjson')), true)
      } finally {
        restore()
      }
    })
  })
})
