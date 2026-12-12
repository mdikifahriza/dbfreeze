import { existsSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { readNdjson } from './lib/ndjson'
import { type Model, scalarFields } from './schema'

const MAX_ERRORS = 25

// Hanya tabel dan kolom. Isi nilai tidak diperiksa, database tidak disentuh.
export async function checkColumns(dataDir: string, models: Model[], allTables: boolean): Promise<string[]> {
  const errors: string[] = []
  if (allTables) {
    const known = new Set(models.map((m) => `${m.name}.ndjson`))
    for (const f of existsSync(dataDir) ? readdirSync(dataDir) : []) {
      if (f.endsWith('.ndjson') && !known.has(f)) errors.push(`${f}: no such model in schema.prisma`)
    }
  }
  for (const m of models) {
    const file = join(dataDir, `${m.name}.ndjson`)
    if (!existsSync(file)) {
      errors.push(`${m.name}: ${m.name}.ndjson does not exist`)
      continue
    }
    const columns = scalarFields(m).map((f) => f.name)
    const known = new Set(columns)
    const seen = new Set<string>()
    for await (const { row, line } of readNdjson(file)) {
      const missing = columns.filter((c) => !(c in row))
      const extra = Object.keys(row).filter((c) => !known.has(c))
      const parts = [
        ...(missing.length > 0 ? [`missing column(s) ${missing.join(', ')}`] : []),
        ...(extra.length > 0 ? [`unknown column(s) ${extra.join(', ')}`] : []),
      ]
      const text = parts.join('; ')
      // Satu laporan per jenis masalah, baris pertama yang kena.
      if (text && !seen.has(text)) {
        seen.add(text)
        errors.push(`${m.name}:${line} ${text}`)
      }
    }
    if (errors.length >= MAX_ERRORS) break
  }
  return errors
}
