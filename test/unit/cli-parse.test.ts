import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { describe, it } from 'node:test'
import { withTempDir } from '../helpers'

const ROOT = process.env.DBFREEZE_ROOT ?? process.cwd()
const CLI = resolve(ROOT, 'dist', 'cli.js')
const PKG_VERSION: string = JSON.parse(readFileSync(resolve(ROOT, 'package.json'), 'utf8')).version

function runCli(args: string[], cwd?: string) {
  return spawnSync(process.execPath, [CLI, ...args], {
    cwd: cwd ?? process.cwd(),
    encoding: 'utf8',
  })
}

describe('cli.ts argument & flag parser', () => {
  it('shows INTRO with no args, HELP with help/-h/--help, and version with version/-v/--version', () => {
    const intro = runCli([])
    assert.equal(intro.status, 0)
    assert.ok(intro.stdout.includes(`dbfreeze v${PKG_VERSION}`))
    assert.match(intro.stdout, /mdikifahriza/)

    for (const flag of ['help', '--help', '-h']) {
      const h = runCli([flag])
      assert.equal(h.status, 0)
      assert.match(h.stdout, /dbfreeze init \[-y\|--yes\]/)
    }

    for (const flag of ['version', '--version', '-v']) {
      const v = runCli([flag])
      assert.equal(v.status, 0)
      assert.equal(v.stdout.trim(), `dbfreeze v${PKG_VERSION}`)
    }
  })

  it('rejects unknown commands, unknown flags, missing flag values, and invalid --limit', async () => {
    const unk = runCli(['bogus'])
    assert.equal(unk.status, 1)
    assert.match(unk.stderr, /Unknown command: bogus/)

    const badFlag = runCli(['rm', '-x'])
    assert.equal(badFlag.status, 1)
    assert.match(badFlag.stderr, /Unknown flag: -x/)

    const missingVal = runCli(['rm', '-b'])
    assert.equal(missingVal.status, 1)
    assert.match(missingVal.stderr, /Flag -b requires a value/)

    for (const bad of ['-1', '1.5', 'abc']) {
      const r = runCli(['diff', '--limit', bad])
      assert.equal(r.status, 1)
      assert.match(r.stderr, /--limit must be an integer >= 0/)
    }

    await withTempDir(() => {
      // --limit=0 is valid syntax; diff fails later with "No commits to diff yet"
      const r = runCli(['diff', '--limit=0'])
      assert.equal(r.status, 1)
      assert.match(r.stderr, /No commits to diff yet/)
    })
  })

  it('supports positional table names on seed/info/export, --tables on diff, commit/checkout with spaces, and migrate without -m', async () => {
    const emptyTables = runCli(['diff', '--tables'])
    assert.equal(emptyTables.status, 1)
    assert.match(emptyTables.stderr, /Flag --tables requires a value/)

    const badTablesFlag = runCli(['seed', '--check', '--tables', 'User'])
    assert.equal(badTablesFlag.status, 1)
    assert.match(badTablesFlag.stderr, /Unknown flag for seed: --tables/)

    const extraArg = runCli(['log', 'unexpected'])
    assert.equal(extraArg.status, 1)
    assert.match(extraArg.stderr, /Unexpected argument\(s\) for log: unexpected/)

    await withTempDir((dir) => {
      mkdirSync(join(dir, 'prisma', 'dbfreeze', 'data'), { recursive: true })
      writeFileSync(
        join(dir, 'prisma', 'schema.prisma'),
        'datasource db {\n  provider = "sqlite"\n}\nmodel User {\n  id Int @id\n}\nmodel Post {\n  id Int @id\n}\n',
      )
      writeFileSync(join(dir, 'prisma', 'dbfreeze', 'config.json'), JSON.stringify({ exclude: [] }))
      writeFileSync(join(dir, 'prisma', 'dbfreeze', 'data', 'User.ndjson'), '{"id":1}\n')
      writeFileSync(join(dir, 'prisma', 'dbfreeze', 'data', 'Post.ndjson'), '{"id":2}\n')

      for (const argv of [
        ['seed', 'User', 'Post', '--check'],
        ['seed', '--check', 'User', 'Post'],
        ['seed', '--check', 'User,Post'],
      ]) {
        const res = runCli(argv, dir)
        assert.equal(res.status, 0, res.stderr)
        assert.match(res.stdout, /Post: 1 row\(s\)/)
        assert.match(res.stdout, /User: 1 row\(s\)/)
      }

      const diffSep = runCli(['diff', '--tables', 'User', 'Post', '--', 'v1'], dir)
      assert.equal(diffSep.status, 1)
      assert.match(diffSep.stderr, /Commit "v1" does not exist/)

      writeFileSync(join(dir, 'prisma', 'dbfreeze', 'data', '_schema.prisma'), readFileSync(join(dir, 'prisma', 'schema.prisma'), 'utf8'))
      for (const argv of [
        ['commit', 'safe point 1'],
        ['commit', 'safe', 'point', '2'],
      ]) {
        const res = runCli(argv, dir)
        assert.equal(res.status, 0, res.stderr)
        assert.match(res.stdout, /Commit "safe point \d" created/)
      }

      const co = runCli(['checkout', 'safe', 'point', '1'], dir)
      assert.equal(co.status, 0, co.stderr)
      assert.match(co.stdout, /Checked out "safe point 1"/)

      const badMig = runCli(['migrate', 'bad/name'], dir)
      assert.equal(badMig.status, 1)
      assert.match(badMig.stderr, /Use `dbfreeze migrate <name>`/)
    })
  })
})
