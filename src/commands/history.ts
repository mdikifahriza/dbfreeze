import { createHash } from 'node:crypto'
import {
  copyFileSync,
  createReadStream,
  createWriteStream,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { join } from 'node:path'
import { pipeline } from 'node:stream/promises'
import { createGunzip, createGzip } from 'node:zlib'
import { checkColumns } from '../check'
import { sameDataTree, sameFile } from '../lib/tree'
import { activeModels, loadSchema } from '../schema'
import { type Paths, paths } from '../paths'

const NAME = /^[A-Za-z0-9](?:[A-Za-z0-9 ._-]*[A-Za-z0-9_-])?$/

interface Meta {
  name: string
  createdAt: string
  files?: Record<string, string>
}

async function fileSha256(file: string): Promise<string> {
  const hash = createHash('sha256')
  await pipeline(createReadStream(file), hash)
  return hash.digest('hex')
}

async function compressFile(src: string, dest: string): Promise<void> {
  await pipeline(createReadStream(src), createGzip(), createWriteStream(dest))
}

async function decompressFile(src: string, dest: string): Promise<void> {
  await pipeline(createReadStream(src), createGunzip(), createWriteStream(dest))
}

export function dirSize(dir: string): number {
  if (!existsSync(dir)) return 0
  let total = 0
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, e.name)
    total += e.isDirectory() ? dirSize(full) : statSync(full).size
  }
  return total
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`
}

export function readCommits(p: Paths): Meta[] {
  if (!existsSync(p.history)) return []
  const out: Meta[] = []
  for (const e of readdirSync(p.history, { withFileTypes: true })) {
    const f = join(p.history, e.name, 'meta.json')
    if (e.isDirectory() && existsSync(f)) out.push(JSON.parse(readFileSync(f, 'utf8')))
  }
  return out.sort((a, b) => a.createdAt.localeCompare(b.createdAt))
}

export function commitDir(p: Paths, name: string): string {
  const dir = join(p.history, name)
  if (!existsSync(join(dir, 'meta.json'))) throw new Error(`Commit "${name}" does not exist`)
  return dir
}

export async function commitCommand(name: string | undefined): Promise<void> {
  const p = paths()
  const trimmed = name?.trim()
  if (!trimmed || !NAME.test(trimmed)) {
    throw new Error('Use `dbfreeze commit <name>` (letters, numbers, spaces, dots, underscores, hyphens)')
  }
  const dir = join(p.history, trimmed)
  if (existsSync(dir)) throw new Error(`Commit "${trimmed}" already exists`)
  if (!existsSync(p.data)) throw new Error('No data yet. Run `dbfreeze export` first')
  const errors = await checkColumns(p.data, activeModels(loadSchema(p)), true)
  if (errors.length > 0) {
    throw new Error(`ndjson does not match schema.prisma:\n${errors.join('\n')}\nRun \`dbfreeze migrate\` or fix the ndjson first`)
  }

  const tmp = dir + '.tmp'
  rmSync(tmp, { recursive: true, force: true })
  mkdirSync(join(tmp, 'data'), { recursive: true })
  try {
    const files: Record<string, string> = {}
    for (const e of readdirSync(p.data, { withFileTypes: true })) {
      if (!e.isFile() || !e.name.endsWith('.ndjson')) continue
      const src = join(p.data, e.name)
      {
        const outName = `${e.name}.gz`
        const dest = join(tmp, 'data', outName)
        await compressFile(src, dest)
        files[outName] = await fileSha256(dest)
      }
    }
    copyFileSync(p.schema, join(tmp, 'schema.prisma'))
    const meta: Meta = { name: trimmed, createdAt: new Date().toISOString(), files }
    writeFileSync(join(tmp, 'meta.json'), JSON.stringify(meta, null, 2) + '\n')
    renameSync(tmp, dir)
    // ndjson sudah cocok dengan schema ini, jadi ini titik awal migrate berikutnya.
    copyFileSync(p.schema, p.baseline)
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
  console.log(`Commit "${trimmed}" created`)
}

export function logCommand(): void {
  const commits = readCommits(paths())
  if (commits.length === 0) {
    console.log('No commits yet')
    return
  }
  for (const c of commits) console.log(`${c.name}  ${c.createdAt}`)
}

async function matchesCommit(p: Paths, name: string): Promise<boolean> {
  const dir = join(p.history, name)
  return sameFile(p.schema, join(dir, 'schema.prisma')) && (await sameDataTree(p.data, join(dir, 'data')))
}

export async function checkoutCommand(name: string | undefined, flags: { force: boolean }): Promise<void> {
  const p = paths()
  if (!name) throw new Error('Usage: dbfreeze checkout <name> [--force]')
  const dir = commitDir(p, name)
  if (!flags.force) {
    const commits = readCommits(p)
    let matched = false
    for (const c of commits) {
      if (await matchesCommit(p, c.name)) {
        matched = true
        break
      }
    }
    if (!matched) {
      throw new Error('There are uncommitted changes. Commit first, or pass --force to overwrite')
    }
  }

  const meta: Meta = JSON.parse(readFileSync(join(dir, 'meta.json'), 'utf8'))
  const srcData = join(dir, 'data')
  if (meta.files) {
    for (const [rel, expected] of Object.entries(meta.files)) {
      const target = join(srcData, rel)
      if (!existsSync(target) || (await fileSha256(target)) !== expected) {
        throw new Error(`Archive file "${name}/data/${rel}" is corrupted or missing (checksum mismatch). Checkout aborted.`)
      }
    }
  }

  const tmp = p.data + '.tmp'
  rmSync(tmp, { recursive: true, force: true })
  mkdirSync(tmp, { recursive: true })
  try {
    if (existsSync(srcData)) {
      for (const e of readdirSync(srcData, { withFileTypes: true })) {
        if (!e.isFile() || e.name === '_schema.prisma') continue
        const src = join(srcData, e.name)
        if (e.name.endsWith('.ndjson.gz')) {
          await decompressFile(src, join(tmp, e.name.slice(0, -'.gz'.length)))
        } else {
          copyFileSync(src, join(tmp, e.name))
        }
      }
    }
    copyFileSync(join(dir, 'schema.prisma'), join(tmp, '_schema.prisma'))
    rmSync(p.data, { recursive: true, force: true })
    renameSync(tmp, p.data)
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }

  copyFileSync(join(dir, 'schema.prisma'), p.schema)
  console.log(`Checked out "${name}" (local files only; database is not touched)`)
  console.log('To sync the database: `dbfreeze push`, then `dbfreeze seed`')
}

export function rmCommand(name: string | undefined): void {
  const p = paths()
  const commits = readCommits(p)
  let end = Math.max(0, commits.length - 1)
  if (name !== undefined) {
    end = commits.findIndex((c) => c.name === name)
    if (end === -1) throw new Error(`Commit "${name}" does not exist`)
  }
  const targets = commits.slice(0, end)
  let bytes = 0
  for (const t of targets) {
    const dir = join(p.history, t.name)
    bytes += dirSize(dir)
    rmSync(dir, { recursive: true, force: true })
    console.log(`- ${t.name}`)
  }
  console.log(targets.length > 0 ? `Removed ${targets.length} commit(s) (${formatBytes(bytes)} freed)` : 'Nothing to remove')
}
