import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { describe, expect, it } from 'vitest'
import { bucketDefaults } from './metrics/config.js'
import { MetricsStore } from './metrics/store.js'
import {
  writeMetricsPoints,
  type MetricsWriteCoreResult,
  type MetricsWriteStatements,
} from './metrics/writeCore.js'
import { dayForTs, LogStore } from './logstore/index.js'
import type { LogWriteRecord } from './logstore/types.js'
import type { BucketOptions, Point } from './metrics/types.js'

const DAY_MS = 24 * 60 * 60 * 1000

function logRecord(tsMs: number, seq: number): LogWriteRecord {
  return {
    workerId: 'team-a:api',
    teamId: 'team-a',
    bootId: 'boot-1',
    seq,
    tsMs,
    level: 'info',
    kind: 'log',
    message: `message ${seq}`,
    outcome: null,
    status: null,
    code: null,
    truncated: false,
    invocationId: null,
    meta: null,
    fields: null,
  }
}

function logFixture(opts: ConstructorParameters<typeof LogStore>[1] = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'ingest-writer-log-'))
  const store = new LogStore(dir, { clientIpMode: 'full', retentionDays: 7, maxBytes: 0, ...opts })
  return { dir, store }
}

function metricsFixture(opts: ConstructorParameters<typeof MetricsStore>[1] = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'ingest-writer-metrics-'))
  const store = new MetricsStore(dir, { log: () => {}, ...opts })
  store.registerBucket('worker', bucketDefaults({}).worker)
  return { dir, store }
}

async function waitFor(condition: () => boolean, label: string): Promise<void> {
  const deadline = Date.now() + 2_000
  while (Date.now() < deadline) {
    if (condition()) return
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
  throw new Error(`timed out waiting for ${label}`)
}

async function removeStoreDir(dir: string): Promise<void> {
  rmSync(dir, { recursive: true, force: true })
}

describe('embedded ingest writers', () => {
  it('bounds queued log writes with a retryable overload error', async () => {
    const nowMs = Date.now()
    const { dir, store } = logFixture({ now: () => nowMs, ingestQueueMax: 2 })
    const blocker = new DatabaseSync(join(dir, `${dayForTs(nowMs)}.db`))
    blocker.exec('begin immediate')
    try {
      const first = store.writeBatch('cell-a', 'boot-1', [logRecord(nowMs, 1)])
      const second = store.writeBatch('cell-a', 'boot-1', [logRecord(nowMs, 2)])
      await expect(
        store.writeBatch('cell-a', 'boot-1', [logRecord(nowMs, 3)])
      ).rejects.toMatchObject({ status: 503, errorCode: 'OF_RESOURCE_BUSY' })
      expect(store.ingestWriterStatus()).toMatchObject({ pending: 2, rejectedOverflow: 1 })
      blocker.exec('rollback')
      blocker.close()
      await expect(first).resolves.toHaveLength(1)
      await expect(second).resolves.toHaveLength(1)
      expect(
        (await store.query({ cellId: 'cell-a', since: nowMs - 1_000, limit: 10 })).logs
      ).toHaveLength(2)
    } finally {
      try {
        blocker.exec('rollback')
      } catch {
        // ignore: already rolled back
      }
      try {
        blocker.close()
      } catch {
        // ignore: already closed
      }
      await store.closeAsync()
      await removeStoreDir(dir)
    }
  })

  it('bounds queued metrics writes with a retryable overload error', async () => {
    const nowMs = Date.now()
    const { dir, store } = metricsFixture({ now: () => nowMs, ingestQueueMax: 1 })
    const blocker = new DatabaseSync(join(dir, 'worker.db'))
    blocker.exec('begin immediate')
    try {
      const first = store.writeAsync(
        'worker',
        [{ metric: 'requests', kind: 'counter', labels: { cell: 'cell-a' }, ts: nowMs, value: 1 }],
        { dedupeKey: 'queue-cap' }
      )
      await expect(
        store.writeAsync(
          'worker',
          [
            {
              metric: 'requests',
              kind: 'counter',
              labels: { cell: 'cell-a' },
              ts: nowMs,
              value: 1,
            },
          ],
          { dedupeKey: 'queue-cap-overflow' }
        )
      ).rejects.toMatchObject({ status: 503, errorCode: 'OF_RESOURCE_BUSY' })
      expect(store.ingestWriterStatus()).toMatchObject({ pending: 1, rejectedOverflow: 1 })
      blocker.exec('rollback')
      blocker.close()
      await expect(first).resolves.toMatchObject({ written: 1, deduped: false })
    } finally {
      try {
        blocker.exec('rollback')
      } catch {
        // ignore: already rolled back
      }
      try {
        blocker.close()
      } catch {
        // ignore: already closed
      }
      await store.closeAsync()
      await removeStoreDir(dir)
    }
  })

  it('rejects an in-flight log write on worker crash and restarts the writer', async () => {
    const nowMs = Date.now()
    const { dir, store } = logFixture({ now: () => nowMs })
    const blocker = new DatabaseSync(join(dir, `${dayForTs(nowMs)}.db`))
    blocker.exec('begin immediate')
    try {
      const inFlight = store.writeBatch('cell-a', 'boot-1', [logRecord(nowMs, 1)])
      const internals = store as unknown as {
        writer?: { worker?: { terminate(): Promise<number> } | null }
      }
      const worker = internals.writer?.worker
      expect(worker).toBeDefined()
      const termination = worker!.terminate()
      await expect(inFlight).rejects.toMatchObject({
        status: 503,
        errorCode: 'OF_RESOURCE_BUSY',
      })
      await termination
      expect(store.ingestWriterStatus().crashes).toBe(1)
      blocker.exec('rollback')
      blocker.close()
      await waitFor(() => store.ingestWriterStatus().state === 'running', 'log writer restart')
      const retried = await store.writeBatch('cell-a', 'boot-1', [logRecord(nowMs, 1)])
      expect(retried).toHaveLength(1)
      expect(
        (await store.query({ cellId: 'cell-a', since: nowMs - DAY_MS, limit: 10 })).logs
      ).toHaveLength(1)
    } finally {
      try {
        blocker.exec('rollback')
      } catch {
        // ignore: already rolled back
      }
      try {
        blocker.close()
      } catch {
        // ignore: already closed
      }
      await store.closeAsync()
      await removeStoreDir(dir)
    }
  })

  it('runs log maintenance behind queued writes inside the writer worker', async () => {
    const nowMs = Date.now()
    const oldMs = nowMs - DAY_MS
    const { dir, store } = logFixture({ now: () => nowMs })
    const oldDay = dayForTs(oldMs)
    await store.writeBatch('cell-a', 'boot-1', [logRecord(oldMs, 1)])
    const blocker = new DatabaseSync(join(dir, `${oldDay}.db`))
    blocker.exec('begin immediate')
    try {
      const write = store.writeBatch('cell-a', 'boot-1', [logRecord(oldMs, 2)])
      const maintain = store.maintain({ maxBytes: 1 })
      await waitFor(() => store.ingestWriterStatus().pending === 2, 'write and maintenance queue')
      blocker.exec('rollback')
      blocker.close()
      await expect(write).resolves.toHaveLength(1)
      const report = await maintain
      expect(report.deletedFiles).toBeGreaterThan(0)
      expect(existsSync(join(dir, `${oldDay}.db`))).toBe(false)
    } finally {
      try {
        blocker.exec('rollback')
      } catch {
        // ignore: already rolled back
      }
      try {
        blocker.close()
      } catch {
        // ignore: already closed
      }
      await store.closeAsync()
      await removeStoreDir(dir)
    }
  })

  it('rejects an in-flight metrics write on worker crash and restarts the writer', async () => {
    const nowMs = Date.now()
    const { dir, store } = metricsFixture({ now: () => nowMs })
    const blocker = new DatabaseSync(join(dir, 'worker.db'))
    blocker.exec('begin immediate')
    try {
      const point = {
        metric: 'requests',
        kind: 'counter' as const,
        labels: { cell: 'cell-a' },
        ts: nowMs,
        value: 1,
      }
      const inFlight = store.writeAsync('worker', [point], { dedupeKey: 'crash-retry' })
      const internals = store as unknown as {
        writer?: { worker?: { terminate(): Promise<number> } | null }
      }
      const worker = internals.writer?.worker
      expect(worker).toBeDefined()
      const termination = worker!.terminate()
      await expect(inFlight).rejects.toMatchObject({
        status: 503,
        errorCode: 'OF_RESOURCE_BUSY',
      })
      await termination
      expect(store.ingestWriterStatus().crashes).toBe(1)
      blocker.exec('rollback')
      blocker.close()
      await waitFor(() => store.ingestWriterStatus().state === 'running', 'metrics writer restart')
      await expect(
        store.writeAsync('worker', [point], { dedupeKey: 'crash-retry' })
      ).resolves.toMatchObject({
        written: 1,
        deduped: false,
      })
    } finally {
      try {
        blocker.exec('rollback')
      } catch {
        // ignore: already rolled back
      }
      try {
        blocker.close()
      } catch {
        // ignore: already closed
      }
      await store.closeAsync()
      await removeStoreDir(dir)
    }
  })

  it('merges series created by the metrics worker into a warm read cache', async () => {
    const nowMs = Date.now()
    const { dir, store } = metricsFixture({ now: () => nowMs })
    try {
      store.write('worker', [
        { metric: 'requests', kind: 'counter', labels: { cell: 'cell-a' }, ts: nowMs, value: 1 },
      ])
      store.query('worker', { metric: 'requests', from: nowMs - 1_000, to: nowMs + 1_000 })
      const bucket = (
        store as unknown as {
          buckets: Map<string, { seriesByMetric: Map<string, unknown[]> | null }>
        }
      ).buckets.get('worker')!
      const cached = bucket.seriesByMetric?.get('requests')
      expect(cached).toHaveLength(1)
      await store.writeAsync('worker', [
        { metric: 'requests', kind: 'counter', labels: { cell: 'cell-b' }, ts: nowMs, value: 1 },
      ])
      expect(bucket.seriesByMetric?.get('requests')).toBe(cached)
      expect(bucket.seriesByMetric?.get('requests')).toHaveLength(2)
    } finally {
      await store.closeAsync()
      await removeStoreDir(dir)
    }
  })

  it('does not duplicate a series when a read warms the cache before the write response', async () => {
    const nowMs = Date.now()
    const { dir, store } = metricsFixture({ now: () => nowMs })
    interface BucketInternals {
      db: DatabaseSync
      opts: BucketOptions
      stmts: MetricsWriteStatements
      seriesByMetric: Map<string, Array<{ id: number }>> | null
    }
    const internals = store as unknown as {
      writer: {
        call<T>(type: string, payload: unknown): Promise<T>
        close(): void
        closeAsync(): Promise<void>
      } | null
      buckets: Map<string, BucketInternals>
    }
    const bucket = internals.buckets.get('worker')!
    try {
      // Commit through the write core, then run a read before answering the
      // writeAsync call. That is the post-commit/pre-response interleaving a
      // real worker can expose on the request-serving thread.
      internals.writer = {
        async call<T>(_type: string, payload: unknown): Promise<T> {
          const write = payload as { points: Point[]; dedupeKey?: string; nowMs: number }
          const result: MetricsWriteCoreResult = writeMetricsPoints(
            { db: bucket.db, opts: bucket.opts, now: () => write.nowMs, stmts: bucket.stmts },
            write.points,
            { dedupeKey: write.dedupeKey }
          )
          store.query('worker', { metric: 'requests', from: nowMs - 1_000, to: nowMs + 1_000 })
          return result as T
        },
        close() {},
        async closeAsync() {},
      }
      await store.writeAsync(
        'worker',
        [
          {
            metric: 'requests',
            kind: 'counter',
            labels: { cell: 'cell-a' },
            ts: nowMs,
            value: 1,
          },
        ],
        { dedupeKey: 'cache-race' }
      )
      expect(bucket.seriesByMetric?.get('requests')).toHaveLength(1)
      const rows = store.query('worker', {
        metric: 'requests',
        from: nowMs - 1_000,
        to: nowMs + 1_000,
      })
      const total = rows
        .flatMap((row) => row.points)
        .reduce((sum, point) => sum + (point.v ?? 0), 0)
      expect(total).toBe(1)
    } finally {
      await store.closeAsync()
      await removeStoreDir(dir)
    }
  })
})
