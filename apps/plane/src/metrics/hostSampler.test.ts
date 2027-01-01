import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { bucketDefaults } from './config.js'
import { sampleHost, startHostSampler, type ProcReader } from './hostSampler.js'
import { MetricsStore } from './store.js'
import type { BucketName } from './types.js'
import { currentObservabilityContext, type ObservabilityContext } from '../observability.js'

const stat = (idle: number, busy: number) =>
  `cpu  ${busy} 0 0 ${idle} 0 0 0 0 0 0\ncpu0 1 1 1 1 0 0 0 0 0 0\n`
const MEMINFO = 'MemTotal:       8000000 kB\nMemFree: 1 kB\nMemAvailable:   2000000 kB\n'

function fake(files: Record<string, string>, platform: NodeJS.Platform = 'linux'): ProcReader {
  return {
    platform,
    readFile: (p) => files[p] ?? null,
    statfs: (p) => (p === '/' ? { totalBytes: 1000, freeBytes: 250 } : null),
  }
}

const value = (points: ReturnType<typeof sampleHost>['points'], metric: string, mount?: string) =>
  points.find((p) => p.metric === metric && (mount === undefined || p.labels.mount === mount))
    ?.value

describe('sampleHost', () => {
  const files = {
    '/proc/stat': stat(900, 100),
    '/proc/meminfo': MEMINFO,
    '/proc/loadavg': '0.75 1 1 1/1 1\n',
  }

  it('has no cpu on the first round, then the ratio from the idle/total delta', () => {
    const first = sampleHost(fake(files), null, ['/'])
    expect(value(first.points, 'cpu_usage_ratio')).toBeUndefined()
    expect(first.cpu).toEqual({ idle: 900, total: 1000 })

    // +100 idle, +300 busy: 400 total, 100 idle -> 0.75 busy
    const second = sampleHost(fake({ ...files, '/proc/stat': stat(1000, 400) }), first.cpu, ['/'])
    expect(value(second.points, 'cpu_usage_ratio')).toBeCloseTo(0.75)
    expect(second.cpu).toEqual({ idle: 1000, total: 1400 })
  })

  it('emits the host metrics a cell report writes, labelled node=plane', () => {
    const { points } = sampleHost(fake(files), null, ['/', '/missing'])
    expect(value(points, 'mem_total_bytes')).toBe(8000000 * 1024)
    expect(value(points, 'mem_available_bytes')).toBe(2000000 * 1024)
    expect(value(points, 'load1')).toBe(0.75)
    expect(value(points, 'disk_total_bytes', '/')).toBe(1000)
    expect(value(points, 'disk_free_bytes', '/')).toBe(250)
    expect(points.some((p) => p.labels.mount === '/missing')).toBe(false)
    expect(
      points.every(
        (p) => p.labels.node === 'plane' && p.labels.cell === 'plane' && p.kind === 'gauge'
      )
    ).toBe(true)
  })

  it('counts the per-CPU lines of /proc/stat, and omits a count it cannot read', () => {
    const cpuCount = (text: string) =>
      value(sampleHost(fake({ '/proc/stat': text }), null, []).points, 'cpu_count')
    expect(
      cpuCount('cpu  4 0 0 4 0\ncpu0 1 0 0 1 0\ncpu1 1 0 0 1 0\ncpu10 1 0 0 1 0\nintr 1\n')
    ).toBe(3)
    expect(cpuCount('cpu  4 0 0 4 0\n')).toBeUndefined()
  })

  it('writes nothing on a non-linux platform', () => {
    expect(sampleHost(fake(files, 'darwin'), null, ['/'])).toEqual({ points: [], cpu: null })
  })

  it('skips both mem metrics when MemAvailable is missing', () => {
    const { points } = sampleHost(
      fake({ ...files, '/proc/meminfo': 'MemTotal: 8000000 kB\n' }),
      null,
      []
    )
    expect(value(points, 'mem_total_bytes')).toBeUndefined()
    expect(value(points, 'mem_available_bytes')).toBeUndefined()
    expect(value(points, 'load1')).toBe(0.75)
  })

  it('skips unreadable sources and a non-advancing cpu counter', () => {
    const none = sampleHost(fake({}), { idle: 1, total: 2 }, [])
    expect(none).toEqual({ points: [], cpu: null })
    const same = sampleHost(fake(files), { idle: 900, total: 1000 }, [])
    expect(value(same.points, 'cpu_usage_ratio')).toBeUndefined()
  })
})

describe('startHostSampler', () => {
  let dir: string
  let store: MetricsStore
  beforeEach(() => {
    vi.useFakeTimers({ now: 1_000_000 })
    dir = mkdtempSync(join(tmpdir(), 'host-sampler-'))
    store = new MetricsStore(dir, { log: () => {} })
    for (const [name, opts] of Object.entries(bucketDefaults({}))) {
      store.registerBucket(name as BucketName, opts)
    }
  })
  afterEach(() => {
    store.close()
    rmSync(dir, { recursive: true, force: true })
    vi.useRealTimers()
  })

  it('samples immediately and on each interval, then stops', () => {
    let n = 0
    const reader: ProcReader = {
      platform: 'linux',
      // Each read adds 100 idle and 100 busy: a steady 0.5 cpu ratio.
      readFile: (p) => (p === '/proc/stat' ? (n++, stat(100 * n, 100 * n)) : null),
      statfs: () => null,
    }
    const handle = startHostSampler(store, { intervalMs: 1000, mounts: [], reader })
    vi.advanceTimersByTime(2000)
    expect(n).toBe(3)
    handle.stop()
    vi.advanceTimersByTime(5000)
    expect(n).toBe(3)
    const series = store.query('host', {
      metric: 'cpu_usage_ratio',
      from: 1_000_000 - 60_000,
      to: 1_000_000 + 60_000,
      match: { node: 'plane' },
    })
    expect(series).toHaveLength(1)
    const values = series[0]?.points.map((p) => p.v).filter((v) => v !== null)
    expect(values).toEqual([0.5])
  })

  it('never throws out of the timer and gives every tick a fresh job context', () => {
    const contexts: ObservabilityContext[] = []
    const log = vi.fn(() => {
      contexts.push(currentObservabilityContext())
    })
    const reader: ProcReader = {
      platform: 'linux',
      readFile: () => {
        throw new Error('boom')
      },
      statfs: () => null,
    }
    const handle = startHostSampler(store, { intervalMs: 1000, mounts: [], reader, log })
    expect(() => vi.advanceTimersByTime(3000)).not.toThrow()
    expect(log).toHaveBeenCalledTimes(4)
    expect(contexts).toHaveLength(4)
    expect(contexts.every((context) => context.jobName === 'host-sampler')).toBe(true)
    expect(new Set(contexts.map((context) => context.requestId)).size).toBe(4)
    expect(currentObservabilityContext()).toEqual({})
    handle.stop()
  })
})
