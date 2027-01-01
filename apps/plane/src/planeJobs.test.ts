import { describe, expect, it, vi } from 'vitest'
import type { Pool, PoolClient } from 'pg'
import { createPlaneJobRunner, planeJobPoints, type PlaneJobMetricsSink } from './planeJobs.js'
import type { Point } from './metrics/types.js'

interface FakeClient {
  query: ReturnType<typeof vi.fn>
  release: ReturnType<typeof vi.fn>
  queries: string[]
}

function fakePool(opts: { locked?: boolean; lockError?: boolean; unlockOk?: boolean } = {}) {
  const clients: FakeClient[] = []
  const connect = vi.fn(async () => {
    const queries: string[] = []
    const client: FakeClient = {
      queries,
      release: vi.fn(),
      query: vi.fn(async (text: string) => {
        queries.push(text)
        if (text.includes('pg_try_advisory_lock')) {
          if (opts.lockError) throw new Error('lock query failed')
          return { rows: [{ locked: opts.locked ?? true }] }
        }
        if (text.includes('pg_advisory_unlock')) {
          return { rows: [{ unlocked: opts.unlockOk ?? true }] }
        }
        return { rows: [] }
      }),
    }
    clients.push(client)
    return client as unknown as PoolClient
  })
  const pool = { connect, options: { max: 10 } } as unknown as Pool
  return { pool, connect, clients }
}

function fakeMetrics() {
  const writes: Point[][] = []
  const sink: PlaneJobMetricsSink = {
    write: (_bucket, points) => {
      writes.push(points)
      return { written: points.length }
    },
  }
  return { sink, writes, points: () => writes.flat() }
}

describe('planeJobPoints', () => {
  it('emits only a skipped counter for skips', () => {
    expect(planeJobPoints({ job: 'j', outcome: 'skipped_overlap', ts: 7 })).toEqual([
      {
        metric: 'plane_job_skipped_total',
        kind: 'counter',
        labels: { cell: 'plane', node: 'plane', job: 'j', outcome: 'skipped_overlap' },
        ts: 7,
        value: 1,
      },
    ])
  })

  it('emits run counter, duration gauge and interval ratio for a pass', () => {
    const points = planeJobPoints({
      job: 'j',
      outcome: 'success',
      durationMs: 2_500,
      intervalMs: 1_000,
      ts: 9,
    })
    expect(points.map((p) => p.metric)).toEqual([
      'plane_job_runs_total',
      'plane_job_duration_ms',
      'plane_job_duration_to_interval_ratio',
    ])
    expect(points[2]?.value).toBe(2.5)
  })
})

describe('createPlaneJobRunner', () => {
  it('runs the work under the leader lock and records duration metrics', async () => {
    const { pool, clients } = fakePool()
    const metrics = fakeMetrics()
    let t = 1_000
    const runner = createPlaneJobRunner({
      pool,
      metrics: metrics.sink,
      now: () => t,
      log: vi.fn(),
      reportError: vi.fn(),
    })
    const value = await runner.run(
      'demo-job',
      async () => {
        t += 250
        return 42
      },
      { intervalMs: 1_000 }
    )
    expect(value).toBe(42)
    expect(clients).toHaveLength(1)
    expect(clients[0]!.queries.some((q) => q.includes('pg_try_advisory_lock'))).toBe(true)
    expect(clients[0]!.queries.some((q) => q.includes('pg_advisory_unlock'))).toBe(true)
    expect(clients[0]!.release).toHaveBeenCalledWith(undefined)
    const points = metrics.points()
    expect(points.find((p) => p.metric === 'plane_job_duration_ms')?.value).toBe(250)
    expect(points.find((p) => p.metric === 'plane_job_duration_to_interval_ratio')?.value).toBe(
      0.25
    )
    expect(runner.stats('demo-job')).toMatchObject({
      started: 1,
      succeeded: 1,
      failed: 0,
      lastDurationMs: 250,
    })
    expect(runner.isRunning('demo-job')).toBe(false)
  })

  it('skips a tick while the previous pass for the same job is still running', async () => {
    const { pool } = fakePool()
    const metrics = fakeMetrics()
    const runner = createPlaneJobRunner({ pool, metrics: metrics.sink, log: vi.fn() })
    let releaseFirst: (value: string) => void = () => {}
    const work = vi.fn(
      () =>
        new Promise<string>((resolve) => {
          releaseFirst = resolve
        })
    )
    const first = runner.run('slow-job', work)
    await vi.waitFor(() => expect(work).toHaveBeenCalledTimes(1))
    const skipped = await runner.run('slow-job', work)
    expect(skipped).toBeUndefined()
    expect(work).toHaveBeenCalledTimes(1)
    expect(runner.isRunning('slow-job')).toBe(true)
    expect(runner.stats('slow-job')).toMatchObject({ skippedOverlap: 1 })
    expect(
      metrics
        .points()
        .some(
          (p) => p.metric === 'plane_job_skipped_total' && p.labels.outcome === 'skipped_overlap'
        )
    ).toBe(true)
    // A different job is not blocked by the first job's pass.
    await expect(runner.run('other-job', async () => 'ok')).resolves.toBe('ok')
    releaseFirst('done')
    await expect(first).resolves.toBe('done')
    expect(runner.isRunning('slow-job')).toBe(false)
  })

  it('skips the pass when another replica holds the leader lock', async () => {
    const { pool, clients } = fakePool({ locked: false })
    const metrics = fakeMetrics()
    const runner = createPlaneJobRunner({ pool, metrics: metrics.sink, log: vi.fn() })
    const work = vi.fn(async () => 'never')
    await expect(runner.run('demo-job', work)).resolves.toBeUndefined()
    expect(work).not.toHaveBeenCalled()
    expect(clients[0]!.release).toHaveBeenCalledTimes(1)
    expect(clients[0]!.queries.some((q) => q.includes('pg_advisory_unlock'))).toBe(false)
    expect(runner.stats('demo-job')).toMatchObject({ started: 0, skippedLeader: 1 })
    expect(metrics.points()).toEqual([
      expect.objectContaining({ metric: 'plane_job_skipped_total', value: 1 }),
    ])
    expect(metrics.points()[0]?.labels.outcome).toBe('skipped_leader')
  })

  it('reports a failing pass, resolves undefined, and clears the guard', async () => {
    const { pool, clients } = fakePool()
    const reportError = vi.fn()
    const runner = createPlaneJobRunner({
      pool,
      reportError,
      log: vi.fn(),
      metrics: fakeMetrics().sink,
    })
    const failure = new Error('boom')
    await expect(
      runner.run('demo-job', async () => {
        throw failure
      })
    ).resolves.toBeUndefined()
    expect(reportError).toHaveBeenCalledWith(failure)
    expect(runner.stats('demo-job')).toMatchObject({ started: 1, failed: 1, succeeded: 0 })
    // The failed pass unlocked leadership rather than leaking it.
    expect(clients[0]!.queries.some((q) => q.includes('pg_advisory_unlock'))).toBe(true)
    await expect(runner.run('demo-job', async () => 'again')).resolves.toBe('again')
  })

  it('does not run unlocked when the leader lock cannot be taken', async () => {
    const { pool, clients } = fakePool({ lockError: true })
    const reportError = vi.fn()
    const runner = createPlaneJobRunner({ pool, reportError, log: vi.fn() })
    const work = vi.fn(async () => 'never')
    await expect(runner.run('demo-job', work)).resolves.toBeUndefined()
    expect(work).not.toHaveBeenCalled()
    expect(clients[0]!.release).toHaveBeenCalledWith(true)
    expect(reportError).toHaveBeenCalledTimes(1)
    expect(runner.stats('demo-job')).toMatchObject({ skippedLockError: 1 })
  })

  it('logs at warn when a pass exceeds its interval', async () => {
    let t = 0
    const log = vi.fn()
    const runner = createPlaneJobRunner({ now: () => t, log, reportError: vi.fn() })
    await runner.run(
      'demo-job',
      async () => {
        t = 5_000
      },
      { intervalMs: 1_000 }
    )
    expect(log).toHaveBeenCalledWith(
      'warn',
      'plane job exceeded its interval',
      expect.objectContaining({ job: 'demo-job', durationMs: 5_000, intervalMs: 1_000 })
    )
  })

  it('runs without a pool using only the in-process guard', async () => {
    const runner = createPlaneJobRunner({ log: vi.fn() })
    await expect(runner.run('demo-job', async () => 7)).resolves.toBe(7)
    expect(runner.stats('demo-job')).toMatchObject({ succeeded: 1 })
  })
})
