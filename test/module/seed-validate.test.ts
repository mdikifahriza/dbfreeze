import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import { seedCommand } from '../../src/commands/seed'
import { captureConsole, withTempDir } from '../helpers'

function setupSeedProject(
  dir: string,
  schema: string,
  files: Record<string, string>,
  options?: { exclude?: string[]; baselineSchema?: string },
) {
  mkdirSync(join(dir, 'prisma', 'dbfreeze', 'data'), { recursive: true })
  writeFileSync(join(dir, 'prisma', 'schema.prisma'), schema)
  writeFileSync(join(dir, 'prisma', 'dbfreeze', 'config.json'), JSON.stringify({ exclude: options?.exclude ?? [] }))
  if (options?.baselineSchema) {
    writeFileSync(join(dir, 'prisma', 'dbfreeze', 'data', '_schema.prisma'), options.baselineSchema)
  }
  for (const [m, c] of Object.entries(files)) {
    writeFileSync(join(dir, 'prisma', 'dbfreeze', 'data', `${m}.ndjson`), c)
  }
}

describe('module: seed-validate', () => {
  const pgSchema = `
    datasource db {
      provider = "postgresql"
    }
    enum Role {
      ADMIN
      USER
    }
    model User {
      id Int @id @default(autoincrement())
      email String @unique
      code String @unique
      role Role
      name String
      age Int
      score Float
      ok Boolean
      big BigInt
      dec Decimal
      dt DateTime
      bin Bytes
      meta Json
      tags String[]
      opt String?
      posts Post[]
    }
    model Post {
      id Int @id
      userId Int
      user User @relation(fields: [userId], references: [id])
    }
    model ExcludedAudit {
      id Int @id
      userId Int
      user User @relation(fields: [userId], references: [id])
    }
  `

  it('enforces --check vs --dry-run exclusivity and requires --yes only for full execution', async () => {
    await assert.rejects(
      () => seedCommand({ yes: false, tables: null, check: true, dryRun: true }),
      /Specify only one of --check or --dry-run/,
    )
    await assert.rejects(
      () => seedCommand({ yes: false, tables: null, check: false, dryRun: false }),
      /seed clears table contents in the target database\. Pass --yes/,
    )
  })

  it('validates valid data offline with --check, prints insert order, warns cross-db & excluded FK', async () => {
    await withTempDir(async (dir) => {
      const validUser = JSON.stringify({
        email: 'a@b.com',
        code: 'C1',
        role: 'ADMIN',
        name: 'Alice',
        age: 30,
        score: 9.5,
        ok: true,
        big: '9007199254740993',
        dec: '12.34',
        dt: '2026-01-01T00:00:00.000Z',
        bin: 'AQID',
        meta: { x: 1 },
        tags: ['a', 'b'],
        opt: null,
      })
      setupSeedProject(
        dir,
        pgSchema,
        { User: validUser + '\n', Post: '{"id":1,"userId":1}\n' },
        {
          exclude: ['ExcludedAudit'],
          baselineSchema: 'datasource db {\n  provider = "mysql"\n}\nmodel User {\n  id Int @id\n}\n',
        },
      )

      const { logs, warns } = await captureConsole(() =>
        seedCommand({ yes: false, tables: null, check: true, dryRun: false }),
      )
      assert.ok(warns.some((w) => w.includes('exported from "mysql", while target schema uses "postgresql"')))
      assert.ok(warns.some((w) => w.includes('excluded model "ExcludedAudit" references "User"')))
      assert.ok(logs.some((l) => l.includes('User: 1 row(s)')))
      assert.ok(logs.some((l) => l.includes('Post: 1 row(s)')))
      assert.ok(logs.some((l) => l.includes('All ndjson files are valid.')))
    })
  })

  it('rejects --tables when a non-selected model references a selected model, and rejects deferred FK without key', async () => {
    await withTempDir(async (dir) => {
      setupSeedProject(dir, pgSchema, { User: '', Post: '' }, { exclude: ['ExcludedAudit'] })
      await assert.rejects(
        () => seedCommand({ yes: false, tables: 'User', check: true, dryRun: false }),
        /Post references User\. Include Post in --tables/,
      )
    })

    await withTempDir(async (dir) => {
      const keylessDeferred = `
        datasource db {
          provider = "sqlite"
        }
        model Node {
          parentId Int?
          parent Node? @relation("T", fields: [parentId], references: [id])
          children Node[] @relation("T")
          id Int
        }
      `
      // No @id or @unique, only id Int -> key is null, wait @relation needs references:[id] (id isn't unique in prisma, but parser accepts it)
      setupSeedProject(dir, keylessDeferred, { Node: '' })
      await assert.rejects(
        () => seedCommand({ yes: false, tables: null, check: true, dryRun: false }),
        /has deferred FK column\(s\) \(parentId\) and requires an @id or @unique/,
      )
    })
  })

  it('catches unknown columns, missing required, invalid scalars/enums, Postgres null byte, duplicate keys (ignoring null unique), and caps at MAX_ERRORS=25', async () => {
    await withTempDir(async (dir) => {
      const simpleSchema = `
        datasource db {
          provider = "postgresql"
        }
        enum Role {
          ADMIN
          USER
        }
        model Item {
          id Int @id
          email String? @unique
          role Role
          s String
          b Boolean
          f Float
          big BigInt
          dec Decimal
          dt DateTime
          bin Bytes
          j Json
          tags String[]
        }
      `
      const badRows = [
        JSON.stringify({
          id: 1,
          email: null,
          role: 'SUPER',
          s: 'hi\u0000',
          b: 'yes',
          f: 'nan',
          big: '1.5',
          dec: 'abc',
          dt: 'not-date',
          bin: 'not_base64!',
          j: { a: 'x\u0000' },
          tags: 'not-array',
          extra: 1,
        }),
        JSON.stringify({
          id: 1, // duplicate PK
          email: null, // null unique should NOT collide with row 1
          role: 'ADMIN',
          s: 'ok',
          b: true,
          f: 1.2,
          big: '10',
          dec: '1.2',
          dt: '2026-01-01T00:00:00Z',
          bin: 'AQID',
          j: {},
          tags: ['x'],
        }),
        JSON.stringify({
          id: 2,
          email: 'dup@x.com',
          role: 'ADMIN',
          s: 'ok',
          b: true,
          f: 1.2,
          big: '10',
          dec: '1.2',
          dt: '2026-01-01T00:00:00Z',
          bin: 'AQID',
          j: {},
          tags: ['x'],
        }),
        JSON.stringify({
          id: 3,
          email: 'dup@x.com', // duplicate unique email
          role: 'ADMIN',
          s: 'ok',
          b: true,
          f: 1.2,
          big: '10',
          dec: '1.2',
          dt: '2026-01-01T00:00:00Z',
          bin: 'AQID',
          j: {},
          tags: ['x'],
        }),
      ].join('\n') + '\n'

      setupSeedProject(dir, simpleSchema, { Item: badRows })
      let errMsg = ''
      try {
        await seedCommand({ yes: false, tables: null, check: true, dryRun: false })
      } catch (e) {
        errMsg = (e as Error).message
      }
      assert.match(errMsg, /Item:1 unknown column "extra"/)
      assert.match(errMsg, /Item:1 column "role" has value "SUPER"/)
      assert.match(errMsg, /Item:1 column "s" contains a null byte/)
      assert.match(errMsg, /Item:1 column "j" contains a null byte/)
      assert.match(errMsg, /Item:1 column "b" must be a Boolean/)
      assert.match(errMsg, /Item:1 column "f" must be a finite Float/)
      assert.match(errMsg, /Item:1 column "big" must be a BigInt/)
      assert.match(errMsg, /Item:1 column "dec" must be a Decimal/)
      assert.match(errMsg, /Item:1 column "dt" must be an ISO DateTime/)
      assert.match(errMsg, /Item:1 column "bin" must be a valid base64/)
      assert.match(errMsg, /Item:1 column "tags" must be an array/)
      assert.match(errMsg, /Item:2 duplicate key \(id\): \[1\]/)
      assert.match(errMsg, /Item:4 duplicate key \(email\): \["dup@x\.com"\]/)

      // MAX_ERRORS = 25 cap check
      const manyBad = Array.from({ length: 40 }, (_, i) => JSON.stringify({ id: i + 1, x: 1 })).join('\n') + '\n'
      setupSeedProject(dir, 'datasource db {\n  provider = "sqlite"\n}\nmodel M {\n  id Int @id\n  req String\n}\n', { M: manyBad })
      let capMsg = ''
      try {
        await seedCommand({ yes: false, tables: null, check: true, dryRun: false })
      } catch (e) {
        capMsg = (e as Error).message
      }
      const lines = capMsg.split('\n').slice(1)
      assert.ok(lines.length >= 25 && lines.length <= 26)
    })
  })
})
