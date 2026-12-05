import type { DbSchema } from '../sql/types'
import type { DeferredColumns, TableConfig } from '../types'
import type { Manifest } from './manifest'

export interface SchemaJson {
  version: 2
  dialect: string
  tables: Record<
    string,
    {
      columns: { name: string; type: string; dbType: string; nullable: boolean; generated?: true }[]
      primaryKey: string[]
      foreignKeys: { columns: string[]; refTable: string; refColumns: string[]; optional: boolean }[]
      deferredColumns?: string[]
    }
  >
}

export function buildSchemaJson(schema: DbSchema, tables: TableConfig[], deferred: DeferredColumns): SchemaJson {
  const out: SchemaJson = { version: 2, dialect: schema.dialect, tables: {} }
  for (const { key, file } of [...tables].sort((a, b) => (a.file < b.file ? -1 : 1))) {
    const t = schema.tables[key]
    if (!t) continue
    out.tables[file] = {
      columns: t.columns.map((c) => ({
        name: c.name,
        type: c.type,
        dbType: c.dbType,
        nullable: c.nullable,
        ...(c.generated ? { generated: true as const } : {}),
      })),
      primaryKey: t.primaryKey,
      foreignKeys: t.foreignKeys.map((f) => ({ columns: f.columns, refTable: f.refTable, refColumns: f.refColumns, optional: f.optional })),
      ...(deferred[file]?.length ? { deferredColumns: [...deferred[file]] } : {}),
    }
  }
  return out
}

export function buildSchemaMarkdown(schema: SchemaJson, manifest: Manifest): string {
  const names = Object.keys(schema.tables)
  const lines: string[] = [
    '# Snapshot schema',
    '',
    `Source dialect: ${schema.dialect} · ${names.length} tables. Generated automatically by \`dbfreeze export\`, do not edit.`,
    'Values in `.ndjson` files follow the types below: datetime = ISO-8601 UTC, bytes = base64, decimal = string.',
    '',
  ]

  for (const name of names) {
    const t = schema.tables[name]
    const m = manifest.tables[name]
    lines.push(`## ${name}${m ? ` (${m.rows} rows)` : ''}`, '')
    lines.push(`Primary key: ${t.primaryKey.length ? t.primaryKey.join(', ') : '(none)'}`, '')
    lines.push('| Column | Type | Null | Notes |', '|---|---|---|---|')
    for (const c of t.columns) {
      const notes: string[] = []
      if (t.primaryKey.includes(c.name)) notes.push('PK')
      for (const f of t.foreignKeys) {
        const i = f.columns.indexOf(c.name)
        if (i !== -1) notes.push(`FK → ${f.refTable}.${f.refColumns[i]}${t.deferredColumns?.includes(c.name) ? ' (deferred)' : ''}`)
      }
      if (c.generated) notes.push('generated, not exported')
      if (m?.redacted?.includes(c.name)) notes.push('masked')
      lines.push(`| ${c.name} | ${c.type} | ${c.nullable ? 'yes' : 'no'} | ${notes.join('; ')} |`)
    }
    lines.push('')
  }

  const relations = names.flatMap((n) =>
    schema.tables[n].foreignKeys.map((f) => `- ${n}.${f.columns.join(',')} → ${f.refTable}.${f.refColumns.join(',')}${f.optional ? ' (opsional)' : ''}`),
  )
  if (relations.length) lines.push('## Relasi', '', ...relations, '')
  return lines.join('\n')
}
