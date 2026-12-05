import type { TruncateStrategy } from '../types'
import { quoteIdent } from '../utils'

export interface MysqlTruncateOptions {
  ignoreForeignKeys?: boolean
}

export function createMysqlTruncate({ ignoreForeignKeys = false }: MysqlTruncateOptions = {}): TruncateStrategy {
  return {
    async truncateAll(run, tableNames) {
      if (tableNames.length === 0) return
      const children_first = [...tableNames].reverse()
      if (ignoreForeignKeys) await run('SET FOREIGN_KEY_CHECKS = 0')
      try {
        for (const table of children_first) await run(`DELETE FROM ${quoteIdent(table, '`')}`)
      } finally {
        if (ignoreForeignKeys) await run('SET FOREIGN_KEY_CHECKS = 1')
      }
    },

    async resetSequences(run, tableNames) {
      for (const table of tableNames) await run(`ALTER TABLE ${quoteIdent(table, '`')} AUTO_INCREMENT = 1`)
    },
  }
}

export const mysqlTruncate: TruncateStrategy = createMysqlTruncate()
