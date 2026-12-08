import assert from 'node:assert/strict'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import { seedCommand } from '../../src/commands/seed'
import { captureConsole, setupFakeNpx, withTempDir, writeFakePrismaEnv } from '../helpers'

describe('module: seed-dryrun & execution', () => {
  it('rolls back on --dry-run without running setval, and runs setval on --yes for postgresql with deferred FK ordering', async () => {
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
          id Int @id @default(autoincrement())
          managerId Int?
          manager User? @relation("M", fields: [managerId], references: [id])
          reports User[] @relation("M")
          posts Post[]
        }
        model Post {
          id Int @id
          userId Int
          user User @relation(fields: [userId], references: [id])
        }
      `
      writeFakePrismaEnv(dir, {
        provider: 'postgresql',
        url: 'postgresql://u:p@localhost:5432/db',
        schema,
        adapterPkg: '@prisma/adapter-pg',
        adapterCode: 'export class PrismaPg {}',
        clientCode: `
          export const Prisma = { DbNull: Symbol('DbNull'), JsonNull: Symbol('JsonNull') };
          export const events = [];
          export class PrismaClient {
            async $transaction(fn) {
              const tx = {
                user: {
                  async updateMany(a) { events.push(['user.updateMany', a]); },
                  async deleteMany() { events.push(['user.deleteMany']); },
                  async createMany({ data }) { events.push(['user.createMany', data.map(d => ({ ...d }))]); },
                  async update(a) { events.push(['user.update', a]); },
                  async count() { return 2; },
                },
                post: {
                  async deleteMany() { events.push(['post.deleteMany']); },
                  async createMany({ data }) { events.push(['post.createMany', data.map(d => ({ ...d }))]); },
                  async count() { return 1; },
                },
                async $queryRawUnsafe(sql) { events.push(['raw', sql]); },
              };
              try {
                return await fn(tx);
              } catch (e) {
                events.push(['rolledBack', e.constructor.name]);
                throw e;
              }
            }
            async $disconnect() { events.push(['disconnect']); }
          }
        `,
      })
      writeFileSync(join(dir, 'prisma', 'dbfreeze', 'data', 'User.ndjson'), '{"id":1,"managerId":2}\n{"id":2,"managerId":null}\n')
      writeFileSync(join(dir, 'prisma', 'dbfreeze', 'data', 'Post.ndjson'), '{"id":10,"userId":1}\n')

      const { restore } = setupFakeNpx(dir, 'process.exit(0);')
      try {
        const clientMod = await import(new URL(`file:///${join(dir, 'src', 'generated', 'prisma', 'client.js').replace(/\\/g, '/')}`).href)

        // 1. --dry-run
        const dryRes = await captureConsole(() => seedCommand({ yes: false, tables: null, check: false, dryRun: true }))
        assert.ok(dryRes.logs.some((l) => l.includes('Dry run completed — transaction rolled back')))
        assert.equal(clientMod.events.some((e: unknown[]) => e[0] === 'raw'), false)
        assert.equal(clientMod.events.some((e: unknown[]) => e[0] === 'rolledBack'), true)

        // Verify order: null deferred -> delete child (Post) then parent (User) -> createMany User (managerId nulled) -> createMany Post -> update User.managerId
        const names = clientMod.events.map((e: unknown[]) => e[0])
        assert.deepEqual(names, [
          'user.updateMany',
          'post.deleteMany',
          'user.deleteMany',
          'user.createMany',
          'post.createMany',
          'user.update',
          'rolledBack',
          'disconnect',
        ])

        // 2. --yes runs setval on Postgres
        clientMod.events.length = 0
        const yesRes = await captureConsole(() => seedCommand({ yes: true, tables: null, check: false, dryRun: false }))
        assert.ok(yesRes.logs.some((l) => l.includes('Seed completed')))
        const rawCall = clientMod.events.find((e: unknown[]) => e[0] === 'raw')
        assert.ok(rawCall)
        assert.match(rawCall[1], /SELECT setval\(pg_get_serial_sequence\('"User"', 'id'\)/)
      } finally {
        restore()
      }
    })
  })

  it('respects SQLite paramLimit=900 for createMany batch sizing', async () => {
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
        model Wide {
          id Int @id
          c1 String
          c2 String
          c3 String
          c4 String
          c5 String
          c6 String
          c7 String
          c8 String
          c9 String
        }
      `
      writeFakePrismaEnv(dir, {
        provider: 'sqlite',
        url: 'file:./dev.db',
        schema,
        adapterPkg: '@prisma/adapter-better-sqlite3',
        adapterCode: 'export class PrismaBetterSqlite3 {}',
        clientCode: `
          export const Prisma = { DbNull: null, JsonNull: null };
          export const batchSizes = [];
          export class PrismaClient {
            async $transaction(fn) {
              return fn({
                wide: {
                  async deleteMany() {},
                  async createMany({ data }) { batchSizes.push(data.length); },
                  async count() { return 100; },
                },
              });
            }
            async $disconnect() {}
          }
        `,
      })
      // 10 scalar fields => floor(900 / 10) = 90 rows per batch; 100 rows => batches [90, 10]
      const rows = Array.from({ length: 100 }, (_, i) =>
        JSON.stringify({ id: i + 1, c1: 'a', c2: 'b', c3: 'c', c4: 'd', c5: 'e', c6: 'f', c7: 'g', c8: 'h', c9: 'i' }),
      ).join('\n') + '\n'
      writeFileSync(join(dir, 'prisma', 'dbfreeze', 'data', 'Wide.ndjson'), rows)

      const { restore } = setupFakeNpx(dir, 'process.exit(0);')
      try {
        await captureConsole(() => seedCommand({ yes: true, tables: null, check: false, dryRun: false }))
        const clientMod = await import(new URL(`file:///${join(dir, 'src', 'generated', 'prisma', 'client.js').replace(/\\/g, '/')}`).href)
        assert.deepEqual(clientMod.batchSizes, [90, 10])
      } finally {
        restore()
      }
    })
  })
})
