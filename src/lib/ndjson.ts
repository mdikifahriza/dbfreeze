import { createReadStream } from 'node:fs'
import { createInterface } from 'node:readline'
import { createGunzip } from 'node:zlib'
import type { Row } from '../codec'

export async function* readNdjson(file: string): AsyncGenerator<{ row: Row; line: number }> {
  const raw = createReadStream(file)
  const gunzip = file.endsWith('.gz') ? createGunzip() : null
  if (gunzip) raw.on('error', (err) => gunzip.destroy(err))
  const stream = gunzip ? raw.pipe(gunzip) : raw
  const rl = createInterface({ input: stream, crlfDelay: Infinity })
  let n = 0
  try {
    for await (const text of rl) {
      n++
      if (!text.trim()) continue
      let row: unknown
      try {
        row = JSON.parse(text)
      } catch {
        throw new Error(`${file}:${n} is not valid JSON`)
      }
      if (typeof row !== 'object' || row === null || Array.isArray(row)) {
        throw new Error(`${file}:${n} must be a JSON object`)
      }
      yield { row: row as Row, line: n }
    }
  } finally {
    rl.close()
    gunzip?.destroy()
    raw.destroy()
  }
}
