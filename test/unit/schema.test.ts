import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { activeModels, keyWhere, lowerFirst, parseSchema, scalarFields } from '../../src/schema'

describe('schema.ts', () => {
  it('normalizes provider = "postgres" to "postgresql" and rejects unsupported providers', () => {
    const pg = parseSchema(`
      datasource db {
        provider = "postgres"
      }
      model User {
        id Int @id
      }
    `)
    assert.equal(pg.provider, 'postgresql')

    for (const p of ['mysql', 'sqlite'] as const) {
      const s = parseSchema(`datasource db {\n provider = "${p}"\n}\nmodel A {\n id Int @id\n}`)
      assert.equal(s.provider, p)
    }

    assert.throws(
      () => parseSchema(`datasource db {\n provider = "sqlserver"\n}\nmodel A {\n id Int @id\n}`),
      /Provider "sqlserver" is not supported/,
    )
    assert.throws(() => parseSchema(`model A {\n id Int @id\n}`), /datasource not found/)
  })

  it('parses generator prisma-client output and generatedFileExtension (default ts vs custom)', () => {
    const s1 = parseSchema(`
      datasource db {
        provider = "postgresql"
      }
      generator client {
        provider = "prisma-client"
        output = "../src/generated/prisma"
      }
    `)
    assert.deepEqual(s1.generator, { output: '../src/generated/prisma', ext: 'ts' })

    const s2 = parseSchema(`
      datasource db {
        provider = "sqlite"
      }
      generator other {
        provider = "other"
      }
      generator client {
        provider = "prisma-client"
        output = "./gen"
        generatedFileExtension = "js"
      }
    `)
    assert.deepEqual(s2.generator, { output: './gen', ext: 'js' })
  })

  it('parses multi-line blocks, ignores delimiters and // inside string literals, strips comments', () => {
    const s = parseSchema(`
      datasource db {
        provider = "postgresql"
      }
      enum Role {
        ADMIN // admin role
        USER
        @@map("roles")
      }
      model Item {
        id    Int    @id @default(autoincrement())
        url   String @default("http://example.com/(a)[b]") // trailing comment
        meta  String @default("escaped \\" // not comment")
        role  Role   @default(USER)
        tags  String[]
        label String? @map("lbl")
        updatedAt DateTime @updatedAt
        @@map("items")
        @@id(
          [
            id,
            url
          ],
          name: "pk_item"
        )
      }
    `)

    assert.deepEqual([...s.enums.get('Role')!], ['ADMIN', 'USER'])
    const item = s.models.get('Item')!
    assert.equal(item.table, 'items')
    assert.equal(item.fields.find((f) => f.name === 'url')!.default, '"http://example.com/(a)[b]"')
    assert.equal(item.fields.find((f) => f.name === 'meta')!.default, '"escaped \\" // not comment"')
    assert.equal(item.fields.find((f) => f.name === 'tags')!.isList, true)
    assert.equal(item.fields.find((f) => f.name === 'label')!.map, 'lbl')
    assert.equal(item.fields.find((f) => f.name === 'updatedAt')!.updatedAt, true)
  })

  it('parses nested @default(...) and throws on incomplete attributes', () => {
    const s = parseSchema(`
      datasource db {
        provider = "postgresql"
      }
      model Token {
        id String @id @default(dbgenerated("gen_random_uuid()"))
      }
    `)
    assert.equal(s.models.get('Token')!.fields[0].default, 'dbgenerated("gen_random_uuid()")')

    assert.throws(
      () =>
        parseSchema(`
          datasource db {
            provider = "postgresql"
          }
          model Bad {
            id Int @id ) @default(foo(1)
          }
        `),
      /Incomplete attribute @default/,
    )
  })

  it('collects uniqueKeys and respects key priority (@id -> @@id -> uniqueKeys[0])', () => {
    const s = parseSchema(`
      datasource db {
        provider = "postgresql"
      }
      model A {
        id Int @id
        email String @unique
        code String
        @@unique([email, code], name: "uq_ec")
      }
      model B {
        a Int
        b Int
        c String @unique
        @@id([a, b])
      }
      model C {
        email String @unique
        code String @unique
      }
      model D {
        name String
      }
    `)

    assert.deepEqual(s.models.get('A')!.key, { fields: ['id'], name: null })
    assert.equal(s.models.get('A')!.uniqueKeys.length, 2)
    assert.deepEqual(s.models.get('B')!.key, { fields: ['a', 'b'], name: null })
    assert.deepEqual(s.models.get('C')!.key, { fields: ['email'], name: null })
    assert.equal(s.models.get('D')!.key, null)
  })

  it('keyWhere builds single PK, default composite PK, custom named composite PK, and throws without key', () => {
    const s = parseSchema(`
      datasource db {
        provider = "postgresql"
      }
      model Single {
        id Int @id
      }
      model CompDefault {
        a Int
        b String
        @@id([a, b])
      }
      model CompNamed {
        a Int
        b String
        @@id([a, b], name: "customKey")
      }
      model Keyless {
        x String
      }
    `)

    assert.deepEqual(keyWhere(s.models.get('Single')!, { id: 42 }), { id: 42 })
    assert.deepEqual(keyWhere(s.models.get('CompDefault')!, { a: 1, b: 'x' }), { a_b: { a: 1, b: 'x' } })
    assert.deepEqual(keyWhere(s.models.get('CompNamed')!, { a: 1, b: 'x' }), { customKey: { a: 1, b: 'x' } })
    assert.throws(() => keyWhere(s.models.get('Keyless')!, { x: 'a' }), /has no @id\/@unique/)
  })

  it('activeModels validates exclude and Unsupported columns', () => {
    const s = parseSchema(`
      datasource db {
        provider = "postgresql"
      }
      model User {
        id Int @id
      }
      model Audit {
        id Int @id
        vec Unsupported("tsvector")
      }
    `)

    assert.throws(() => activeModels(s, ['Ghost']), /does not exist in schema\.prisma/)
    assert.throws(() => activeModels(s, []), /Model Audit has an Unsupported/)
    const active = activeModels(s, ['Audit'])
    assert.deepEqual(
      active.map((m) => m.name),
      ['User'],
    )
  })

  it('scalarFields filters relations and lowerFirst lowercases first char', () => {
    const s = parseSchema(`
      datasource db {
        provider = "postgresql"
      }
      enum Role {
        USER
      }
      model User {
        id Int @id
        role Role
        posts Post[]
      }
      model Post {
        id Int @id
        userId Int
        user User @relation(fields: [userId], references: [id])
      }
    `)
    assert.deepEqual(
      scalarFields(s.models.get('Post')!).map((f) => f.name),
      ['id', 'userId'],
    )
    assert.deepEqual(
      scalarFields(s.models.get('User')!).map((f) => f.name),
      ['id', 'role'],
    )
    assert.equal(lowerFirst('PostCategory'), 'postCategory')
  })
})
