const rowIds = new WeakMap<object, string>()
let nextRowId = 0

/** Stable identity for validation state belonging to one object in a v-for
 *  row. Index-based keys move when an earlier row is removed, which would
 *  either hide that row's already-touched error or transfer it to another row. */
export function validationRowKey(row: object): string {
  let id = rowIds.get(row)
  if (!id) {
    id = `row-${++nextRowId}`
    rowIds.set(row, id)
  }
  return id
}
