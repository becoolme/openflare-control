import type { BucketName, BucketOptions } from './types.js'

const OVERFLOW_LABEL: Record<BucketName, string> = {
  worker: 'worker_id',
  tenant: 'tenant_id',
  cell: 'cell',
  resource: 'id',
  host: 'node',
  container: 'container_id',
}

const OVERFLOW_KEEP_LABELS: Record<BucketName, string[]> = {
  worker: ['cell'],
  tenant: ['cell'],
  cell: [],
  resource: ['cell'],
  host: ['cell'],
  container: ['cell'],
}

function optionalPositive(env: NodeJS.ProcessEnv, name: string): number | undefined {
  const raw = env[name]?.trim()
  if (!raw) return undefined
  const value = Number(raw)
  if (!Number.isFinite(value) || value <= 0) {
    throw new Error(`${name} must be a positive number, got ${JSON.stringify(raw)}`)
  }
  return value
}

const positive = (env: NodeJS.ProcessEnv, name: string, fallback: number) =>
  optionalPositive(env, name) ?? fallback

/** Per-bucket retention and cardinality, overridable with
 * `PLANE_METRICS_<BUCKET>_{RAW_HOURS,5M_DAYS,1H_DAYS,MAX_SERIES,MAX_BYTES}`. */
export function bucketDefaults(env: NodeJS.ProcessEnv): Record<BucketName, BucketOptions> {
  const out = {} as Record<BucketName, BucketOptions>
  for (const name of Object.keys(OVERFLOW_LABEL) as BucketName[]) {
    const prefix = `PLANE_METRICS_${name.toUpperCase()}_`
    const maxBytes = optionalPositive(env, `${prefix}MAX_BYTES`)
    out[name] = {
      retention: {
        rawHours: positive(env, `${prefix}RAW_HOURS`, 48),
        fiveMinDays: positive(env, `${prefix}5M_DAYS`, 30),
        hourDays: positive(env, `${prefix}1H_DAYS`, 365),
      },
      maxSeries: positive(env, `${prefix}MAX_SERIES`, name === 'worker' ? 200_000 : 50_000),
      overflowLabel: OVERFLOW_LABEL[name],
      overflowKeepLabels: OVERFLOW_KEEP_LABELS[name],
      ...(maxBytes === undefined ? {} : { maxBytes }),
    }
  }
  return out
}
