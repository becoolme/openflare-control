/** Line diff for files edited in the console before a deploy is confirmed. */
export interface SourceDiffLine {
  kind: 'add' | 'remove' | 'context' | 'gap'
  text: string
}

/** Split on newlines without dropping a trailing empty line: the saved bytes
 *  are what deploy sends, so a newline edit is a real change. */
function splitLines(text: string): string[] {
  if (text === '') return []
  return text.split('\n')
}

interface DiffOp {
  kind: 'context' | 'add' | 'remove'
  text: string
}

function fallbackDiff(before: string[], after: string[]): DiffOp[] {
  const out: DiffOp[] = []
  let start = 0
  while (start < before.length && start < after.length && before[start] === after[start]) {
    out.push({ kind: 'context', text: before[start]! })
    start++
  }
  let endBefore = before.length - 1
  let endAfter = after.length - 1
  const tail: DiffOp[] = []
  while (endBefore >= start && endAfter >= start && before[endBefore] === after[endAfter]) {
    tail.push({ kind: 'context', text: before[endBefore]! })
    endBefore--
    endAfter--
  }
  tail.reverse()
  for (let i = start; i <= endBefore; i++) out.push({ kind: 'remove', text: before[i]! })
  for (let i = start; i <= endAfter; i++) out.push({ kind: 'add', text: after[i]! })
  return [...out, ...tail]
}

/** Line-level diff with a bounded LCS table, keeping `context` unchanged
 *  lines around each edit and collapsing far-away unchanged runs. */
export function diffSourceLines(before: string, after: string, context = 3): SourceDiffLine[] {
  const a = splitLines(before)
  const b = splitLines(after)
  const ops: DiffOp[] = []
  if (a.length * b.length > 4_000_000) {
    ops.push(...fallbackDiff(a, b))
  } else {
    const table: Uint32Array[] = Array.from(
      { length: a.length + 1 },
      () => new Uint32Array(b.length + 1)
    )
    for (let i = a.length - 1; i >= 0; i--) {
      const row = table[i]!
      const next = table[i + 1]!
      for (let j = b.length - 1; j >= 0; j--) {
        row[j] = a[i] === b[j] ? next[j + 1]! + 1 : Math.max(next[j]!, row[j + 1]!)
      }
    }
    let i = 0
    let j = 0
    while (i < a.length && j < b.length) {
      if (a[i] === b[j]) {
        ops.push({ kind: 'context', text: a[i]! })
        i++
        j++
      } else if (table[i + 1]![j]! >= table[i]![j + 1]!) {
        ops.push({ kind: 'remove', text: a[i]! })
        i++
      } else {
        ops.push({ kind: 'add', text: b[j]! })
        j++
      }
    }
    while (i < a.length) {
      ops.push({ kind: 'remove', text: a[i]! })
      i++
    }
    while (j < b.length) {
      ops.push({ kind: 'add', text: b[j]! })
      j++
    }
  }
  const keep = new Set<number>()
  for (let index = 0; index < ops.length; index++) {
    if (ops[index]!.kind === 'context') continue
    for (
      let nearby = Math.max(0, index - context);
      nearby <= Math.min(ops.length - 1, index + context);
      nearby++
    )
      keep.add(nearby)
  }
  const out: SourceDiffLine[] = []
  let skipped = false
  for (let index = 0; index < ops.length; index++) {
    if (keep.has(index)) {
      if (skipped && out.length > 0) out.push({ kind: 'gap', text: '' })
      skipped = false
      out.push(ops[index]!)
    } else {
      skipped = true
    }
  }
  return out
}
