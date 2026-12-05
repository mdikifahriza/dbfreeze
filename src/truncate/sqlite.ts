import type { TruncateStrategy } from '../types'
import { quoteIdent } from '../utils'

export const sqliteTruncate: TruncateStrategy = {
  async truncateAll(run, tableNames) {
    if (tableNames.length === 0) return
    await run('PRAGMA defer_foreign_keys = ON')
    for (const table of [...tableNames].reverse()) {
      await run(`DELETE FROM ${quoteIdent(table, '"')}`)
    }
  },
}
