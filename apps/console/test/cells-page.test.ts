import { flushPromises, mount } from '@vue/test-utils'
import { computed, onMounted, reactive, ref, watch, type Ref } from 'vue'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import CellsPage from '~/pages/cells.vue'
import UiButton from '~/components/ui/Button.vue'
import { useAction } from '~/composables/useAction'

const api = vi.fn()
const toastOk = vi.fn()
const toastErr = vi.fn()
const refreshCellSelection = vi.fn()

let cellsData: Ref<{ cells: unknown[] }>
let cellsError: Ref<Error | null>
let refreshCells: ReturnType<typeof vi.fn>

const cell = () => ({
  cellId: 'cell-1',
  clusterId: 'cluster',
  revision: 3,
  status: 'ACTIVE',
  endpoints: ['10.0.0.8:8080'],
  endpointsUpdatedAt: '2026-12-01T00:00:00Z',
  workerCount: 2,
})

async function openEndpointDialog() {
  const wrapper = mount(CellsPage, {
    global: { components: { UiButton }, stubs: { teleport: true } },
  })
  await flushPromises()
  await wrapper
    .findAll('button')
    .find((button) => button.text() === 'Endpoints')!
    .trigger('click')
  await flushPromises()
  await wrapper.get('textarea').setValue('')
  return wrapper
}

async function submitEndpoints(wrapper: ReturnType<typeof mount>) {
  await wrapper.get('form').trigger('submit')
  await flushPromises()
}

beforeEach(() => {
  api.mockReset()
  toastOk.mockReset()
  toastErr.mockReset()
  refreshCellSelection.mockReset()
  cellsData = ref({ cells: [cell()] })
  cellsError = ref(null)
  refreshCells = vi.fn(async () => undefined)
  for (const [name, value] of Object.entries({
    computed,
    reactive,
    ref,
    watch,
    onMounted,
    definePageMeta: () => undefined,
    consoleApi: api,
    useAction,
    useToasts: () => ({ ok: toastOk, err: toastErr }),
    useCellSelection: () => ({ refresh: refreshCellSelection }),
    useLazyAsyncData: () => ({
      data: cellsData,
      pending: ref(false),
      error: cellsError,
      refresh: refreshCells,
    }),
  }))
    vi.stubGlobal(name, value)
})

afterEach(() => vi.unstubAllGlobals())

describe('cells endpoint clearing', () => {
  it('aborts instead of arming the second confirmation when the freshness refresh fails', async () => {
    refreshCells.mockImplementation(async () => {
      cellsError.value = new Error('cells endpoint unavailable')
    })
    const wrapper = await openEndpointDialog()

    await submitEndpoints(wrapper)
    expect(wrapper.text()).toContain('cells endpoint unavailable')
    expect(wrapper.text()).not.toContain('Clear all endpoints for cell-1?')
    expect(api).not.toHaveBeenCalled()

    // Submitting again must not treat the first failed freshness check as the
    // operator's confirmation and send the DELETE against the stale snapshot.
    await submitEndpoints(wrapper)
    expect(api).not.toHaveBeenCalled()
    expect(wrapper.text()).not.toContain('Clear all endpoints for cell-1?')
  })

  it('keeps the two-submit confirmation when the freshness refresh succeeds', async () => {
    api.mockResolvedValue({})
    const wrapper = await openEndpointDialog()

    await submitEndpoints(wrapper)
    expect(api).not.toHaveBeenCalled()
    expect(wrapper.text()).toContain('Clear all endpoints for cell-1?')

    await submitEndpoints(wrapper)
    expect(api).toHaveBeenCalledWith('/api/v1/cells/cell-1/endpoint', { method: 'DELETE' })
  })
})
