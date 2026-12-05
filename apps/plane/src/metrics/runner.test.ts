import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Pool } from 'pg'
import * as maintain from './maintain.js'
import { startMetricsRunner } from './runner.js'
import { MetricsStore } from './store.js'
import { bucketDefaults } from './config.js'
import type { BucketName } from './types.js'

vi.mock('./maintain.js', async (orig) => {
  const actual = await orig<typeof import('./maintain.js')>()
  return { ...actual, maintainStore: vi.fn(actual.maintainStore) }
})

const maintainSpy = vi.mocked(maintain.maintainStore)
const H = 3_600_000
const DAY = 24 * H

let dir: string
let store: MetricsStore
let logs: Array<[string, object | undefined]>
const log = (msg: string, extra?: object) => void logs.push([msg, extra])
const pool = {} as Pool

beforeEach(() => {
  vi.useFakeTimers({ now: 400 * DAY })
  dir = mkdtempSync(join(tmpdir(), 'metrics-runner-'))
  store = new MetricsStore(dir, { log: () => {} })
  for (const [name, opts] of Object.entries(bucketDefaults({}))) {
    store.registerBucket(name as BucketName, opts)
  }
  logs = []
  maintainSpy.mockClear()
})

afterEach(() => {
  vi.useRealTimers()
  store.close()
  rmSync(dir, { recursive: true, force: true })
})

describe('startMetricsRunner', () => {
  it('runs once immediately, then every interval', async () => {
    const runner = startMetricsRunner({ store, pool, intervalMs: 1000, log })
    expect(maintainSpy).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(2500)
    expect(maintainSpy).toHaveBeenCalledTimes(3)
    runner.stop()
    await vi.advanceTimersByTimeAsync(5000)
    expect(maintainSpy).toHaveBeenCalledTimes(3)
  })

  it('logs one line per round with per-bucket numbers', async () => {
    const runner = startMetricsRunner({ store, pool, intervalMs: 1000, log })
    await runner.runOnce()
    runner.stop()
    const line = logs.find(([msg]) => msg === 'metrics maintain')
    expect(line).toBeDefined()
    const buckets = (line![1] as { buckets: Record<string, object> }).buckets
    expect(Object.keys(buckets).sort()).toEqual([
      'cell',
      'container',
      'host',
      'resource',
      'tenant',
      'worker',
    ])
    expect(buckets.worker).toEqual({
      rolled5m: 0,
      rolled1h: 0,
      deleted: 0,
      bytes: expect.any(Number),
    })
  })

  it('skips a round while the previous one is still running', async () => {
    let release!: () => void
    const onRound = vi.fn(() => new Promise<void>((resolve) => (release = resolve)))
    const runner = startMetricsRunner({ store, pool, intervalMs: 1000, onRound, log })
    await vi.advanceTimersByTimeAsync(3500)
    expect(maintainSpy).toHaveBeenCalledTimes(1)
    release()
    await vi.advanceTimersByTimeAsync(1000)
    expect(maintainSpy).toHaveBeenCalledTimes(2)
    runner.stop()
  })

  it('keeps running after a round throws', async () => {
    maintainSpy.mockImplementationOnce(() => {
      throw new Error('boom')
    })
    const runner = startMetricsRunner({ store, pool, intervalMs: 1000, log })
    await vi.advanceTimersByTimeAsync(1000)
    expect(maintainSpy).toHaveBeenCalledTimes(2)
    expect(
      logs.some(
        ([msg, extra]) =>
          msg === 'metrics maintain failed' && JSON.stringify(extra).includes('boom')
      )
    ).toBe(true)
    expect(logs.some(([msg]) => msg === 'metrics maintain')).toBe(true)
    runner.stop()
  })

  it('keeps running after onRound rejects', async () => {
    const onRound = vi
      .fn()
      .mockRejectedValueOnce(new Error('alerts down'))
      .mockResolvedValue(undefined)
    const runner = startMetricsRunner({ store, pool, intervalMs: 1000, onRound, log })
    await vi.advanceTimersByTimeAsync(1000)
    expect(onRound).toHaveBeenCalledTimes(2)
    runner.stop()
  })

  it('cleans up series once a day', async () => {
    const runner = startMetricsRunner({ store, pool, intervalMs: H, log })
    await vi.advanceTimersByTimeAsync(23 * H)
    const flags = () => maintainSpy.mock.calls.map(([, opts]) => opts?.seriesCleanup)
    expect(flags()[0]).toBe(true)
    expect(flags().slice(1)).toEqual(Array(23).fill(false))
    await vi.advanceTimersByTimeAsync(H)
    expect(flags().at(-1)).toBe(true)
    runner.stop()
  })

  it('remembers the last cleanup across restarts', async () => {
    startMetricsRunner({ store, pool, intervalMs: H, log }).stop()
    startMetricsRunner({ store, pool, intervalMs: H, log }).stop()
    expect(maintainSpy.mock.calls.map(([, opts]) => opts?.seriesCleanup)).toEqual([true, false])
  })
})
