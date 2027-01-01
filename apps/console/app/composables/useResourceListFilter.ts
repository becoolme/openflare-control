import { ref, watch, type Ref } from 'vue'

const HISTORY_KEY = 'of-resource-list-filter'
const scopeKey = (listKey: string, cell: string) => JSON.stringify([listKey, cell])

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

function storedFilters(state: unknown): Record<string, unknown> {
  if (!isRecord(state)) return {}
  const filters = state[HISTORY_KEY]
  return isRecord(filters) ? filters : {}
}

function readStored(listKey: string, cell: string): string {
  if (typeof window === 'undefined') return ''
  const value = storedFilters(window.history.state)[scopeKey(listKey, cell)]
  return typeof value === 'string' ? value : ''
}

function writeStored(listKey: string, cell: string, value: string) {
  if (typeof window === 'undefined') return
  const current = window.history.state
  const state = { ...(isRecord(current) ? current : {}) }
  const filters = { ...storedFilters(current) }
  const key = scopeKey(listKey, cell)
  if (value) filters[key] = value
  else delete filters[key]
  state[HISTORY_KEY] = filters
  window.history.replaceState(state, '')
}

export function useResourceListFilter(listKey: string, activeCell: Ref<string>) {
  const query = ref('')

  watch(
    activeCell,
    (cell) => {
      query.value = cell ? readStored(listKey, cell) : ''
    },
    { immediate: true }
  )
  watch(query, (value) => {
    const cell = activeCell.value
    if (!cell) return
    writeStored(listKey, cell, value)
  })

  return query
}
