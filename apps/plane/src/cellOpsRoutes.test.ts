import { describe, expect, it } from 'vitest'
import {
  CELL_OPS_PULL_DEFAULT_LIMIT,
  CELL_OPS_PULL_MAX_LIMIT,
  MAX_STORAGE_PURGE_ATTEMPTS,
  cellOpsResourceGroupKey,
  nextStoragePurgeOp,
  parseCellOpsPullLimit,
  storagePurgePayloadForCell,
  selectCellOpsPullPage,
  type CellOpsPullCandidate,
} from './internal/cellOpsRoutes.js'
import { OfControlError } from 'openflare-control'

const NOW = Date.parse('2026-01-10T12:00:00Z')
const PAYLOAD = { storage: 'vectorize', storageId: 'idx-1', tenantId: 'team-a' }

describe('storage purge requeue', () => {
  it('keeps the payload, records the attempt, and backs off exponentially', () => {
    const first = nextStoragePurgeOp(PAYLOAD, NOW)
    expect(first).not.toBeNull()
    expect(first!.payload).toEqual({ ...PAYLOAD, purgeAttempt: 1 })
    expect(first!.notBefore.getTime()).toBe(NOW + 60_000)
    expect(first!.expiresAt.getTime()).toBeGreaterThan(first!.notBefore.getTime())

    const second = nextStoragePurgeOp(first!.payload, NOW)
    expect(second!.payload.purgeAttempt).toBe(2)
    expect(second!.notBefore.getTime()).toBe(NOW + 120_000)

    const third = nextStoragePurgeOp(second!.payload, NOW)
    expect(third!.notBefore.getTime()).toBe(NOW + 240_000)
  })

  it('caps the delay and stops requeueing at the attempt cap', () => {
    const capped = nextStoragePurgeOp({ ...PAYLOAD, purgeAttempt: 5 }, NOW)
    expect(capped!.notBefore.getTime()).toBe(NOW + 30 * 60_000)
    expect(
      nextStoragePurgeOp({ ...PAYLOAD, purgeAttempt: MAX_STORAGE_PURGE_ATTEMPTS }, NOW)
    ).toBe(null)
  })

  it('treats a missing or corrupt attempt count as the first retry', () => {
    expect(nextStoragePurgeOp(PAYLOAD, NOW)!.payload.purgeAttempt).toBe(1)
    expect(nextStoragePurgeOp({ ...PAYLOAD, purgeAttempt: 'x' }, NOW)!.payload.purgeAttempt).toBe(
      1
    )
    expect(nextStoragePurgeOp({ ...PAYLOAD, purgeAttempt: -3 }, NOW)!.payload.purgeAttempt).toBe(
      1
    )
  })

  it('omits the control-plane retry counter from the strict cell payload', () => {
    expect(storagePurgePayloadForCell('STORAGE_PURGE', { ...PAYLOAD, purgeAttempt: 3 })).toEqual(
      PAYLOAD
    )
    expect(storagePurgePayloadForCell('KV_PUT', { ...PAYLOAD, purgeAttempt: 3 })).toEqual({
      ...PAYLOAD,
      purgeAttempt: 3,
    })
  })
})

describe('cell-ops pull limit', () => {
  it('defaults to the limit the cell controller asks for', () => {
    expect(CELL_OPS_PULL_DEFAULT_LIMIT).toBe(64)
    expect(parseCellOpsPullLimit(null)).toBe(64)
    expect(parseCellOpsPullLimit(undefined)).toBe(64)
  })

  it('accepts the valid range and clamps above the hard cap', () => {
    expect(parseCellOpsPullLimit('1')).toBe(1)
    expect(parseCellOpsPullLimit('64')).toBe(64)
    expect(parseCellOpsPullLimit('100')).toBe(CELL_OPS_PULL_MAX_LIMIT)
    expect(parseCellOpsPullLimit('101')).toBe(CELL_OPS_PULL_MAX_LIMIT)
    expect(parseCellOpsPullLimit('100000')).toBe(CELL_OPS_PULL_MAX_LIMIT)
  })

  it.each(['0', '00', '-1', 'abc', '1.5', '', ' 64', '64 ', '6e1', '+64'])(
    'rejects %j as a 400 instead of ignoring it',
    (raw) => {
      let thrown: unknown = null
      try {
        parseCellOpsPullLimit(raw)
      } catch (error) {
        // ignore: the test intentionally captures the typed rejection for assertions
        thrown = error
      }
      expect(thrown).toBeInstanceOf(OfControlError)
      expect((thrown as OfControlError).status).toBe(400)
    }
  )
})

describe('cell-ops resource groups', () => {
  it('scopes a resource by its worker and falls back to worker-only, then op-only', () => {
    expect(cellOpsResourceGroupKey('team:w1', 'ns-1', 'op-a')).toBe(
      cellOpsResourceGroupKey('team:w1', 'ns-1', 'op-b')
    )
    expect(cellOpsResourceGroupKey('team:w2', 'ns-1', 'op-a')).not.toBe(
      cellOpsResourceGroupKey('team:w1', 'ns-1', 'op-a')
    )
    expect(cellOpsResourceGroupKey(null, null, 'op-a')).not.toBe(
      cellOpsResourceGroupKey('', '', 'op-b')
    )
    expect(cellOpsResourceGroupKey('team:w1', '', 'op-a')).toBe(
      cellOpsResourceGroupKey('team:w1', null, 'op-b')
    )
  })
})

const candidate = (
  seq: number,
  kind: string,
  groupKey: string,
  delivered: boolean,
  lastDeliveredAtMs: number | null = null
): CellOpsPullCandidate => ({
  id: `op-${seq}`,
  seq,
  kind,
  groupKey,
  delivered,
  lastDeliveredAtMs: delivered ? (lastDeliveredAtMs ?? seq * 1000) : null,
})

describe('selectCellOpsPullPage', () => {
  it('lets a new op past a full page of waiting ops in the very next pull', () => {
    const waiting = Array.from({ length: 150 }, (_, i) =>
      candidate(i + 1, 'CONTAINER_VOLUME_BACKUP', `vol-${i}`, true)
    )
    const queued = Array.from({ length: 100 }, (_, i) =>
      candidate(151 + i, 'CONTAINER_VOLUME_BACKUP', `vol-${150 + i}`, false)
    )
    const fresh = candidate(251, 'KV_PUT', 'ns-new', false)
    const page = selectCellOpsPullPage([...waiting, ...queued, fresh], 64)
    expect(page).toHaveLength(64)
    expect(page.map((op) => op.id)).toContain(fresh.id)
    // First claims reserve three quarters of the page; the waiting ops
    // rotate through the remaining quarter (least recently delivered).
    expect(page.filter((op) => op.delivered)).toHaveLength(16)
    expect(page.filter((op) => !op.delivered)).toHaveLength(48)
    expect(page.map((op) => op.seq)).toEqual([...page.map((op) => op.seq)].sort((a, b) => a - b))
  })

  it('fills the page with re-checks when no first claim is waiting except the new op', () => {
    const waiting = Array.from({ length: 150 }, (_, i) =>
      candidate(i + 1, 'CONTAINER_VOLUME_BACKUP', `vol-${i}`, true)
    )
    const fresh = candidate(151, 'KV_PUT', 'ns-new', false)
    const page = selectCellOpsPullPage([...waiting, fresh], 64)
    expect(page).toHaveLength(64)
    expect(page.map((op) => op.id)).toContain(fresh.id)
  })

  it('gives a quiet kind and a quiet resource a slot ahead of a busy queue', () => {
    const busy = Array.from({ length: 100 }, (_, i) =>
      candidate(i + 1, 'CONTAINER_VOLUME_BACKUP', `vol-${i}`, false)
    )
    const fresh = candidate(101, 'KV_PUT', 'ns-new', false)
    const byKind = selectCellOpsPullPage([...busy, fresh], 64)
    expect(byKind.map((op) => op.id)).toContain(fresh.id)

    const sameKindBusyResource = Array.from({ length: 100 }, (_, i) =>
      candidate(i + 1, 'KV_PUT', 'ns-busy', false)
    )
    const otherResource = candidate(101, 'KV_PUT', 'ns-quiet', false)
    const byResource = selectCellOpsPullPage([...sameKindBusyResource, otherResource], 64)
    expect(byResource.map((op) => op.id)).toContain(otherResource.id)
    // Per-resource order inside the busy resource is still seq order.
    const busySeqs = byResource.filter((op) => op.groupKey === 'ns-busy').map((op) => op.seq)
    expect(busySeqs).toEqual([...busySeqs].sort((a, b) => a - b))
  })

  it('never offers a later op for a resource whose earlier op is not in the page', () => {
    const resource = [
      candidate(1, 'KV_PUT', 'ns-order', true, 100_000),
      candidate(2, 'KV_PUT', 'ns-order', false),
      candidate(3, 'KV_PUT', 'ns-order', false),
    ]
    const othersDelivered = Array.from({ length: 6 }, (_, i) =>
      candidate(4 + i, 'KV_PUT', `other-${i}`, true, (i + 1) * 100)
    )
    const othersFresh = Array.from({ length: 10 }, (_, i) =>
      candidate(10 + i, 'KV_PUT', `fresh-${i}`, false)
    )
    const page = selectCellOpsPullPage([...resource, ...othersDelivered, ...othersFresh], 8)
    expect(page.map((op) => op.id)).not.toContain('op-2')
    expect(page.map((op) => op.id)).not.toContain('op-3')
  })

  it('offers a resource prefix together, in seq order, once its head is re-checked', () => {
    const resource = [
      candidate(1, 'KV_PUT', 'ns-order', true, 50),
      candidate(2, 'KV_PUT', 'ns-order', false),
      candidate(3, 'KV_PUT', 'ns-order', false),
    ]
    const othersDelivered = Array.from({ length: 6 }, (_, i) =>
      candidate(4 + i, 'KV_PUT', `other-${i}`, true, (i + 1) * 100)
    )
    const othersFresh = Array.from({ length: 4 }, (_, i) =>
      candidate(10 + i, 'KV_PUT', `fresh-${i}`, false)
    )
    const page = selectCellOpsPullPage([...resource, ...othersDelivered, ...othersFresh], 12)
    const ids = page.map((op) => op.id)
    expect(ids).toContain('op-1')
    expect(ids.indexOf('op-1')).toBeLessThan(ids.indexOf('op-2'))
    expect(ids.indexOf('op-2')).toBeLessThan(ids.indexOf('op-3'))
    expect(page.map((op) => op.seq)).toEqual([...page.map((op) => op.seq)].sort((a, b) => a - b))
  })

  it('honours a page of one', () => {
    const waiting = candidate(1, 'CONTAINER_VOLUME_BACKUP', 'vol-0', true)
    const fresh = candidate(2, 'KV_PUT', 'ns-new', false)
    expect(selectCellOpsPullPage([waiting, fresh], 1).map((op) => op.id)).toEqual([fresh.id])
  })

  it('still reserves a re-check slot on a two-op page', () => {
    const waiting = candidate(1, 'CONTAINER_VOLUME_BACKUP', 'vol-0', true, 100)
    const freshA = candidate(2, 'KV_PUT', 'ns-a', false)
    const freshB = candidate(3, 'KV_PUT', 'ns-b', false)
    const page = selectCellOpsPullPage([waiting, freshA, freshB], 2)
    expect(page.map((op) => op.id)).toEqual([waiting.id, freshA.id])
  })

  it('defers a scan-incomplete op and the successors chained behind it', () => {
    const hiddenSuccessor = {
      ...candidate(1, 'KV_PUT', 'ns-scan-gap', false),
      missingPredecessor: true,
    }
    const chainedSuccessor = candidate(2, 'KV_PUT', 'ns-scan-gap', false)
    const unrelatedA = candidate(3, 'KV_PUT', 'ns-unrelated-a', false)
    const unrelatedB = candidate(4, 'KV_PUT', 'ns-unrelated-b', false)
    const page = selectCellOpsPullPage(
      [hiddenSuccessor, chainedSuccessor, unrelatedA, unrelatedB],
      2
    )
    expect(page.map((op) => op.id)).toEqual([unrelatedA.id, unrelatedB.id])
  })

  it('dedupes overlapping scans and tolerates empty input', () => {
    const op = candidate(1, 'KV_PUT', 'ns-1', false)
    expect(selectCellOpsPullPage([op, op, op], 64).map((o) => o.id)).toEqual([op.id])
    expect(selectCellOpsPullPage([], 64)).toEqual([])
  })
})
