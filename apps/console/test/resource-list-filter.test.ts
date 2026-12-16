import { effectScope, nextTick, ref, type Ref } from 'vue'
import { beforeEach, describe, expect, it } from 'vitest'
import { useResourceListFilter } from '~/composables/useResourceListFilter'

function filter(listKey: string, cell: Ref<string>) {
  const scope = effectScope()
  const query = scope.run(() => useResourceListFilter(listKey, cell))!
  return { query, scope }
}

function resetHistoryState() {
  window.history.replaceState({ position: 1, router: true }, '')
}

function storedFilterState() {
  const state = window.history.state as Record<string, unknown>
  return state['of-resource-list-filter'] as Record<string, string> | undefined
}

beforeEach(resetHistoryState)

describe('useResourceListFilter', () => {
  it('restores the filter for the same list and cell, and removes it when cleared', async () => {
    const cell = ref('cell-a')
    const first = filter('kv', cell)
    first.query.value = 'alpha'
    await nextTick()
    first.scope.stop()

    const restored = filter('kv', cell)
    expect(restored.query.value).toBe('alpha')
    expect(window.history.state).toMatchObject({ position: 1, router: true })

    restored.query.value = ''
    await nextTick()
    restored.scope.stop()

    expect(storedFilterState()).toEqual({})
    const cleared = filter('kv', cell)
    expect(cleared.query.value).toBe('')
    cleared.scope.stop()
  })

  it('keeps values separate by list and cell', async () => {
    const cell = ref('cell-a')
    const kv = filter('kv', cell)
    kv.query.value = 'alpha'
    await nextTick()

    const d1 = filter('d1', cell)
    expect(d1.query.value).toBe('')
    d1.scope.stop()

    cell.value = 'cell-b'
    await nextTick()
    expect(kv.query.value).toBe('')
    kv.query.value = 'beta'
    await nextTick()

    cell.value = 'cell-a'
    await nextTick()
    expect(kv.query.value).toBe('alpha')
    expect(Object.keys(storedFilterState() ?? {})).toHaveLength(2)
    kv.scope.stop()
  })

  it('does not restore into a history entry that does not carry the filter', async () => {
    const cell = ref('cell-a')
    const first = filter('kv', cell)
    first.query.value = 'alpha'
    await nextTick()
    first.scope.stop()

    window.history.replaceState({ position: 2, router: true }, '')
    const fresh = filter('kv', cell)
    expect(fresh.query.value).toBe('')
    fresh.scope.stop()
  })
})
