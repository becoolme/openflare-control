// Deleting a KV namespace or R2 bucket answers 202: the catalog row stays
// listed until the cell confirms the storage purge. Pages remember what this
// tab deleted so the list keeps refreshing until those rows are gone, instead
// of showing a deleted resource as if nothing happened. The window bounds the
// polling when a purge stalls or fails and the row legitimately stays.
const PURGE_POLL_WINDOW_MS = 120_000

export function usePendingPurges(kind: 'kv' | 'r2') {
  const started = useState<Record<string, number>>(`pending-purges:${kind}`, () => ({}))

  function mark(id: string) {
    started.value = { ...started.value, [id]: Date.now() }
  }

  function anyListed(listedIds: readonly string[]): boolean {
    const now = Date.now()
    return listedIds.some((id) => {
      const at = started.value[id]
      return at !== undefined && now - at < PURGE_POLL_WINDOW_MS
    })
  }

  return { mark, anyListed }
}
