import assert from 'node:assert/strict'
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import { gzipSync } from 'node:zlib'
import { diffLines, hunks } from '../../src/lib/difftext'
import { readNdjson } from '../../src/lib/ndjson'
import { sameDataTree, sameFile, sameTree } from '../../src/lib/tree'
import { withTempDir } from '../helpers'

describe('ndjson.ts, tree.ts, difftext.ts', () => {
  it('readNdjson reads plain .ndjson and .ndjson.gz, skips blank lines, and closes handles on early break', async () => {
    await withTempDir(async (dir) => {
      const plain = join(dir, 'a.ndjson')
      const gz = join(dir, 'a.ndjson.gz')
      const content = '{"id":1}\n\n   \n{"id":2}\n{"id":3}\n'
      writeFileSync(plain, content)
      writeFileSync(gz, gzipSync(content))

      const pRows: unknown[] = []
      for await (const item of readNdjson(plain)) pRows.push(item)
      assert.deepEqual(pRows, [
        { row: { id: 1 }, line: 1 },
        { row: { id: 2 }, line: 4 },
        { row: { id: 3 }, line: 5 },
      ])

      const gRows: unknown[] = []
      for await (const item of readNdjson(gz)) gRows.push(item)
      assert.deepEqual(gRows, pRows)

      // Early break must close file descriptor so unlink succeeds immediately
      for await (const item of readNdjson(plain)) {
        assert.equal(item.line, 1)
        break
      }
      rmSync(plain)
    })
  })

  it('readNdjson reports exact line numbers for invalid JSON and non-object values', async () => {
    await withTempDir(async (dir) => {
      const badJson = join(dir, 'bad.ndjson')
      writeFileSync(badJson, '{"id":1}\n{not valid\n')
      await assert.rejects(async () => {
        for await (const _ of readNdjson(badJson)) {
          // consume
        }
      }, /bad\.ndjson:2 is not valid JSON/)

      for (const literal of ['[]', '123', '"str"', 'null']) {
        const nonObj = join(dir, 'nonobj.ndjson')
        writeFileSync(nonObj, `{"id":1}\n\n${literal}\n`)
        await assert.rejects(async () => {
          for await (const _ of readNdjson(nonObj)) {
            // consume
          }
        }, /nonobj\.ndjson:3 must be a JSON object/)
      }
    })
  })

  it('sameFile, sameTree, and sameDataTree compare plain vs gzipped snapshots accurately', async () => {
    await withTempDir(async (dir) => {
      const f1 = join(dir, 'f1.txt')
      const f2 = join(dir, 'f2.txt')
      assert.equal(sameFile(f1, f2), true)
      writeFileSync(f1, 'abc')
      assert.equal(sameFile(f1, f2), false)
      writeFileSync(f2, 'abc')
      assert.equal(sameFile(f1, f2), true)
      writeFileSync(f2, 'abd')
      assert.equal(sameFile(f1, f2), false)

      const t1 = join(dir, 't1')
      const t2 = join(dir, 't2')
      mkdirSync(join(t1, 'sub'), { recursive: true })
      mkdirSync(join(t2, 'sub'), { recursive: true })
      writeFileSync(join(t1, 'sub', 'x.txt'), '1')
      writeFileSync(join(t2, 'sub', 'x.txt'), '1')
      assert.equal(sameTree(t1, t2), true)
      writeFileSync(join(t2, 'sub', 'x.txt'), '2')
      assert.equal(sameTree(t1, t2), false)

      const d1 = join(dir, 'd1')
      const d2 = join(dir, 'd2')
      mkdirSync(d1)
      mkdirSync(d2)
      writeFileSync(join(d1, 'User.ndjson'), '{"id":1}\n')
      writeFileSync(join(d2, 'User.ndjson.gz'), gzipSync('{"id":1}\n'))
      assert.equal(await sameDataTree(d1, d2), true)

      // 1-byte change inside gz
      writeFileSync(join(d2, 'User.ndjson.gz'), gzipSync('{"id":2}\n'))
      assert.equal(await sameDataTree(d1, d2), false)

      // Extra file in d2
      writeFileSync(join(d2, 'User.ndjson.gz'), gzipSync('{"id":1}\n'))
      writeFileSync(join(d2, 'Post.ndjson.gz'), gzipSync(''))
      assert.equal(await sameDataTree(d1, d2), false)
      assert.equal(readFileSync(join(d1, 'User.ndjson'), 'utf8'), '{"id":1}\n')
    })
  })

  it('difftext computes LCS diffs and merges overlapping hunks', () => {
    const a = ['1', '2', '3', '4', '5', '6', '7', '8', '9', '10', '11', '12']
    const b = ['1', '2x', '3', '4', '5', '6', '7', '8', '9', '10', '11x', '12']
    const ops = diffLines(a, b)
    const h = hunks(ops, 3)
    // Two distant changes -> 2 separate hunks
    assert.equal(h.filter((l) => l.startsWith('@@')).length, 2)
    assert.deepEqual(hunks(diffLines(a, a)), [])

    // Overlapping hunks (change at line 2 and line 5 with ctx=3)
    const c1 = ['1', '2', '3', '4', '5', '6']
    const c2 = ['1', '2x', '3', '4', '5x', '6']
    const merged = hunks(diffLines(c1, c2), 3)
    assert.equal(merged.filter((l) => l.startsWith('@@')).length, 1)
  })
})
