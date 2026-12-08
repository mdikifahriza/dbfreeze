import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { describe, it } from 'node:test'
import { withTempDir } from '../helpers'

const CLI = resolve(process.env.DBFREEZE_ROOT ?? process.cwd(), 'dist', 'cli.js')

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
    assert.match(intro.stdout, /dbfreeze v1\.0\.0/)
    assert.match(intro.stdout, /mdikifahriza/)

    for (const flag of ['help', '--help', '-h']) {
      const h = runCli([flag])
      assert.equal(h.status, 0)
      assert.match(h.stdout, /dbfreeze init \[--yes\]/)
    }

    for (const flag of ['version', '--version', '-v']) {
      const v = runCli([flag])
      assert.equal(v.status, 0)
      assert.equal(v.stdout.trim(), 'dbfreeze v1.0.0')
    }
  })

  it('rejects unknown commands, unknown flags, missing flag values, and invalid --limit', async () => {
    const unk = runCli(['bogus'])
    assert.equal(unk.status, 1)
    assert.match(unk.stderr, /Unknown command: bogus/)

    const badFlag = runCli(['rm', '-x'])
    assert.equal(badFlag.status, 1)
    assert.match(badFlag.stderr, /Unknown flag: -x/)

    const missingVal = runCli(['commit', '-m'])
    assert.equal(missingVal.status, 1)
    assert.match(missingVal.stderr, /Flag -m requires a value/)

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

  it('supports space-separated, comma-separated, repeated --tables, -- separator, and rejects unexpected positional args', async () => {
    const emptyTables = runCli(['seed', '--check', '--tables'])
    assert.equal(emptyTables.status, 1)
    assert.match(emptyTables.stderr, /Flag --tables requires a value/)

    const extraArg = runCli(['seed', '--yes', 'unexpected'])
    assert.equal(extraArg.status, 1)
    assert.match(extraArg.stderr, /Unexpected argument\(s\) for seed: unexpected/)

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
        ['seed', '--tables', 'User', 'Post', '--check'],
        ['seed', '--tables=User', 'Post', '--check'],
        ['seed', '--tables', 'User,Post', '--check'],
        ['seed', '--tables', 'User', '--tables', 'Post', '--check'],
      ]) {
        const res = runCli(argv, dir)
        assert.equal(res.status, 0, res.stderr)
        assert.match(res.stdout, /Post: 1 row\(s\)/)
        assert.match(res.stdout, /User: 1 row\(s\)/)
      }

      const diffSep = runCli(['diff', '--tables', 'User', 'Post', '--', 'v1'], dir)
      assert.equal(diffSep.status, 1)
      assert.match(diffSep.stderr, /Commit "v1" does not exist/)
    })
  })
})
