import { beforeEach, describe, expect, it, vi } from 'vitest'
import { computed, ref } from 'vue'
import type { CellInfo } from '~/composables/useConsoleApi'
import { defaultCellId } from '~/utils/cellSelection'

const stateStore = new Map<string, ReturnType<typeof ref>>()
const cookieStore = new Map<string, ReturnType<typeof ref>>()

vi.stubGlobal('computed', computed)
vi.stubGlobal('useState', (key: string, init: () => unknown) => {
  if (!stateStore.has(key)) stateStore.set(key, ref(init()))
  return stateStore.get(key)
})
vi.stubGlobal('useCookie', (key: string, options?: { default?: () => unknown }) => {
  if (!cookieStore.has(key)) cookieStore.set(key, ref(options?.default?.() ?? null))
  return cookieStore.get(key)
})

const fetchMock = vi.fn()
vi.stubGlobal('$fetch', fetchMock)

const api = await import('~/composables/useConsoleApi')

function cell(cellId: string, overrides: Partial<CellInfo> = {}): CellInfo {
  return {
    cellId,
    clusterId: 'cluster-1',
    revision: 1,
    capabilities: null,
    lastPollAt: null,
    workerCount: 0,
    status: 'ACTIVE',
    ...overrides,
  }
}

describe('defaultCellId', () => {
  it('prefers an ACTIVE cell with workers over an earlier empty cell', () => {
    expect(
      defaultCellId([cell('cell-1', { workerCount: 0 }), cell('local', { workerCount: 14 })])
    ).toBe('local')
  })

  it('prefers an ACTIVE populated cell over an earlier DRAINING populated cell', () => {
    expect(
      defaultCellId([
        cell('draining', { workerCount: 4, status: 'DRAINING' }),
        cell('active', { workerCount: 1 }),
      ])
    ).toBe('active')
  })

  it('still selects a DRAINING populated cell before an empty ACTIVE cell', () => {
    expect(
      defaultCellId([
        cell('empty', { workerCount: 0 }),
        cell('draining', { workerCount: 4, status: 'DRAINING' }),
      ])
    ).toBe('draining')
  })

  it('falls back to the first ACTIVE cell when every cell is empty', () => {
    expect(
      defaultCellId([
        cell('draining', { workerCount: 0, status: 'DRAINING' }),
        cell('active-1', { workerCount: 0 }),
        cell('active-2', { workerCount: 0 }),
      ])
    ).toBe('active-1')
  })

  it('falls back to the first cell when none are ACTIVE or populated', () => {
    expect(defaultCellId([cell('draining', { status: 'DRAINING' })])).toBe('draining')
    expect(defaultCellId([])).toBeNull()
  })
})

describe('useCellSelection default refresh', () => {
  beforeEach(() => {
    stateStore.clear()
    cookieStore.clear()
    fetchMock.mockReset()
  })

  it('lands a fresh session on the populated cell when the first cell is empty', async () => {
    fetchMock.mockResolvedValue({
      data: {
        cells: [cell('cell-1', { workerCount: 0 }), cell('local', { workerCount: 14 })],
      },
    })
    const selection = api.useCellSelection()
    await selection.refresh()

    expect(selection.cellId.value).toBe('local')
    expect(selection.activeCell.value).toBe('local')
    expect(cookieStore.get('openflare-cell')?.value).toBe('local')
  })

  it('keeps a valid saved cell even when another cell has workers', async () => {
    cookieStore.set('openflare-cell', ref('cell-1'))
    fetchMock.mockResolvedValue({
      data: {
        cells: [cell('cell-1', { workerCount: 0 }), cell('local', { workerCount: 14 })],
      },
    })
    const selection = api.useCellSelection()
    await selection.refresh()

    expect(selection.cellId.value).toBe('cell-1')
    expect(selection.activeCell.value).toBe('cell-1')
  })

  it('replaces a stale saved cell with the populated cell', async () => {
    cookieStore.set('openflare-cell', ref('gone'))
    fetchMock.mockResolvedValue({
      data: {
        cells: [cell('cell-1', { workerCount: 0 }), cell('local', { workerCount: 14 })],
      },
    })
    const selection = api.useCellSelection()
    await selection.refresh()

    expect(selection.cellId.value).toBe('local')
  })

  it('falls back to the first ACTIVE cell on a genuinely empty install', async () => {
    fetchMock.mockResolvedValue({
      data: {
        cells: [
          cell('draining', { workerCount: 0, status: 'DRAINING' }),
          cell('active', { workerCount: 0 }),
        ],
      },
    })
    const selection = api.useCellSelection()
    await selection.refresh()

    expect(selection.cellId.value).toBe('active')
    expect(selection.activeCell.value).toBe('active')
  })
})
