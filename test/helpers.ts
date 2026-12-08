import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

export function withTempDir(fn: (dir: string) => Promise<void> | void): Promise<void> | void {
  const dir = mkdtempSync(join(tmpdir(), 'dbfreeze-test-'))
  const origCwd = process.cwd()
  process.chdir(dir)
  const cleanup = () => {
    process.chdir(origCwd)
    rmSync(dir, { recursive: true, force: true })
  }
  try {
    const res = fn(dir)
    if (res && typeof (res as Promise<void>).then === 'function') {
      return (res as Promise<void>).finally(cleanup)
    }
    cleanup()
  } catch (err) {
    cleanup()
    throw err
  }
}

export async function captureConsole(fn: () => Promise<void> | void): Promise<{ logs: string[]; warns: string[] }> {
  const logs: string[] = []
  const warns: string[] = []
  const origLog = console.log
  const origWarn = console.warn
  console.log = (...args: unknown[]) => logs.push(args.map(String).join(' '))
  console.warn = (...args: unknown[]) => warns.push(args.map(String).join(' '))
  try {
    await fn()
  } finally {
    console.log = origLog
    console.warn = origWarn
  }
  return { logs, warns }
}

/**
 * Installs a fake `npx` executable in `<dir>/bin` and prepends it to PATH.
 * Also supports creating fake adapter packages and generated Prisma client.
 */
export function setupFakeNpx(dir: string, scriptJs: string): { binDir: string; restore: () => void } {
  const binDir = join(dir, 'bin')
  mkdirSync(binDir, { recursive: true })
  const jsFile = join(binDir, 'npx-mock.mjs')
  writeFileSync(jsFile, scriptJs)
  if (process.platform === 'win32') {
    writeFileSync(join(binDir, 'npx.cmd'), `@echo off\r\n"${process.execPath}" "${jsFile}" %*\r\n`)
  } else {
    const sh = join(binDir, 'npx')
    writeFileSync(sh, `#!/bin/sh\nexec "${process.execPath}" "${jsFile}" "$@"\n`)
    chmodSync(sh, 0o755)
  }
  const origPath = process.env.PATH ?? ''
  const sep = process.platform === 'win32' ? ';' : ':'
  process.env.PATH = `${binDir}${sep}${origPath}`
  return {
    binDir,
    restore: () => {
      process.env.PATH = origPath
    },
  }
}

export function writeFakePrismaEnv(
  dir: string,
  options: {
    provider: 'postgresql' | 'mysql' | 'sqlite'
    url: string
    schema: string
    clientCode: string
    adapterPkg: string
    adapterCode: string
    exclude?: string[]
  },
): void {
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'test-app', type: 'module' }))
  mkdirSync(join(dir, 'prisma', 'dbfreeze', 'data'), { recursive: true })
  writeFileSync(join(dir, 'prisma', 'schema.prisma'), options.schema)
  writeFileSync(
    join(dir, 'prisma', 'dbfreeze', 'config.json'),
    JSON.stringify({ exclude: options.exclude ?? [] }, null, 2) + '\n',
  )
  writeFileSync(
    join(dir, 'prisma.config.mjs'),
    `export default { datasource: { url: ${JSON.stringify(options.url)} } }\n`,
  )

  const adapterDir = join(dir, 'node_modules', ...options.adapterPkg.split('/'))
  mkdirSync(adapterDir, { recursive: true })
  writeFileSync(join(adapterDir, 'package.json'), JSON.stringify({ name: options.adapterPkg, type: 'module', main: 'index.mjs' }))
  writeFileSync(join(adapterDir, 'index.mjs'), options.adapterCode)

  const clientDir = join(dir, 'src', 'generated', 'prisma')
  mkdirSync(clientDir, { recursive: true })
  writeFileSync(join(clientDir, 'client.js'), options.clientCode)
}
