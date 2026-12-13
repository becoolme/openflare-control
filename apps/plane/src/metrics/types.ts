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
  from: number
  to: number
  step?: number
  agg?: Agg
  groupBy?: string[]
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
