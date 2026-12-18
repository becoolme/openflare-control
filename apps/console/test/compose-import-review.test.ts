import { flushPromises, mount } from '@vue/test-utils'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { computed, ref, watch } from 'vue'
import ComposeImportReview from '~/components/ComposeImportReview.vue'
import { dirtyGuardActive } from '~/composables/useDirtyGuard'

beforeEach(() => {
  const action = {
    pending: ref(false),
    error: ref(null),
    errorDetail: ref(null),
    run: vi.fn((fn: () => Promise<unknown>) => fn()),
  }
  for (const [name, value] of Object.entries({
    computed,
    ref,
    watch,
    useAction: () => action,
  }))
    vi.stubGlobal(name, value)
})
afterEach(() => vi.unstubAllGlobals())

describe('compose import review dirty guard', () => {
  it('registers authored compose input only while it differs from the empty form', async () => {
    const w = mount(ComposeImportReview, { props: { cell: 'cell-1', team: 'team-1' } })
    await flushPromises()
    expect(dirtyGuardActive.value).toBe(false)

    await w.get('[data-compose-text]').setValue('services:\n  web:\n    image: nginx:1.27\n')
    await flushPromises()
    expect(dirtyGuardActive.value).toBe(true)

    await w.get('[data-compose-text]').setValue('')
    await flushPromises()
    expect(dirtyGuardActive.value).toBe(false)

    await w.get('[data-compose-project]').setValue('shop')
    await flushPromises()
    expect(dirtyGuardActive.value).toBe(true)
    w.unmount()
    expect(dirtyGuardActive.value).toBe(false)
  })
})
