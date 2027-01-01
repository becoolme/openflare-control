import { describe, expect, it, vi } from 'vitest'
import type { Pool } from 'pg'
import { startJobSweeper } from './jobSweeper.js'
import { currentObservabilityContext, type ObservabilityContext } from './observability.js'

describe('startJobSweeper', () => {
  it('logs a failed sweep instead of throwing and keeps ticking on its interval', async () => {
    vi.useFakeTimers()
    try {
      const connect = vi.fn(async () => {
        throw new Error('database unavailable')
      })
      const query = vi.fn(async () => {
        throw new Error('database unavailable')
      })
      const pool = { connect, query } as unknown as Pool
      const contexts: ObservabilityContext[] = []
      const log = vi.fn(() => {
        contexts.push(currentObservabilityContext())
      })
      const sweeper = startJobSweeper({ pool, intervalMs: 1_000, log })
      await sweeper.firstSweep
      expect(log).toHaveBeenCalledWith(expect.stringContaining('job sweep failed'))
      expect(contexts[0]).toMatchObject({ jobName: 'job-sweeper' })
      expect(contexts[0]?.requestId).toMatch(/^[0-9a-f]{24}$/)
      const calls = log.mock.calls.length
      await vi.advanceTimersByTimeAsync(1_000)
      expect(log.mock.calls.length).toBeGreaterThan(calls)
      expect(new Set(contexts.map((context) => context.requestId)).size).toBe(contexts.length)
      expect(currentObservabilityContext()).toEqual({})
      sweeper.stop()
      const stoppedAt = log.mock.calls.length
      await vi.advanceTimersByTimeAsync(5_000)
      expect(log.mock.calls.length).toBe(stoppedAt)
    } finally {
      vi.useRealTimers()
    }
  })

  it('skips the sweep body when the run guard skips the tick', async () => {
    const query = vi.fn(async () => ({ rows: [] }))
    const pool = { connect: vi.fn(async () => ({})), query } as unknown as Pool
    const guardNames: string[] = []
    const runGuard = async <T>(name: string, _work: () => Promise<T>): Promise<T | undefined> => {
      guardNames.push(name)
      return undefined
    }
    const sweeper = startJobSweeper({ pool, intervalMs: 0, log: vi.fn(), runGuard })
    await sweeper.firstSweep
    expect(guardNames).toEqual(['job-sweeper'])
    expect(query).not.toHaveBeenCalled()
    sweeper.stop()
  })

  it('runs the sweep body through a passthrough guard', async () => {
    const query = vi.fn(async () => {
      throw new Error('database unavailable')
    })
    const pool = { connect: vi.fn(async () => ({})), query } as unknown as Pool
    const log = vi.fn()
    const runGuard = async <T>(_name: string, work: () => Promise<T>): Promise<T | undefined> => {
      await work()
      return undefined
    }
    const sweeper = startJobSweeper({ pool, intervalMs: 0, log, runGuard })
    await sweeper.firstSweep
    expect(log).toHaveBeenCalledWith(expect.stringContaining('job sweep failed'))
    sweeper.stop()
  })
})
