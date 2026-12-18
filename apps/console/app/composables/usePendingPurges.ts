import { ref, type Ref } from 'vue'

// Deleting a KV namespace or R2 bucket answers 202: the catalog row stays
// listed until the cell confirms the storage purge. Pages remember what this
// tab deleted so the list keeps refreshing until those rows are gone, instead
// of showing a deleted resource as if nothing happened. The window bounds the
// polling when a purge stalls or fails and the row legitimately stays.
const PURGE_POLL_WINDOW_MS = 120_000

// The console is a client-only SPA (ssr: false), so module state is per tab.
// Kept out of useState so pages work in unit mounts without Nuxt auto-imports.
const startedByKind: Record<'kv' | 'r2', Ref<Record<string, number>>> = {
  kv: ref({}),
  r2: ref({}),
}

export function usePendingPurges(kind: 'kv' | 'r2') {
  const started = startedByKind[kind]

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
