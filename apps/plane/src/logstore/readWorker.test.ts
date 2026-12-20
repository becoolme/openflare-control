import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { describe, expect, it, vi } from 'vitest'
import {
  LOG_READER_QUEUE_MAX,
  LogStore,
  LogWhereError,
  MAX_AGGREGATION_WINDOW_MS,
  dayForTs,
} from './index.js'
import type { LogWriteRecord } from './types.js'

const DAY = 24 * 60 * 60 * 1000

function record(overrides: Partial<LogWriteRecord> = {}): LogWriteRecord {
  return {
    workerId: 'team-a:api',
    teamId: 'team-a',
    bootId: 'boot-1',
    seq: 1,
    tsMs: Date.parse('2026-01-10T12:00:00Z'),
    level: 'info',
    kind: 'log',
    message: 'hello',
    outcome: null,
    status: null,
    code: null,
    truncated: false,
    invocationId: null,
    meta: null,
    fields: null,
    ...overrides,
  }
}

const NOW = Date.parse('2026-01-10T12:00:00Z')

function fixture(opts: ConstructorParameters<typeof LogStore>[1] = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'log-read-worker-test-'))
  const store = new LogStore(dir, {
    clientIpMode: 'full',
    retentionDays: 0,
    maxBytes: 0,
    now: () => NOW,
    ...opts,
  })
  return {
    dir,
    store,
    async cleanup() {
      await store.closeAsync()
      rmSync(dir, { recursive: true, force: true })
    },
  }
}

async function waitFor(condition: () => boolean, label: string): Promise<void> {
  const deadline = Date.now() + 2_000
  while (Date.now() < deadline) {
    if (condition()) return
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
  throw new Error(`timed out waiting for ${label}`)
}

describe('LogStore reader worker', () => {
  it('reports an idle reader status before the first read starts', async () => {
    const f = fixture({ readQueueMax: 5 })
    try {
      expect(f.store.readerStatus()).toEqual({
        state: 'idle',
        pending: 0,
        active: 0,
        maxPending: 5,
        crashes: 0,
        rejectedOverflow: 0,
        lastCrashAtMs: null,
      })
    } finally {
      await f.cleanup()
    }
  })

  it('reports a running reader after a read', async () => {
    const f = fixture()
    try {
      await f.store.query({ limit: 10 })
      expect(f.store.readerStatus()).toMatchObject({
        state: 'running',
        pending: 0,
        active: 0,
        maxPending: LOG_READER_QUEUE_MAX,
        crashes: 0,
        rejectedOverflow: 0,
      })
    } finally {
      await f.cleanup()
    }
  })

  it('counts rejected overflow on the reader queue', async () => {
    const f = fixture({ readQueueMax: 2 })
    const blocker = new DatabaseSync(join(f.dir, `${dayForTs(NOW)}.db`))
    try {
      f.store.writeBatchInline('cell-a', 'boot-1', [record({ seq: 1 })])
      blocker.exec('pragma busy_timeout = 0')
      blocker.exec('begin immediate')

      const first = f.store.deleteTeamRows('team-a')
      const second = f.store.query({ cellId: 'cell-a', since: NOW - 1000, limit: 10 })
      await expect(f.store.query({ cellId: 'cell-a', limit: 10 })).rejects.toMatchObject({
        status: 503,
        errorCode: 'OF_RESOURCE_BUSY',
      })
      await waitFor(() => f.store.readerStatus().state === 'running', 'reader running')
      expect(f.store.readerStatus()).toMatchObject({
        pending: 2,
        active: expect.any(Number),
        maxPending: 2,
        rejectedOverflow: 1,
      })

      blocker.exec('rollback')
      blocker.close()
      expect(await first).toBe(1)
      expect((await second).logs).toEqual([])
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
      await f.cleanup()
    }
  })

  it('runs all read and delete operations off the main thread and keeps typed errors', async () => {
    const f = fixture()
    try {
      f.store.writeBatchInline('cell-a', 'boot-1', [
        record({
          seq: 1,
          invocationId: 'inv-1',
          message: 'start',
          fields: { cacheStatus: 'HIT', nested: { region: 'eu' } },
        }),
        record({
          seq: 2,
          invocationId: 'inv-1',
          tsMs: NOW + 20,
          kind: 'outcome',
          outcome: 'ok',
          status: 200,
          message: 'done',
          meta: { trigger: 'http', method: 'GET', url: 'https://example.com/' },
        }),
        record({ seq: 3, workerId: 'team-b:api', teamId: 'team-b', message: 'other' }),
      ])
      const prepare = vi.spyOn(DatabaseSync.prototype, 'prepare')
      try {
        const page = await f.store.query({
          teamIds: ['team-a'],
          since: NOW - 1000,
          until: NOW + 1000,
          limit: 10,
        })
        expect(page.logs.map((row) => row.seq)).toEqual([2, 1])
        const invocations = await f.store.invocationPage({ teamIds: ['team-a'], limit: 10 })
        expect(invocations.invocations).toHaveLength(1)
        expect(invocations.invocations[0]).toMatchObject({
          invocationId: 'inv-1',
          outcome: 'ok',
          logCount: 2,
        })
        const detail = await f.store.invocationRecords('inv-1', {
          teamIds: ['team-a'],
          until: NOW + 1000,
        })
        expect(detail.map((row) => row.seq)).toEqual([1, 2])
        const buckets = await f.store.stats(
          { teamIds: ['team-a'], since: NOW - 1000, until: NOW + 1000, limit: 10 },
          { intervalMs: 60_000, groupBy: 'level' }
        )
        expect(buckets.reduce((sum, bucket) => sum + bucket.total, 0)).toBe(2)
        const keys = await f.store.fieldKeys({ teamIds: ['team-a'], hours: 1 })
        expect(keys).toEqual(['cacheStatus', 'nested', 'nested.region'])
        const scan = await f.store.scanForExport({
          teamIds: ['team-a'],
          since: NOW - DAY,
          until: NOW + DAY,
          limit: 10,
        })
        expect(scan.logs.map((row) => row.seq)).toEqual([1, 2])
        // None of the async reads touched a connection on the main thread.
        expect(prepare).not.toHaveBeenCalled()
      } finally {
        prepare.mockRestore()
      }

      await expect(
        f.store.invocationPage({
          teamIds: ['team-a'],
          limit: 10,
          since: NOW - MAX_AGGREGATION_WINDOW_MS - 1,
        })
      ).rejects.toBeInstanceOf(LogWhereError)
      await expect(
        f.store.query({
          teamIds: ['team-a'],
          limit: 10,
          where: [{ key: 'bad key', op: '=', value: 'x' }],
        })
      ).rejects.toBeInstanceOf(LogWhereError)

      expect(await f.store.deleteWorkerRows('cell-a', 'team-a:api')).toBe(2)
      expect(await f.store.deleteTeamRows('team-b')).toBe(1)
      expect((await f.store.query({ limit: 10 })).logs).toEqual([])
      expect(await f.store.deleteTeamRows('team-b')).toBe(0)
    } finally {
      await f.cleanup()
    }
  })

  it('keeps the event loop responsive and bounds the queue while a delete is locked', async () => {
    const f = fixture({ readQueueMax: 2 })
    const blocker = new DatabaseSync(join(f.dir, `${dayForTs(NOW)}.db`))
    try {
      f.store.writeBatchInline('cell-a', 'boot-1', [record({ seq: 1 })])
      blocker.exec('pragma busy_timeout = 0')
      blocker.exec('begin immediate')

      const first = f.store.deleteTeamRows('team-a')
      const second = f.store.query({ cellId: 'cell-a', since: NOW - 1000, limit: 10 })
      await expect(f.store.query({ cellId: 'cell-a', limit: 10 })).rejects.toMatchObject({
        status: 503,
        errorCode: 'OF_RESOURCE_BUSY',
      })
      expect(LOG_READER_QUEUE_MAX).toBeGreaterThanOrEqual(2)

      let ticks = 0
      const timer = setInterval(() => {
        ticks++
      }, 10)
      await new Promise((resolve) => setTimeout(resolve, 80))
      clearInterval(timer)
      expect(ticks).toBeGreaterThan(2)

      blocker.exec('rollback')
      blocker.close()
      expect(await first).toBe(1)
      expect((await second).logs).toEqual([])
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
      await f.cleanup()
    }
  })

  it('rejects an in-flight read on reader crash and restarts the reader', async () => {
    const f = fixture()
    const blocker = new DatabaseSync(join(f.dir, `${dayForTs(NOW)}.db`))
    try {
      f.store.writeBatchInline('cell-a', 'boot-1', [record({ seq: 1, message: 'durable' })])
      blocker.exec('pragma busy_timeout = 0')
      blocker.exec('begin immediate')
      const inFlight = f.store.deleteTeamRows('team-a')
      const internals = f.store as unknown as {
        reader?: {
          worker?: { terminate(): Promise<number> } | null
          status(): { crashes: number; state: string }
        } | null
      }
      await waitFor(() => Boolean(internals.reader?.worker), 'reader worker start')
      const termination = internals.reader!.worker!.terminate()
      await expect(inFlight).rejects.toMatchObject({
        status: 503,
        errorCode: 'OF_RESOURCE_BUSY',
      })
      await termination
      expect(internals.reader!.status().crashes).toBe(1)
      blocker.exec('rollback')
      blocker.close()
      await waitFor(() => internals.reader!.status().state === 'running', 'reader restart')
      expect(
        (await f.store.query({ teamIds: ['team-a'], since: NOW - 1000, limit: 10 })).logs.map(
          (row) => row.message
        )
      ).toEqual(['durable'])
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
      await f.cleanup()
    }
  })

  it('closes cached reader handles when maintenance deletes a day file', async () => {
    const f = fixture()
    try {
      const oldTs = NOW - 3 * DAY
      const oldDay = dayForTs(oldTs)
      f.store.writeBatchInline('cell-a', 'boot-1', [
        record({ tsMs: oldTs, message: 'before-maintenance' }),
      ])
      const before = await f.store.query({
        teamIds: ['team-a'],
        since: oldTs - 1000,
        until: oldTs + 1000,
        limit: 10,
      })
      expect(before.logs.map((row) => row.message)).toEqual(['before-maintenance'])

      const report = await f.store.maintain({ retentionDays: 1, maxBytes: 0 })
      expect(report.deletedFiles).toBe(1)
      expect(existsSync(join(f.dir, `${oldDay}.db`))).toBe(false)

      f.store.writeBatchInline('cell-a', 'boot-1', [
        record({ tsMs: oldTs, message: 'after-maintenance' }),
      ])
      const after = await f.store.query({
        teamIds: ['team-a'],
        since: oldTs - 1000,
        until: oldTs + 1000,
        limit: 10,
      })
      expect(after.logs.map((row) => row.message)).toEqual(['after-maintenance'])
    } finally {
      await f.cleanup()
    }
  })

  it('delivers the maintenance handle close even when the reader queue is full', async () => {
    const f = fixture({ readQueueMax: 1 })
    const oldTs = NOW - 3 * DAY
    const oldDay = dayForTs(oldTs)
    const blocker = new DatabaseSync(join(f.dir, `${oldDay}.db`))
    try {
      f.store.writeBatchInline('cell-a', 'boot-1', [
        record({ tsMs: oldTs, message: 'before-maintenance' }),
      ])
      await f.store.query({
        teamIds: ['team-a'],
        since: oldTs - 1000,
        until: oldTs + 1000,
        limit: 10,
      })
      blocker.exec('pragma busy_timeout = 0')
      blocker.exec('begin immediate')
      const queued = f.store.deleteWorkerRows('cell-other', 'other-team:api')
      const maintaining = f.store.maintain({ retentionDays: 1, maxBytes: 0 })
      await waitFor(() => !existsSync(join(f.dir, `${oldDay}.db`)), 'old day deletion')
      blocker.exec('rollback')
      blocker.close()
      expect(await queued).toBe(0)
      expect((await maintaining).deletedFiles).toBe(1)

      f.store.writeBatchInline('cell-a', 'boot-1', [
        record({ tsMs: oldTs, message: 'after-maintenance' }),
      ])
      const after = await f.store.query({
        teamIds: ['team-a'],
        since: oldTs - 1000,
        until: oldTs + 1000,
        limit: 10,
      })
      expect(after.logs.map((row) => row.message)).toEqual(['after-maintenance'])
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
      await f.cleanup()
    }
  })
})
