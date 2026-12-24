/**
 * Image-build metrics (image build pipeline §15), written to the `cell`
 * bucket of the plane metrics store alongside the other plane-originated
 * series, so they are queryable and alertable through the existing metrics
 * path with no new endpoint or bucket.
 *
 * Label values are bounded by construction. `cell` is the deployment's cell
 * id, `strategy` and `error_code` pass through allowlists that fold anything
 * unknown into `other`, `state` is the terminal-state enum, and the duration
 * histogram uses fixed `le` thresholds. Team, container and build ids are
 * never labels.
 *
 * Durations are claimed-to-terminal when the build was claimed and
 * enqueue-to-terminal when it never was (a queued build superseded or
 * canceled before any runner picked it up), matching the execution-time
 * definition the build quota already uses.
 */
import type { Point } from './types.js'
import { runWithJobContext } from '../observability.js'

export type ImageBuildTerminalState = 'SUCCEEDED' | 'FAILED' | 'CANCELED' | 'SUPERSEDED'

export const IMAGE_BUILD_TERMINAL_STATES: readonly ImageBuildTerminalState[] = [
  'SUCCEEDED',
  'FAILED',
  'CANCELED',
  'SUPERSEDED',
]

/** The subset of the metrics store build emission needs. */
export interface ImageBuildMetricsSink {
  write(bucket: 'cell', points: Point[]): unknown
}

/** Duration histogram bounds, in seconds. Fixed so `le` stays bounded. */
export const IMAGE_BUILD_DURATION_BUCKETS_SECONDS: readonly number[] = [
  1, 5, 10, 30, 60, 120, 300, 600, 1200, 1800,
]

// `auto` is the stored strategy of a build the runner has not resolved yet,
// e.g. one superseded or cancelled while still queued.
const KNOWN_STRATEGIES: ReadonlySet<string> = new Set(['auto', 'dockerfile', 'generated'])

/** A runner- or database-supplied strategy name, folded to the allowlist. */
export function boundedBuildStrategy(strategy: string | null | undefined): string {
  return strategy && KNOWN_STRATEGIES.has(strategy) ? strategy : 'other'
}

const KNOWN_ERROR_CODES: ReadonlySet<string> = new Set([
  'BUILD_FAILED',
  'BUILD_LEASE_EXPIRED',
  'BUILD_LIMIT_EXCEEDED',
  'BUILD_STORAGE_QUOTA_EXCEEDED',
  'BUILD_TIMEOUT',
])

/** A runner-supplied error code, folded to the allowlist. New codes join the
 * allowlist deliberately; an unlisted code still counts under `other`. */
export function boundedBuildErrorCode(errorCode: string | null | undefined): string {
  return errorCode && KNOWN_ERROR_CODES.has(errorCode) ? errorCode : 'other'
}

export interface ImageBuildTerminalMetricInput {
  cellId: string
  strategy?: string | null
  state: ImageBuildTerminalState
  errorCode?: string | null
  /** Enqueue time, when known. */
  createdAtMs?: number | null
  /** Claim time, when a runner ever claimed the build. */
  claimedAtMs?: number | null
  /** Terminal time; defaults to the emission time. */
  finishedAtMs?: number | null
}

function finiteMs(value: number | null | undefined): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null
}

/** Points for one terminal build: a terminal counter, a duration histogram
 * (`_sum`/`_count`/cumulative `le` buckets, the shape `histogramQuantiles`
 * reads) and, for failures, a failure counter by bounded error code. */
export function imageBuildTerminalPoints(
  input: ImageBuildTerminalMetricInput,
  nowMs: number = Date.now()
): Point[] {
  if (!input.cellId) return []
  const finishedMs = finiteMs(input.finishedAtMs) ?? nowMs
  const labels = {
    cell: input.cellId,
    strategy: boundedBuildStrategy(input.strategy),
    state: input.state,
  }
  const points: Point[] = [
    { metric: 'image_build_terminal_total', kind: 'counter', labels, ts: finishedMs, value: 1 },
  ]
  const startMs = finiteMs(input.claimedAtMs) ?? finiteMs(input.createdAtMs)
  if (startMs !== null) {
    const durationSeconds = Math.max(0, (finishedMs - startMs) / 1000)
    points.push(
      {
        metric: 'image_build_duration_seconds_sum',
        kind: 'counter',
        labels,
        ts: finishedMs,
        value: durationSeconds,
      },
      {
        metric: 'image_build_duration_seconds_count',
        kind: 'counter',
        labels,
        ts: finishedMs,
        value: 1,
      }
    )
    for (const le of IMAGE_BUILD_DURATION_BUCKETS_SECONDS) {
      if (durationSeconds <= le) {
        points.push({
          metric: 'image_build_duration_seconds_bucket',
          kind: 'counter',
          labels: { ...labels, le: String(le) },
          ts: finishedMs,
          value: 1,
        })
      }
    }
    points.push({
      metric: 'image_build_duration_seconds_bucket',
      kind: 'counter',
      labels: { ...labels, le: '+Inf' },
      ts: finishedMs,
      value: 1,
    })
  }
  if (input.state === 'FAILED') {
    points.push({
      metric: 'image_build_failures_total',
      kind: 'counter',
      labels: { ...labels, error_code: boundedBuildErrorCode(input.errorCode) },
      ts: finishedMs,
      value: 1,
    })
  }
  return points
}

/** Write one terminal event. Throws when the store does; request-path
 * callers use {@link emitImageBuildTerminals} instead. */
export function recordImageBuildTerminal(
  sink: ImageBuildMetricsSink,
  input: ImageBuildTerminalMetricInput,
  nowMs: number = Date.now()
): void {
  const points = imageBuildTerminalPoints(input, nowMs)
  if (points.length > 0) sink.write('cell', points)
}

/**
 * Best-effort batch emission for callers that have just committed a terminal
 * transition: a metrics failure is logged, never raised into a request that
 * already succeeded, and an absent sink (older call sites) emits nothing.
 */
export function emitImageBuildMetrics(
  sink: ImageBuildMetricsSink | undefined,
  points: Point[],
  log: (msg: string, extra?: object) => void = (msg, extra) => console.warn(msg, extra ?? '')
): void {
  if (!sink || points.length === 0) return
  try {
    sink.write('cell', points)
  } catch (error) {
    log('image build metrics write failed', {
      error: error instanceof Error ? error.message : String(error),
    })
  }
}

export function emitImageBuildTerminals(
  sink: ImageBuildMetricsSink | undefined,
  inputs: readonly ImageBuildTerminalMetricInput[],
  nowMs: number = Date.now(),
  log?: (msg: string, extra?: object) => void
): void {
  if (!sink || inputs.length === 0) return
  emitImageBuildMetrics(
    sink,
    inputs.flatMap((input) => imageBuildTerminalPoints(input, nowMs)),
    log
  )
}

export interface ImageBuildQueueRow {
  cellId: string
  depth: number
  oldestCreatedAtMs: number | null
}

/** Queue gauges sampled from `plane_image_builds` rows grouped by cell. A
 * cell with no queued builds still gets explicit zeros so a gauge never
 * goes stale at its last non-zero value. */
export function imageBuildQueuePoints(rows: readonly ImageBuildQueueRow[], nowMs: number): Point[] {
  const points: Point[] = []
  for (const row of rows) {
    if (!row.cellId) continue
    const depth = Number.isFinite(row.depth) && row.depth > 0 ? Math.floor(row.depth) : 0
    const oldestAgeSeconds =
      depth > 0 && row.oldestCreatedAtMs !== null && Number.isFinite(row.oldestCreatedAtMs)
        ? Math.max(0, (nowMs - row.oldestCreatedAtMs) / 1000)
        : 0
    points.push(
      {
        metric: 'image_build_queue_depth',
        kind: 'gauge',
        labels: { cell: row.cellId },
        ts: nowMs,
        value: depth,
      },
      {
        metric: 'image_build_queue_oldest_age_seconds',
        kind: 'gauge',
        labels: { cell: row.cellId },
        ts: nowMs,
        value: oldestAgeSeconds,
      }
    )
  }
  return points
}

/** Compressed context bytes accepted for one new upload, counted once per
 * stored row (an idempotent replay of an existing upload emits nothing). */
export function imageBuildUploadPoints(cellId: string, bytes: number, nowMs: number): Point[] {
  if (!cellId || !Number.isFinite(bytes) || bytes <= 0) return []
  return [
    {
      metric: 'image_build_upload_bytes',
      kind: 'counter',
      labels: { cell: cellId },
      ts: nowMs,
      value: bytes,
    },
  ]
}

/** Expired-upload cleanups, per cell. */
export function imageBuildUploadsExpiredPoints(
  cellId: string,
  count: number,
  nowMs: number
): Point[] {
  if (!cellId || !Number.isFinite(count) || count <= 0) return []
  return [
    {
      metric: 'image_build_uploads_expired_total',
      kind: 'counter',
      labels: { cell: cellId },
      ts: nowMs,
      value: Math.floor(count),
    },
  ]
}

export function imageBuildUploadsExpiredByCellPoints(
  byCell: Readonly<Record<string, number>>,
  nowMs: number
): Point[] {
  return Object.entries(byCell).flatMap(([cellId, count]) =>
    imageBuildUploadsExpiredPoints(cellId, count, nowMs)
  )
}

/** Anything with the `pg` Pool query shape; tests pass a fake. */
export interface ImageBuildQueueQueryable {
  query(text: string, values?: unknown[]): Promise<{ rows: Array<Record<string, unknown>> }>
}

function timestampMs(value: unknown): number | null {
  if (value === null || value === undefined) return null
  if (value instanceof Date) {
    const ms = value.getTime()
    return Number.isFinite(ms) ? ms : null
  }
  const ms = new Date(String(value)).getTime()
  return Number.isFinite(ms) ? ms : null
}

export const IMAGE_BUILD_QUEUE_SQL = `
  select c.cell_id,
         count(b.build_id)::int as depth,
         min(b.created_at) as oldest_created_at
    from plane_cells c
    left join plane_image_builds b
      on b.cell_id = c.cell_id and b.status = 'QUEUED'
   group by c.cell_id
   order by c.cell_id`

/** Sample the per-cell queue gauges once. Returns the rows it read. */
export async function sampleImageBuildQueue(
  pool: ImageBuildQueueQueryable,
  sink: ImageBuildMetricsSink,
  nowMs: number = Date.now()
): Promise<ImageBuildQueueRow[]> {
  const result = await pool.query(IMAGE_BUILD_QUEUE_SQL)
  const rows: ImageBuildQueueRow[] = result.rows.map((row) => ({
    cellId: String(row.cell_id ?? ''),
    depth: Number(row.depth ?? 0),
    oldestCreatedAtMs: timestampMs(row.oldest_created_at),
  }))
  const points = imageBuildQueuePoints(rows, nowMs)
  if (points.length > 0) sink.write('cell', points)
  return rows
}

/**
 * Periodic queue sampler, mirroring the host sampler: an immediate sample,
 * then one per interval. A tick that arrives while the previous sample is
 * still running is skipped, so a slow query cannot stack pooled connections.
 * Failures are reported/logged and never escape the timer. Several plane
 * replicas sampling the same rows write the same gauge values, so
 * last-writer-wins within a minute is harmless.
 */
export function startImageBuildQueueSampler(
  pool: ImageBuildQueueQueryable,
  sink: ImageBuildMetricsSink,
  opts: {
    intervalMs?: number
    /** Production passes the plane job runner so feature gates, leadership
     * and duration metrics apply to every tick. The default keeps the
     * historical in-process context wrapper for direct unit use. */
    runJob?: <T>(work: () => Promise<T>, intervalMs: number) => Promise<T | undefined>
    log?: (msg: string, extra?: object) => void
    reportError?: (error: unknown) => void
  } = {}
): { stop(): void } {
  let stopped = false
  let running: Promise<void> | null = null
  const intervalMs = opts.intervalMs ?? 60_000
  const runJob =
    opts.runJob ??
    (<T>(work: () => Promise<T>): Promise<T> =>
      runWithJobContext('image-build-queue-metrics', work))
  const tick = (): Promise<void> => {
    if (running) return running
    if (stopped) return Promise.resolve()
    running = runJob(async () => {
      try {
        await sampleImageBuildQueue(pool, sink)
      } catch (error) {
        if (opts.reportError) opts.reportError(error)
        else
          opts.log?.('image build queue sampler failed', {
            error: error instanceof Error ? error.message : String(error),
          })
      }
    }, intervalMs).finally(() => {
      running = null
    })
    return running
  }
  void tick()
  const timer = setInterval(() => void tick(), intervalMs)
  timer.unref()
  return {
    stop: () => {
      stopped = true
      clearInterval(timer)
    },
  }
}
