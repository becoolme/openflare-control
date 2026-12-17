// @vitest-environment node
import { describe, expect, it } from 'vitest'
// @ts-expect-error runtime server helper is plain JavaScript
import { runPreUpgradeBackup } from '../server/preUpgradeBackup.mjs'

const baseOptions = {
  planeUrl: 'http://plane.test',
  adminToken: 'test-token',
}

const jsonResponse = (value: unknown, status = 200) =>
  new Response(JSON.stringify(value), {
    status,
    headers: { 'content-type': 'application/json' },
  })

const pending503 = (onCancel: () => void) =>
  new Response(
    new ReadableStream({
      cancel() {
        onCancel()
      },
    }),
    { status: 503 }
  )

describe('runPreUpgradeBackup', () => {
  it('returns a failed backup when the enqueue fetch hangs', async () => {
    let signal: AbortSignal | undefined
    const fetchImpl = (_url: string, init: RequestInit) => {
      signal = init.signal ?? undefined
      return new Promise<Response>(() => {})
    }
    const started = Date.now()
    const result = await runPreUpgradeBackup({
      ...baseOptions,
      fetchImpl,
      enqueueTimeoutMs: 20,
      deadlineMs: 5_000,
    })
    expect(result.ok).toBe(false)
    expect(result.error).toMatch(/enqueue failed: timed out after 20ms/)
    expect(Date.now() - started).toBeLessThan(500)
    expect(signal?.aborted).toBe(true)
  })

  it('returns a failed backup when the enqueue response body stalls', async () => {
    const fetchImpl = () =>
      Promise.resolve(
        new Response(
          new ReadableStream({
            start() {},
          }),
          { status: 200 }
        )
      )
    const started = Date.now()
    const result = await runPreUpgradeBackup({
      ...baseOptions,
      fetchImpl,
      enqueueTimeoutMs: 20,
      deadlineMs: 5_000,
    })
    expect(result.ok).toBe(false)
    expect(result.error).toMatch(/enqueue failed: timed out after 20ms/)
    expect(Date.now() - started).toBeLessThan(500)
  })

  it('cancels every non-OK poll body and keeps polling until the job is done', async () => {
    let polls = 0
    let cancelled = 0
    const fetchImpl = async (url: string) => {
      if (url === `${baseOptions.planeUrl}/api/v1/backups`) {
        return jsonResponse({ data: { id: 'backup-1' } })
      }
      polls += 1
      if (polls <= 2) return pending503(() => (cancelled += 1))
      return jsonResponse({
        data: { backup: { id: 'backup-1', status: 'done' } },
      })
    }
    const result = await runPreUpgradeBackup({
      ...baseOptions,
      fetchImpl,
      pollIntervalMs: 1,
      deadlineMs: 5_000,
    })
    expect(polls).toBe(3)
    expect(cancelled).toBe(2)
    expect(result).toMatchObject({ ok: true, job: { id: 'backup-1', status: 'done' } })
  })

  it('reports a failed job after cancelling an earlier 503 poll body', async () => {
    let polls = 0
    let cancelled = 0
    const fetchImpl = async (url: string) => {
      if (url === `${baseOptions.planeUrl}/api/v1/backups`) {
        return jsonResponse({ data: { id: 'backup-1' } })
      }
      polls += 1
      if (polls === 1) return pending503(() => (cancelled += 1))
      return jsonResponse({
        data: { backup: { id: 'backup-1', status: 'failed', error: 'disk full' } },
      })
    }
    const result = await runPreUpgradeBackup({
      ...baseOptions,
      fetchImpl,
      pollIntervalMs: 1,
      deadlineMs: 5_000,
    })
    expect(polls).toBe(2)
    expect(cancelled).toBe(1)
    expect(result).toEqual({ ok: false, error: 'pre-upgrade backup failed: disk full' })
  })

  it('times out after 503 polls, cancelling each response body', async () => {
    let polls = 0
    let cancelled = 0
    const fetchImpl = async (url: string) => {
      if (url === `${baseOptions.planeUrl}/api/v1/backups`) {
        return jsonResponse({ data: { id: 'backup-1' } })
      }
      polls += 1
      return pending503(() => (cancelled += 1))
    }
    const result = await runPreUpgradeBackup({
      ...baseOptions,
      fetchImpl,
      pollIntervalMs: 2,
      deadlineMs: 30,
    })
    expect(result).toEqual({ ok: false, error: 'pre-upgrade backup timed out after 8 minutes' })
    expect(polls).toBeGreaterThan(0)
    expect(cancelled).toBe(polls)
  })

  it('treats a hung poll like a non-OK poll and keeps polling', async () => {
    let polls = 0
    let firstSignal: AbortSignal | undefined
    const fetchImpl = (url: string, init: RequestInit) => {
      if (url === `${baseOptions.planeUrl}/api/v1/backups`) {
        return Promise.resolve(jsonResponse({ data: { id: 'backup-1' } }))
      }
      polls += 1
      if (polls === 1) {
        firstSignal = init.signal ?? undefined
        return new Promise<Response>(() => {})
      }
      return Promise.resolve(jsonResponse({ data: { backup: { id: 'backup-1', status: 'done' } } }))
    }
    const result = await runPreUpgradeBackup({
      ...baseOptions,
      fetchImpl,
      pollTimeoutMs: 10,
      pollIntervalMs: 1,
      deadlineMs: 5_000,
    })
    expect(polls).toBe(2)
    expect(firstSignal?.aborted).toBe(true)
    expect(result).toMatchObject({ ok: true, job: { status: 'done' } })
  })

  it('treats a stalled poll body like a non-OK poll and keeps polling', async () => {
    let polls = 0
    const fetchImpl = (url: string) => {
      if (url === `${baseOptions.planeUrl}/api/v1/backups`) {
        return Promise.resolve(jsonResponse({ data: { id: 'backup-1' } }))
      }
      polls += 1
      if (polls === 1) {
        return Promise.resolve(
          new Response(
            new ReadableStream({
              start() {},
            }),
            { status: 200 }
          )
        )
      }
      return Promise.resolve(jsonResponse({ data: { backup: { status: 'done' } } }))
    }
    const result = await runPreUpgradeBackup({
      ...baseOptions,
      fetchImpl,
      pollTimeoutMs: 10,
      pollIntervalMs: 1,
      deadlineMs: 5_000,
    })
    expect(polls).toBe(2)
    expect(result).toMatchObject({ ok: true, job: { status: 'done' } })
  })

  it('caps a hung poll by the remaining deadline instead of the poll timeout', async () => {
    let polls = 0
    const fetchImpl = (url: string) => {
      if (url === `${baseOptions.planeUrl}/api/v1/backups`) {
        return Promise.resolve(jsonResponse({ data: { id: 'backup-1' } }))
      }
      polls += 1
      return new Promise<Response>(() => {})
    }
    const started = Date.now()
    const result = await runPreUpgradeBackup({
      ...baseOptions,
      fetchImpl,
      pollTimeoutMs: 10_000,
      pollIntervalMs: 1,
      deadlineMs: 30,
    })
    expect(result).toEqual({ ok: false, error: 'pre-upgrade backup timed out after 8 minutes' })
    expect(Date.now() - started).toBeLessThan(500)
    expect(polls).toBe(1)
  })
})
