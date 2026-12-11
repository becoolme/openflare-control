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

interface MetricRow {
  metric: string
  kind: Kind
  n: number
}

const sanitizePart = (value: string): string => value.replace(/[^A-Za-z0-9_]/g, '_')

const metricName = (bucket: BucketName, metric: string, kind: Kind): string => {
  const name = `openflare_${sanitizePart(bucket)}_${sanitizePart(metric)}`
  return kind === 'counter' && !name.endsWith('_total') ? `${name}_total` : name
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

const formatValue = (value: number): string => (Object.is(value, -0) ? '0' : String(value))

/**
 * Render a bounded Prometheus snapshot of the plane's metrics store.
 *
 * This is deliberately a snapshot, not a time-series query language: for each
 * series it exports the latest sample in the lookback window. The console
 * remains the place for history and per-path breakdowns. Every series is
 * exported under `openflare_<bucket>_<metric>`; counter series get a `_total`
 * suffix when they do not already have one. Label names and values are
 * sanitized so a compromised or buggy cell report cannot break the exposition
 * format.
 */
export function renderPrometheus(store: MetricsStore, options: PrometheusRenderOptions): string {
  const windowMs = options.windowMs ?? DEFAULT_WINDOW_MS
  const maxSeries = options.maxSeries ?? DEFAULT_MAX_SERIES
  const from = options.now - windowMs
  const lines: string[] = []
  let emitted = 0
  let truncated = false

  for (const bucket of store.bucketNames()) {
    const db = store.bucketHandle(bucket).db
    const countRow = db.prepare('select count(*) as n from series').get() as { n: number }
    lines.push(
      `# HELP openflare_metrics_store_series Number of series retained in the ${bucket} metrics bucket.`
    )
    lines.push('# TYPE openflare_metrics_store_series gauge')
    lines.push(`openflare_metrics_store_series{bucket="${bucket}"} ${Number(countRow.n)}`)

    const metrics = db
      .prepare(
        'select metric, kind, count(*) as n from series group by metric, kind order by metric'
      )
      .all() as unknown as MetricRow[]

    for (const row of metrics) {
      // `query` only returns labels named in `groupBy`, so collect every label
      // key that appears on this metric first. Without that, a metric with two
      // workers would collapse into one unlabeled sample.
      const labelKeys = new Set<string>()
      const labelRows = db
        .prepare('select labels from series where metric = ?')
        .all(row.metric) as Array<{ labels: string }>
      for (const labelRow of labelRows) {
        try {
          const parsed = JSON.parse(labelRow.labels) as Record<string, string>
          for (const key of Object.keys(parsed)) labelKeys.add(key)
        } catch {
          // ignore: a corrupt label row is skipped; it must not fail the scrape.
        }
      }
      let series: Series[]
      try {
        series = store.query(bucket, {
          metric: row.metric,
          from,
          to: options.now,
          step: MIN,
          agg: 'last',
          groupBy: [...labelKeys],
        })
      } catch {
        // ignore: a malformed metric name or a bucket with no readable tier must not take the whole scrape down.
        continue
      }
      const name = metricName(bucket, row.metric, row.kind)
      let announced = false
      for (const item of series) {
        const value = lastValue(item)
        if (value === null) continue
        if (emitted >= maxSeries) {
          truncated = true
          break
        }
        if (!announced) {
          lines.push(`# HELP ${name} OpenFlare ${bucket} metric ${row.metric}.`)
          lines.push(`# TYPE ${name} ${row.kind}`)
          announced = true
        }
        lines.push(`${name}${renderLabels(item.labels)} ${formatValue(value)}`)
        emitted++
      }
      if (truncated) break
    }
    if (truncated) break
  }

  if (truncated) {
    lines.push('# HELP openflare_metrics_truncated 1 when a scrape hit the series cap.')
    lines.push('# TYPE openflare_metrics_truncated gauge')
    lines.push('openflare_metrics_truncated 1')
  }

  return `${lines.join('\n')}\n`
}
