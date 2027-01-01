/** Post-deploy TLS audit aggregation and scheduling — no database, no network. */
import { describe, expect, it } from 'vitest'
import {
  createContainerTlsAuditScheduler,
  summarizeContainerTlsAudit,
} from './containerTlsAudit.js'
import type { TlsProbeDeps, TlsProbeRunState } from './tlsVerification.js'

const now = new Date('2026-01-15T12:00:00Z')
const checkedAt = new Date('2026-01-15T12:00:00Z')

const persisted = (over: Record<string, unknown>): TlsProbeRunState =>
  ({
    outcome: 'ok',
    hostname: 'app.example.com',
    status: 'ACTIVE',
    error: null,
    errorKind: null,
    checkedAt,
    certExpiresAt: new Date('2026-04-01T00:00:00Z'),
    actionRequired: false,
    nextRetryAt: null,
    ...over,
  }) as TlsProbeRunState

describe('summarizeContainerTlsAudit', () => {
  it('is ok when every hostname serves a healthy certificate', () => {
    const audit = summarizeContainerTlsAudit([persisted({})], now)
    expect(audit.status).toBe('ok')
    expect(audit.error).toBeNull()
    expect(audit.hostnames[0]).toMatchObject({ status: 'ACTIVE', actionRequired: false })
  })

  it('marks renewal-overdue certificates as actionable evidence', () => {
    const audit = summarizeContainerTlsAudit(
      [persisted({ certExpiresAt: new Date('2026-01-20T00:00:00Z') })],
      now
    )
    expect(audit.status).toBe('failed')
    expect(audit.hostnames[0]?.actionRequired).toBe(true)
    expect(audit.error).toContain('renewal appears overdue')
  })

  it('reports a pending certificate as a failed audit without claiming operator action yet', () => {
    const audit = summarizeContainerTlsAudit(
      [
        persisted({
          outcome: 'failed',
          status: 'PENDING',
          error: 'no certificate issued',
          errorKind: 'no-cert',
          actionRequired: false,
        }),
      ],
      now
    )
    expect(audit.status).toBe('failed')
    expect(audit.hostnames[0]).toMatchObject({ status: 'PENDING', actionRequired: false })
  })

  it('lets concretely broken hostnames outrank inconclusive ones', () => {
    const audit = summarizeContainerTlsAudit(
      [
        {
          outcome: 'unknown',
          hostname: 'unknown.example.com',
          error: 'probe runner error: boom',
          checkedAt,
        },
        persisted({
          outcome: 'failed',
          hostname: 'broken.example.com',
          status: 'FAILED',
          error: 'no certificate issued',
          errorKind: 'no-cert',
          actionRequired: true,
        }),
      ],
      now
    )
    expect(audit.status).toBe('failed')
    expect(audit.error).toBe('no certificate issued')
    expect(audit.hostnames.map((h) => h.status)).toEqual(['UNKNOWN', 'FAILED'])
  })

  it('is unknown when inconclusive evidence is the worst evidence available', () => {
    const audit = summarizeContainerTlsAudit(
      [
        {
          outcome: 'unknown',
          hostname: 'app.example.com',
          error: 'probe runner error: boom',
          checkedAt,
        },
      ],
      now
    )
    expect(audit.status).toBe('unknown')
    expect(audit.error).toBe('probe runner error: boom')
    expect(audit.hostnames[0]?.actionRequired).toBe(false)
  })
})

describe('summarizeContainerTlsAudit with skipped probes', () => {
  it('records a hostname locked by another probe as unknown, not failed', () => {
    const audit = summarizeContainerTlsAudit(
      [{ outcome: 'busy', hostname: 'app.example.com', checkedAt }],
      now
    )
    expect(audit.status).toBe('unknown')
    expect(audit.hostnames[0]).toMatchObject({
      status: 'UNKNOWN',
      actionRequired: false,
      error: expect.stringContaining('in progress'),
    })
  })

  it('records a probe refused for capacity as unknown, not failed', () => {
    const audit = summarizeContainerTlsAudit(
      [
        {
          outcome: 'throttled',
          hostname: 'app.example.com',
          error: 'probe capacity is busy: 4 TLS handshakes are already in flight',
          checkedAt,
        },
      ],
      now
    )
    expect(audit.status).toBe('unknown')
    expect(audit.hostnames[0]).toMatchObject({
      status: 'UNKNOWN',
      actionRequired: false,
      error: expect.stringContaining('capacity'),
    })
  })

  it('uses a recently stored verdict as evidence', () => {
    const audit = summarizeContainerTlsAudit(
      [
        persisted({
          outcome: 'cached',
          status: 'FAILED',
          error: 'no certificate issued',
          errorKind: 'no-cert',
          actionRequired: true,
        }),
      ],
      now
    )
    expect(audit.status).toBe('failed')
    expect(audit.hostnames[0]).toMatchObject({ status: 'FAILED', actionRequired: true })
  })
})

describe('createContainerTlsAuditScheduler', () => {
  const deps = {} as TlsProbeDeps
  const deferred = () => {
    let resolve!: () => void
    const promise = new Promise<void>((r) => (resolve = r))
    return { promise, resolve }
  }
  const tick = () => new Promise((resolve) => setTimeout(resolve, 0))

  it('caps concurrent audits process-wide', async () => {
    const gates = new Map<string, ReturnType<typeof deferred>>()
    let running = 0
    let maxRunning = 0
    const scheduler = createContainerTlsAuditScheduler({
      concurrency: 2,
      run: async (_deps, containerId) => {
        running += 1
        maxRunning = Math.max(maxRunning, running)
        const gate = deferred()
        gates.set(containerId, gate)
        await gate.promise
        running -= 1
      },
    })
    for (let i = 0; i < 5; i += 1) scheduler.schedule(deps, `ctr_${i}`, `dep_${i}`)
    await tick()
    expect(running).toBe(2)
    while (gates.size > 0) {
      for (const [id, gate] of [...gates]) {
        gates.delete(id)
        gate.resolve()
      }
      await tick()
    }
    await scheduler.idle()
    expect(maxRunning).toBe(2)
  })

  it('lets a newer audit supersede a queued one for the same container', async () => {
    const ran: string[] = []
    const first = deferred()
    const scheduler = createContainerTlsAuditScheduler({
      concurrency: 1,
      run: async (_deps, containerId, deploymentId) => {
        ran.push(`${containerId}:${deploymentId}`)
        if (deploymentId === 'dep_1') await first.promise
      },
    })
    scheduler.schedule(deps, 'ctr_a', 'dep_1')
    await tick()
    scheduler.schedule(deps, 'ctr_a', 'dep_2')
    scheduler.schedule(deps, 'ctr_a', 'dep_3')
    first.resolve()
    await scheduler.idle()
    // dep_1 was already running; dep_2 was replaced while queued.
    expect(ran).toEqual(['ctr_a:dep_1', 'ctr_a:dep_3'])
  })

  it('never runs two audits for one container in parallel', async () => {
    let running = 0
    let maxRunning = 0
    const scheduler = createContainerTlsAuditScheduler({
      concurrency: 2,
      run: async () => {
        running += 1
        maxRunning = Math.max(maxRunning, running)
        await tick()
        running -= 1
      },
    })
    scheduler.schedule(deps, 'ctr_a', 'dep_1')
    await Promise.resolve()
    scheduler.schedule(deps, 'ctr_a', 'dep_2')
    await scheduler.idle()
    expect(maxRunning).toBe(1)
  })

  it('contains audit failures', async () => {
    const errors: unknown[] = []
    const original = console.error
    console.error = (...args: unknown[]) => errors.push(args)
    try {
      const scheduler = createContainerTlsAuditScheduler({
        run: async () => {
          throw new Error('database unavailable')
        },
      })
      scheduler.schedule(deps, 'ctr_a', 'dep_1')
      await scheduler.idle()
    } finally {
      console.error = original
    }
    expect(errors).toHaveLength(1)
  })
})
