import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { plan } from '../../src/order'
import { activeModels, parseSchema } from '../../src/schema'

describe('order.ts', () => {
  it('orders parent before child deterministically', () => {
    const s = parseSchema(`
      datasource db {
        provider = "postgresql"
      }
      model Comment {
        id Int @id
        postId Int
        post Post @relation(fields: [postId], references: [id])
      }
      model Post {
        id Int @id
        userId Int
        user User @relation(fields: [userId], references: [id])
        comments Comment[]
      }
      model User {
        id Int @id
        posts Post[]
      }
      model Alpha {
        id Int @id
      }
    `)
    const models = activeModels(s, [])
    const pl = plan(models, s.models)
    assert.deepEqual(pl.order, ['Alpha', 'User', 'Post', 'Comment'])
    assert.equal(pl.deferred.size, 0)
  })

  it('rejects implicit many-to-many relations', () => {
    const s = parseSchema(`
      datasource db {
        provider = "postgresql"
      }
      model Post {
        id Int @id
        tags Tag[]
      }
      model Tag {
        id Int @id
        posts Post[]
      }
    `)
    assert.throws(() => plan(activeModels(s, []), s.models), /Implicit many-to-many relation/)
  })

  it('defers optional self-relations and rejects required self-relations', () => {
    const opt = parseSchema(`
      datasource db {
        provider = "postgresql"
      }
      model User {
        id Int @id
        managerId Int?
        manager User? @relation("Mgmt", fields: [managerId], references: [id])
        reports User[] @relation("Mgmt")
      }
    `)
    const pl = plan(activeModels(opt, []), opt.models)
    assert.deepEqual(pl.order, ['User'])
    assert.deepEqual([...(pl.deferred.get('User') ?? [])], ['managerId'])

    const req = parseSchema(`
      datasource db {
        provider = "postgresql"
      }
      model Node {
        id Int @id
        parentId Int
        parent Node @relation("Tree", fields: [parentId], references: [id])
        children Node[] @relation("Tree")
      }
    `)
    assert.throws(() => plan(activeModels(req, []), req.models), /Required self-relation Node\.parent/)
  })

  it('breaks 2-model and 3-model cycles when at least one edge is optional', () => {
    const two = parseSchema(`
      datasource db {
        provider = "postgresql"
      }
      model Department {
        id Int @id
        leadId Int?
        lead Employee? @relation("DeptLead", fields: [leadId], references: [id])
        employees Employee[] @relation("DeptMembers")
      }
      model Employee {
        id Int @id
        deptId Int
        dept Department @relation("DeptMembers", fields: [deptId], references: [id])
        leading Department[] @relation("DeptLead")
      }
    `)
    const p2 = plan(activeModels(two, []), two.models)
    assert.equal(p2.order.length, 2)
    assert.deepEqual([...(p2.deferred.get('Department') ?? [])], ['leadId'])
    assert.deepEqual(p2.order, ['Department', 'Employee'])

    const three = parseSchema(`
      datasource db {
        provider = "postgresql"
      }
      model A {
        id Int @id
        bId Int
        b B @relation(fields: [bId], references: [id])
        cs C[]
      }
      model B {
        id Int @id
        cId Int?
        c C? @relation(fields: [cId], references: [id])
        as A[]
      }
      model C {
        id Int @id
        aId Int
        a A @relation(fields: [aId], references: [id])
        bs B[]
      }
    `)
    const p3 = plan(activeModels(three, []), three.models)
    assert.equal(p3.order.length, 3)
    assert.deepEqual([...(p3.deferred.get('B') ?? [])], ['cId'])
  })

  it('throws on required FK cycle with stuck model names', () => {
    const s = parseSchema(`
      datasource db {
        provider = "postgresql"
      }
      model A {
        id Int @id
        bId Int
        b B @relation(fields: [bId], references: [id])
        bs B[] @relation("BtoA")
      }
      model B {
        id Int @id
        aId Int
        a A @relation("BtoA", fields: [aId], references: [id])
        as A[]
      }
    `)
    assert.throws(() => plan(activeModels(s, []), s.models), /Required FK cycle cannot be ordered \(models: A, B\)/)
  })

  it('ignores edges pointing to excluded models', () => {
    const s = parseSchema(`
      datasource db {
        provider = "postgresql"
      }
      model ExcludedParent {
        id Int @id
        children Child[]
      }
      model Child {
        id Int @id
        parentId Int
        parent ExcludedParent @relation(fields: [parentId], references: [id])
      }
    `)
    const pl = plan(activeModels(s, ['ExcludedParent']), s.models)
    assert.deepEqual(pl.order, ['Child'])
    assert.equal(pl.edges.length, 0)
  })
})
