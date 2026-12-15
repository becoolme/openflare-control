/**
 * Dependency ordering shared by compose deploy and multi-service catalog
 * stacks: every item comes after the items it depends on.
 *
 * Depth-first and stable: items are visited in input order, and an item's
 * dependencies in the order `depsOf` returns them, so callers control tie
 * breaking by how they order both. Dependencies naming no item are ignored,
 * and a cycle is broken at the edge that closes it (callers that must refuse
 * cycles validate before ordering).
 */
export function orderByDependencies<T>(
  items: readonly T[],
  keyOf: (t: T) => string,
  depsOf: (t: T) => readonly string[]
): T[] {
  const byKey = new Map<string, T>()
  for (const item of items) if (!byKey.has(keyOf(item))) byKey.set(keyOf(item), item)
  const ordered: T[] = []
  const done = new Set<string>()
  const visiting = new Set<string>()
  const visit = (item: T) => {
    const key = keyOf(item)
    if (done.has(key) || visiting.has(key)) return
    visiting.add(key)
    for (const dependency of depsOf(item)) {
      const target = byKey.get(dependency)
      if (target !== undefined) visit(target)
    }
    visiting.delete(key)
    done.add(key)
    ordered.push(item)
  }
  for (const item of items) visit(item)
  return ordered
}
