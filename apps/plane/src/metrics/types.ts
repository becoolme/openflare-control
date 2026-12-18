export type Kind = 'gauge' | 'counter'
export type Agg = 'avg' | 'min' | 'max' | 'last' | 'sum'
export type BucketName = 'worker' | 'tenant' | 'cell' | 'resource' | 'host' | 'container'

export interface Point {
  metric: string
  kind: Kind
  labels: Record<string, string>
  ts: number
  value: number
}

export interface Retention {
  rawHours: number
  fiveMinDays: number
  hourDays: number
}

export interface BucketOptions {
  retention: Retention
  maxSeries: number
  overflowLabel: string
  overflowKeepLabels?: string[]
  maxBytes?: number
}

export interface QueryInput {
  metric: string | string[]
  match?: Record<string, string>
  matchPrefix?: Record<string, string>
  from: number
  to: number
  step?: number
  agg?: Agg
  groupBy?: string[]
  /** Maximum number of stored series this query may read. Bounded readers
   * pass one more than their output cap and inspect `QueryResult.inputTruncated`. */
  seriesLimit?: number
}

/** A stored series selected for a query, with its labels already parsed. */
export interface MatchedSeries {
  id: number
  metric: string
  kind: Kind
  labels: Record<string, string>
}

export interface QueryResult {
  series: Series[]
  /** The stored series that fed `series` (at most `QueryInput.seriesLimit`). */
  inputSeries: MatchedSeries[]
  /** True when another matching stored series existed beyond `seriesLimit`. */
  inputTruncated: boolean
}

export interface SeriesPoint {
  t: number
  v: number | null
  lastTs?: number
}

export interface Series {
  metric: string
  labels: Record<string, string>
  points: SeriesPoint[]
}

export interface QuantileInput {
  metric: string
  match?: Record<string, string>
  matchPrefix?: Record<string, string>
  from: number
  to: number
  step: number
  q: number[]
  /** Labels (other than `le`) to compute quantiles per group of. */
  groupBy?: string[]
}

export interface WriteResult {
  written: number
  deduped: boolean
  overflowed: number
}
