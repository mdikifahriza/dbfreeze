import { createHash } from 'node:crypto'
import { createReadStream, existsSync, readdirSync, readFileSync } from 'node:fs'
import { join, relative } from 'node:path'
import { pipeline } from 'node:stream/promises'
import { createGunzip } from 'node:zlib'

function walk(dir: string, base: string, out: string[]): string[] {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, e.name)
    if (e.isDirectory()) walk(full, base, out)
    else out.push(relative(base, full))
  }
  return out
}

export function sameFile(a: string, b: string): boolean {
  const ea = existsSync(a)
  const eb = existsSync(b)
  if (!ea || !eb) return ea === eb
  return readFileSync(a).equals(readFileSync(b))
}

export function sameTree(a: string, b: string): boolean {
  const ea = existsSync(a)
  const eb = existsSync(b)
  if (!ea || !eb) return ea === eb
  const fa = walk(a, a, []).sort()
  const fb = walk(b, b, []).sort()
  if (fa.length !== fb.length || fa.some((x, i) => x !== fb[i])) return false
  return fa.every((f) => readFileSync(join(a, f)).equals(readFileSync(join(b, f))))
}

function normalizeDataPath(rel: string): string {
  return rel.endsWith('.ndjson.gz') ? rel.slice(0, -'.gz'.length) : rel
}

async function contentHash(file: string): Promise<string> {
  const hash = createHash('sha256')
  if (file.endsWith('.gz')) {
    await pipeline(createReadStream(file), createGunzip(), hash)
  } else {
    await pipeline(createReadStream(file), hash)
  }
  return hash.digest('hex')
}

export async function sameDataTree(a: string, b: string): Promise<boolean> {
  const ea = existsSync(a)
  const eb = existsSync(b)
  if (!ea || !eb) return ea === eb
  const mapA = new Map(walk(a, a, []).map((f) => [normalizeDataPath(f), join(a, f)]))
  const mapB = new Map(walk(b, b, []).map((f) => [normalizeDataPath(f), join(b, f)]))
  if (mapA.size !== mapB.size) return false
  for (const [k, pa] of mapA) {
    const pb = mapB.get(k)
    if (!pb) return false
    if ((await contentHash(pa)) !== (await contentHash(pb))) return false
  }
  return true
}
