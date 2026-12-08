/** Pure post-deploy TLS audit aggregation — no database, no network. */
import { describe, expect, it } from 'vitest'
import { summarizeContainerTlsAudit } from './containerTlsAudit.js'
import type { TlsProbeRunState } from './tlsVerification.js'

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
