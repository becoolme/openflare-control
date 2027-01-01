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

describe('cells mark as lost', () => {
  it('does not offer the disaster action while the cell is still polling', async () => {
    cellsData.value = { cells: [{ ...cell(), lastPollAt: new Date().toISOString() }] }
    const wrapper = await mountCells()
    expect(wrapper.findAll('button').some((button) => button.text() === 'Mark as lost')).toBe(false)
  })

  it('offers the disaster action for a draining cell whose polling has stopped', async () => {
    cellsData.value = {
      cells: [{ ...cell(), status: 'DRAINING', lastPollAt: '2026-12-02T03:04:05.000Z' }],
    }
    const wrapper = await mountCells()
    expect(wrapper.findAll('button').some((button) => button.text() === 'Mark as lost')).toBe(true)
  })

  async function openLostDialog(wrapper: ReturnType<typeof mount>) {
    await wrapper
      .findAll('button')
      .find((button) => button.text() === 'Mark as lost')!
      .trigger('click')
    await flushPromises()
  }

  it('requires a reason and the exact cell name before declaring loss', async () => {
    cellsData.value = {
      cells: [{ ...cell(), lastPollAt: '2026-12-02T03:04:05.000Z' }],
    }
    api.mockResolvedValue({})
    const wrapper = await mountCells()
    await openLostDialog(wrapper)

    expect(wrapper.text()).toContain('Declare cell cell-1 lost?')
    expect(wrapper.text()).toContain('2026-12-02T03:04:05.000Z')
    const reason = wrapper.get('textarea')
    const confirm = () =>
      wrapper.findAll('.dlg-backdrop button').find((button) => button.text() === 'Declare lost')!
    expect((confirm().element as HTMLButtonElement).disabled).toBe(true)
    await reason.setValue('host destroyed')
    expect((confirm().element as HTMLButtonElement).disabled).toBe(true)
    const typed = wrapper.get('[data-confirm-name]')
    await typed.setValue('wrong-cell')
    expect((confirm().element as HTMLButtonElement).disabled).toBe(true)
    await typed.setValue('cell-1')
    expect((confirm().element as HTMLButtonElement).disabled).toBe(false)

    await wrapper.get('.dlg-backdrop form').trigger('submit')
    await flushPromises()
    expect(api).toHaveBeenCalledWith('/api/v1/cells/cell-1/declare-lost', {
      method: 'POST',
      body: JSON.stringify({
        expectLastPollBefore: '2026-12-02T03:04:05.000Z',
        reason: 'host destroyed',
      }),
    })
    expect(toastOk).toHaveBeenCalledWith('cell-1 declared lost')
    expect(refreshCells).toHaveBeenCalled()
    expect(refreshCellSelection).toHaveBeenCalled()
  })

  it('uses the epoch fence when no desired-state poll was recorded', async () => {
    api.mockResolvedValue({})
    const wrapper = await mountCells()
    await openLostDialog(wrapper)
    expect(wrapper.text()).toContain('No desired-state poll has been recorded')

    await wrapper.get('textarea').setValue('never booted')
    await wrapper.get('[data-confirm-name]').setValue('cell-1')
    await wrapper.get('.dlg-backdrop form').trigger('submit')
    await flushPromises()
    expect(api).toHaveBeenCalledWith('/api/v1/cells/cell-1/declare-lost', {
      method: 'POST',
      body: JSON.stringify({
        expectLastPollBefore: '1970-01-01T00:00:00.000Z',
        reason: 'never booted',
      }),
    })
  })

  it('keeps the freshness refusal visible inside the dialog', async () => {
    api.mockRejectedValue(new Error('Cell polled desired state after expectLastPollBefore'))
    const wrapper = await mountCells()
    await openLostDialog(wrapper)
    await wrapper.get('textarea').setValue('host destroyed')
    await wrapper.get('[data-confirm-name]').setValue('cell-1')
    await wrapper.get('.dlg-backdrop form').trigger('submit')
    await flushPromises()

    expect(wrapper.text()).toContain('Cell polled desired state after expectLastPollBefore')
    expect(wrapper.text()).toContain('Declare cell cell-1 lost?')
    expect(toastErr).toHaveBeenCalled()
    expect(refreshCells).not.toHaveBeenCalled()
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
  expect(wrapper.findAll('button').some((button) => button.text() === 'Mark as lost')).toBe(false)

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
    expect(invalidTextarea.attributes('aria-describedby')).toBe(
      `${invalidTextarea.attributes('id')}-error`
    )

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

describe('cells add-cell entry points', () => {
  it('opens the add-cell wizard from the header and offers it while only one cell exists', async () => {
    const wrapper = await mountCells()
    expect(wrapper.find('[data-test="add-node-solo"]').exists()).toBe(true)
    expect(wrapper.find('[data-test="add-node-id"]').exists()).toBe(false)

    await wrapper.get('[data-test="add-node-open"]').trigger('click')
    await flushPromises()
    expect(wrapper.find('[data-test="add-node-id"]').exists()).toBe(true)
  })

  it('hides the single-cell prompt once a second cell exists', async () => {
    cellsData.value = { cells: [cell(), { ...cell(), cellId: 'cell-2' }] }
    const wrapper = await mountCells()
    expect(wrapper.find('[data-test="add-node-solo"]').exists()).toBe(false)
    expect(wrapper.find('[data-test="add-node-open"]').exists()).toBe(true)
  })
})
