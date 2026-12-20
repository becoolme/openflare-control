/**
 * Regression coverage for worker-scoped logstore purging: deleting a worker
 * must remove its rows in that cell across every day file so a same-name
 * recreation cannot reattach the dead instance's logs, while other cells and
 * workers keep theirs.
 */
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { describe, expect, it } from 'vitest'
import { dayForTs, testLogStore, type LogWriteRecord } from './index.js'

const record = (
  cellId: string,
  teamId: string,
  workerId: string,
  tsMs: number
): LogWriteRecord => ({
  workerId,
  teamId,
  bootId: 'boot-1',
  seq: 1,
  tsMs,
  level: 'info',
  kind: 'outcome',
  message: `${cellId}-${workerId}-message`,
  outcome: 'ok',
  status: 200,
  code: null,
  truncated: false,
  invocationId: `inv-${cellId}-${workerId}`,
  meta: null,
  fields: null,
})

describe('logstore deleteWorkerRows', () => {
  it('removes every row of the worker in the cell across day files and keeps others', () => {
    const store = testLogStore()
    const dayMs = 24 * 60 * 60 * 1000
    const now = Date.now()
    store.writeBatchInline('cell-1', 'boot-1', [
      record('cell-1', 'dead-team', 'dead-team:api', now),
      record('cell-1', 'alive-team', 'alive-team:api', now),
      record('cell-1', 'dead-team', 'dead-team:web', now),
    ])
    store.writeBatchInline('cell-1', 'boot-1', [
      record('cell-1', 'dead-team', 'dead-team:api', now - 2 * dayMs),
    ])
    store.writeBatchInline('cell-2', 'boot-1', [
      record('cell-2', 'dead-team', 'dead-team:api', now),
    ])

    const before = store.queryInline({ cellId: 'cell-1', since: now - 3 * dayMs, limit: 100 }).logs
    expect(before).toHaveLength(4)

    const removed = store.deleteWorkerRowsInline('cell-1', 'dead-team:api')
    expect(removed).toBe(2)

    const cellOne = store.queryInline({ cellId: 'cell-1', since: now - 3 * dayMs, limit: 100 }).logs
    expect(cellOne).toHaveLength(2)
    expect(cellOne.map((row) => row.workerId).sort()).toEqual(['alive-team:api', 'dead-team:web'])
    const cellTwo = store.queryInline({ cellId: 'cell-2', since: now - 3 * dayMs, limit: 100 }).logs
    expect(cellTwo).toHaveLength(1)
    expect(cellTwo[0]!.workerId).toBe('dead-team:api')
    // a repeat delete is a no-op, not an error
    expect(store.deleteWorkerRowsInline('cell-1', 'dead-team:api')).toBe(0)
    store.close()
  })

  it('keeps rows logged after the cutoff', () => {
    const store = testLogStore()
    const now = Date.now()
    store.writeBatchInline('cell-1', 'boot-1', [
      record('cell-1', 'dead-team', 'dead-team:api', now - 1),
      { ...record('cell-1', 'dead-team', 'dead-team:api', now), seq: 2 },
      { ...record('cell-1', 'dead-team', 'dead-team:api', now + 1), seq: 3 },
    ])
    expect(store.deleteWorkerRowsInline('cell-1', 'dead-team:api', now)).toBe(2)
    const kept = store.queryInline({ cellId: 'cell-1', since: now - 60_000, limit: 100 }).logs
    expect(kept.map((row) => row.tsMs)).toEqual([now + 1])
    store.close()
  })

  it('keeps deleting later day files when one day file fails and rethrows the first error', () => {
    const store = testLogStore()
    const dayMs = 24 * 60 * 60 * 1000
    const now = Date.now()
    const failingDay = dayForTs(now - 2 * dayMs)
    try {
      store.writeBatchInline('cell-1', 'boot-1', [
        record('cell-1', 'dead-team', 'dead-team:api', now - 2 * dayMs),
        record('cell-1', 'alive-team', 'alive-team:api', now - 2 * dayMs),
      ])
      store.writeBatchInline('cell-1', 'boot-1', [
        record('cell-1', 'dead-team', 'dead-team:api', now),
        record('cell-1', 'alive-team', 'alive-team:api', now),
      ])

      // Make only the older day file reject the worker delete transaction.
      const dir = (store as unknown as { dir: string }).dir
      const db = new DatabaseSync(join(dir, `${failingDay}.db`))
      try {
        db.exec(`create trigger fail_dead_worker_delete before delete on logs
          when old.worker_id = 'dead-team:api'
          begin select raise(abort, 'injected day failure'); end;`)
      } finally {
        db.close()
      }

      expect(() => store.deleteWorkerRowsInline('cell-1', 'dead-team:api')).toThrow(
        /injected day failure/
      )

      const newer = store.queryInline({
        cellId: 'cell-1',
        since: now - dayMs / 2,
        until: now + dayMs / 2,
        limit: 100,
      }).logs
      expect(newer.map((row) => row.workerId)).toEqual(['alive-team:api'])
      const older = store.queryInline({
        cellId: 'cell-1',
        since: now - 3 * dayMs,
        until: now - dayMs,
        limit: 100,
      }).logs
      expect(older.map((row) => row.workerId).sort()).toEqual(['alive-team:api', 'dead-team:api'])
    } finally {
      store.close()
    }
  })
})
