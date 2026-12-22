import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { bucketDefaults } from './config.js'
import {
  boundedBuildErrorCode,
  boundedBuildStrategy,
  emitImageBuildMetrics,
  emitImageBuildTerminals,
  imageBuildQueuePoints,
  imageBuildTerminalPoints,
  imageBuildUploadPoints,
  imageBuildUploadsExpiredByCellPoints,
  recordImageBuildTerminal,
  sampleImageBuildQueue,
  startImageBuildQueueSampler,
  type ImageBuildQueueQueryable,
  type ImageBuildTerminalMetricInput,
} from './imageBuilds.js'
import { MetricsStore } from './store.js'
import type { BucketName } from './types.js'

const NOW = 1_800_000_000_000
const MIN = 60_000

describe('bounded build labels', () => {
  it('keeps known strategies and folds everything else into other', () => {
    expect(boundedBuildStrategy('dockerfile')).toBe('dockerfile')
    expect(boundedBuildStrategy('generated')).toBe('generated')
    expect(boundedBuildStrategy('auto')).toBe('auto')
    expect(boundedBuildStrategy('surprise-strategy')).toBe('other')
    expect(boundedBuildStrategy(undefined)).toBe('other')
    expect(boundedBuildStrategy(null)).toBe('other')
  })

  it('keeps known error codes and folds everything else into other', () => {
    for (const code of [
      'BUILD_FAILED',
      'BUILD_LEASE_EXPIRED',
      'BUILD_LIMIT_EXCEEDED',
      'BUILD_STORAGE_QUOTA_EXCEEDED',
      'BUILD_TIMEOUT',
    ]) {
      expect(boundedBuildErrorCode(code)).toBe(code)
    }
    expect(boundedBuildErrorCode('OF_BUILD_QUOTA_EXCEEDED')).toBe('other')
    expect(boundedBuildErrorCode('SOME_RUNNER_CODE_THAT_EXPLODES_CARDINALITY')).toBe('other')
    expect(boundedBuildErrorCode(undefined)).toBe('other')
    expect(boundedBuildErrorCode(null)).toBe('other')
  })
})

describe('image build terminal metric emission', () => {
  let dir: string
  let store: MetricsStore
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'image-build-metrics-'))
    store = new MetricsStore(dir, { log: () => {} })
    for (const name of ['cell'] as BucketName[]) {
      store.registerBucket(name, bucketDefaults({}).cell)
    }
  })
  afterEach(() => {
    store.close()
    rmSync(dir, { recursive: true, force: true })
  })

  const sum = (metric: string, match: Record<string, string>) => {
    const series = store.query('cell', {
      metric,
      match,
      from: NOW - 10 * MIN,
      to: NOW + MIN,
      step: MIN,
      agg: 'sum',
    })
    expect(series).toHaveLength(1)
    return series[0]?.points.reduce((total, p) => total + (p.v ?? 0), 0)
  }

  const cases: Array<{
    input: ImageBuildTerminalMetricInput
    durationSeconds: number
    failureCode?: string
  }> = [
    {
      input: {
        cellId: 'cell-a',
        strategy: 'dockerfile',
        state: 'SUCCEEDED',
        createdAtMs: NOW - 300_000,
        claimedAtMs: NOW - 120_000,
        finishedAtMs: NOW,
      },
      durationSeconds: 120,
    },
    {
      input: {
        cellId: 'cell-a',
        strategy: 'dockerfile',
        state: 'FAILED',
        errorCode: 'BUILD_TIMEOUT',
        createdAtMs: NOW - 600_000,
        claimedAtMs: NOW - 60_000,
        finishedAtMs: NOW,
      },
      durationSeconds: 60,
      failureCode: 'BUILD_TIMEOUT',
    },
    {
      input: {
        cellId: 'cell-a',
        strategy: 'generated',
        state: 'CANCELED',
        createdAtMs: NOW - 90_000,
        claimedAtMs: null,
        finishedAtMs: NOW,
      },
      durationSeconds: 90,
    },
    {
      input: {
        cellId: 'cell-a',
        strategy: 'dockerfile',
        state: 'SUPERSEDED',
        createdAtMs: NOW - 30_000,
        claimedAtMs: null,
        finishedAtMs: NOW,
      },
      durationSeconds: 30,
    },
  ]

  it.each(cases)(
    'emits terminal and duration points for $input.state',
    ({ input, durationSeconds, failureCode }) => {
      recordImageBuildTerminal(store, input, NOW)
      const labels = {
        cell: 'cell-a',
        strategy: input.strategy as string,
        state: input.state,
      }
      expect(sum('image_build_terminal_total', labels)).toBe(1)
      expect(sum('image_build_duration_seconds_count', labels)).toBe(1)
      expect(sum('image_build_duration_seconds_sum', labels)).toBe(durationSeconds)
      // The terminal counter is the only series carrying exactly these labels.
      expect(
        store.query('cell', {
          metric: 'image_build_terminal_total',
          from: NOW - MIN,
          to: NOW + MIN,
        })
      ).toHaveLength(1)

      if (failureCode) {
        expect(sum('image_build_failures_total', { ...labels, error_code: failureCode })).toBe(1)
      } else {
        expect(
          store.query('cell', {
            metric: 'image_build_failures_total',
            match: { cell: 'cell-a', state: input.state },
            from: NOW - MIN,
            to: NOW + MIN,
          })
        ).toEqual([])
      }
    }
  )

  it('emits cumulative duration buckets at or above the duration plus +Inf', () => {
    const succeeded = cases[0]?.input
    if (!succeeded) throw new Error('missing case')
    const points = imageBuildTerminalPoints(succeeded, NOW)
    const buckets = points
      .filter((p) => p.metric === 'image_build_duration_seconds_bucket')
      .map((p) => p.labels.le)
    // Duration is 120s: every bound >= 120 is hit, smaller bounds are not.
    expect(buckets).toContain('120')
    expect(buckets).toContain('300')
    expect(buckets).toContain('+Inf')
    expect(buckets).not.toContain('60')
  })

  it('folds unknown strategies and error codes into other', () => {
    recordImageBuildTerminal(
      store,
      {
        cellId: 'cell-a',
        strategy: 'mystery-builder',
        state: 'FAILED',
        errorCode: 'TOTALLY_MADE_UP',
        createdAtMs: NOW - 5_000,
        claimedAtMs: NOW - 5_000,
        finishedAtMs: NOW,
      },
      NOW
    )
    expect(
      sum('image_build_terminal_total', { cell: 'cell-a', strategy: 'other', state: 'FAILED' })
    ).toBe(1)
    expect(
      sum('image_build_failures_total', {
        cell: 'cell-a',
        strategy: 'other',
        state: 'FAILED',
        error_code: 'other',
      })
    ).toBe(1)
  })

  it('measures a never-claimed build from enqueue to terminal', () => {
    const points = imageBuildTerminalPoints(
      {
        cellId: 'cell-a',
        strategy: 'dockerfile',
        state: 'SUPERSEDED',
        createdAtMs: NOW - 45_000,
        claimedAtMs: null,
        finishedAtMs: NOW,
      },
      NOW
    )
    expect(points.find((p) => p.metric === 'image_build_duration_seconds_sum')?.value).toBe(45)
  })

  it('skips duration points when no start time is known but still counts the terminal', () => {
    const points = imageBuildTerminalPoints(
      { cellId: 'cell-a', strategy: 'dockerfile', state: 'CANCELED', finishedAtMs: NOW },
      NOW
    )
    expect(points.map((p) => p.metric)).toEqual(['image_build_terminal_total'])
  })

  it('batch-emits several terminals in one write and swallows sink failures', () => {
    emitImageBuildTerminals(
      store,
      cases.map((c) => c.input),
      NOW
    )
    expect(sum('image_build_terminal_total', { cell: 'cell-a', state: 'SUCCEEDED' })).toBe(1)
    expect(sum('image_build_terminal_total', { cell: 'cell-a', state: 'FAILED' })).toBe(1)
    expect(sum('image_build_terminal_total', { cell: 'cell-a', state: 'CANCELED' })).toBe(1)
    expect(sum('image_build_terminal_total', { cell: 'cell-a', state: 'SUPERSEDED' })).toBe(1)

    const throwing = {
      write: () => {
        throw new Error('store closed')
      },
    }
    const log = vi.fn()
    expect(() => emitImageBuildTerminals(throwing, [cases[0]!.input], NOW, log)).not.toThrow()
    expect(log).toHaveBeenCalledTimes(1)
    expect(() => emitImageBuildTerminals(undefined, [cases[0]!.input], NOW)).not.toThrow()
  })
})

describe('image build queue and upload metrics', () => {
  let dir: string
  let store: MetricsStore
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'image-build-metrics-'))
    store = new MetricsStore(dir, { log: () => {} })
    store.registerBucket('cell', bucketDefaults({}).cell)
  })
  afterEach(() => {
    store.close()
    rmSync(dir, { recursive: true, force: true })
  })

  it('builds queue gauges with explicit zeros for drained cells', () => {
    const points = imageBuildQueuePoints(
      [
        { cellId: 'cell-a', depth: 3, oldestCreatedAtMs: NOW - 90_000 },
        { cellId: 'cell-b', depth: 0, oldestCreatedAtMs: null },
        { cellId: 'cell-c', depth: 1, oldestCreatedAtMs: NOW + 60_000 },
      ],
      NOW
    )
    const at = (metric: string, cell: string) =>
      points.find((p) => p.metric === metric && p.labels.cell === cell)?.value
    expect(at('image_build_queue_depth', 'cell-a')).toBe(3)
    expect(at('image_build_queue_oldest_age_seconds', 'cell-a')).toBe(90)
    expect(at('image_build_queue_depth', 'cell-b')).toBe(0)
    expect(at('image_build_queue_oldest_age_seconds', 'cell-b')).toBe(0)
    expect(at('image_build_queue_oldest_age_seconds', 'cell-c')).toBe(0)
  })

  it('samples queue gauges from the pool query shape', async () => {
    const pool: ImageBuildQueueQueryable = {
      query: async () => ({
        rows: [
          { cell_id: 'cell-a', depth: 2, oldest_created_at: new Date(NOW - 30_000) },
          { cell_id: 'cell-b', depth: 0, oldest_created_at: null },
        ],
      }),
    }
    const rows = await sampleImageBuildQueue(pool, store, NOW)
    expect(rows).toEqual([
      { cellId: 'cell-a', depth: 2, oldestCreatedAtMs: NOW - 30_000 },
      { cellId: 'cell-b', depth: 0, oldestCreatedAtMs: null },
    ])
    const series = store.query('cell', {
      metric: 'image_build_queue_depth',
      from: NOW - MIN,
      to: NOW + MIN,
      agg: 'last',
      groupBy: ['cell'],
    })
    expect(series).toHaveLength(2)
    expect(series.map((s) => s.labels.cell).sort()).toEqual(['cell-a', 'cell-b'])
  })

  it('counts upload bytes and expired cleanups per cell', () => {
    emitImageBuildMetrics(store, imageBuildUploadPoints('cell-a', 1234, NOW))
    emitImageBuildMetrics(store, imageBuildUploadPoints('cell-a', 0, NOW))
    emitImageBuildMetrics(
      store,
      imageBuildUploadsExpiredByCellPoints({ 'cell-a': 2, 'cell-b': 1 }, NOW)
    )
    const total = (metric: string, cell: string) => {
      const series = store.query('cell', {
        metric,
        match: { cell },
        from: NOW - MIN,
        to: NOW + MIN,
        agg: 'sum',
      })
      return series[0]?.points.reduce((acc, p) => acc + (p.v ?? 0), 0)
    }
    expect(total('image_build_upload_bytes', 'cell-a')).toBe(1234)
    expect(total('image_build_uploads_expired_total', 'cell-a')).toBe(2)
    expect(total('image_build_uploads_expired_total', 'cell-b')).toBe(1)
  })
})

describe('startImageBuildQueueSampler', () => {
  let dir: string
  let store: MetricsStore
  beforeEach(() => {
    vi.useFakeTimers({ now: NOW })
    dir = mkdtempSync(join(tmpdir(), 'image-build-metrics-'))
    store = new MetricsStore(dir, { log: () => {} })
    store.registerBucket('cell', bucketDefaults({}).cell)
  })
  afterEach(() => {
    store.close()
    rmSync(dir, { recursive: true, force: true })
    vi.useRealTimers()
  })

  it('samples immediately and on each interval, then stops', async () => {
    let calls = 0
    const pool: ImageBuildQueueQueryable = {
      query: async () => {
        calls++
        return { rows: [{ cell_id: 'cell-a', depth: 1, oldest_created_at: new Date(NOW - 5_000) }] }
      },
    }
    const handle = startImageBuildQueueSampler(pool, store, { intervalMs: 1000 })
    await vi.advanceTimersByTimeAsync(2000)
    expect(calls).toBe(3)
    handle.stop()
    await vi.advanceTimersByTimeAsync(5000)
    expect(calls).toBe(3)
  })

  it('runs each tick through the provided job runner so a gate can skip the sample', async () => {
    let admitted = false
    let runnerCalls = 0
    let queryCalls = 0
    const pool: ImageBuildQueueQueryable = {
      query: async () => {
        queryCalls++
        return { rows: [] }
      },
    }
    const handle = startImageBuildQueueSampler(pool, store, {
      intervalMs: 1000,
      runJob: async (work) => {
        runnerCalls++
        if (admitted) await work()
      },
    })
    expect(runnerCalls).toBe(1)
    expect(queryCalls).toBe(0)

    admitted = true
    await vi.advanceTimersByTimeAsync(1000)
    expect(runnerCalls).toBe(2)
    expect(queryCalls).toBe(1)
    handle.stop()
  })

  it('never throws out of the timer when the pool fails', async () => {
    const pool: ImageBuildQueueQueryable = {
      query: async () => {
        throw new Error('database gone')
      },
    }
    const log = vi.fn()
    const handle = startImageBuildQueueSampler(pool, store, { intervalMs: 1000, log })
    await vi.advanceTimersByTimeAsync(2000)
    expect(log).toHaveBeenCalledTimes(3)
    handle.stop()
  })

  it('skips ticks while the previous sample is still running', async () => {
    type QueryResult = Awaited<ReturnType<ImageBuildQueueQueryable['query']>>
    let calls = 0
    let resolveFirst: (result: QueryResult) => void = () => {}
    const firstQuery = new Promise<QueryResult>((resolve) => {
      resolveFirst = resolve
    })
    const pool: ImageBuildQueueQueryable = {
      query: () => {
        calls++
        if (calls === 1) return firstQuery
        return Promise.resolve({ rows: [] })
      },
    }
    const handle = startImageBuildQueueSampler(pool, store, { intervalMs: 1000 })
    expect(calls).toBe(1)

    await vi.advanceTimersByTimeAsync(3000)
    expect(calls).toBe(1)

    resolveFirst({ rows: [] })
    await vi.advanceTimersByTimeAsync(0)
    expect(calls).toBe(1)
    await vi.advanceTimersByTimeAsync(1000)
    expect(calls).toBe(2)
    handle.stop()
  })
})
