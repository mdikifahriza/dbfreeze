import crypto from 'node:crypto'
import { encodeRow } from '../codec'
import type { Row, SnapshotAdapter } from '../types'

function sortKeys(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(sortKeys)
  if (v !== null && typeof v === 'object') {
    const o = v as Record<string, unknown>
    return Object.fromEntries(
      Object.keys(o)
        .sort()
        .map((k) => [k, sortKeys(o[k])]),
    )
  }
  return v
}

export function canonicalLine(row: Row): string {
  return JSON.stringify(sortKeys(encodeRow(row)))
}

const MOD = 1n << 256n

export class RowsetHasher {
  private sum = 0n
  private count = 0

  add(row: Row): void {
    const h = crypto.createHash('sha256').update(canonicalLine(row)).digest('hex')
    this.sum = (this.sum + BigInt('0x' + h)) % MOD
    this.count++
  }

  get rows(): number {
    return this.count
  }

  digest(): string {
    return crypto.createHash('sha256').update(`${this.sum.toString(16)}:${this.count}`).digest('hex')
  }
}

export async function hashDbTable(reader: SnapshotAdapter, key: string, batchSize = 5000): Promise<string> {
  const hasher = new RowsetHasher()
  if (reader.findBatches) {
    for await (const batch of reader.findBatches(key, batchSize)) for (const row of batch) hasher.add(row)
  } else {
    for (const row of await reader.findMany(key)) hasher.add(row)
  }
  return hasher.digest()
}
