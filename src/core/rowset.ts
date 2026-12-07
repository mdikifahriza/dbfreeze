import crypto from 'node:crypto'
import fs from 'node:fs'
import readline from 'node:readline'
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
  return canonicalEncoded(encodeRow(row))
}

function canonicalEncoded(encoded: unknown): string {
  return JSON.stringify(sortKeys(encoded))
}

const MOD = 1n << 256n

export class RowsetHasher {
  private sum = 0n
  private count = 0

  add(row: Row): void {
    this.push(canonicalLine(row))
  }

  addEncoded(encoded: Row): void {
    this.push(canonicalEncoded(encoded))
  }

  private push(line: string): void {
    const h = crypto.createHash('sha256').update(line).digest('hex')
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

export async function hashNdjsonFile(file: string): Promise<{ hash: string; rows: number }> {
  const hasher = new RowsetHasher()
  const rl = readline.createInterface({ input: fs.createReadStream(file, { encoding: 'utf8' }), crlfDelay: Infinity })
  let lineNo = 0
  for await (const raw of rl) {
    lineNo++
    const line = raw.trim()
    if (!line) continue
    let parsed: unknown
    try {
      parsed = JSON.parse(line)
    } catch (err) {
      throw new Error(`${file}: line ${lineNo} is not valid JSON (${(err as Error).message})`)
    }
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error(`${file}: line ${lineNo} is not an object`)
    hasher.addEncoded(parsed as Row)
  }
  return { hash: hasher.digest(), rows: hasher.rows }
}
