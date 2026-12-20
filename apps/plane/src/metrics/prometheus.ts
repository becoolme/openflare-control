import type { IngestWriterStatus } from '../ingestWriter.js'
import type { MetricsStore } from './store.js'
import type { BucketName, Kind, Series } from './types.js'

const MIN = 60_000
const DEFAULT_WINDOW_MS = 15 * MIN
const DEFAULT_MAX_SERIES = 5000

export interface PrometheusRenderOptions {
  now: number
  /** Only series with a sample in this lookback window are exported. */
  windowMs?: number
  /** Hard cap on exported samples; the result is marked truncated. */
  maxSeries?: number
}

export interface IngestWriterSnapshot extends IngestWriterStatus {
  writer: string
}

export interface IngestReaderSnapshot extends IngestWriterStatus {
  reader: string
}

interface MetricRow {
  metric: string
  kind: Kind
  n: number
}

const sanitizePart = (value: string): string => value.replace(/[^A-Za-z0-9_]/g, '_')

/**
 * Stored counters are per-interval deltas (samples at the same timestamp add
 * up), not monotonic totals, so exporting them as Prometheus counters would
 * make `rate()` see a reset on almost every scrape. They are exported as
 * gauges holding the sum over the lookback window instead.
 */
const metricName = (bucket: BucketName, metric: string, kind: Kind): string => {
  const name = `openflare_${sanitizePart(bucket)}_${sanitizePart(metric)}`
  return kind === 'counter' ? `${name}_window_sum` : name
}

const escapeLabel = (value: string): string =>
  value.replaceAll('\\', '\\\\').replaceAll('"', '\\"').replaceAll('\n', '\\n')

const renderLabels = (labels: Record<string, string>): string => {
  const seen = new Set<string>()
  const parts: string[] = []
  for (const key of Object.keys(labels).sort()) {
    const name = sanitizePart(key)
    if (!name || name === '__name__' || seen.has(name)) continue
    seen.add(name)
    parts.push(`${name}="${escapeLabel(labels[key] ?? '')}"`)
  }
  return parts.length > 0 ? `{${parts.join(',')}}` : ''
}

const lastValue = (series: Series): number | null => {
  for (let i = series.points.length - 1; i >= 0; i--) {
    const value = series.points[i]?.v
    if (value !== null && value !== undefined && Number.isFinite(value)) return value
  }
  return null
}

const windowSum = (series: Series): number | null => {
  let sum: number | null = null
  for (const point of series.points) {
    const value = point.v
    if (value !== null && value !== undefined && Number.isFinite(value)) sum = (sum ?? 0) + value
  }
  return sum
}

interface Family {
  help: string
  type: 'gauge'
  samples: string[]
}

const formatValue = (value: number): string => (Object.is(value, -0) ? '0' : String(value))

/**
 * Render a bounded Prometheus snapshot of the plane's metrics store.
 *
 * This is deliberately a snapshot, not a time-series query language. Gauge
 * series export their latest sample in the lookback window as
 * `openflare_<bucket>_<metric>`. Counter series export the sum of their
 * per-interval deltas over the window as the gauge
 * `openflare_<bucket>_<metric>_window_sum`. The console remains the place for
 * history and per-path breakdowns. Label names and values are sanitized so a
 * compromised or buggy cell report cannot break the exposition format, and
 * every metric family is emitted as one contiguous group.
 */
export function renderPrometheus(
  store: MetricsStore,
  options: PrometheusRenderOptions,
  ingestWriters: IngestWriterSnapshot[] = [],
  ingestReaders: IngestReaderSnapshot[] = []
): string {
  const windowMs = options.windowMs ?? DEFAULT_WINDOW_MS
  const maxSeries = options.maxSeries ?? DEFAULT_MAX_SERIES
  const from = options.now - windowMs
  const families = new Map<string, Family>()
  const seenSamples = new Set<string>()
  const storeSeries: Family = {
    help: 'Number of series retained in each metrics bucket.',
    type: 'gauge',
    samples: [],
  }
  families.set('openflare_metrics_store_series', storeSeries)

  const addIngestWorkerFamilies = (
    kind: 'writer' | 'reader',
    titles: {
      kindTitle: string
      roleTitle: string
      item: string
      maxPendingSubject: string
    },
    entries: Array<{ name: string; status: IngestWriterStatus }>
  ): void => {
    if (entries.length === 0) return
    const { kindTitle, roleTitle, item, maxPendingSubject } = titles
    const prefix = `openflare_ingest_${kind}`
    const gauge = (
      suffix: string,
      help: string,
      value: (status: IngestWriterStatus) => number
    ): void => {
      families.set(`${prefix}_${suffix}`, {
        help,
        type: 'gauge',
        samples: entries.map(
          (entry) =>
            `${prefix}_${suffix}{${kind}="${escapeLabel(entry.name)}"} ${formatValue(value(entry.status))}`
        ),
      })
    }
    gauge(
      'pending',
      `${roleTitle} waiting in the ${kind} queue, including the active ${item}.`,
      (status) => status.pending
    )
    gauge(
      'active',
      `${roleTitle} currently executing in the ${kind} worker.`,
      (status) => status.active
    )
    gauge(
      'max_pending',
      `Maximum pending ${maxPendingSubject} accepted before overload is rejected.`,
      (status) => status.maxPending
    )
    gauge(
      'crashes',
      `${kindTitle} worker crashes since this plane process started.`,
      (status) => status.crashes
    )
    gauge(
      'rejected_overflow',
      `${roleTitle} rejected because the ${kind} queue was full since this plane process started.`,
      (status) => status.rejectedOverflow
    )
    const states: Array<IngestWriterStatus['state']> = [
      'idle',
      'starting',
      'running',
      'restarting',
      'stopped',
    ]
    const stateSamples: string[] = []
    for (const entry of entries) {
      for (const state of states) {
        stateSamples.push(
          `${prefix}_state{state="${state}",${kind}="${escapeLabel(entry.name)}"} ${entry.status.state === state ? 1 : 0}`
        )
      }
    }
    families.set(`${prefix}_state`, {
      help: `${kindTitle} state as 1 for the current state and 0 otherwise.`,
      type: 'gauge',
      samples: stateSamples,
    })
  }
  addIngestWorkerFamilies(
    'writer',
    {
      kindTitle: 'Writer',
      roleTitle: 'Ingest writes',
      item: 'write',
      maxPendingSubject: 'ingest writes',
    },
    ingestWriters.map(({ writer, ...status }) => ({ name: writer, status }))
  )
  addIngestWorkerFamilies(
    'reader',
    {
      kindTitle: 'Reader',
      roleTitle: 'Log reads',
      item: 'read',
      maxPendingSubject: 'log reads',
    },
    ingestReaders.map(({ reader, ...status }) => ({ name: reader, status }))
  )

  let emitted = 0
  let truncated = false

  for (const bucket of store.bucketNames()) {
    const db = store.bucketHandle(bucket).db
    const countRow = db.prepare('select count(*) as n from series').get() as { n: number }
    storeSeries.samples.push(
      `openflare_metrics_store_series{bucket="${escapeLabel(bucket)}"} ${Number(countRow.n)}`
    )
    if (truncated) continue

    const metrics = db
      .prepare(
        'select metric, kind, count(*) as n from series group by metric, kind order by metric'
      )
      .all() as unknown as MetricRow[]

    for (const row of metrics) {
      if (emitted >= maxSeries) {
        truncated = true
        break
      }
      const name = metricName(bucket, row.metric, row.kind)
      // Two stored metrics can sanitize to one name; they share the family.
      let family = families.get(name)
      if (!family) {
        family = {
          help:
            row.kind === 'counter'
              ? `Sum of OpenFlare ${bucket} counter ${row.metric} over the last ${windowMs}ms.`
              : `OpenFlare ${bucket} gauge ${row.metric} (latest sample).`,
          type: 'gauge',
          samples: [],
        }
        families.set(name, family)
      }
      const remaining = Math.max(0, maxSeries - emitted)
      const seriesLimit = remaining + 1
      let selected: ReturnType<MetricsStore['selectSeries']>
      let result: ReturnType<MetricsStore['queryDetailed']>
      try {
        selected = store.selectSeries(bucket, row.metric, {}, seriesLimit)
        // `query` only returns labels named in `groupBy`. Deriving the keys
        // from the bounded input selection preserves one output series per
        // stored series without scanning every label row in the metric first.
        const labelKeys = new Set<string>()
        for (const input of selected.inputSeries) {
          for (const key of Object.keys(input.labels)) labelKeys.add(key)
        }
        result = store.queryDetailed(bucket, {
          metric: row.metric,
          from,
          to: options.now,
          step: MIN,
          agg: row.kind === 'counter' ? 'sum' : 'last',
          groupBy: [...labelKeys],
          seriesLimit,
        })
      } catch {
        // ignore: a malformed metric name or an unreadable tier must not take the whole scrape down
        continue
      }
      if (selected.inputTruncated || result.inputTruncated) truncated = true
      const series = result.series
      for (const item of series) {
        const value = row.kind === 'counter' ? windowSum(item) : lastValue(item)
        if (value === null) continue
        const sample = `${name}${renderLabels(item.labels)}`
        // Sanitizing can map distinct label sets onto one; keep the first.
        if (seenSamples.has(sample)) continue
        if (emitted >= maxSeries) {
          truncated = true
          break
        }
        seenSamples.add(sample)
        family.samples.push(`${sample} ${formatValue(value)}`)
        emitted++
      }
      if (truncated) break
    }
  }

  if (truncated) {
    families.set('openflare_metrics_truncated', {
      help: '1 when a scrape hit the series cap.',
      type: 'gauge',
      samples: ['openflare_metrics_truncated 1'],
    })
  }

  const lines: string[] = []
  for (const [name, family] of families) {
    if (family.samples.length === 0) continue
    lines.push(`# HELP ${name} ${family.help}`)
    lines.push(`# TYPE ${name} ${family.type}`)
    lines.push(...family.samples)
  }
  return `${lines.join('\n')}\n`
}
