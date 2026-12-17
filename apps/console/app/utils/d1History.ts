/** Persisted D1 SQL console query history is per database and per signed-in
 *  principal. The key includes the principal so the next person signed in on
 *  the same browser profile cannot open a previous user's statements. */
export const D1_HISTORY_PREFIX = 'openflare:d1-history:'

export function d1HistoryKey(principalScope: string, databaseId: string): string {
  return `${D1_HISTORY_PREFIX}${encodeURIComponent(principalScope)}:${encodeURIComponent(databaseId)}`
}

/** Key used before history was scoped to the principal. */
export function legacyD1HistoryKey(databaseId: string): string {
  return `${D1_HISTORY_PREFIX}${databaseId}`
}

type KeyValueStorage = Pick<Storage, 'length' | 'key' | 'removeItem'>

/** Remove every persisted D1 SQL history entry, for any principal or
 *  database. Called after a confirmed sign-out; storage failures are ignored
 *  so a blocked localStorage cannot keep the user signed in. */
export function clearD1History(storage?: KeyValueStorage): void {
  try {
    const target = storage ?? globalThis.localStorage
    if (!target) return
    const keys: string[] = []
    for (let i = 0; i < target.length; i += 1) {
      const key = target.key(i)
      if (key?.startsWith(D1_HISTORY_PREFIX)) keys.push(key)
    }
    for (const key of keys) target.removeItem(key)
  } catch {
    /* storage unavailable */
  }
}
