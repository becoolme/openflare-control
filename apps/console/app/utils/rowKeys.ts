import { randomUuid } from './randomUuid'

/** Stable client-only keys for editable rows. The key belongs to the row
 *  object itself, so removing an earlier row never reuses its DOM or
 *  component state for a row that moved up. Nothing is added to the row's
 *  data, so payloads cannot carry the key. */
export function createRowKeyer() {
  const keys = new WeakMap<object, string>()
  return (row: object): string => {
    let key = keys.get(row)
    if (!key) {
      key = randomUuid()
      keys.set(row, key)
    }
    return key
  }
}
