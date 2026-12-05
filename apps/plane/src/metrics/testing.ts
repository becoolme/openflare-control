import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { bucketDefaults } from './config.js'
import { MetricsStore } from './store.js'
import type { BucketName } from './types.js'

let shared: MetricsStore | undefined

/** One temp-dir store per test module, with every bucket registered and
 * removed when the process exits. Test app deps use it as `metrics`. */
export function testMetricsStore(): MetricsStore {
  if (shared) return shared
  const dir = mkdtempSync(join(tmpdir(), 'plane-metrics-test-'))
  const store = new MetricsStore(dir, { log: () => {} })
  for (const [name, opts] of Object.entries(bucketDefaults({}))) {
    store.registerBucket(name as BucketName, opts)
  }
  process.once('exit', () => {
    store.close()
    rmSync(dir, { recursive: true, force: true })
  })
  return (shared = store)
}
