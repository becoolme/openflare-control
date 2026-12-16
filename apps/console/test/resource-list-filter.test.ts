import { effectScope, nextTick, ref, type Ref } from 'vue'
import { beforeEach, describe, expect, it } from 'vitest'
import { useResourceListFilter } from '~/composables/useResourceListFilter'

function filter(listKey: string, cell: Ref<string>) {
  const scope = effectScope()
  const query = scope.run(() => useResourceListFilter(listKey, cell))!
  return { query, scope }
}

beforeEach(() => window.sessionStorage.clear())

describe('useResourceListFilter', () => {
  it('restores the filter for the same list and cell, and removes it when cleared', async () => {
    const cell = ref('cell-a')
    const first = filter('kv', cell)
    first.query.value = 'alpha'
    await nextTick()
    first.scope.stop()

    const restored = filter('kv', cell)
    expect(restored.query.value).toBe('alpha')

    restored.query.value = ''
    await nextTick()
    restored.scope.stop()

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
    kv.scope.stop()
  })
})
