import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { decodeRow, encodeRow } from '../../src/codec'
import { parseSchema } from '../../src/schema'

const PrismaMock = {
  DbNull: Symbol('DbNull'),
  JsonNull: Symbol('JsonNull'),
}

describe('codec.ts', () => {
  const schema = parseSchema(`
    datasource db {
      provider = "postgresql"
    }
    enum Role {
      ADMIN
      USER
    }
    model AllTypes {
      id       Int        @id
      str      String
      flag     Boolean
      flt      Float
      big      BigInt
      dec      Decimal
      dt       DateTime
      bin      Bytes
      role     Role
      optJson  Json?
      reqJson  Json
      dates    DateTime[]
      bigs     BigInt[]
      bins     Bytes[]
      decs     Decimal[]
      optStr   String?
    }
  `)
  const model = schema.models.get('AllTypes')!

  it('encodes and decodes all scalar types and scalar arrays', () => {
    const now = new Date('2026-01-02T03:04:05.678Z')
    const rawBytes = Uint8Array.from([1, 2, 3, 255])
    const row = {
      id: 1,
      str: 'hello',
      flag: true,
      flt: 3.14,
      big: 9007199254740993n,
      dec: { toFixed: () => '123.45' },
      dt: now,
      bin: rawBytes,
      role: 'ADMIN',
      optJson: { a: 1 },
      reqJson: [1, 2],
      dates: [now],
      bigs: [10n, 20n],
      bins: [rawBytes],
      decs: [{ toFixed: () => '9.99' }],
      optStr: undefined,
    }

    const encoded = encodeRow(model, row)
    assert.deepEqual(encoded, {
      id: 1,
      str: 'hello',
      flag: true,
      flt: 3.14,
      big: '9007199254740993',
      dec: '123.45',
      dt: '2026-01-02T03:04:05.678Z',
      bin: Buffer.from(rawBytes).toString('base64'),
      role: 'ADMIN',
      optJson: { a: 1 },
      reqJson: [1, 2],
      dates: ['2026-01-02T03:04:05.678Z'],
      bigs: ['10', '20'],
      bins: [Buffer.from(rawBytes).toString('base64')],
      decs: ['9.99'],
      optStr: null,
    })

    const decoded = decodeRow(model, encoded, PrismaMock)
    assert.equal(decoded.id, 1)
    assert.equal(decoded.str, 'hello')
    assert.equal(decoded.flag, true)
    assert.equal(decoded.flt, 3.14)
    assert.equal(decoded.big, 9007199254740993n)
    assert.equal(decoded.dec, '123.45')
    assert.ok(decoded.dt instanceof Date)
    assert.equal((decoded.dt as Date).toISOString(), '2026-01-02T03:04:05.678Z')
    assert.ok(Buffer.isBuffer(decoded.bin))
    assert.deepEqual(decoded.bin, Buffer.from(rawBytes))
    assert.equal(decoded.role, 'ADMIN')
    assert.deepEqual(decoded.dates, [now])
    assert.deepEqual(decoded.bigs, [10n, 20n])
    assert.deepEqual(decoded.bins, [Buffer.from(rawBytes)])
    assert.deepEqual(decoded.decs, ['9.99'])
    assert.equal(decoded.optStr, null)
  })

  it('rejects non-finite Float values (NaN, Infinity, -Infinity)', () => {
    for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
      assert.throws(
        () => encodeRow(model, { id: 1, flt: bad }),
        /non-finite Float .* cannot be serialized to JSON/,
      )
    }
  })

  it('maps Json null to Prisma.DbNull for optional and Prisma.JsonNull for required', () => {
    const decoded = decodeRow(model, { optJson: null, reqJson: null }, PrismaMock)
    assert.equal(decoded.optJson, PrismaMock.DbNull)
    assert.equal(decoded.reqJson, PrismaMock.JsonNull)
  })

  it('skips fields absent from row during decodeRow', () => {
    const decoded = decodeRow(model, { id: 7 }, PrismaMock)
    assert.deepEqual(decoded, { id: 7 })
    assert.equal('str' in decoded, false)
    assert.equal('optJson' in decoded, false)
  })
})
