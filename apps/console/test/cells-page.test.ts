import { enableAutoUnmount, flushPromises, mount } from '@vue/test-utils'
import { computed, onMounted, reactive, ref, watch, type Ref } from 'vue'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import CellsPage from '~/pages/cells.vue'
import { parseCellEndpoint, validateCellEndpointEntries } from '~/utils/cellEndpoints'
import UiButton from '~/components/ui/Button.vue'
import { useAction } from '~/composables/useAction'

enableAutoUnmount(afterEach)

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

describe('cell endpoint validation', () => {
  it('matches the plane grammar and canonicalizes valid endpoints', () => {
    expect(parseCellEndpoint('[FE80::1]:8080')).toEqual({ host: 'fe80::1', port: 8080 })
    expect(validateCellEndpointEntries(['Edge-Host.example.com.:443', '[FD00::1]:8080'])).toEqual({
      endpoints: ['edge-host.example.com:443', '[fd00::1]:8080'],
      error: null,
    })
    for (const endpoint of ['010.0.0.1:8080', '[12345::]:80', 'https://10.0.0.1:8080']) {
      expect(validateCellEndpointEntries([endpoint]).error).toEqual({ kind: 'invalid', line: 1 })
    }
  })

  it('shows the format error beside the textarea on blur and blocks the submit', async () => {
    const wrapper = mount(CellsPage, {
      global: { components: { UiButton }, stubs: { teleport: true } },
    })
    await flushPromises()
    await wrapper
      .findAll('button')
      .find((button) => button.text() === 'Endpoints')!
      .trigger('click')
    await flushPromises()
    const textarea = wrapper.get('textarea')
    await textarea.setValue('https://10.0.0.1:8080')
    expect(wrapper.find('#cell-endpoints-error').exists()).toBe(false)

    await textarea.trigger('blur')
    expect(wrapper.get('#cell-endpoints-error').text()).toContain('Line 1 must be host:port')
    expect(wrapper.get('textarea').attributes('aria-invalid')).toBe('true')
    expect(wrapper.get('textarea').attributes('aria-describedby')).toContain('cell-endpoints-error')

    await submitEndpoints(wrapper)
    expect(api).not.toHaveBeenCalled()
    await textarea.setValue('10.0.0.8:8080\n10.0.0.8:8080')
    expect(wrapper.get('#cell-endpoints-error').text()).toContain('duplicates another endpoint')
    await submitEndpoints(wrapper)
    expect(api).not.toHaveBeenCalled()
  })

  it('canonicalizes valid endpoints before sending them', async () => {
    api.mockResolvedValue({})
    const wrapper = mount(CellsPage, {
      global: { components: { UiButton }, stubs: { teleport: true } },
    })
    await flushPromises()
    await wrapper
      .findAll('button')
      .find((button) => button.text() === 'Endpoints')!
      .trigger('click')
    await flushPromises()
    await wrapper.get('textarea').setValue('Edge-Host.example.com.:443')
    await submitEndpoints(wrapper)
    expect(api).toHaveBeenCalledWith('/api/v1/cells/cell-1/endpoint', {
      method: 'PUT',
      body: JSON.stringify({ endpoints: ['edge-host.example.com:443'] }),
    })
  })
})
