/**
 * Split a validated cell report into per-bucket points. Pods are summed, never
 * a label. A retried report dedupes per bucket on `cellId:sampledAtMs`.
 */
import { mergeBounds, type CellReport, type CellReportInstanceSet } from '../cellReport.js'
import { observations } from '../resourceHistory.js'
import { REPORT_WINDOW_METRIC } from './freshness.js'
import type { MetricsStore } from './store.js'
import type { BucketName, Kind, Point } from './types.js'

export interface BucketPoints {
  bucket: BucketName
  points: Point[]
}

type Histogram = CellReport['pods'][number]['wakeSeconds']

/** Cell clocks may run ahead; a host/container sample is never stored later
 * than this past the plane's clock, so a bad clock cannot pin `latestTs`. */
const MAX_CLOCK_SKEW_MS = 5 * 60_000

class Points {
  readonly points: Point[] = []
  constructor(private readonly ts: number) {}

  /** Absent (null/undefined) values are skipped, never written as 0. */
  add(
    metric: string,
    kind: Kind,
    labels: Record<string, string>,
    value: number | null | undefined
  ) {
    if (value === null || value === undefined || !Number.isFinite(value)) return
    this.points.push({ metric, kind, labels, ts: this.ts, value })
  }
}

/** Cumulative histogram across pods. Empty histograms are skipped, and only
 * bounds common to every non-empty one survive (`mergeBounds`). */
class HistogramSum {
  count = 0
  sumSeconds = 0
  private bounds: Map<number, number> | undefined

  add(hist: Histogram) {
    this.count += hist.count
    this.sumSeconds += hist.sumSeconds
    this.bounds = mergeBounds(this.bounds, hist)
  }

  emit(out: Points, metric: string, labels: Record<string, string>) {
    out.add(`${metric}_sum`, 'counter', labels, this.sumSeconds)
    out.add(`${metric}_count`, 'counter', labels, this.count)
    if (!this.bounds) return
    for (const [le, n] of [...this.bounds].sort((a, b) => a[0] - b[0])) {
      out.add(`${metric}_bucket`, 'counter', { ...labels, le: String(le) }, n)
    }
    out.add(`${metric}_bucket`, 'counter', { ...labels, le: '+Inf' }, this.count)
  }
}

type Worker = CellReport['pods'][number]['workers'][number]

const WORKER_FIELDS: Array<[string, Kind, (w: Worker) => number]> = [
  ['requests', 'counter', (w) => w.requests],
  ['error_requests', 'counter', (w) => w.errorRequests],
  ['server_errors', 'counter', (w) => w.serverErrors],
  ['exceptions', 'counter', (w) => w.exceptions],
  ['request_bytes', 'counter', (w) => w.requestBytes],
  ['response_bytes', 'counter', (w) => w.responseBytes],
  ['inflight', 'gauge', (w) => w.inflight],
]

function workerPoints(report: CellReport, ceiling: number): Point[] {
  const out = new Points(Math.min(report.sampledAtMs, ceiling))
  const byWorker = new Map<string, { sums: number[]; duration: HistogramSum }>()
  for (const pod of report.pods) {
    for (const w of pod.workers) {
      let acc = byWorker.get(w.workerId)
      if (!acc) {
        acc = { sums: WORKER_FIELDS.map(() => 0), duration: new HistogramSum() }
        byWorker.set(w.workerId, acc)
      }
      const { sums } = acc
      WORKER_FIELDS.forEach(([, , read], i) => (sums[i] = (sums[i] ?? 0) + read(w)))
      acc.duration.add(w.requestDuration)
    }
  }
  for (const [workerId, { sums, duration }] of byWorker) {
    const labels = { cell: report.cellId, worker_id: workerId }
    WORKER_FIELDS.forEach(([metric, kind], i) => out.add(metric, kind, labels, sums[i]))
    duration.emit(out, 'request_duration', labels)
  }
  return out.points
}

function tenantPoints(report: CellReport, ceiling: number): Point[] {
  const out = new Points(Math.min(report.sampledAtMs, ceiling))
  const byTenant = new Map<string, { cpu: number; rss: number; hibernated: number | null }>()
  for (const pod of report.pods) {
    for (const t of pod.tenants) {
      const acc = byTenant.get(t.tenantId) ?? { cpu: 0, rss: 0, hibernated: null }
      acc.cpu += t.cpuSeconds
      acc.rss += t.memoryRssBytes
      if (t.hibernatedSeconds !== undefined)
        acc.hibernated = (acc.hibernated ?? 0) + t.hibernatedSeconds
      byTenant.set(t.tenantId, acc)
    }
  }
  for (const [tenantId, acc] of byTenant) {
    const labels = { cell: report.cellId, tenant_id: tenantId }
    out.add('cpu_seconds', 'counter', labels, acc.cpu)
    out.add('hibernated_seconds', 'counter', labels, acc.hibernated)
    out.add('memory_rss_bytes', 'gauge', labels, acc.rss)
  }
  return out.points
}

/** Written for every report, zeros included and pods or not, so
 * `latestTs({cell})` tracks report liveness. `hibernated_tenants` needs a pod
 * that reports hibernation. */
function cellPoints(report: CellReport, ceiling: number): Point[] {
  const out = new Points(Math.min(report.sampledAtMs, ceiling))
  const labels = { cell: report.cellId }
  const wake = new HistogramSum()
  let ready = 0,
    failed = 0,
    wakesOk = 0,
    wakesFailed = 0,
    asleep: number | null = null
  for (const pod of report.pods) {
    ready += pod.launches.ready
    failed += pod.launches.failed
    wakesOk += pod.wakes.ok
    wakesFailed += pod.wakes.failed
    wake.add(pod.wakeSeconds)
    // Same rule as the read path: a pod without any `hibernatedSeconds` is a
    // pre-s2z runtime and reports nothing, not zero.
    if (pod.tenants.some((t) => t.hibernatedSeconds !== undefined)) {
      asleep = (asleep ?? 0) + pod.tenants.filter((t) => (t.hibernatedSeconds ?? 0) > 0).length
    }
  }
  out.add('launches_ready', 'counter', labels, ready)
  out.add('launches_failed', 'counter', labels, failed)
  out.add('wakes_ok', 'counter', labels, wakesOk)
  out.add('wakes_failed', 'counter', labels, wakesFailed)
  // The report's own elapsed window is the observed reporting cadence the
  // freshness fields read back; a first report (window 0) has no cadence
  // yet and writes nothing rather than a fabricated interval.
  if (report.windowMs > 0) out.add(REPORT_WINDOW_METRIC, 'gauge', labels, report.windowMs)
  wake.emit(out, 'wake_seconds', labels)
  out.add('hibernated_tenants', 'gauge', labels, asleep)
  return out.points
}

/** Resource ids: d1/queue use the catalog id the report keys them by; DO and
 * workflow entries are `<owner worker id>/<name>`. Each gauge carries its
 * observation time (a DO/workflow set has its own `sampledAtMs`), which the
 * history API returns as `sampledAtMs`. */
function resourcePoints(report: CellReport, ceiling: number): Point[] {
  if (!report.resources) return []
  const points: Point[] = []
  for (const o of observations(report.resources)) {
    const out = new Points(Math.min(o.ms, ceiling))
    const labels = {
      cell: report.cellId,
      kind: o.kind,
      id: o.owner ? `${o.owner}/${o.name}` : o.name,
    }
    for (const [metric, value] of Object.entries(o.values)) out.add(metric, 'gauge', labels, value)
    out.add('partial', 'gauge', labels, o.partial ? 1 : 0)
    points.push(...out.points)
  }
  return points
}

/** D1 query counters. Same `{cell, kind, id}` label shape as the resource
 * gauges so a cell delete clears them and the history read matches one
 * series set. Values are window deltas the cell already differenced — the
 * store accumulates them into per-slot counts, so a runtime restart can
 * never produce a negative rate. The latency histogram mirrors the worker
 * `request_duration` pattern: `_sum`/`_count` plus cumulative `le` buckets
 * and the implicit `+Inf` total. */
function d1QueryPoints(report: CellReport, ceiling: number): Point[] {
  if (!report.resources) return []
  const out = new Points(Math.min(report.resources.sampledAtMs, ceiling))
  for (const [id, stats] of Object.entries(report.resources.d1)) {
    const q = stats.queries
    if (!q) continue
    const labels = { cell: report.cellId, kind: 'd1', id }
    out.add('queryReads', 'counter', labels, q.reads)
    out.add('queryWrites', 'counter', labels, q.writes)
    out.add('rowsRead', 'counter', labels, q.rowsRead)
    out.add('rowsWritten', 'counter', labels, q.rowsWritten)
    for (const [cls, n] of Object.entries(q.errors)) {
      out.add('queryErrors', 'counter', { ...labels, class: cls }, n)
    }
    out.add('queryLatency_sum', 'counter', labels, q.latency.sumSeconds)
    out.add('queryLatency_count', 'counter', labels, q.latency.count)
    for (const b of q.latency.buckets) {
      out.add('queryLatency_bucket', 'counter', { ...labels, le: String(b.le) }, b.count)
    }
    out.add('queryLatency_bucket', 'counter', { ...labels, le: '+Inf' }, q.latency.count)
  }
  return out.points
}

type DoUsage = NonNullable<CellReportInstanceSet['usage']>

/** DO usage counters, also the history keys (`resourceHistory.ts`). */
export const DO_USAGE_FIELDS: Array<[string, (u: DoUsage) => number]> = [
  ['doRowsRead', (u) => u.rowsRead],
  ['doRowsWritten', (u) => u.rowsWritten],
  ['doKvRowsReadEstimated', (u) => u.kvRowsReadEstimated],
  ['doKvRowsWrittenEstimated', (u) => u.kvRowsWrittenEstimated],
  ['doDeleteAllCalls', (u) => u.deleteAllCalls],
  ['doRequestsHttp', (u) => u.requests.http],
  ['doRequestsRpc', (u) => u.requests.rpc],
  ['doRequestsAlarm', (u) => u.requests.alarm],
  ['doRequestsWsUpgrade', (u) => u.requests.wsUpgrade],
  ['doWsMessagesIn', (u) => u.requests.wsMessagesIn],
  ['doActiveSeconds', (u) => u.activeSeconds],
  // A counter of windows whose active-time estimate missed a busy span, so a
  // slot that sums many windows still shows that one was incomplete.
  ['doUsageIncomplete', (u) => (u.complete ? 0 : 1)],
]

/** DO usage counters, per worker x class only (never per instance). Same
 * `{cell, kind, id}` labels as the class gauges, and the same observation
 * time, so the history read lines them up in one slot. Window deltas the cell
 * already differenced, written like the D1 query counters. A class the host
 * did not meter writes nothing, never zero. */
function doUsagePoints(report: CellReport, ceiling: number): Point[] {
  if (!report.resources) return []
  const points: Point[] = []
  for (const [owner, classes] of Object.entries(report.resources.durableObjects)) {
    for (const [name, set] of Object.entries(classes)) {
      const u = set.usage
      if (!u || !Number.isFinite(new Date(set.sampledAtMs).getTime())) continue
      const out = new Points(Math.min(set.sampledAtMs, ceiling))
      const labels = { cell: report.cellId, kind: 'do', id: `${owner}/${name}` }
      for (const [metric, read] of DO_USAGE_FIELDS) out.add(metric, 'counter', labels, read(u))
      points.push(...out.points)
    }
  }
  return points
}

/** Host and container series carry `cell` so a cell delete clears them and two
 * cells reporting the same node name stay apart. */
function hostPoints(report: CellReport, now: number): Point[] {
  const host = report.host
  if (!host) return []
  const out = new Points(Math.min(host.sampledAtMs, now + MAX_CLOCK_SKEW_MS))
  const labels = { cell: report.cellId, node: host.node || report.cellId }
  out.add('cpu_usage_ratio', 'gauge', labels, host.cpuUsageRatio)
  out.add('cpu_count', 'gauge', labels, host.cpuCount)
  out.add('mem_total_bytes', 'gauge', labels, host.memTotalBytes)
  out.add('mem_available_bytes', 'gauge', labels, host.memAvailableBytes)
  out.add('load1', 'gauge', labels, host.load1)
  for (const disk of host.disks) {
    const diskLabels = { ...labels, mount: disk.mount }
    out.add('disk_total_bytes', 'gauge', diskLabels, disk.totalBytes)
    out.add('disk_free_bytes', 'gauge', diskLabels, disk.freeBytes)
  }
  return out.points
}

function containerPoints(report: CellReport, now: number): Point[] {
  const out = new Points(Math.min(report.sampledAtMs, now + MAX_CLOCK_SKEW_MS))
  for (const c of report.containers ?? []) {
    const labels = {
      cell: report.cellId,
      container_id: c.containerId,
      team_id: c.teamId,
      instance: c.instance,
    }
    out.add('cpu_seconds', 'counter', labels, c.cpuSeconds)
    out.add('net_rx_bytes', 'counter', labels, c.netRxBytes)
    out.add('net_tx_bytes', 'counter', labels, c.netTxBytes)
    out.add('blk_read_bytes', 'counter', labels, c.blkReadBytes)
    out.add('blk_write_bytes', 'counter', labels, c.blkWriteBytes)
    out.add('memory_bytes', 'gauge', labels, c.memoryBytes)
    out.add('memory_max_bytes', 'gauge', labels, c.memoryMaxBytes)
  }
  return out.points
}

/** Non-empty buckets only. `now` is the plane's clock; every cell-supplied
 * timestamp is clamped to it plus MAX_CLOCK_SKEW_MS before storage. */
export function reportToPoints(report: CellReport, now = Date.now()): BucketPoints[] {
  // Every timestamp a cell supplies is untrusted input: clamped to the same
  // ceiling the host/container samplers already use, so a future-dated report
  // can neither pin `latestTs` (suppressing cell_silent) nor escape retention.
  const ceiling = now + MAX_CLOCK_SKEW_MS
  const all: BucketPoints[] = [
    { bucket: 'worker', points: workerPoints(report, ceiling) },
    { bucket: 'tenant', points: tenantPoints(report, ceiling) },
    { bucket: 'cell', points: cellPoints(report, ceiling) },
    // One write per bucket per report (the dedupe key is per write), so the
    // D1 query and DO usage counters fold into the resource bucket's single
    // point list.
    {
      bucket: 'resource',
      points: [
        ...resourcePoints(report, ceiling),
        ...d1QueryPoints(report, ceiling),
        ...doUsagePoints(report, ceiling),
      ],
    },
    { bucket: 'host', points: hostPoints(report, now) },
    { bucket: 'container', points: containerPoints(report, now) },
  ]
  return all.filter((b) => b.points.length > 0)
}

/** `deduped` is true when every bucket had already ingested this report. The
 * cell bucket is always written (even with no points) so an empty report
 * still records its dedupe key.
 *
 * This synchronous variant blocks the event loop for the whole report. It is
 * retained for tests and small/internal reports; the production ingest path
 * (`storeCellReport`) uses `ingestCellReportAsync`, which chunks bucket
 * writes, runs those writes in the SQLite writer worker, and yields between
 * chunks so a large (schema-bounded) report cannot starve plane requests
 * and health checks. */
export function ingestCellReport(store: MetricsStore, report: CellReport): { deduped: boolean } {
  const dedupeKey = `${report.cellId}:${report.sampledAtMs}`
  const buckets = reportToPoints(report)
  if (!buckets.some((b) => b.bucket === 'cell')) buckets.push({ bucket: 'cell', points: [] })
  let deduped = true
  for (const { bucket, points } of buckets) {
    if (!store.write(bucket, points, { dedupeKey }).deduped) deduped = false
  }
  return { deduped }
}

/** Points per writer-worker call in the async ingest path. Each chunk is
 * one SQLite transaction, so this bounds the payload and commit size queued
 * behind one durable acknowledgement. */
export const CELL_REPORT_INGEST_CHUNK_SIZE = 1_000

const yieldToEventLoop = (): Promise<void> =>
  new Promise((resolve) => {
    setImmediate(resolve)
  })

/**
 * Async `ingestCellReport` with identical dedupe semantics, adapted to
 * chunking: each chunk carries its own dedupe key (`<report>:<bucket>:<i>`)
 * recorded in the same transaction as the chunk's points. A report-level
 * key on only the first chunk would be wrong both ways if a later chunk
 * failed — the retry would skip the bucket and lose the unwritten points,
 * or (without a key) rewrite landed chunks and double-count additive
 * counter points. Per-chunk keys make a retry skip exactly the chunks that
 * landed and write the rest. Yields to the event loop between chunks and
 * between buckets, so other plane work interleaves with a large report
 * instead of waiting for one synchronous write of every point.
 */
export async function ingestCellReportAsync(
  store: MetricsStore,
  report: CellReport,
  opts: {
    chunkSize?: number
    yieldToEventLoop?: () => Promise<void>
  } = {}
): Promise<{ deduped: boolean }> {
  const chunkSize = opts.chunkSize ?? CELL_REPORT_INGEST_CHUNK_SIZE
  if (!Number.isSafeInteger(chunkSize) || chunkSize < 1) {
    throw new Error('cell report ingest chunk size must be a positive integer')
  }
  const yieldNow = opts.yieldToEventLoop ?? yieldToEventLoop
  const dedupeKey = `${report.cellId}:${report.sampledAtMs}`
  const buckets = reportToPoints(report)
  if (!buckets.some((b) => b.bucket === 'cell')) buckets.push({ bucket: 'cell', points: [] })
  let deduped = true
  for (let bucketIndex = 0; bucketIndex < buckets.length; bucketIndex += 1) {
    const { bucket, points } = buckets[bucketIndex]!
    if (points.length === 0) {
      if (!(await store.writeAsync(bucket, points, { dedupeKey })).deduped) deduped = false
    } else {
      for (
        let offset = 0, chunkIndex = 0;
        offset < points.length;
        offset += chunkSize, chunkIndex += 1
      ) {
        const chunk = points.slice(offset, offset + chunkSize)
        const result = await store.writeAsync(bucket, chunk, {
          dedupeKey: `${dedupeKey}:${bucket}:${chunkIndex}`,
        })
        if (!result.deduped) deduped = false
        if (offset + chunkSize < points.length) await yieldNow()
      }
    }
    if (bucketIndex + 1 < buckets.length) await yieldNow()
  }
  return { deduped }
}
