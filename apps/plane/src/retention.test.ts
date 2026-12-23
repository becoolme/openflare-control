import { describe, expect, it, vi } from 'vitest'
import type { Pool } from 'pg'
import {
  createSingleFlightPass,
  deleteBatched,
  emptyRetentionReport,
  pruneAuditEvents,
  pruneAuditEventsBatched,
  pruneD1QueryInsights,
  retentionFromEnv,
  retentionTruncatedPoints,
  startRetentionSweeper,
  type RetentionReport,
} from './retention.js'
import { currentObservabilityContext } from './observability.js'

const makeReport = (overrides: Partial<RetentionReport> = {}): RetentionReport => ({
  gitStageLogsDeleted: 0,
  logsDeleted: 0,
  d1OpsDeleted: 0,
  cellOpsDeleted: 0,
  expiredD1OpsDeleted: 0,
  expiredCellOpsDeleted: 0,
  browserRunTokensScrubbed: 0,
  resourceHistoryDeleted: 0,
  metricsDeleted: 0,
  assetManifestsDeleted: 0,
  assetObjectsDeleted: 0,
  orphanedAssetManifestFilesDeleted: 0,
  orphanedAssetObjectFilesDeleted: 0,
  browserArtifactsDeleted: 0,
  d1TransferArtifactsDeleted: 0,
  containerUploadsDeleted: 0,
  containerUploadObjectsDeleted: 0,
  publicationsDeleted: 0,
  publicationsTruncated: false,
  versionsDeleted: 0,
  bundleObjectsDeleted: 0,
  gitDeploymentsDeleted: 0,
  gitWebhookDeliveriesDeleted: 0,
  d1QueryBucketsDeleted: 0,
  d1QueryShapesDeleted: 0,
  truncated: false,
  truncatedTables: [],
  auditEventsDeleted: 0,
  trafficMinuteDeleted: 0,
  trafficDayDeleted: 0,
  buildImagesDeleted: 0,
  buildImagesAlreadyGone: 0,
  buildImageDeleteFailures: 0,
  imageBuildsDeleted: 0,
  buildStageLogsDeleted: 0,
  oauthClientsDeleted: 0,
  eventsDeleted: 0,
  ...overrides,
})

describe('emptyRetentionReport', () => {
  it('is an all-zero report with the same shape as a real pass', () => {
    const empty = emptyRetentionReport()
    expect(empty).toEqual(makeReport())
    expect(Object.keys(empty).sort()).toEqual(Object.keys(makeReport()).sort())
  })
})

describe('retention config', () => {
  it('uses deployment defaults', () => {
    expect(retentionFromEnv({})).toEqual({
      logRetentionDays: 7,
      opsRetentionDays: 30,
      metricsRetentionDays: 14,
      assetRetentionDays: 7,
      keepPerCell: 20,
      versionKeep: 20,
      bundleRetentionDays: 7,
      gitDeploymentKeep: 50,
      gitDeploymentRetentionDays: 30,
      gitWebhookRetentionDays: 30,
      gitWebhookIgnoredRetentionDays: 7,
      buildImageKeep: 10,
      buildRetentionDays: 30,
      sweepMs: 3_600_000,
      budgetMs: 30_000,
      auditRetentionDays: 365,
      trafficMinuteHours: 48,
      trafficDayDays: 400,
    })
  })

  it('warns once that PLANE_METRICS_RETENTION_DAYS is deprecated', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      retentionFromEnv({})
      expect(warn).not.toHaveBeenCalled()
      retentionFromEnv({ PLANE_METRICS_RETENTION_DAYS: '30' })
      expect(warn).toHaveBeenCalledTimes(1)
      expect(warn.mock.calls[0]![0]).toContain('PLANE_METRICS_RETENTION_DAYS is deprecated')
    } finally {
      warn.mockRestore()
    }
  })

  it('ignores a legacy PLANE_METRICS_RETENTION_DAYS above 365 instead of failing boot', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const config = retentionFromEnv({ PLANE_METRICS_RETENTION_DAYS: '400' })
      expect(config.metricsRetentionDays).toBeLessThanOrEqual(365)
      expect(warn).toHaveBeenCalledTimes(1)
      expect(warn.mock.calls[0]![0]).toContain('PLANE_METRICS_RETENTION_DAYS is deprecated')
    } finally {
      warn.mockRestore()
    }
  })

  it('reads overrides and rejects out-of-range values', () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    expect(
      retentionFromEnv({
        PLANE_LOG_RETENTION_DAYS: '14',
        PLANE_OPS_RETENTION_DAYS: '90',
        PLANE_METRICS_RETENTION_DAYS: '30',
        PLANE_PUBLICATION_KEEP: '5',
        PLANE_VERSION_KEEP: '3',
        PLANE_BUNDLE_RETENTION_DAYS: '2',
        PLANE_GIT_DEPLOYMENT_KEEP: '4',
        PLANE_GIT_DEPLOYMENT_RETENTION_DAYS: '5',
        PLANE_GIT_WEBHOOK_RETENTION_DAYS: '6',
        PLANE_GIT_WEBHOOK_IGNORED_RETENTION_DAYS: '1',
        PLANE_BUILD_IMAGE_KEEP: '3',
        PLANE_BUILD_RETENTION_DAYS: '45',
        PLANE_RETENTION_SWEEP_MS: '0',
        PLANE_RETENTION_BUDGET_MS: '0',
        PLANE_AUDIT_RETENTION_DAYS: '90',
        PLANE_TRAFFIC_MINUTE_HOURS: '24',
        PLANE_TRAFFIC_DAY_DAYS: '30',
      })
    ).toEqual({
      logRetentionDays: 14,
      opsRetentionDays: 90,
      metricsRetentionDays: 30,
      assetRetentionDays: 7,
      keepPerCell: 5,
      versionKeep: 3,
      bundleRetentionDays: 2,
      gitDeploymentKeep: 4,
      gitDeploymentRetentionDays: 5,
      gitWebhookRetentionDays: 6,
      gitWebhookIgnoredRetentionDays: 1,
      buildImageKeep: 3,
      buildRetentionDays: 45,
      sweepMs: 0,
      budgetMs: 0,
      auditRetentionDays: 90,
      trafficMinuteHours: 24,
      trafficDayDays: 30,
    })
    expect(() => retentionFromEnv({ PLANE_LOG_RETENTION_DAYS: '366' })).toThrow()
    expect(() => retentionFromEnv({ PLANE_OPS_RETENTION_DAYS: '3651' })).toThrow()
    expect(() => retentionFromEnv({ PLANE_ASSET_RETENTION_DAYS: '3651' })).toThrow()
    expect(() => retentionFromEnv({ PLANE_VERSION_KEEP: '10001' })).toThrow()
    expect(() => retentionFromEnv({ PLANE_BUNDLE_RETENTION_DAYS: '3651' })).toThrow()
    expect(() => retentionFromEnv({ PLANE_GIT_DEPLOYMENT_KEEP: '10001' })).toThrow()
    expect(() => retentionFromEnv({ PLANE_GIT_DEPLOYMENT_RETENTION_DAYS: '3651' })).toThrow()
    expect(() => retentionFromEnv({ PLANE_GIT_WEBHOOK_RETENTION_DAYS: '3651' })).toThrow()
    expect(() => retentionFromEnv({ PLANE_GIT_WEBHOOK_IGNORED_RETENTION_DAYS: '3651' })).toThrow()
    expect(() => retentionFromEnv({ PLANE_BUILD_IMAGE_KEEP: '1001' })).toThrow()
    expect(() => retentionFromEnv({ PLANE_BUILD_RETENTION_DAYS: '3651' })).toThrow()
    expect(retentionFromEnv({ PLANE_BUILD_IMAGE_KEEP: '0' }).buildImageKeep).toBe(0)
    expect(() => retentionFromEnv({ PLANE_PUBLICATION_KEEP: '10001' })).toThrow()
    expect(() => retentionFromEnv({ PLANE_AUDIT_RETENTION_DAYS: '3651' })).toThrow()
    expect(() => retentionFromEnv({ PLANE_TRAFFIC_MINUTE_HOURS: '721' })).toThrow()
    expect(() => retentionFromEnv({ PLANE_TRAFFIC_DAY_DAYS: '3651' })).toThrow()
    expect(retentionFromEnv({ PLANE_AUDIT_RETENTION_DAYS: '0' }).auditRetentionDays).toBe(0)
    expect(() => retentionFromEnv({ PLANE_RETENTION_SWEEP_MS: '1000' })).toThrow()
    expect(retentionFromEnv({ PLANE_RETENTION_BUDGET_MS: '1000' }).budgetMs).toBe(1_000)
    expect(() => retentionFromEnv({ PLANE_RETENTION_BUDGET_MS: '999' })).toThrow()
    expect(() => retentionFromEnv({ PLANE_RETENTION_BUDGET_MS: '600001' })).toThrow()
    // Invalid numbers fall back to defaults, never crash the service.
    expect(retentionFromEnv({ PLANE_LOG_RETENTION_DAYS: 'nope' }).logRetentionDays).toBe(7)
    vi.restoreAllMocks()
  })
})

describe('deleteBatched time budget', () => {
  const sql = (limit: number) => ({ text: 'delete ... limit $1', values: [limit] })

  it('deletes past the old 20-round cap while budget remains', async () => {
    const rowCounts = [...Array.from({ length: 25 }, () => 5_000), 7]
    const query = vi.fn(async () => ({ rowCount: rowCounts.shift() ?? 0 }))
    const pool = { query } as unknown as Pool
    const result = await deleteBatched(pool, sql, { budgetMs: 30_000, now: () => 0 })
    expect(result).toEqual({ deleted: 125_007, truncated: false })
    expect(query).toHaveBeenCalledTimes(26)
  })

  it('stops on the deadline after a full batch and reports truncated', async () => {
    let t = 0
    const query = vi.fn(async () => {
      t += 10_000
      return { rowCount: 5_000 }
    })
    const pool = { query } as unknown as Pool
    const result = await deleteBatched(pool, sql, { budgetMs: 25_000, now: () => t })
    expect(result).toEqual({ deleted: 15_000, truncated: true })
    expect(query).toHaveBeenCalledTimes(3)
  })

  it('stops on a partial batch before the deadline', async () => {
    const rowCounts = [5_000, 4_999]
    const query = vi.fn(async () => ({ rowCount: rowCounts.shift() ?? 0 }))
    const pool = { query } as unknown as Pool
    const result = await deleteBatched(pool, sql, { budgetMs: 30_000, now: () => 0 })
    expect(result).toEqual({ deleted: 9_999, truncated: false })
    expect(query).toHaveBeenCalledTimes(2)
  })

  it('treats budgetMs 0 as unbounded', async () => {
    let t = 0
    const rowCounts = [...Array.from({ length: 30 }, () => 5_000), 1]
    const query = vi.fn(async () => {
      t += 60_000
      return { rowCount: rowCounts.shift() ?? 0 }
    })
    const pool = { query } as unknown as Pool
    const result = await deleteBatched(pool, sql, { budgetMs: 0, now: () => t })
    expect(result).toEqual({ deleted: 150_001, truncated: false })
    expect(query).toHaveBeenCalledTimes(31)
  })
})

describe('pruneAuditEventsBatched', () => {
  const fakePool = (deletes: number[], onDelete?: () => void) => {
    const release = vi.fn()
    const clientQuery = vi.fn(async (text: string) => {
      if (text.startsWith('delete from plane_audit_events')) {
        onDelete?.()
        return { rowCount: deletes.shift() ?? 0 }
      }
      return { rowCount: 0 }
    })
    const connect = vi.fn(async () => ({ query: clientQuery, release }))
    return { pool: { connect } as unknown as Pool, connect, release, clientQuery }
  }

  it('deletes past the old cap within budget and the wrapper returns the count', async () => {
    const a = fakePool([5_000, 5_000, 3])
    await expect(
      pruneAuditEventsBatched(a.pool, 365, { budgetMs: 30_000, now: () => 0 })
    ).resolves.toEqual({ deleted: 10_003, truncated: false })
    expect(a.release).toHaveBeenCalledTimes(3)

    const b = fakePool([5_000, 2])
    await expect(pruneAuditEvents(b.pool, 365, { budgetMs: 30_000, now: () => 0 })).resolves.toBe(
      5_002
    )
  })

  it('reports truncated when the budget expires after a full batch', async () => {
    let t = 0
    const fake = fakePool([5_000, 5_000, 5_000], () => {
      t += 10_000
    })
    await expect(
      pruneAuditEventsBatched(fake.pool, 365, { budgetMs: 15_000, now: () => t })
    ).resolves.toEqual({ deleted: 10_000, truncated: true })
  })

  it('keeps every row when days is 0', async () => {
    const fake = fakePool([5_000])
    await expect(pruneAuditEvents(fake.pool, 0)).resolves.toBe(0)
    expect(fake.connect).not.toHaveBeenCalled()
  })
})

describe('pruneD1QueryInsights', () => {
  it('batches bucket and orphan-shape deletes with a limit', async () => {
    const queries: Array<{ text: string; values: unknown[] }> = []
    const bucketCounts = [5_000, 12]
    const query = vi.fn(async (text: string, values: unknown[]) => {
      queries.push({ text, values })
      const rowCount = text.includes('delete from plane_d1_query_shape_buckets')
        ? (bucketCounts.shift() ?? 0)
        : 3
      return { rowCount }
    })
    const pool = { query } as unknown as Pool
    const result = await pruneD1QueryInsights(pool, { budgetMs: 30_000, now: () => 0 })
    expect(result).toEqual({
      bucketsDeleted: 5_012,
      shapesDeleted: 3,
      bucketsTruncated: false,
      shapesTruncated: false,
      truncated: false,
    })
    expect(queries).toHaveLength(3)
    for (const q of queries) {
      expect(q.text).toContain('limit $1')
      expect(q.values).toEqual([5_000])
    }
  })

  it('reports truncated instead of one unbounded delete when the budget expires', async () => {
    let t = 0
    const query = vi.fn(async () => {
      t += 10_000
      return { rowCount: 5_000 }
    })
    const pool = { query } as unknown as Pool
    const result = await pruneD1QueryInsights(pool, { budgetMs: 15_000, now: () => t })
    expect(result.truncated).toBe(true)
    expect(result.bucketsTruncated).toBe(true)
    expect(query.mock.calls.length).toBeGreaterThan(2)
  })
})

describe('retentionTruncatedPoints', () => {
  it('emits one bounded counter per truncated table and nothing when clear', () => {
    expect(retentionTruncatedPoints([], 123)).toEqual([])
    expect(retentionTruncatedPoints(['plane_logs', 'plane_audit_events'], 123)).toEqual([
      {
        metric: 'plane_retention_truncated_total',
        kind: 'counter',
        labels: { cell: 'plane', table: 'plane_logs' },
        ts: 123,
        value: 1,
      },
      {
        metric: 'plane_retention_truncated_total',
        kind: 'counter',
        labels: { cell: 'plane', table: 'plane_audit_events' },
        ts: 123,
        value: 1,
      },
    ])
  })
})

describe('startRetentionSweeper', () => {
  it('runs a first pass shortly after boot, before the first interval, then periodically', async () => {
    vi.useFakeTimers()
    try {
      const run = vi.fn(async () => makeReport({ logsDeleted: 3 }))
      const log = vi.fn()
      const sweeper = startRetentionSweeper({
        run,
        intervalMs: 3_600_000,
        bootDelayMs: 30_000,
        log,
      })
      await vi.advanceTimersByTimeAsync(29_999)
      expect(run).not.toHaveBeenCalled()
      await vi.advanceTimersByTimeAsync(1)
      expect(run).toHaveBeenCalledTimes(1)
      expect(log).toHaveBeenCalledWith(
        'info',
        'retention sweep',
        expect.objectContaining({ logsDeleted: 3 })
      )
      await vi.advanceTimersByTimeAsync(3_600_000)
      expect(run).toHaveBeenCalledTimes(2)
      sweeper.stop()
      await vi.advanceTimersByTimeAsync(7_200_000)
      expect(run).toHaveBeenCalledTimes(2)
    } finally {
      vi.useRealTimers()
    }
  })

  it('logs a truncated pass at warn with the backlog tables', async () => {
    vi.useFakeTimers()
    try {
      const report = makeReport({
        logsDeleted: 100_000,
        truncated: true,
        truncatedTables: ['plane_logs'],
      })
      const run = vi.fn(async () => report)
      const log = vi.fn()
      const sweeper = startRetentionSweeper({ run, intervalMs: 60_000, bootDelayMs: 1_000, log })
      await vi.advanceTimersByTimeAsync(1_000)
      expect(log).toHaveBeenCalledWith('warn', 'retention sweep', report)
      sweeper.stop()
    } finally {
      vi.useRealTimers()
    }
  })

  it('reports a failed pass and keeps ticking; a quiet pass does not log', async () => {
    vi.useFakeTimers()
    try {
      const failure = new Error('database unavailable')
      const run = vi.fn().mockRejectedValueOnce(failure).mockResolvedValue(makeReport())
      const log = vi.fn()
      const reportError = vi.fn()
      const sweeper = startRetentionSweeper({
        run,
        intervalMs: 60_000,
        bootDelayMs: 1_000,
        log,
        reportError,
      })
      await vi.advanceTimersByTimeAsync(1_000)
      expect(reportError).toHaveBeenCalledWith(failure)
      await vi.advanceTimersByTimeAsync(60_000)
      expect(run).toHaveBeenCalledTimes(2)
      expect(log).not.toHaveBeenCalled()
      sweeper.stop()
    } finally {
      vi.useRealTimers()
    }
  })

  it('never overlaps passes and runs inside the retention-sweep job context', async () => {
    vi.useFakeTimers()
    try {
      let resolveRun: (report: RetentionReport) => void = () => {}
      const run = vi.fn(
        () =>
          new Promise<RetentionReport>((resolve) => {
            resolveRun = resolve
          })
      )
      const contexts: Array<ReturnType<typeof currentObservabilityContext>> = []
      const sweeper = startRetentionSweeper({
        run: async () => {
          contexts.push(currentObservabilityContext())
          return run()
        },
        intervalMs: 60_000,
        bootDelayMs: 1_000,
        log: vi.fn(),
      })
      const first = sweeper.runOnce()
      const second = sweeper.runOnce()
      expect(second).toBe(first)
      await vi.advanceTimersByTimeAsync(120_000)
      expect(run).toHaveBeenCalledTimes(1)
      expect(contexts[0]).toMatchObject({ jobName: 'retention-sweep' })
      resolveRun(makeReport({ logsDeleted: 1 }))
      await expect(first).resolves.toMatchObject({ logsDeleted: 1 })
      sweeper.stop()
      await expect(sweeper.runOnce()).resolves.toBeUndefined()
      expect(run).toHaveBeenCalledTimes(1)
    } finally {
      vi.useRealTimers()
    }
  })

  it('intervalMs 0 disables automatic sweeps, including the boot pass', async () => {
    vi.useFakeTimers()
    try {
      const run = vi.fn(async () => makeReport())
      const sweeper = startRetentionSweeper({ run, intervalMs: 0, bootDelayMs: 1_000 })
      await vi.advanceTimersByTimeAsync(3_600_000)
      expect(run).not.toHaveBeenCalled()
      sweeper.stop()
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('createSingleFlightPass', () => {
  it('joins the pass in flight instead of starting a second copy', async () => {
    const run = createSingleFlightPass()
    let starts = 0
    let release: () => void = () => {}
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const first = run('cfg', async () => {
      starts++
      await gate
      return 'first'
    })
    // Let the pass start before the second caller arrives.
    await Promise.resolve()
    const second = run('cfg', async () => {
      starts++
      return 'second'
    })
    expect(starts).toBe(1)
    release()
    expect(await first).toBe('first')
    expect(await second).toBe('first')
    expect(starts).toBe(1)
  })

  it('runs a caller with a different config after the pass in flight, not instead of it', async () => {
    const run = createSingleFlightPass()
    const order: string[] = []
    let release: () => void = () => {}
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const sweep = run('default', async () => {
      order.push('sweep:start')
      await gate
      order.push('sweep:end')
      return 'sweep'
    })
    await Promise.resolve()
    const manual = run('tight', async () => {
      order.push('manual')
      return 'manual'
    })
    await Promise.resolve()
    expect(order).toEqual(['sweep:start'])
    release()
    expect(await sweep).toBe('sweep')
    expect(await manual).toBe('manual')
    expect(order).toEqual(['sweep:start', 'sweep:end', 'manual'])
  })

  it('still runs a different-config caller when the pass in flight fails', async () => {
    const run = createSingleFlightPass()
    const failing = run('default', async () => {
      throw new Error('boom')
    })
    const manual = run('tight', async () => 'manual')
    await expect(failing).rejects.toThrow('boom')
    expect(await manual).toBe('manual')
  })

  it('starts a fresh pass once the previous one settled', async () => {
    const run = createSingleFlightPass()
    expect(await run('cfg', async () => 1)).toBe(1)
    expect(await run('cfg', async () => 2)).toBe(2)
  })

  it('clears the gate after a failed pass so the next one still runs', async () => {
    const run = createSingleFlightPass()
    await expect(
      run('cfg', async () => {
        throw new Error('boom')
      })
    ).rejects.toThrow('boom')
    expect(await run('cfg', async () => 'recovered')).toBe('recovered')
  })
})
