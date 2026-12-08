import assert from 'node:assert/strict'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import { gzipSync } from 'node:zlib'
import { checkoutCommand, commitCommand, logCommand, rmCommand } from '../../src/commands/history'
import { captureConsole, withTempDir } from '../helpers'

function seedWorking(dir: string, schemaText: string, rows: Record<string, string>) {
  mkdirSync(join(dir, 'prisma', 'dbfreeze', 'data'), { recursive: true })
  mkdirSync(join(dir, 'prisma', 'migrations', '20260101_init'), { recursive: true })
  writeFileSync(join(dir, 'prisma', 'schema.prisma'), schemaText)
  writeFileSync(join(dir, 'prisma', 'dbfreeze', 'data', '_schema.prisma'), schemaText)
  writeFileSync(join(dir, 'prisma', 'migrations', '20260101_init', 'migration.sql'), '-- init\n')
  for (const [m, content] of Object.entries(rows)) {
    writeFileSync(join(dir, 'prisma', 'dbfreeze', 'data', `${m}.ndjson`), content)
  }
}

describe('module: history.ts', () => {
  const schema1 = 'datasource db { provider = "postgresql" }\nmodel User { id Int @id\n name String }\n'
  const schema2 = 'datasource db { provider = "postgresql" }\nmodel User { id Int @id\n name String\n bio String? }\n'

  it('commits compressed .ndjson.gz with meta.files SHA-256 and enforces name/duplicate/schema checks', async () => {
    await withTempDir(async (dir) => {
      seedWorking(dir, schema1, { User: '{"id":1,"name":"Alice"}\n' })

      await assert.rejects(() => commitCommand(undefined), /Use `dbfreeze commit <name>`/)
      await assert.rejects(() => commitCommand('bad/name'), /Use `dbfreeze commit <name>`/)
      await assert.rejects(() => commitCommand('trailing.'), /Use `dbfreeze commit <name>`/)

      // Dirty schema relative to _schema.prisma
      writeFileSync(join(dir, 'prisma', 'schema.prisma'), schema2)
      await assert.rejects(() => commitCommand('v1'), /schema\.prisma changed/)
      writeFileSync(join(dir, 'prisma', 'schema.prisma'), schema1)

      await captureConsole(() => commitCommand('v1'))
      await assert.rejects(() => commitCommand('v1'), /already exists/)

      const hDir = join(dir, 'prisma', 'dbfreeze', 'history', 'v1')
      assert.equal(existsSync(join(hDir, 'data', 'User.ndjson.gz')), true)
      assert.equal(existsSync(join(hDir, 'data', 'User.ndjson')), false)
      assert.equal(existsSync(join(hDir, 'data', '_schema.prisma')), true)
      assert.equal(existsSync(join(hDir, 'schema.prisma')), true)
      assert.equal(existsSync(join(hDir, 'migrations', '20260101_init', 'migration.sql')), true)

      const meta = JSON.parse(readFileSync(join(hDir, 'meta.json'), 'utf8'))
      assert.equal(meta.name, 'v1')
      assert.ok(meta.files['User.ndjson.gz'])
      assert.ok(meta.files['_schema.prisma'])

      await captureConsole(() => commitCommand('safe point 1'))
      assert.equal(existsSync(join(dir, 'prisma', 'dbfreeze', 'history', 'safe point 1', 'meta.json')), true)
      await captureConsole(() => checkoutCommand('safe point 1', { force: false }))

      const { logs } = await captureConsole(() => logCommand())
      assert.equal(logs.length, 2)
      assert.match(logs[0], /^v1\s+\d{4}-\d{2}-\d{2}T/)
      assert.match(logs[1], /^safe point 1\s+\d{4}-\d{2}-\d{2}T/)
    })
  })

  it('checkout verifies SHA-256 checksums, blocks uncommitted changes without --force, and supports legacy commits', async () => {
    await withTempDir(async (dir) => {
      seedWorking(dir, schema1, { User: '{"id":1,"name":"Alice"}\n' })
      await captureConsole(() => commitCommand('v1'))

      // Modify working data (uncommitted change)
      writeFileSync(join(dir, 'prisma', 'dbfreeze', 'data', 'User.ndjson'), '{"id":1,"name":"Bob"}\n')
      await assert.rejects(() => checkoutCommand('v1', { force: false }), /uncommitted changes/)

      // With --force it restores
      await captureConsole(() => checkoutCommand('v1', { force: true }))
      assert.equal(readFileSync(join(dir, 'prisma', 'dbfreeze', 'data', 'User.ndjson'), 'utf8'), '{"id":1,"name":"Alice"}\n')

      // Clean checkout succeeds without --force after modifying to v2 and committing
      writeFileSync(join(dir, 'prisma', 'schema.prisma'), schema2)
      writeFileSync(join(dir, 'prisma', 'dbfreeze', 'data', '_schema.prisma'), schema2)
      writeFileSync(join(dir, 'prisma', 'dbfreeze', 'data', 'User.ndjson'), '{"id":1,"name":"Alice","bio":"hi"}\n')
      await captureConsole(() => commitCommand('v2'))

      await captureConsole(() => checkoutCommand('v1', { force: false }))
      assert.equal(readFileSync(join(dir, 'prisma', 'schema.prisma'), 'utf8'), schema1)

      // Corrupt 1 byte in v2 archive -> checkout aborts BEFORE overwriting working data
      const gzPath = join(dir, 'prisma', 'dbfreeze', 'history', 'v2', 'data', 'User.ndjson.gz')
      const buf = readFileSync(gzPath)
      buf[buf.length - 1] ^= 0xff
      writeFileSync(gzPath, buf)

      await assert.rejects(() => checkoutCommand('v2', { force: true }), /corrupted or missing \(checksum mismatch\)/)
      assert.equal(readFileSync(join(dir, 'prisma', 'dbfreeze', 'data', 'User.ndjson'), 'utf8'), '{"id":1,"name":"Alice"}\n')

      // Legacy commit without meta.files and plain .ndjson still checks out
      const legacyDir = join(dir, 'prisma', 'dbfreeze', 'history', 'legacy')
      mkdirSync(join(legacyDir, 'data'), { recursive: true })
      writeFileSync(join(legacyDir, 'meta.json'), JSON.stringify({ name: 'legacy', createdAt: '2025-01-01T00:00:00.000Z' }))
      writeFileSync(join(legacyDir, 'schema.prisma'), schema1)
      writeFileSync(join(legacyDir, 'data', '_schema.prisma'), schema1)
      writeFileSync(join(legacyDir, 'data', 'User.ndjson'), '{"id":99,"name":"Legacy"}\n')

      await captureConsole(() => checkoutCommand('legacy', { force: true }))
      assert.equal(readFileSync(join(dir, 'prisma', 'dbfreeze', 'data', 'User.ndjson'), 'utf8'), '{"id":99,"name":"Legacy"}\n')
    })
  })

  it('rm enforces exclusive mode flags, warns when removing sole matching commit, and deletes selectively', async () => {
    await withTempDir(async (dir) => {
      seedWorking(dir, schema1, { User: '{"id":1,"name":"Alice"}\n' })
      for (const name of ['v1', 'v2', 'v3', 'v4']) {
        writeFileSync(join(dir, 'prisma', 'dbfreeze', 'data', 'User.ndjson'), `{"id":1,"name":"${name}"}\n`)
        await captureConsole(() => commitCommand(name))
        // Ensure distinct createdAt ordering
        const metaPath = join(dir, 'prisma', 'dbfreeze', 'history', name, 'meta.json')
        const m = JSON.parse(readFileSync(metaPath, 'utf8'))
        m.createdAt = `2026-01-0${name.slice(1)}T00:00:00.000Z`
        writeFileSync(metaPath, JSON.stringify(m))
      }

      // Exclusivity checks
      await assert.rejects(() => rmCommand([], { before: null, older: false, yes: true }), /Usage: dbfreeze rm/)
      await assert.rejects(() => rmCommand(['v1'], { before: null, older: true, yes: true }), /Specify only one of/)
      await assert.rejects(() => rmCommand([], { before: 'v2', older: true, yes: true }), /Specify only one of/)

      // Removing v4 warns because working state currently matches v4
      const { warns } = await captureConsole(() => rmCommand(['v4'], { before: null, older: false, yes: true }))
      assert.ok(warns.some((w) => w.includes('removes the only commit matching your current working state')))
      assert.equal(existsSync(join(dir, 'prisma', 'dbfreeze', 'history', 'v4')), false)

      // rm -b v2 removes v1
      await captureConsole(() => rmCommand([], { before: 'v2', older: false, yes: true }))
      assert.equal(existsSync(join(dir, 'prisma', 'dbfreeze', 'history', 'v1')), false)
      assert.equal(existsSync(join(dir, 'prisma', 'dbfreeze', 'history', 'v2')), true)
      assert.equal(existsSync(join(dir, 'prisma', 'dbfreeze', 'history', 'v3')), true)

      // rm -o removes v2, keeps latest (v3)
      await captureConsole(() => rmCommand([], { before: null, older: true, yes: true }))
      assert.equal(existsSync(join(dir, 'prisma', 'dbfreeze', 'history', 'v2')), false)
      assert.equal(existsSync(join(dir, 'prisma', 'dbfreeze', 'history', 'v3')), true)
      // Sanity check gzip helper works
      assert.ok(gzipSync('ok').length > 0)
    })
  })
})
