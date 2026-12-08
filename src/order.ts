import type { Model } from './schema'

export interface Edge {
  from: string
  to: string
  optional: boolean
  fields: string[]
  deferred: boolean
}

export interface Plan {
  order: string[]
  edges: Edge[]
  deferred: Map<string, Set<string>>
}

export function plan(models: Model[], all: Map<string, Model>): Plan {
  const names = models.map((m) => m.name).sort()
  const active = new Set(names)
  const byName = new Map(models.map((m) => [m.name, m]))

  for (const m of models) {
    for (const f of m.fields) {
      if (f.kind !== 'relation' || !f.isList || (f.relation?.fields.length ?? 0) > 0) continue
      const other = all.get(f.type)
      const back = (other ? other.fields : []).find(
        (g) =>
          !(other?.name === m.name && g.name === f.name) &&
          g.kind === 'relation' &&
          g.isList &&
          g.type === m.name &&
          (g.relation?.name ?? '') === (f.relation?.name ?? '') &&
          (g.relation?.fields.length ?? 0) === 0,
      )
      if (back) {
        throw new Error(
          `Implicit many-to-many relation ${m.name}.${f.name} is not supported (its data lives in a join table). Replace it with an explicit join model, or exclude the model.`,
        )
      }
    }
  }

  const edges: Edge[] = []
  for (const name of names) {
    for (const f of byName.get(name)!.fields) {
      if (f.kind !== 'relation' || !f.relation || f.relation.fields.length === 0) continue
      if (!active.has(f.type)) continue
      const e: Edge = { from: name, to: f.type, optional: f.optional, fields: f.relation.fields, deferred: false }
      if (e.from === e.to) {
        if (!e.optional) throw new Error(`Required self-relation ${name}.${f.name} cannot be seeded`)
        e.deferred = true
      }
      edges.push(e)
    }
  }

  const order: string[] = []
  const done = new Set<string>()
  while (done.size < names.length) {
    const ready = names.filter(
      (n) => !done.has(n) && edges.every((e) => e.from !== n || e.deferred || done.has(e.to)),
    )
    if (ready.length > 0) {
      for (const n of ready) {
        order.push(n)
        done.add(n)
      }
      continue
    }
    const cut = edges.find((e) => !e.deferred && !done.has(e.from) && !done.has(e.to) && e.optional)
    if (!cut) {
      const left = names.filter((n) => !done.has(n)).join(', ')
      throw new Error(`Required FK cycle cannot be ordered (models: ${left})`)
    }
    cut.deferred = true
  }

  const deferred = new Map<string, Set<string>>()
  for (const e of edges) {
    if (!e.deferred) continue
    const set = deferred.get(e.from) ?? new Set<string>()
    for (const f of e.fields) set.add(f)
    deferred.set(e.from, set)
  }
  return { order, edges, deferred }
}
