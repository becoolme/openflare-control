/**
 * Wire contract for the runtime's periodic cell report (`cell-controller`
 * `report.rs` → `POST /api/internal/clusters/{cell}/of/metrics`).
 *
 * The runtime owns the shape; this module validates it strictly (unknown
 * fields fail closed, every count is bounded) and aggregates the deltas into
 * the read API. A report is a *window sample*: counters are already
 * differenced by the runtime, gauges are point-in-time values.
 */
import { z } from 'zod'
import { sampleFreshness } from './metrics/freshness.js'

const count = z.number().int().min(0)
const workerId = z.string().min(1).max(160)
const tenantId = z.string().min(1).max(128)

export const histogramSchema = z
  .object({
    count,
    sumSeconds: z.number().min(0),
    buckets: z.array(z.object({ le: z.number().finite(), count }).strict()).max(256),
  })
  .strict()

const workerSchema = z
  .object({
    workerId,
    requests: count,
    errorRequests: count,
    serverErrors: count,
    exceptions: count,
    requestBytes: count,
    responseBytes: count,
    inflight: count,
    requestDuration: histogramSchema,
  })
  .strict()

const tenantSchema = z
  .object({
    tenantId,
    cpuSeconds: z.number().min(0),
    memoryRssBytes: count,
    // Point-in-time gauge (seconds the tenant has been asleep); `> 0` =
    // hibernated. Optional so pre-s2z runtimes keep validating — absent
    // means "not reported", which aggregates as `null`, never as `0`.
    hibernatedSeconds: z.number().min(0).optional(),
    doStorage: z
      .array(
        z
          .object({
            workerId,
            objects: count,
            storageBytes: count,
          })
          .strict()
      )
      .max(5000),
  })
  .strict()

const podSchema = z
  .object({
    podId: z.string().min(1).max(160),
    bootId: z.string().max(200),
    windowMs: count,
    firstSample: z.boolean(),
    reset: z.boolean(),
    workers: z.array(workerSchema).max(5000),
    tenants: z.array(tenantSchema).max(1000),
    launches: z.object({ ready: count, failed: count }).strict(),
    wakes: z.object({ ok: count, failed: count }).strict(),
    wakeSeconds: histogramSchema,
    processStartTimeSeconds: z.number().optional(),
  })
  .strict()

const instanceSchema = z.object({ id: z.string().min(1).max(256), bytes: count }).strict()

/** One DO class's usage for this report window, per worker x class. Already
 * differenced by the cell (never cumulative, never negative). SQL rows are
 * exact and `rowsWritten` includes one row per `setAlarm()`; the KV row
 * counts are the wrapper's estimates and stay separate; `deleteAllCalls` has
 * no known row count. `activeSeconds` is the class's approximate billable
 * active time and `complete` is false when that estimate missed a busy span. */
const doUsageSchema = z
  .object({
    rowsRead: count,
    rowsWritten: count,
    kvRowsReadEstimated: count,
    kvRowsWrittenEstimated: count,
    deleteAllCalls: count,
    requests: z
      .object({ http: count, rpc: count, alarm: count, wsUpgrade: count, wsMessagesIn: count })
      .strict(),
    activeSeconds: z.number().min(0),
    complete: z.boolean(),
  })
  .strict()

const instanceSetSchema = z
  .object({
    declared: z.boolean(),
    instances: z.array(instanceSchema).max(1000),
    instanceCount: count,
    storageBytes: count,
    truncated: z.boolean(),
    sampledAtMs: count,
    // DO failover runtimes may report the owning tenant's takeover state on
    // durable-object class entries. Optional (and shared harmlessly with the
    // workflow instance shape, where the runtime never emits it) so older
    // reports remain valid; absent means unknown, never "serving".
    takeover: z.enum(['waiting-for-lease', 'restoring', 'serving', 'failed']).optional(),
    activeInstances: count.optional(),
    workflowStates: z
      .object({ running: count, waiting: count, completed: count, errored: count })
      .strict()
      .optional(),
    // DO classes only: this window's usage. Absent when the host did not
    // meter the class (older runtimes included), never zero-filled.
    usage: doUsageSchema.optional(),
  })
  .strict()

/** Per-window D1 query counters. Already differenced by the cell (never
 * cumulative, never negative): reads/writes split by SQLite's own readonly
 * verdict, rows read (result rows, not rows examined) and written
 * (`total_changes` delta), errors by primary result-code class. Latency
 * covers completed statements only — an errored statement records no
 * duration, since it did not finish. */
const d1QuerySchema = z
  .object({
    reads: count,
    writes: count,
    rowsRead: count,
    rowsWritten: count,
    errors: z
      .object({
        constraint: count,
        syntax: count,
        timeout: count,
        busy: count,
        other: count,
      })
      .strict(),
    latency: histogramSchema,
  })
  .strict()

const d1QueryShapeSchema = z
  .object({
    shape: z.string().min(1).max(256),
    source: z.enum(['worker', 'console', 'migration', 'internal', 'unknown']),
    count,
    errors: count,
    rowsRead: count,
    rowsWritten: count,
    totalSeconds: z.number().min(0),
    maxSeconds: z.number().min(0),
    lastSeenMs: count,
    latencyBuckets: z.array(z.object({ le: z.number().finite(), count }).strict()).max(32),
  })
  .strict()

const d1QueryShapeBucketSchema = z
  .object({
    bucketStartMs: count,
    complete: z.boolean(),
    droppedShapes: count,
    shapes: z.array(d1QueryShapeSchema).max(512),
  })
  .strict()

const d1QueryShapesSchema = z
  .object({
    captureEnabled: z.boolean(),
    enabledUntilMs: count.optional(),
    intervalMs: count,
    buckets: z.array(d1QueryShapeBucketSchema).max(4),
  })
  .strict()

const d1StatsSchema = z
  .object({
    sizeBytes: count,
    pageCount: count,
    pageSize: count,
    tableCount: count,
    tables: z.array(z.string().max(256)).max(5000),
    indexCount: count,
    userVersion: count,
    // Absent on data planes too old to count queries — distinct from
    // present-and-zero, which means observed-but-idle traffic.
    queries: d1QuerySchema.optional(),
    // Explicitly opted-in literal-free minute buckets. Absent means capture
    // disabled/not renewed or a pre-insights data plane, never zero traffic.
    queryShapes: d1QueryShapesSchema.optional(),
  })
  .strict()

const queueStatsSchema = z
  .object({
    delivered: count.optional(),
    backlog: z.number().int(),
    backlogBytes: z.number().int(),
    oldestMessageTimestampMs: z.number().int().nullable(),
    // Effective per-queue retention in milliseconds. Optional because the
    // pinned runtime may predate the queue-retention report field; absent
    // means unknown, never a fabricated four-day default.
    messageRetentionMs: z.number().int().min(60_000).max(1_209_600_000).multipleOf(1000).optional(),
    visible: z.number().int(),
    inFlight: z.number().int(),
    delayed: z.number().int(),
    dead: z.number().int(),
  })
  .strict()

const resourceKey = z.string().min(1).max(160)
const classKey = z.string().min(1).max(64)

/**
 * Caps on resource record counts. The report body is already size-limited,
 * but a near-limit body made of tiny records still held tens of thousands of
 * d1/queue/class entries, and ingest expanded all of them into one
 * synchronous store write that blocked the event loop for the whole report.
 * These bounds keep one report's point expansion bounded; the production
 * ingest path additionally chunks and yields.
 *
 * Records past a cap are trimmed, never rejected: `resources` is one
 * optional part of the report, and failing validation would also discard
 * the pod CPU/billing, host and container samples of a large multi-tenant
 * cell on every report. Keys are kept in sorted order so successive reports
 * keep the same subset (stable history), and each trim is recorded in
 * `resources.errors` so the gap is visible instead of silent.
 */
export const MAX_RESOURCE_RECORDS_PER_KIND = 2_000
export const MAX_RESOURCE_OWNERS_PER_KIND = 2_000
export const MAX_RESOURCE_CLASSES_PER_OWNER = 256
export const MAX_RESOURCE_RECORDS_TOTAL = 10_000

interface Trimmed<V> {
  record: Record<string, V>
  dropped: number
}

function keepFirstSorted<V>(record: Record<string, V>, max: number): Trimmed<V> {
  const keys = Object.keys(record)
  if (keys.length <= max) return { record, dropped: 0 }
  keys.sort()
  const kept: Record<string, V> = {}
  for (const key of keys.slice(0, Math.max(0, max))) kept[key] = record[key] as V
  return { record: kept, dropped: keys.length - Math.max(0, max) }
}

function classCount(owners: Record<string, Record<string, unknown>>): number {
  let total = 0
  for (const classes of Object.values(owners)) total += Object.keys(classes).length
  return total
}

/** Keep whole owners (sorted) while their classes fit in `budget`. */
function keepOwnersWithin<V>(
  owners: Record<string, Record<string, V>>,
  budget: number
): { owners: Record<string, Record<string, V>>; dropped: number } {
  if (classCount(owners) <= budget) return { owners, dropped: 0 }
  const kept: Record<string, Record<string, V>> = {}
  let used = 0
  let dropped = 0
  for (const owner of Object.keys(owners).sort()) {
    const classes = owners[owner] as Record<string, V>
    const n = Object.keys(classes).length
    if (used + n <= budget) {
      kept[owner] = classes
      used += n
    } else {
      dropped += n
    }
  }
  return { owners: kept, dropped }
}

const ownerClassesSchema = z.record(classKey, instanceSetSchema)

const resourcesSchema = z
  .object({
    sampledAtMs: count,
    d1: z.record(z.string().regex(/^[a-z0-9]{26}$/), d1StatsSchema),
    queues: z.record(z.string().regex(/^[a-z0-9]{26}$/), queueStatsSchema),
    workflows: z.record(resourceKey, ownerClassesSchema),
    durableObjects: z.record(resourceKey, ownerClassesSchema),
    errors: z.array(z.string().max(512)).max(500),
  })
  .strict()
  .transform((resources) => {
    const notes: string[] = []
    const note = (dropped: number, what: string, cap: number) => {
      if (dropped > 0) {
        notes.push(`plane kept ${cap} ${what} and dropped ${dropped} past the report cap`)
      }
    }

    const d1 = keepFirstSorted(resources.d1, MAX_RESOURCE_RECORDS_PER_KIND)
    note(d1.dropped, 'd1 records', MAX_RESOURCE_RECORDS_PER_KIND)
    const queues = keepFirstSorted(resources.queues, MAX_RESOURCE_RECORDS_PER_KIND)
    note(queues.dropped, 'queue records', MAX_RESOURCE_RECORDS_PER_KIND)

    const ownerKinds = (['workflows', 'durableObjects'] as const).map((kind) => {
      const label = kind === 'workflows' ? 'workflow' : 'durable object'
      const owners = keepFirstSorted(resources[kind], MAX_RESOURCE_OWNERS_PER_KIND)
      note(owners.dropped, `${label} owners`, MAX_RESOURCE_OWNERS_PER_KIND)
      let classesDropped = 0
      const record: Record<string, Record<string, CellReportInstanceSet>> = {}
      for (const [owner, classes] of Object.entries(owners.record)) {
        const trimmed = keepFirstSorted(classes, MAX_RESOURCE_CLASSES_PER_OWNER)
        classesDropped += trimmed.dropped
        record[owner] = trimmed.record
      }
      note(classesDropped, `${label} classes per owner`, MAX_RESOURCE_CLASSES_PER_OWNER)
      return { kind, label, record }
    })

    // Total budget, filled in a fixed order: d1, queues, workflows, durable objects.
    let budget = MAX_RESOURCE_RECORDS_TOTAL
    const d1Total = keepFirstSorted(d1.record, budget)
    budget -= Object.keys(d1Total.record).length
    const queuesTotal = keepFirstSorted(queues.record, budget)
    budget -= Object.keys(queuesTotal.record).length
    let totalDropped = d1Total.dropped + queuesTotal.dropped
    const owned: Record<string, Record<string, Record<string, CellReportInstanceSet>>> = {}
    for (const { kind, record } of ownerKinds) {
      const within = keepOwnersWithin(record, budget)
      owned[kind] = within.owners
      budget -= classCount(within.owners)
      totalDropped += within.dropped
    }
    if (totalDropped > 0) {
      notes.push(
        `plane kept ${MAX_RESOURCE_RECORDS_TOTAL} resource records in total and dropped ${totalDropped} past the report cap`
      )
    }

    return {
      ...resources,
      d1: d1Total.record,
      queues: queuesTotal.record,
      workflows: owned.workflows as Record<string, Record<string, CellReportInstanceSet>>,
      durableObjects: owned.durableObjects as Record<string, Record<string, CellReportInstanceSet>>,
      errors: notes.length > 0 ? [...resources.errors, ...notes] : resources.errors,
    }
  })

// Whole-machine sample of the cell node. Fields the runtime cannot read are
// omitted, never zero-filled.
const hostSchema = z
  .object({
    node: z.string().min(1).max(128),
    sampledAtMs: z.number().int().nonnegative(),
    cpuUsageRatio: z.number().min(0).max(1).optional(),
    // Online logical CPUs of the machine. Planes before this field reject it;
    // the runtime then resends the report without it.
    cpuCount: z.number().int().positive().optional(),
    memTotalBytes: count.optional(),
    memAvailableBytes: count.optional(),
    load1: z.number().min(0).optional(),
    disks: z
      .array(
        z
          .object({ mount: z.string().min(1).max(256), totalBytes: count, freeBytes: count })
          .strict()
      )
      .max(8),
  })
  .strict()

// Standalone container instances. Counters are window deltas;
// `memoryMaxBytes` is omitted when the instance has no limit.
// `volumes` needs this plane first: older planes reject the unknown key.
const containersSchema = z
  .array(
    z
      .object({
        containerId: z.string().max(256),
        teamId: z.string().max(256),
        instance: z.string().max(256),
        sampledAtMs: z.number().int(),
        cpuSeconds: z.number().min(0).optional(),
        memoryBytes: count.optional(),
        memoryMaxBytes: count.optional(),
        netRxBytes: count.optional(),
        netTxBytes: count.optional(),
        blkReadBytes: count.optional(),
        blkWriteBytes: count.optional(),
        // Bytes used on each data volume mounted by this instance (a gauge,
        // sampled less often than the counters; absent between samples).
        volumes: z
          .array(z.object({ volumeId: z.string().min(1).max(256), usedBytes: count }).strict())
          .max(64)
          .optional(),
      })
      .strict()
  )
  .max(2000)

function nulPath(value: unknown, path: Array<string | number> = []): Array<string | number> | null {
  if (typeof value === 'string') return value.includes('\u0000') ? path : null
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) {
      const found = nulPath(value[i], [...path, i])
      if (found) return found
    }
    return null
  }
  if (value && typeof value === 'object') {
    for (const [key, item] of Object.entries(value)) {
      if (key.includes('\u0000')) return [...path, key]
      const found = nulPath(item, [...path, key])
      if (found) return found
    }
  }
  return null
}

export const cellReportSchema = z
  .object({
    schemaVersion: z.literal(1),
    cellId: z.string().min(1).max(128),
    sampledAtMs: count,
    windowMs: count,
    pods: z.array(podSchema).max(256),
    resources: resourcesSchema.optional(),
    host: hostSchema.optional(),
    containers: containersSchema.optional(),
  })
  .strict()
  .superRefine((report, ctx) => {
    const path = nulPath(report)
    if (path) {
      ctx.addIssue({ code: 'custom', path, message: 'NUL characters are not allowed' })
    }
  })

export type CellReport = z.output<typeof cellReportSchema>
export type CellReportResources = z.output<typeof resourcesSchema>
export type CellReportInstanceSet = z.output<typeof instanceSetSchema>

export interface LatencySummary {
  p50: number | null
  p99: number | null
}

export interface WorkerMetrics {
  workerId: string
  requests: number
  errors: number
  serverErrors: number
  exceptions: number
  requestBytes: number
  responseBytes: number
  inflight: number
  latency: LatencySummary
}

export interface MetricsAggregate {
  windowMs: number
  requests: number
  errors: number
  serverErrors: number
  exceptions: number
  requestBytes: number
  responseBytes: number
  inflight: number
  cpuMs: number | null
  /** Scale-to-zero wakes (`of_host_wake_total{outcome="ok"}`), not deploy
   * launches. Generation launches are reported separately. */
  coldStarts: number | null
  /** Tenants currently hibernated, counted over each pod's newest report.
   * `null` when no reporting pod carries `hibernatedSeconds` (pre-s2z
   * runtime) — an absence of evidence, not evidence of absence. */
  hibernatedTenants: number | null
  launches: { ready: number; failed: number } | null
  latency: LatencySummary
  durationCount: number
  durationSumSeconds: number
  lastEventAt: string | null
  /** Freshness of the runtime sample behind these values: when the newest
   * report in the window was sampled, how often reports arrive (the newest
   * report's own window), and when the next report is due. `null` where the
   * cadence is not yet observed (e.g. a first report). */
  sampledAt: string | null
  sampleIntervalMs: number | null
  nextExpectedSampleAt: string | null
  source: 'runtime'
  note: string
  /** Per-worker request/latency view for the list page (one API call). */
  workers: WorkerMetrics[]
}

type Histogram = z.output<typeof histogramSchema>

// Combine only cumulative bounds present in every contributing histogram.
// A valid request count can exceed the last finite bucket (+Inf is implicit).
export function mergeBounds(current: Map<number, number> | undefined, hist: Histogram) {
  if (!hist.count) return current
  const next = new Map<number, number>()
  const seen = new Set<number>()
  for (const b of hist.buckets) {
    if (seen.has(b.le)) {
      next.delete(b.le)
      continue
    }
    seen.add(b.le)
    if (b.le < 0 || b.count > hist.count || (current && !current.has(b.le))) continue
    next.set(b.le, b.count + (current?.get(b.le) ?? 0))
  }
  return next
}

function counters() {
  return {
    requests: 0,
    errors: 0,
    serverErrors: 0,
    exceptions: 0,
    requestBytes: 0,
    responseBytes: 0,
    durationCount: 0,
    durationSumSeconds: 0,
    bounds: undefined as Map<number, number> | undefined,
  }
}
type Counters = ReturnType<typeof counters>

function addWorker(c: Counters, w: CellReport['pods'][number]['workers'][number]) {
  c.requests += w.requests
  c.errors += w.errorRequests
  c.serverErrors += w.serverErrors
  c.exceptions += w.exceptions
  c.requestBytes += w.requestBytes
  c.responseBytes += w.responseBytes
  c.durationCount += w.requestDuration.count
  c.durationSumSeconds += w.requestDuration.sumSeconds
  c.bounds = mergeBounds(c.bounds, w.requestDuration)
}

function values(c: Counters) {
  const { bounds, durationCount, durationSumSeconds, ...requests } = c
  return {
    ...requests,
    durationCount,
    durationSumSeconds,
    latency: {
      p50: bounds ? percentile(bounds, durationCount, 0.5) : null,
      p99: bounds ? percentile(bounds, durationCount, 0.99) : null,
    },
  }
}

/** Consume reports in bounded batches. Counters describe the whole window;
 * each pod's last complete snapshot supplies its current gauges. */
export function createMetricsAccumulator(windowMs: number, workerIdFilter?: string | null) {
  const total = counters()
  const byWorker = new Map<string, Counters>()
  const pods = new Map<
    string,
    { at: number; inflight: Map<string, number>; asleep: number | null }
  >()
  let lastEventMs = 0,
    cpuSeconds = 0,
    coldStarts = 0,
    launchesReady = 0,
    launchesFailed = 0
  let latestReport: { at: number; windowMs: number } | null = null
  function add(report: CellReport) {
    lastEventMs = Math.max(lastEventMs, report.sampledAtMs)
    if (latestReport === null || report.sampledAtMs >= latestReport.at)
      latestReport = { at: report.sampledAtMs, windowMs: report.windowMs }
    for (const pod of report.pods) {
      const prev = pods.get(pod.podId)
      const latest = !prev || report.sampledAtMs >= prev.at
      const inflight = new Map<string, number>()
      for (const w of pod.workers) {
        if (workerIdFilter && w.workerId !== workerIdFilter) continue
        const breakdown = byWorker.get(w.workerId) ?? counters()
        addWorker(breakdown, w)
        byWorker.set(w.workerId, breakdown)
        addWorker(total, w)
        if (latest) inflight.set(w.workerId, (inflight.get(w.workerId) ?? 0) + w.inflight)
      }
      if (latest)
        pods.set(pod.podId, {
          at: report.sampledAtMs,
          inflight,
          asleep: pod.tenants.some((t) => t.hibernatedSeconds !== undefined)
            ? pod.tenants.filter((t) => (t.hibernatedSeconds ?? 0) > 0).length
            : null,
        })
      for (const tenant of pod.tenants) cpuSeconds += tenant.cpuSeconds
      coldStarts += pod.wakes.ok
      launchesReady += pod.launches.ready
      launchesFailed += pod.launches.failed
    }
  }
  function finish(): MetricsAggregate {
    let inflight = 0,
      asleep: number | null = null
    const workerInflight = new Map<string, number>()
    for (const pod of pods.values()) {
      if (pod.asleep !== null) asleep = (asleep ?? 0) + pod.asleep
      for (const [id, n] of pod.inflight) {
        workerInflight.set(id, (workerInflight.get(id) ?? 0) + n)
        inflight += n
      }
    }
    const workers = [...byWorker.entries()]
      .map(([workerId, c]) => {
        const { requests, errors, serverErrors, exceptions, requestBytes, responseBytes, latency } =
          values(c)
        return {
          workerId,
          requests,
          errors,
          serverErrors,
          exceptions,
          requestBytes,
          responseBytes,
          latency,
          inflight: workerInflight.get(workerId) ?? 0,
        }
      })
      .sort((a, b) => a.workerId.localeCompare(b.workerId))
    return {
      windowMs,
      ...values(total),
      inflight,
      workers,
      cpuMs: workerIdFilter ? null : Math.round(cpuSeconds * 1000),
      coldStarts: workerIdFilter ? null : coldStarts,
      hibernatedTenants: workerIdFilter ? null : asleep,
      launches: workerIdFilter ? null : { ready: launchesReady, failed: launchesFailed },
      lastEventAt: lastEventMs ? new Date(lastEventMs).toISOString() : null,
      ...sampleFreshness(
        lastEventMs || null,
        latestReport !== null && latestReport.windowMs > 0 ? latestReport.windowMs : null
      ),
      source: 'runtime',
      note: workerIdFilter
        ? 'Per-worker CPU and cold starts are not currently attributed (CPU is reported per tenant and cold starts per pod), so both are null here.'
        : 'CPU sums tenant CPU. Cold starts count successful scale-to-zero wakes.',
    }
  }
  return { add, finish }
}

export function aggregateMetrics(
  reports: readonly CellReport[],
  windowMs: number,
  workerIdFilter?: string | null
) {
  const accumulator = createMetricsAccumulator(windowMs, workerIdFilter)
  for (const report of reports) accumulator.add(report)
  return accumulator.finish()
}

/** Bucket upper bound at the requested quantile, in milliseconds. The
 * runtime sends cumulative bucket counts; the sample's exact value inside a
 * bucket is unknown, so the bucket's upper bound is returned. A quantile
 * beyond the last FINITE bucket is `null`: the `+Inf` bucket has no finite
 * upper bound, and echoing the last finite bound would understate the tail. */
export function percentile(
  buckets: ReadonlyMap<number, number>,
  total: number,
  q: number
): number | null {
  if (total <= 0 || buckets.size === 0) return null
  const sorted = [...buckets.entries()].sort((a, b) => a[0] - b[0])
  const target = total * q
  for (const [le, cumulative] of sorted) {
    if (cumulative >= target) return le * 1000
  }
  return null
}
