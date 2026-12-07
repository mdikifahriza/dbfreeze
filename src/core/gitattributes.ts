import fs from 'node:fs'
import path from 'node:path'

export const GITATTRIBUTES_CONTENT = `# dbfreeze: the sha256 checksum is computed from the raw bytes of the file. Without this, git (core.autocrlf) on Windows
# can change line endings on checkout and make seed fail even though the data is the same.
*.ndjson text eol=lf
manifest.json text eol=lf
_schema.json text eol=lf
`

export function ensureGitattributes(dataDir: string): boolean {
  const file = path.join(dataDir, '.gitattributes')
  if (fs.existsSync(file)) return false
  fs.mkdirSync(dataDir, { recursive: true })
  fs.writeFileSync(file, GITATTRIBUTES_CONTENT)
  return true
}

export function ensureGitignore(dataDir: string, cwd: string): boolean {
  const gitignore = path.join(cwd, '.gitignore')
  const dataDirRel = path.relative(cwd, dataDir).replace(/\\/g, '/')
  const lines = [
    `# dbfreeze: ignore snapshot data directory (untracked by default)`,
    `${dataDirRel}/`,
  ].join('\n') + '\n'

  let existing = ''
  if (fs.existsSync(gitignore)) {
    existing = fs.readFileSync(gitignore, 'utf8')
  }

  if (existing.includes(dataDirRel + '/')) return false

  fs.appendFileSync(gitignore, existing ? '\n' + lines : lines)
  return true
}
