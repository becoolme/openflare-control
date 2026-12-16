import { describe, expect, it, vi } from 'vitest'
import type { Pool } from 'pg'
import type { OfCellTx, SnapshotSigningContext } from 'openflare-control'
import { renewAllCellPublicationsIfDue, RENEWAL_CELL_ORDER_SQL } from './publicationRenewal.js'

const signing = {} as SnapshotSigningContext

function setup(clusterIds: string[]) {
  const queries: string[] = []
  const pool = {
    query: vi.fn(async (text: string) => {
      queries.push(text)
      return { rows: clusterIds.map((cluster_id) => ({ cluster_id })) }
    }),
  } as unknown as Pool
  const calls: string[] = []
  const store = {
    runCellTransaction: async <T>(
      clusterId: string,
      fn: (tx: OfCellTx) => Promise<T>
    ): Promise<T> => {
      calls.push(clusterId)
      return fn({ cellId: clusterId } as unknown as OfCellTx)
    },
  }
  return { pool, queries, store, calls }
}

describe('renewAllCellPublicationsIfDue', () => {
  it('orders cells by latest publication expiry in SQL', async () => {
    expect(RENEWAL_CELL_ORDER_SQL).toContain('order by latest.expires_at asc nulls last')
    const { pool, queries, store } = setup(['cell-a'])
    const renewDue = vi.fn(async () => ({ renewed: false, skip: 'not-due' as const }))
    await renewAllCellPublicationsIfDue({ pool, store, signing, renewDue })
    expect(queries[0]).toContain('expires_at asc nulls last')
  })

  it('tallies renewed, not-due, no-publication and failed cells and continues past failures', async () => {
    const { pool, store, calls } = setup(['renewed', 'not-due', 'none', 'bad', 'renewed-2'])
    const onError = vi.fn()
    const renewDue = vi.fn(async (tx: OfCellTx) => {
      if (tx.cellId === 'bad') throw new Error('cell transaction failed')
      if (tx.cellId === 'not-due') return { renewed: false, skip: 'not-due' as const }
      if (tx.cellId === 'none') return { renewed: false, skip: 'no-publication' as const }
      return { renewed: true, revision: 3 }
    })
    const result = await renewAllCellPublicationsIfDue({
      pool,
      store,
      signing,
      concurrency: 1,
      renewDue,
      onError,
    })
    expect(result).toEqual({ cells: 5, renewed: 2, notDue: 1, noPublication: 1, failed: 1 })
    expect(onError).toHaveBeenCalledTimes(1)
    expect(onError.mock.calls[0]?.[1]).toBe('bad')
    // Concurrency 1 visits cells in the SQL expiry order.
    expect(calls).toEqual(['renewed', 'not-due', 'none', 'bad', 'renewed-2'])
  })

  it('bounds concurrent cell transactions', async () => {
    const ids = ['c1', 'c2', 'c3', 'c4', 'c5', 'c6']
    const { pool, store } = setup(ids)
    let active = 0
    let maxActive = 0
    const renewDue = vi.fn(async () => {
      active += 1
      maxActive = Math.max(maxActive, active)
      await new Promise((resolve) => setTimeout(resolve, 5))
      active -= 1
      return { renewed: false, skip: 'not-due' as const }
    })
    const result = await renewAllCellPublicationsIfDue({
      pool,
      store,
      signing,
      concurrency: 2,
      renewDue,
    })
    expect(result.cells).toBe(6)
    expect(maxActive).toBeLessThanOrEqual(2)
    expect(maxActive).toBe(2)
  })

  it('rejects out-of-range concurrency before touching the database', async () => {
    const { pool, store, calls } = setup(['cell-a'])
    await expect(
      renewAllCellPublicationsIfDue({ pool, store, signing, concurrency: 0 })
    ).rejects.toThrow('concurrency')
    await expect(
      renewAllCellPublicationsIfDue({ pool, store, signing, concurrency: 17 })
    ).rejects.toThrow('concurrency')
    expect(calls).toEqual([])
  })

  it('handles an empty fleet', async () => {
    const { pool, store } = setup([])
    await expect(renewAllCellPublicationsIfDue({ pool, store, signing })).resolves.toEqual({
      cells: 0,
      renewed: 0,
      notDue: 0,
      noPublication: 0,
      failed: 0,
    })
  })
})
