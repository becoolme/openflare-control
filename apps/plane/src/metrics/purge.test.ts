import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { bucketDefaults } from './config.js'
import { purgeTeamMetrics, purgeWorkerMetrics } from './purge.js'
import { MetricsStore } from './store.js'
import type { BucketName, Point } from './types.js'

const MIN = 60_000
const NOW = 400 * 24 * 60 * MIN // aligned to every tier
const T = NOW - MIN

const point = (metric: string, labels: Record<string, string>): Point => ({
  metric,
  kind: metric === 'instances' ? 'gauge' : 'counter',
  labels,
  ts: T,
  value: 1,
})

let dir: string
let store: MetricsStore

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'metrics-purge-'))
  store = new MetricsStore(dir, { now: () => NOW, log: () => {} })
  for (const [name, opts] of Object.entries(bucketDefaults({}))) {
    store.registerBucket(name as BucketName, opts)
  }
  store.write('worker', [
    point('requests', { cell: 'c1', worker_id: 'dead:api' }),
    point('requests', { cell: 'c2', worker_id: 'dead:api' }),
    point('requests', { cell: 'c1', worker_id: 'alive:api' }),
    point('requests', { cell: 'c1', worker_id: 'dead-b:api' }),
  ])
  store.write('tenant', [
    point('cpu_seconds', { cell: 'c1', tenant_id: 'dead' }),
    point('cpu_seconds', { cell: 'c2', tenant_id: 'dead' }),
    point('cpu_seconds', { cell: 'c1', tenant_id: 'alive' }),
  ])
  store.write('resource', [
    point('instances', { cell: 'c1', kind: 'do', id: 'dead:api/MyClass' }),
    point('instances', { cell: 'c2', kind: 'do', id: 'dead:api/MyClass' }),
    point('instances', { cell: 'c1', kind: 'do', id: 'alive:api/MyClass' }),
  ])
})

afterEach(() => {
  store.close()
  rmSync(dir, { recursive: true, force: true })
})

const has = (bucket: BucketName, metric: string, match: Record<string, string>) =>
  store.query(bucket, { metric, match, from: NOW - 5 * MIN, to: NOW }).length > 0

describe('metrics lifecycle purges', () => {
  it('purgeWorkerMetrics drops only that worker on that cell', () => {
    purgeWorkerMetrics(store, 'c1', 'dead:api')
    expect(has('worker', 'requests', { cell: 'c1', worker_id: 'dead:api' })).toBe(false)
    // The same deterministic id on another cell is a different worker.
    expect(has('worker', 'requests', { cell: 'c2', worker_id: 'dead:api' })).toBe(true)
    expect(has('resource', 'instances', { cell: 'c1', id: 'dead:api/MyClass' })).toBe(false)
    expect(has('resource', 'instances', { cell: 'c2', id: 'dead:api/MyClass' })).toBe(true)
    // The team still lives, so its tenant series stay.
    expect(has('tenant', 'cpu_seconds', { tenant_id: 'dead' })).toBe(true)
  })

  it('purgeTeamMetrics drops tenant, worker and owned resource series everywhere', () => {
    purgeTeamMetrics(store, 'dead')
    expect(has('tenant', 'cpu_seconds', { tenant_id: 'dead' })).toBe(false)
    expect(has('worker', 'requests', { worker_id: 'dead:api' })).toBe(false)
    expect(has('resource', 'instances', { id: 'dead:api/MyClass' })).toBe(false)
    expect(has('tenant', 'cpu_seconds', { tenant_id: 'alive' })).toBe(true)
    expect(has('worker', 'requests', { worker_id: 'alive:api' })).toBe(true)
    // A team whose id merely starts with the deleted one survives the sweep.
    expect(has('worker', 'requests', { worker_id: 'dead-b:api' })).toBe(true)
    expect(has('resource', 'instances', { id: 'alive:api/MyClass' })).toBe(true)
  })

  it('attempts every bucket even when one purge fails, then rethrows', () => {
    const original = store.deleteSeries.bind(store)
    store.deleteSeries = (bucket, match) => {
      if (bucket === 'tenant') throw new Error('tenant db locked')
      return original(bucket, match)
    }
    try {
      expect(() => purgeTeamMetrics(store, 'dead')).toThrow('tenant db locked')
    } finally {
      store.deleteSeries = original
    }
    // The tenant failure did not skip the worker and resource sweeps.
    expect(has('tenant', 'cpu_seconds', { tenant_id: 'dead' })).toBe(true)
    expect(has('worker', 'requests', { worker_id: 'dead:api' })).toBe(false)
    expect(has('resource', 'instances', { id: 'dead:api/MyClass' })).toBe(false)
  })

  it('skips unregistered buckets instead of throwing', () => {
    const bare = new MetricsStore(mkdtempSync(join(tmpdir(), 'metrics-purge-bare-')), {
      now: () => NOW,
      log: () => {},
    })
    try {
      expect(() => {
        purgeWorkerMetrics(bare, 'c1', 'dead:api')
        purgeTeamMetrics(bare, 'dead')
      }).not.toThrow()
    } finally {
      bare.close()
    }
  })
})
