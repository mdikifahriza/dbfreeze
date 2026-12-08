import assert from 'node:assert/strict'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import { diffCommand } from '../../src/commands/diff'
import { exportCommand } from '../../src/commands/export'
import { commitCommand } from '../../src/commands/history'
import { infoCommand } from '../../src/commands/info'
import { captureConsole, setupFakeNpx, withTempDir, writeFakePrismaEnv } from '../helpers'

describe('module: diff.ts, export.ts, info.ts', () => {
  it('diffCommand compares 0/1/2 args, keyed vs keyless, .ndjson.gz, --schema/--data/--stat/--tables/--limit', async () => {
    await withTempDir(async (dir) => {
      const schema1 = `
        datasource db {
          provider = "sqlite"
        }
        model User {
          id Int @id
          name String
        }
        model Log {
          msg String
        }
      `
      const schema2 = `
        datasource db {
          provider = "sqlite"
        }
        model User {
          id Int @id
          name String
          active Boolean @default(true)
        }
        model Log {
          msg String
        }
      `
      mkdirSync(join(dir, 'prisma', 'dbfreeze', 'data'), { recursive: true })
      writeFileSync(join(dir, 'prisma', 'schema.prisma'), schema1)
      writeFileSync(join(dir, 'prisma', 'dbfreeze', 'data', '_schema.prisma'), schema1)
      writeFileSync(join(dir, 'prisma', 'dbfreeze', 'data', 'User.ndjson'), '{"id":1,"name":"A"}\n{"id":2,"name":"B"}\n')
      writeFileSync(join(dir, 'prisma', 'dbfreeze', 'data', 'Log.ndjson'), '{"msg":"hit"}\n{"msg":"hit"}\n')
      await captureConsole(() => commitCommand('v1'))

      // Modify working data & schema
      writeFileSync(join(dir, 'prisma', 'schema.prisma'), schema2)
      writeFileSync(join(dir, 'prisma', 'dbfreeze', 'data', '_schema.prisma'), schema2)
      writeFileSync(
        join(dir, 'prisma', 'dbfreeze', 'data', 'User.ndjson'),
        '{"id":1,"name":"A2","active":true}\n{"id":3,"name":"C","active":true}\n',
      )
      writeFileSync(join(dir, 'prisma', 'dbfreeze', 'data', 'Log.ndjson'), '{"msg":"hit"}\n{"msg":"miss"}\n')
      await captureConsole(() => commitCommand('v2'))

      // Set v1 vs v2 timestamps deterministically
      for (const [n, ts] of [
        ['v1', '2026-01-01T00:00:00.000Z'],
        ['v2', '2026-01-02T00:00:00.000Z'],
      ]) {
        const mf = join(dir, 'prisma', 'dbfreeze', 'history', n, 'meta.json')
        const m = JSON.parse(readFileSync(mf, 'utf8'))
        m.createdAt = ts
        writeFileSync(mf, JSON.stringify(m))
      }

      // 0 arg (latest v2 vs working): identical -> No differences
      const d0 = await captureConsole(() => diffCommand([], { tables: null, schema: false, data: false, stat: false, limit: 20 }))
      assert.deepEqual(d0.logs, ['No differences'])

      // 2 args (v1 vs v2, both .ndjson.gz)
      const d2 = await captureConsole(() =>
        diffCommand(['v1', 'v2'], { tables: null, schema: false, data: false, stat: false, limit: 20 }),
      )
      const out2 = d2.logs.join('\n')
      assert.match(out2, /\+\+\+ v2\/schema\.prisma/)
      assert.match(out2, /User  \+1 -1 ~1/)
      assert.match(out2, /Log  \+1 -1 ~0/)

      // --stat + --schema only
      const dStat = await captureConsole(() =>
        diffCommand(['v1', 'v2'], { tables: null, schema: true, data: false, stat: true, limit: 20 }),
      )
      assert.match(dStat.logs.join('\n'), /schema\.prisma: 1 line\(s\) added, 0 removed/)

      // --data + --tables User + --limit 1
      const dLim = await captureConsole(() =>
        diffCommand(['v1'], { tables: 'User', schema: false, data: true, stat: false, limit: 1 }),
      )
      const outLim = dLim.logs.join('\n')
      assert.match(outLim, /User  \+1 -1 ~1/)
      assert.match(outLim, /\.\.\. and 2 more change\(s\)/)
      assert.doesNotMatch(outLim, /Log  /)
    })
  })

  it('exportCommand paginates BATCH=5000, uses RepeatableRead for postgres/mysql vs direct for sqlite, and validates --tables', async () => {
    await withTempDir(async (dir) => {
      const schema = `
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
          name String
        }
        model Note {
          id Int @id
          text String
        }
      `
      writeFakePrismaEnv(dir, {
        provider: 'postgresql',
        url: 'postgresql://u:p@localhost:5432/db',
        schema,
        adapterPkg: '@prisma/adapter-pg',
        adapterCode: 'export class PrismaPg {}',
        clientCode: `
          export const Prisma = {};
          export const calls = { txOpts: [], skips: [], disconnected: false };
          export class PrismaClient {
            async $transaction(fn, opts) {
              calls.txOpts.push(opts);
              return fn({
                user: {
                  async findMany({ skip, take, orderBy }) {
                    calls.skips.push({ skip, take, orderBy });
                    if (skip === 0) return Array.from({ length: 5000 }, (_, i) => ({ id: i + 1, name: 'u' + (i + 1) }));
                    if (skip === 5000) return [{ id: 5001, name: 'u5001' }];
                    return [];
                  }
                },
                note: {
                  async findMany() { return [{ id: 1, text: 'hello' }]; }
                }
              });
            }
            async $disconnect() { calls.disconnected = true; }
          }
        `,
      })

      // Partial export before full export -> fails
      await assert.rejects(() => exportCommand({ tables: 'User' }), /No existing snapshot found/)

      await captureConsole(() => exportCommand({ tables: null }))
      const userLines = readFileSync(join(dir, 'prisma', 'dbfreeze', 'data', 'User.ndjson'), 'utf8').trim().split('\n')
      assert.equal(userLines.length, 5001)
      assert.equal(existsSync(join(dir, 'prisma', 'dbfreeze', 'data', '_schema.prisma')), true)

      const clientMod = await import(new URL(`file:///${join(dir, 'src', 'generated', 'prisma', 'client.js').replace(/\\/g, '/')}`).href)
      assert.equal(clientMod.calls.txOpts[0].isolationLevel, 'RepeatableRead')
      assert.equal(clientMod.calls.skips[0].skip, 0)
      assert.equal(clientMod.calls.skips[1].skip, 5000)
      assert.equal(clientMod.calls.disconnected, true)

      // Partial export updates only User.ndjson
      writeFileSync(join(dir, 'prisma', 'dbfreeze', 'data', 'Note.ndjson'), '{"id":999,"text":"untouched"}\n')
      await captureConsole(() => exportCommand({ tables: 'User' }))
      assert.equal(readFileSync(join(dir, 'prisma', 'dbfreeze', 'data', 'Note.ndjson'), 'utf8'), '{"id":999,"text":"untouched"}\n')

      // Partial export fails if schema.prisma changed from _schema.prisma
      writeFileSync(join(dir, 'prisma', 'schema.prisma'), schema + '\n// changed\n')
      await assert.rejects(() => exportCommand({ tables: 'User' }), /schema\.prisma changed/)
    })

    // SQLite executes without RepeatableRead transaction
    await withTempDir(async (dir) => {
      const schema = `
        datasource db {
          provider = "sqlite"
        }
        generator client {
          provider = "prisma-client"
          output = "../src/generated/prisma"
          generatedFileExtension = "js"
        }
        model User {
          id Int @id
        }
      `
      writeFakePrismaEnv(dir, {
        provider: 'sqlite',
        url: 'file:./dev.db',
        schema,
        adapterPkg: '@prisma/adapter-better-sqlite3',
        adapterCode: 'export class PrismaBetterSqlite3 {}',
        clientCode: `
          export const Prisma = {};
          export const calls = { txCalled: false };
          export class PrismaClient {
            user = { async findMany() { return [{ id: 1 }]; } };
            async $transaction() { calls.txCalled = true; }
            async $disconnect() {}
          }
        `,
      })
      await captureConsole(() => exportCommand({ tables: null }))
      const clientMod = await import(new URL(`file:///${join(dir, 'src', 'generated', 'prisma', 'client.js').replace(/\\/g, '/')}`).href)
      assert.equal(clientMod.calls.txCalled, false)
    })
  })

  it('infoCommand runs 6 health checks, sets exitCode = 1 on failure, and supports --tables', async () => {
    await withTempDir(async (dir) => {
      const schema = `
        datasource db {
          provider = "sqlite"
        }
        generator client {
          provider = "prisma-client"
          output = "../src/generated/prisma"
          generatedFileExtension = "js"
        }
        model User {
          id Int @id
        }
      `
      writeFakePrismaEnv(dir, {
        provider: 'sqlite',
        url: 'file:./dev.db',
        schema,
        adapterPkg: '@prisma/adapter-better-sqlite3',
        adapterCode: 'export class PrismaBetterSqlite3 {}',
        clientCode: `
          export const Prisma = {};
          export class PrismaClient {
            user = { async count() { return 3; } };
            async $connect() {}
            async $disconnect() {}
          }
        `,
      })
      writeFileSync(join(dir, 'prisma', 'dbfreeze', 'data', 'User.ndjson'), '{"id":1}\n{"id":2}\n')

      const { restore } = setupFakeNpx(dir, 'process.exit(0);')
      const savedExit = process.exitCode
      try {
        process.exitCode = 0
        const okRes = await captureConsole(() => infoCommand({ tables: null }))
        assert.equal(process.exitCode, 0)
        assert.equal(okRes.logs.filter((l) => l.startsWith('✓ ')).length, 6)
        assert.ok(okRes.logs.some((l) => l.includes('User: db=3 row(s), local=2 row(s)')))

        const tblRes = await captureConsole(() => infoCommand({ tables: 'User' }))
        assert.ok(tblRes.logs.some((l) => l.includes('User: db=3 row(s), local=2 row(s)')))

        // Break config.json -> sets process.exitCode = 1
        writeFileSync(join(dir, 'prisma', 'dbfreeze', 'config.json'), '{bad json')
        await captureConsole(() => infoCommand({ tables: null }))
        assert.equal(process.exitCode, 1)
      } finally {
        process.exitCode = savedExit
        restore()
      }
    })
  })
})
