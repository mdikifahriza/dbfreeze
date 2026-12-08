import { createHash } from 'node:crypto'
import {
  copyFileSync,
  cpSync,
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
import { createInterface } from 'node:readline/promises'
import { pipeline } from 'node:stream/promises'
import { createGunzip, createGzip } from 'node:zlib'
import { sameDataTree, sameFile, sameTree } from '../lib/tree'
import { type Paths, paths } from '../paths'

const NAME = /^[A-Za-z0-9](?:[A-Za-z0-9 ._-]*[A-Za-z0-9_-])?$/

interface Meta {
  name: string
  createdAt: string
  files?: Record<string, string>
}

async function ask(question: string): Promise<string> {
  const rl = createInterface({ input: process.stdin, output: process.stdout })
  const answer = await rl.question(question)
  rl.close()
  return answer.trim().toLowerCase()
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
  if (!existsSync(p.baseline)) throw new Error('No data yet. Run `dbfreeze export` first')
  if (!sameFile(p.baseline, p.schema)) {
    throw new Error('schema.prisma changed since the last export/migrate. Run `dbfreeze migrate` or `dbfreeze export` first')
  }

  const tmp = dir + '.tmp'
  rmSync(tmp, { recursive: true, force: true })
  mkdirSync(join(tmp, 'data'), { recursive: true })
  try {
    const files: Record<string, string> = {}
    for (const e of readdirSync(p.data, { withFileTypes: true })) {
      if (!e.isFile()) continue
      const src = join(p.data, e.name)
      if (e.name.endsWith('.ndjson')) {
        const outName = `${e.name}.gz`
        const dest = join(tmp, 'data', outName)
        await compressFile(src, dest)
        files[outName] = await fileSha256(dest)
      } else {
        const dest = join(tmp, 'data', e.name)
        copyFileSync(src, dest)
        files[e.name] = await fileSha256(dest)
      }
    }
    copyFileSync(p.schema, join(tmp, 'schema.prisma'))
    if (existsSync(p.migrations)) cpSync(p.migrations, join(tmp, 'migrations'), { recursive: true })
    const meta: Meta = { name: trimmed, createdAt: new Date().toISOString(), files }
    writeFileSync(join(tmp, 'meta.json'), JSON.stringify(meta, null, 2) + '\n')
    renameSync(tmp, dir)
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
  return (
    sameFile(p.schema, join(dir, 'schema.prisma')) &&
    (await sameDataTree(p.data, join(dir, 'data'))) &&
    sameTree(p.migrations, join(dir, 'migrations'))
  )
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
        if (!e.isFile()) continue
        const src = join(srcData, e.name)
        if (e.name.endsWith('.ndjson.gz')) {
          await decompressFile(src, join(tmp, e.name.slice(0, -'.gz'.length)))
        } else {
          copyFileSync(src, join(tmp, e.name))
        }
      }
    }
    rmSync(p.data, { recursive: true, force: true })
    renameSync(tmp, p.data)
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }

  copyFileSync(join(dir, 'schema.prisma'), p.schema)
  rmSync(p.migrations, { recursive: true, force: true })
  if (existsSync(join(dir, 'migrations'))) cpSync(join(dir, 'migrations'), p.migrations, { recursive: true })
  console.log(`Checked out "${name}" (local files only; database is not touched)`)
  console.log('To sync the remote database: `dbfreeze push --reset --yes` (going back) or `dbfreeze push` (going forward), then `dbfreeze seed --yes`')
}

export async function rmCommand(
  args: string[],
  flags: { before: string | null; older: boolean; yes: boolean },
): Promise<void> {
  const p = paths()
  const hasNames = args.length > 0
  const hasBefore = flags.before !== null
  const hasOlder = flags.older
  const modeCount = Number(hasNames) + Number(hasBefore) + Number(hasOlder)

  if (modeCount === 0) {
    throw new Error('Usage: dbfreeze rm <name...> [-y|--yes] | dbfreeze rm -b <name> [-y|--yes] | dbfreeze rm -o [-y|--yes]')
  }
  if (modeCount > 1) {
    throw new Error('Specify only one of: <name...>, -b/--before <name>, or -o/--older')
  }

  const commits = readCommits(p)
  let targets: Meta[] = []

  if (hasNames) {
    const byName = new Map(commits.map((c) => [c.name, c]))
    for (const n of new Set(args)) {
      commitDir(p, n)
      const meta = byName.get(n)
      if (meta) targets.push(meta)
    }
  } else if (hasBefore) {
    if (!flags.before) throw new Error('Flag -b/--before requires a commit name')
    const idx = commits.findIndex((c) => c.name === flags.before)
    if (idx === -1) throw new Error(`Commit "${flags.before}" does not exist`)
    if (idx === 0) {
      console.log(`No commits exist before "${flags.before}".`)
      return
    }
    targets = commits.slice(0, idx)
  } else {
    if (commits.length === 0) {
      console.log('No commits yet')
      return
    }
    if (commits.length === 1) {
      console.log(`Only 1 commit exists ("${commits[0].name}"), nothing to remove.`)
      return
    }
    targets = commits.slice(0, -1)
  }

  const targetSet = new Set(targets.map((t) => t.name))
  const remaining = commits.filter((c) => !targetSet.has(c.name))

  if (existsSync(p.data) && existsSync(p.schema)) {
    let removesCurrent = false
    for (const t of targets) {
      if (await matchesCommit(p, t.name)) {
        removesCurrent = true
        break
      }
    }
    if (removesCurrent) {
      let remainingMatches = false
      for (const r of remaining) {
        if (await matchesCommit(p, r.name)) {
          remainingMatches = true
          break
        }
      }
      if (!remainingMatches) {
        console.warn('Warning: this removes the only commit matching your current working state. A future checkout will require --force unless you commit again.')
      }
    }
  }

  let totalBytes = 0
  const sizes = targets.map((t) => {
    const size = dirSize(join(p.history, t.name))
    totalBytes += size
    return { meta: t, size }
  })

  console.log(`Will be removed from prisma/dbfreeze/history/ (${targets.length} commit(s), ${formatBytes(totalBytes)}):`)
  for (const { meta, size } of sizes) {
    console.log(`  - ${meta.name}  (${meta.createdAt}, ${formatBytes(size)})`)
  }
  console.log('\nNot touched: prisma/dbfreeze/data/, config.json, prisma/schema.prisma, prisma/migrations/, and the database.')
  console.log('Warning: history/ is git-ignored, so deleted commits cannot be recovered.\n')

  if (!flags.yes && (await ask('Continue? (y/n) ')) !== 'y') {
    console.log('Cancelled.')
    return
  }

  for (const t of targets) {
    const dir = join(p.history, t.name)
    rmSync(join(dir, 'meta.json'), { force: true })
    rmSync(dir, { recursive: true, force: true })
  }

  console.log(`Done. Removed ${targets.length} commit(s) (${formatBytes(totalBytes)} freed).`)
}
