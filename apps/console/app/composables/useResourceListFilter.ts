import { ref, watch, type Ref } from 'vue'

const storageKey = (listKey: string, cell: string) =>
  JSON.stringify(['of-resource-list-filter', listKey, cell])
const memoryFallback = new Map<string, string>()

function readStored(key: string): string {
  if (typeof window === 'undefined') return ''
  try {
    const value = window.sessionStorage.getItem(key)
    memoryFallback.delete(key)
    return value ?? ''
  } catch {
    return memoryFallback.get(key) ?? ''
  }
}

function writeStored(key: string, value: string) {
  if (typeof window === 'undefined') return
  try {
    if (value) window.sessionStorage.setItem(key, value)
    else window.sessionStorage.removeItem(key)
    memoryFallback.delete(key)
  } catch {
    if (value) memoryFallback.set(key, value)
    else memoryFallback.delete(key)
  }
}

export function useResourceListFilter(listKey: string, activeCell: Ref<string>) {
  const query = ref('')

  watch(
    activeCell,
    (cell) => {
      query.value = cell ? readStored(storageKey(listKey, cell)) : ''
    },
    { immediate: true }
  )
  watch(query, (value) => {
    const cell = activeCell.value
    if (!cell) return
    writeStored(storageKey(listKey, cell), value)
  })

  return query
}
