import type { TableConfig } from '../types'

export function orderTables(tables: TableConfig[]): TableConfig[] {
  const files = new Set(tables.map((t) => t.file))
  if (files.size !== tables.length) {
    const dup = tables.map((t) => t.file).find((f, i, arr) => arr.indexOf(f) !== i)
    throw new Error(`Duplicate table file name in config: "${dup}"`)
  }

  const remaining = [...tables]
  const placed = new Set<string>()
  const result: TableConfig[] = []

  while (remaining.length > 0) {
    const idx = remaining.findIndex((t) =>
      (t.dependsOn ?? []).every((dep) => dep === t.file || !files.has(dep) || placed.has(dep)),
    )
    if (idx === -1) {
      const stuck = remaining.map((t) => t.file).join(', ')
      throw new Error(
        `Cannot compute insert order: there is a circular FK with required (NOT NULL) columns among these tables: ${stuck}. ` +
          'Make one of the FK columns optional, then re-run `npx dbfreeze generate`.',
      )
    }
    const [next] = remaining.splice(idx, 1)
    placed.add(next.file)
    result.push(next)
  }
  return result
}
