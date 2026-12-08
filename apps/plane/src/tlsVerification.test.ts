/** Pure state-machine and wire-mapping tests — no database, no network. */
import { describe, expect, it } from 'vitest'
import { classifyProbeOutcome, mapTlsWireFields } from './tlsVerification.js'
import type { TlsProbeResult } from './tlsProbe.js'

const now = new Date('2026-01-15T12:00:00Z')
const windowMs = 30 * 60_000
const recentVerify = new Date(now.getTime() - 5 * 60_000)
const oldVerify = new Date(now.getTime() - 60 * 60_000)

const failure = (kind: string): TlsProbeResult => ({
  ok: false,
  kind: kind as never,
  error: `${kind} detail`,
  certExpiresAt: null,
})

const success: TlsProbeResult = { ok: true, certExpiresAt: new Date('2026-04-01T00:00:00Z') }

function classify(
  result: TlsProbeResult,
  verifiedAt: Date | null,
  priorStatus: string | null = null
) {
  return classifyProbeOutcome({ result, verifiedAt, priorStatus, now, pendingWindowMs: windowMs })
}

describe('classifyProbeOutcome', () => {
  it('maps a passing probe to ACTIVE with the observed expiry', () => {
    const verdict = classify(success, recentVerify)
    expect(verdict).toEqual({
      status: 'ACTIVE',
      error: null,
      errorKind: null,
      certExpiresAt: new Date('2026-04-01T00:00:00Z'),
    })
  })

  it('maps infrastructure-consistent failures inside the grace window to PENDING', () => {
    for (const kind of ['dns', 'connect', 'timeout', 'no-cert']) {
      const verdict = classify(failure(kind), recentVerify)
      expect(verdict.status, kind).toBe('PENDING')
      expect(verdict.errorKind).toBe(kind)
      expect(verdict.error).toBe(`${kind} detail`)
    }
  })

  it('maps the same failures outside the grace window to FAILED', () => {
    for (const kind of ['dns', 'connect', 'timeout', 'no-cert']) {
      expect(classify(failure(kind), oldVerify).status, kind).toBe('FAILED')
    }
  })

  it('never returns to PENDING once a valid certificate was observed', () => {
    for (const kind of ['dns', 'connect', 'timeout', 'no-cert']) {
      expect(classify(failure(kind), recentVerify, 'ACTIVE').status, kind).toBe('FAILED')
    }
  })

  it('fails concrete certificate problems immediately, even inside the window', () => {
    for (const kind of ['cert-expired', 'cert-mismatch', 'cert-untrusted', 'tls', 'other']) {
      expect(classify(failure(kind), recentVerify).status, kind).toBe('FAILED')
    }
  })

  it('treats a missing verified_at as outside the grace window', () => {
    expect(classify(failure('no-cert'), null).status).toBe('FAILED')
  })

  it('keeps the observed certificate expiry even on failure', () => {
    const expiry = new Date('2026-02-01T00:00:00Z')
    const verdict = classify({ ...failure('cert-mismatch'), certExpiresAt: expiry }, recentVerify)
    expect(verdict.certExpiresAt?.toISOString()).toBe(expiry.toISOString())
  })

  it('honors the exact grace window boundary', () => {
    const edge = new Date(now.getTime() - windowMs)
    expect(classify(failure('no-cert'), edge).status).toBe('FAILED')
    expect(classify(failure('no-cert'), new Date(edge.getTime() + 1)).status).toBe('PENDING')
  })
})

describe('mapTlsWireFields', () => {
  it('serializes nothing for never-probed rows — absence IS the untested state', () => {
    expect(mapTlsWireFields({}, 600_000)).toEqual({})
    expect(
      mapTlsWireFields(
        {
          tls_status: null,
          tls_error: null,
          tls_error_kind: null,
          tls_checked_at: null,
          cert_expires_at: null,
        },
        600_000
      )
    ).toEqual({})
  })

  it('serializes probed rows with iso timestamps', () => {
    const checked = new Date('2026-01-15T11:59:00Z')
    const expiry = new Date('2026-04-01T00:00:00Z')
    expect(
      mapTlsWireFields(
        {
          tls_status: 'ACTIVE',
          tls_error: null,
          tls_error_kind: null,
          tls_checked_at: checked,
          cert_expires_at: expiry,
        },
        600_000,
        now
      )
    ).toEqual({
      tlsStatus: 'ACTIVE',
      tlsError: null,
      tlsErrorKind: null,
      tlsCheckedAt: checked.toISOString(),
      certExpiresAt: expiry.toISOString(),
      tlsActionRequired: false,
      tlsNextRetryAt: null,
      tlsStale: false,
    })
  })

  it('serializes the action marker and next automatic retry', () => {
    const checked = new Date('2026-01-15T11:59:00Z')
    const retry = new Date('2026-01-15T12:09:00Z')
    expect(
      mapTlsWireFields(
        {
          tls_status: 'FAILED',
          tls_error: 'no certificate issued',
          tls_error_kind: 'no-cert',
          tls_checked_at: checked,
          tls_action_required: true,
          tls_next_retry_at: retry,
        },
        600_000,
        now
      )
    ).toMatchObject({
      tlsStatus: 'FAILED',
      tlsActionRequired: true,
      tlsNextRetryAt: retry.toISOString(),
    })
  })

  it('derives action-required for rows written before the marker column existed', () => {
    expect(
      mapTlsWireFields(
        { tls_status: 'FAILED', tls_checked_at: new Date('2026-01-15T11:59:00Z') },
        600_000,
        now
      ).tlsActionRequired
    ).toBe(true)
    expect(
      mapTlsWireFields(
        { tls_status: 'PENDING', tls_checked_at: new Date('2026-01-15T11:59:00Z') },
        600_000,
        now
      ).tlsActionRequired
    ).toBe(false)
  })

  it('flags staleness only beyond three sweep intervals', () => {
    const row = { tls_status: 'ACTIVE', tls_checked_at: new Date(now.getTime() - 31 * 60_000) }
    expect(mapTlsWireFields(row, 600_000, now).tlsStale).toBe(true)
    const fresh = { tls_status: 'ACTIVE', tls_checked_at: new Date(now.getTime() - 29 * 60_000) }
    expect(mapTlsWireFields(fresh, 600_000, now).tlsStale).toBe(false)
  })

  it('never claims staleness when the sweep is disabled', () => {
    const row = { tls_status: 'ACTIVE', tls_checked_at: new Date(now.getTime() - 86_400_000) }
    expect(mapTlsWireFields(row, 0, now).tlsStale).toBeUndefined()
    expect(mapTlsWireFields(row, undefined, now).tlsStale).toBeUndefined()
  })
})
