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
  lastPollAt: new Date().toISOString(),
})

async function mountCells() {
  const wrapper = mount(CellsPage, {
    global: { components: { UiButton }, stubs: { teleport: true } },
  })
  await flushPromises()
  return wrapper
}

async function openEndpointDialog() {
  const wrapper = await mountCells()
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

describe('cells health and lifecycle display', () => {
  it('uses a warning tone for draining and shows report health with the last report time', async () => {
    cellsData.value = {
      cells: [
        {
          ...cell(),
          status: 'DRAINING',
          health: 'healthy',
          lastHeartbeatAt: '2026-12-01T00:00:00Z',
        },
      ],
    }
    const wrapper = await mountCells()

    const badges = wrapper.findAll('tbody .st')
    expect(badges[0]!.text()).toContain('draining')
    expect(badges[0]!.classes()).toContain('warn')
    expect(badges[0]!.classes()).not.toContain('err')
    expect(badges[1]!.text()).toContain('healthy')
    expect(badges[1]!.classes()).toContain('ok')
    expect(wrapper.text()).toContain('last report')
  })

  it('uses warning and error tones for stale and silent report health', async () => {
    cellsData.value = {
      cells: [
        {
          ...cell(),
          cellId: 'stale-cell',
          health: 'stale',
          lastHeartbeatAt: '2026-12-01T00:00:00Z',
        },
        { ...cell(), cellId: 'silent-cell', health: 'silent', lastHeartbeatAt: null },
      ],
    }
    const wrapper = await mountCells()

    const rows = wrapper.findAll('tbody tr')
    const staleBadge = rows[0]!.findAll('.st')[1]!
    const silentBadge = rows[1]!.findAll('.st')[1]!
    expect(staleBadge.text()).toContain('stale')
    expect(staleBadge.classes()).toContain('warn')
    expect(silentBadge.text()).toContain('silent')
    expect(silentBadge.classes()).toContain('err')
    expect(rows[1]!.text()).toContain('never')
  })

  it('does not fall back to active or healthy when an older plane omits state', async () => {
    const missingState = cell() as Record<string, unknown>
    delete missingState.status
    cellsData.value = { cells: [missingState] }
    const wrapper = await mountCells()

    const badges = wrapper.findAll('tbody .st')
    expect(badges[0]!.text()).toContain('unknown')
    expect(badges[0]!.classes()).toContain('neu')
    expect(badges[1]!.text()).toContain('unknown')
    expect(badges[1]!.classes()).toContain('neu')
    expect(wrapper.text()).not.toContain('active')
    expect(wrapper.text()).not.toContain('healthy')
  })
})

it('shows a lost cell distinctly and reactivates it rather than draining it', async () => {
  cellsData.value = {
    cells: [
      {
        ...cell(),
        status: 'LOST',
        lostReason: 'host destroyed',
        lostDeclaredBy: 'admin:master',
        lostDeclaredAt: '2026-12-02T03:04:05Z',
      },
    ],
  }
  api.mockResolvedValue({})
  const wrapper = await mountCells()

  const badge = wrapper.findAll('tbody .st')[0]!
  expect(badge.text()).toContain('lost')
  expect(badge.classes()).toContain('err')
  expect(wrapper.text()).toContain('host destroyed')
  expect(wrapper.text()).toContain('admin:master')

  await wrapper
    .findAll('button')
    .find((button) => button.text() === 'Activate')!
    .trigger('click')
  await flushPromises()
  expect(wrapper.text()).toContain('Only reactivate this cell if it is back under your control.')
  expect(wrapper.text()).not.toContain('The cell accepts new Worker placement again.')
  await wrapper
    .findAll('.dlg-backdrop button')
    .find((button) => button.text() === 'Activate')!
    .trigger('click')
  await flushPromises()
  expect(api).toHaveBeenCalledWith('/api/v1/cells/cell-1/status', {
    method: 'PUT',
    body: JSON.stringify({ status: 'ACTIVE' }),
  })
})

describe('cells declare lost action', () => {
  it('requires a stopped poll, the reason and the exact cell name before posting', async () => {
    const lastPollAt = new Date(Date.now() - 60_000).toISOString()
    cellsData.value = { cells: [{ ...cell(), lastPollAt }] }
    api.mockResolvedValue({})
    const wrapper = await mountCells()

    const openButton = wrapper.findAll('button').find((button) => button.text() === 'Mark as lost')
    expect(openButton).toBeTruthy()
    await openButton!.trigger('click')
    await flushPromises()

    const dialog = () => wrapper.get('.dlg-backdrop')
    expect(dialog().text()).toContain(lastPollAt)
    const submit = () =>
      dialog()
        .findAll('button')
        .find((button) => button.text() === 'Declare lost')!
    expect((submit().element as HTMLButtonElement).disabled).toBe(true)
    await dialog().get('textarea').setValue('  host destroyed and rebuilt elsewhere  ')
    await dialog().get('input').setValue('wrong-cell')
    expect((submit().element as HTMLButtonElement).disabled).toBe(true)
    await dialog().get('input').setValue('cell-1')
    await flushPromises()
    expect((submit().element as HTMLButtonElement).disabled).toBe(false)

    await dialog().get('form').trigger('submit')
    await flushPromises()
    expect(api).toHaveBeenCalledWith('/api/v1/cells/cell-1/declare-lost', {
      method: 'POST',
      body: JSON.stringify({
        expectLastPollBefore: lastPollAt,
        reason: 'host destroyed and rebuilt elsewhere',
      }),
    })
    expect(refreshCells).toHaveBeenCalled()
    expect(refreshCellSelection).toHaveBeenCalled()
    expect(toastOk).toHaveBeenCalled()
  })

  it('keeps a freshness failure inline but does not carry it into a reopened dialog', async () => {
    const lastPollAt = new Date(Date.now() - 60_000).toISOString()
    cellsData.value = { cells: [{ ...cell(), lastPollAt }] }
    api.mockRejectedValueOnce(new Error('cell polled desired state after the fence'))
    const wrapper = await mountCells()
    const open = async () => {
      await wrapper
        .findAll('button')
        .find((button) => button.text() === 'Mark as lost')!
        .trigger('click')
      await flushPromises()
    }
    await open()
    const dialog = () => wrapper.get('.dlg-backdrop')
    await dialog().get('textarea').setValue('host replacement attempted')
    await dialog().get('input').setValue('cell-1')

    await dialog().get('form').trigger('submit')
    await flushPromises()
    expect(dialog().text()).toContain('cell polled desired state after the fence')

    await dialog()
      .findAll('button')
      .find((button) => button.text() === 'Cancel')!
      .trigger('click')
    await flushPromises()
    await open()
    expect(dialog().text()).not.toContain('cell polled desired state after the fence')
  })

  it('uses the epoch freshness fence for a cell that never successfully polled', async () => {
    cellsData.value = { cells: [{ ...cell(), lastPollAt: null }] }
    api.mockResolvedValue({})
    const wrapper = await mountCells()
    await wrapper
      .findAll('button')
      .find((button) => button.text() === 'Mark as lost')!
      .trigger('click')
    await flushPromises()
    const dialog = () => wrapper.get('.dlg-backdrop')
    await dialog().get('textarea').setValue('replacement host never enrolled correctly')
    await dialog().get('input').setValue('cell-1')

    await dialog().get('form').trigger('submit')
    await flushPromises()
    expect(api).toHaveBeenCalledWith('/api/v1/cells/cell-1/declare-lost', {
      method: 'POST',
      body: JSON.stringify({
        expectLastPollBefore: '1970-01-01T00:00:00.000Z',
        reason: 'replacement host never enrolled correctly',
      }),
    })
  })

  it('does not offer the destructive action for a recently polling or already lost cell', async () => {
    cellsData.value = {
      cells: [
        { ...cell(), cellId: 'live-cell', lastPollAt: new Date().toISOString() },
        { ...cell(), cellId: 'lost-cell', status: 'LOST', lastPollAt: null },
      ],
    }
    const wrapper = await mountCells()

    expect(
      wrapper.findAll('button').filter((button) => button.text() === 'Mark as lost')
    ).toHaveLength(0)
  })
})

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

  it('rejects an invalid endpoint locally before any API request', async () => {
    const wrapper = await mountCells()
    await wrapper
      .findAll('button')
      .find((button) => button.text() === 'Endpoints')!
      .trigger('click')
    await flushPromises()
    const textarea = wrapper.get('textarea')
    await textarea.setValue('not-an-endpoint')

    await submitEndpoints(wrapper)
    expect(api).not.toHaveBeenCalled()
    expect(wrapper.text()).toContain('Line 1 is not a valid endpoint')
    const invalidTextarea = wrapper.get('textarea')
    expect(invalidTextarea.attributes('aria-invalid')).toBe('true')
    expect(invalidTextarea.attributes('aria-describedby')).toBe('cell-endpoints-error')

    api.mockResolvedValue({})
    await wrapper.get('textarea').setValue('10.0.0.9:8080')
    expect(wrapper.text()).not.toContain('Line 1 is not a valid endpoint')
    await submitEndpoints(wrapper)
    expect(api).toHaveBeenCalledWith('/api/v1/cells/cell-1/endpoint', {
      method: 'PUT',
      body: JSON.stringify({ endpoints: ['10.0.0.9:8080'] }),
    })
  })
})

describe('cells node upgrade', () => {
  it('shows train version, skew reason, last result and queues an upgrade to the plane version', async () => {
    cellsData.value = {
      cells: [
        {
          ...cell(),
          trainVersion: 'v2.1.0',
          upgradeTargetVersion: 'v2.2.0',
          canUpgrade: true,
          placementGate: { allowed: false, reason: 'cell is too far behind the plane' },
          placementBlockedReason: 'cell is too far behind the plane',
          lastUpgrade: {
            id: 'op-1',
            status: 'FAILED',
            result: { step: 'recreate', rolledBack: true },
            error: 'recreate: of-host crashed',
            version: 'v2.2.0',
          },
        },
      ],
    }
    api.mockResolvedValue({ data: { opId: 'op-2' } })
    const wrapper = mount(CellsPage, {
      global: { components: { UiButton }, stubs: { teleport: true } },
    })
    await flushPromises()
    const text = wrapper.text()
    expect(text).toContain('v2.1.0')
    expect(text).toContain('cell is too far behind the plane')
    expect(text).toContain('v2.2.0 failed: recreate: of-host crashed')

    const upgradeButtons = () =>
      wrapper.findAll('button').filter((button) => button.text() === 'Upgrade to v2.2.0')
    expect(upgradeButtons().length).toBe(1)
    await upgradeButtons()[0]!.trigger('click')
    await flushPromises()
    expect(wrapper.text()).toContain('Upgrade node cell-1?')
    await upgradeButtons().at(-1)!.trigger('click')
    await flushPromises()
    expect(api).toHaveBeenCalledWith('/api/v1/cells/cell-1/upgrade', {
      method: 'POST',
      body: JSON.stringify({ version: 'v2.2.0' }),
    })
    expect(refreshCells).toHaveBeenCalled()
    expect(toastOk).toHaveBeenCalled()
  })
})
