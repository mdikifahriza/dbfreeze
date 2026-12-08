import { build } from 'esbuild'
import { mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { spawnSync } from 'node:child_process'

const root = resolve(import.meta.dirname, '..')

function findTests(dir) {
  const out = []
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, e.name)
    if (e.isDirectory()) out.push(...findTests(full))
    else if (e.name.endsWith('.test.ts')) out.push(full)
  }
  return out.sort()
}

const filter = process.argv[2]
let files = findTests(join(root, 'test'))
if (filter) files = files.filter((f) => f.includes(filter))

const outDir = mkdtempSync(join(tmpdir(), 'dbfreeze-wb-'))
try {
  await build({
    entryPoints: files,
    outdir: outDir,
    outbase: join(root, 'test'),
    bundle: true,
    format: 'esm',
    platform: 'node',
    target: 'node22',
    packages: 'external',
    sourcemap: 'inline',
    outExtension: { '.js': '.mjs' },
  })

  const compiled = findTestsInternal(outDir)
  const r = spawnSync(process.execPath, ['--test', ...compiled], {
    cwd: root,
    stdio: 'inherit',
    env: { ...process.env, DBFREEZE_ROOT: root },
  })
  process.exitCode = r.status ?? 1
} finally {
  rmSync(outDir, { recursive: true, force: true })
}

function findTestsInternal(dir) {
  const out = []
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, e.name)
    if (e.isDirectory()) out.push(...findTestsInternal(full))
    else if (e.name.endsWith('.mjs')) out.push(full)
  }
  return out.sort()
}
