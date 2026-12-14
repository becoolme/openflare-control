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

/** Fire due timers, then let a round in flight finish: it yields through the
 * real setImmediate. */
async function settle() {
  await vi.advanceTimersByTimeAsync(0)
  for (let i = 0; i < 200; i++) await new Promise<void>((resolve) => setImmediate(resolve))
}

/** Advance the clock `ms` in `step` increments, settling rounds after each. */
async function advance(ms: number, step = 500) {
  for (let t = 0; t < ms; t += step) {
    await vi.advanceTimersByTimeAsync(Math.min(step, ms - t))
    await settle()
  }
}

beforeEach(() => {
  // setImmediate stays real: rounds yield through it.
  vi.useFakeTimers({
    now: 400 * DAY,
    toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'],
  })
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
  it('defers the first round past boot, then runs every interval', async () => {
    const runner = startMetricsRunner({ store, pool, intervalMs: 1000, log })
    expect(maintainSpy).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(0)
    expect(maintainSpy).toHaveBeenCalledTimes(1)
    await advance(2500)
    expect(maintainSpy).toHaveBeenCalledTimes(3)
    runner.stop()
    await advance(5000)
    expect(maintainSpy).toHaveBeenCalledTimes(3)
  })

  it('logs one line per round with per-bucket numbers', async () => {
    const runner = startMetricsRunner({ store, pool, intervalMs: 1000, log })
    await settle()
    await runner.stop()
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
    await advance(3500)
    expect(maintainSpy).toHaveBeenCalledTimes(1)
    release()
    await advance(1000)
    expect(maintainSpy).toHaveBeenCalledTimes(2)
    runner.stop()
  })

  it('keeps running after a round throws', async () => {
    maintainSpy.mockRejectedValueOnce(new Error('boom'))
    const runner = startMetricsRunner({ store, pool, intervalMs: 1000, log })
    await advance(1000)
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
    await advance(1000)
    expect(onRound).toHaveBeenCalledTimes(2)
    const failed = logs.filter(([msg]) => msg.endsWith('failed'))
    expect(failed.map(([msg]) => msg)).toEqual(['metric alerts failed'])
    expect(JSON.stringify(failed[0]![1])).toContain('alerts down')
    runner.stop()
  })

  it('stop waits for the round in flight', async () => {
    let release!: () => void
    const onRound = vi.fn(() => new Promise<void>((resolve) => (release = resolve)))
    const runner = startMetricsRunner({ store, pool, intervalMs: 1000, onRound, log })
    await settle()
    expect(onRound).toHaveBeenCalledTimes(1)
    let stopped = false
    const stopping = runner.stop().then(() => (stopped = true))
    await settle()
    expect(stopped).toBe(false)
    release()
    await stopping
    expect(stopped).toBe(true)
  })

  it('stop aborts a maintain round in flight and skips onRound', async () => {
    let seen: AbortSignal | undefined
    maintainSpy.mockImplementationOnce(
      (_store, opts) =>
        new Promise((_resolve, reject) => {
          seen = opts?.signal
          seen?.addEventListener('abort', () => reject(seen!.reason))
        })
    )
    const onRound = vi.fn(async () => {})
    const runner = startMetricsRunner({ store, pool, intervalMs: 1000, onRound, log })
    await settle()
    expect(seen?.aborted).toBe(false)
    await runner.stop()
    expect(seen?.aborted).toBe(true)
    expect(onRound).not.toHaveBeenCalled()
    expect(logs.map(([msg]) => msg)).toEqual(['metrics maintain aborted for shutdown'])
    await runner.runOnce()
    expect(maintainSpy).toHaveBeenCalledTimes(1)
  })

  it('cleans up series once a day', async () => {
    const runner = startMetricsRunner({ store, pool, intervalMs: H, log })
    await settle()
    await advance(23 * H, H)
    const flags = () => maintainSpy.mock.calls.map(([, opts]) => opts?.seriesCleanup)
    expect(flags()[0]).toBe(true)
    expect(flags().slice(1)).toEqual(Array(23).fill(false))
    await advance(H, H)
    expect(flags().at(-1)).toBe(true)
    runner.stop()
  })

  it('does not stamp daily series cleanup when a bucket has no maintenance report', async () => {
    maintainSpy.mockResolvedValueOnce([])
    const runner = startMetricsRunner({ store, pool, intervalMs: H, log })
    await settle()
    await advance(H, H)
    expect(maintainSpy.mock.calls.map(([, opts]) => opts?.seriesCleanup).slice(0, 2)).toEqual([
      true,
      true,
    ])
    runner.stop()
  })

  it('remembers the last cleanup across restarts', async () => {
    const first = startMetricsRunner({ store, pool, intervalMs: H, log })
    await settle()
    await first.stop()
    const second = startMetricsRunner({ store, pool, intervalMs: H, log })
    await settle()
    await second.stop()
    expect(maintainSpy.mock.calls.map(([, opts]) => opts?.seriesCleanup)).toEqual([true, false])
  })
})
