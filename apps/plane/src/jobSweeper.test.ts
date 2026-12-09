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
})
