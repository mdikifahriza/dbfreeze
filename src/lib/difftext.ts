export interface Op {
  t: ' ' | '-' | '+'
  s: string
}

export function diffLines(a: string[], b: string[]): Op[] {
  const n = a.length
  const m = b.length
  const dp = Array.from({ length: n + 1 }, () => new Int32Array(m + 1))
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      dp[i][j] = a[i] === b[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1])
    }
  }
  const ops: Op[] = []
  let i = 0
  let j = 0
  while (i < n && j < m) {
    if (a[i] === b[j]) {
      ops.push({ t: ' ', s: a[i] })
      i++
      j++
    } else if (dp[i + 1][j] >= dp[i][j + 1]) {
      ops.push({ t: '-', s: a[i++] })
    } else {
      ops.push({ t: '+', s: b[j++] })
    }
  }
  while (i < n) ops.push({ t: '-', s: a[i++] })
  while (j < m) ops.push({ t: '+', s: b[j++] })
  return ops
}

export function hunks(ops: Op[], ctx = 3): string[] {
  const changed: number[] = []
  ops.forEach((o, i) => {
    if (o.t !== ' ') changed.push(i)
  })
  if (changed.length === 0) return []

  const ranges: [number, number][] = []
  for (const i of changed) {
    const s = Math.max(0, i - ctx)
    const e = Math.min(ops.length - 1, i + ctx)
    const last = ranges[ranges.length - 1]
    if (last && s <= last[1] + 1) last[1] = Math.max(last[1], e)
    else ranges.push([s, e])
  }

  const aAt: number[] = []
  const bAt: number[] = []
  let a = 1
  let b = 1
  ops.forEach((o, i) => {
    aAt[i] = a
    bAt[i] = b
    if (o.t !== '+') a++
    if (o.t !== '-') b++
  })

  const out: string[] = []
  for (const [s, e] of ranges) {
    const slice = ops.slice(s, e + 1)
    const ac = slice.filter((o) => o.t !== '+').length
    const bc = slice.filter((o) => o.t !== '-').length
    out.push(`@@ -${aAt[s]},${ac} +${bAt[s]},${bc} @@`)
    for (const o of slice) out.push(o.t + o.s)
  }
  return out
}
