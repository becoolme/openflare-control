import { bucketDefaults } from './config.js'
import { MetricsStore } from './store.js'
import type { BucketName } from './types.js'

export const DEFAULT_METRICS_DIR = '/var/lib/openflare/plane-metrics'

export const metricsDir = (env: NodeJS.ProcessEnv = process.env): string =>
  env.PLANE_METRICS_DIR?.trim() || DEFAULT_METRICS_DIR

/** Open the metrics store under `PLANE_METRICS_DIR` and register every bucket
 * with its env-tunable retention. The directory is created on first bucket. */
export function openMetrics(
  env: NodeJS.ProcessEnv = process.env,
  opts: { log?: (msg: string, extra?: object) => void } = {}
): MetricsStore {
  const store = new MetricsStore(metricsDir(env), opts)
  try {
    for (const [name, bucket] of Object.entries(bucketDefaults(env))) {
      store.registerBucket(name as BucketName, bucket)
    }
  } catch (err) {
    store.close()
    throw err
  }
  return store
}
