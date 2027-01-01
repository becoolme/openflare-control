import { describe, expect, it } from 'vitest'
import type { OfStorePublicationDetail } from 'openflare-control'
import {
  activationAckTimeoutMs,
  activationPublicationView,
  classifyActivationPublication,
  DEFAULT_ACTIVATION_ACK_TIMEOUT_MS,
  describeActivationFailure,
  MAX_ACTIVATION_ACK_TIMEOUT_MS,
  waitForActivationAck,
} from './workerActivationAck.js'

const publication = (overrides: Partial<OfStorePublicationDetail>): OfStorePublicationDetail =>
  ({
    id: 'pub-1',
    cellId: 'cell',
    revision: 7,
    payloadDigest: 'a'.repeat(64),
    envelopeDigest: 'b'.repeat(64),
    clusterId: 'cell',
    envelope: {},
    publishedById: null,
    publishedBySource: 'USER',
    issuedAt: new Date(0),
    expiresAt: new Date(3_600_000),
    workerId: 'team:w',
    versionId: 'v2',
    cause: 'ACTIVATE',
    ackStatus: 'PENDING',
    ackedAt: null,
    ackRevision: null,
    ackEnvelopeDigest: null,
    ackReason: null,
    ackTenantFailures: null,
    ...overrides,
  }) as OfStorePublicationDetail

describe('activation publication ACK classification', () => {
  it('treats only APPLIED without a failure targeting the Worker as applied', () => {
    expect(
      classifyActivationPublication(publication({ ackStatus: 'APPLIED' }), 'team', 'team:w').state
    ).toBe('applied')
    expect(
      classifyActivationPublication(
        publication({
          ackStatus: 'APPLIED',
          ackTenantFailures: [
            { tenant: 'team', workerIds: ['team:w'], code: 'bundle-unavailable' },
          ],
        }),
        'team',
        'team:w'
      )
    ).toMatchObject({ state: 'rejected', failures: [{ code: 'bundle-unavailable' }] })
  })

  it('rejects PARTIAL tenant failures and surfaces bounded failure detail', () => {
    const result = classifyActivationPublication(
      publication({
        ackStatus: 'PARTIAL',
        ackReason: 'tenant-failed',
        ackTenantFailures: [
          {
            tenant: 'team',
            code: 'bundle-unavailable',
            detail: 'artifact: artifact digest mismatch',
          },
        ],
      }),
      'team',
      'team:w'
    )
    expect(result.state).toBe('rejected')
    expect(result.ackStatus).toBe('PARTIAL')
    expect(result.failures).toEqual([
      {
        tenant: 'team',
        code: 'bundle-unavailable',
        detail: 'artifact: artifact digest mismatch',
      },
    ])
    const message = describeActivationFailure('v2', 7, result)
    expect(message).toContain('bundle-unavailable')
    expect(message).toContain('artifact: artifact digest mismatch')
  })

  it('keeps non-terminal ACKs pending and rejects terminal failures', () => {
    expect(classifyActivationPublication(publication({}), 'team', 'team:w').state).toBe('pending')
    expect(
      classifyActivationPublication(publication({ ackStatus: 'ACKED' }), 'team', 'team:w').state
    ).toBe('pending')
    for (const ackStatus of ['REJECTED', 'EXPIRED', 'SUPERSEDED'] as const) {
      expect(
        classifyActivationPublication(publication({ ackStatus }), 'team', 'team:w').state
      ).toBe('rejected')
    }
  })

  it('keeps a rollout PARTIAL pending even when it carries older failures', () => {
    for (const ackTenantFailures of [
      null,
      [{ tenant: 'team', workerIds: ['team:w'], code: 'bundle-unavailable' }],
    ]) {
      expect(
        classifyActivationPublication(
          publication({
            ackStatus: 'PARTIAL',
            ackReason: 'pods-not-applied:pod-0,pod-1',
            ackTenantFailures,
          }),
          'team',
          'team:w'
        )
      ).toMatchObject({ state: 'pending', reasonCode: 'pods-not-applied' })
    }
    expect(
      classifyActivationPublication(publication({ ackStatus: 'PARTIAL' }), 'team', 'team:w').state
    ).toBe('pending')
  })

  it('confirms the activation when only other Workers failed on a fully loaded cell', () => {
    const classify = (ackTenantFailures: OfStorePublicationDetail['ackTenantFailures']) =>
      classifyActivationPublication(
        publication({ ackStatus: 'PARTIAL', ackReason: 'tenant-failed', ackTenantFailures }),
        'team',
        'team:w'
      ).state
    expect(
      classify([
        { tenant: 'other', code: 'bundle-unavailable' },
        { tenant: 'team', workerIds: ['team:other'], code: 'bundle-unavailable' },
      ])
    ).toBe('applied')
    // Nothing reported, or a report at the wire caps, cannot prove success.
    expect(classify(null)).toBe('pending')
    expect(
      classify(
        Array.from({ length: 128 }, (_, i) => ({ tenant: `other-${i}`, code: 'config-load' }))
      )
    ).toBe('pending')
    expect(
      classify([
        {
          tenant: 'team',
          workerIds: Array.from({ length: 64 }, (_, i) => `team:other-${i}`),
          code: 'config-load',
        },
      ])
    ).toBe('pending')
  })

  it('ignores failures for other tenants or workers and whitelists ack reasons', () => {
    expect(
      classifyActivationPublication(
        publication({
          ackStatus: 'APPLIED',
          ackTenantFailures: [
            { tenant: 'other', code: 'bundle-unavailable' },
            { tenant: 'team', workerIds: ['team:other'], code: 'bundle-unavailable' },
          ],
        }),
        'team',
        'team:w'
      ).state
    ).toBe('applied')
    expect(
      classifyActivationPublication(
        publication({ ackStatus: 'REJECTED', ackReason: 'signature-or-key' }),
        'team',
        'team:w'
      ).reasonCode
    ).toBe('signature-or-key')
    expect(
      classifyActivationPublication(
        publication({ ackStatus: 'REJECTED', ackReason: 'arbitrary cell text' }),
        'team',
        'team:w'
      ).reasonCode
    ).toBeNull()
  })

  it('fails closed on a malformed worker list rather than reporting success', () => {
    expect(
      classifyActivationPublication(
        publication({
          ackStatus: 'PARTIAL',
          ackTenantFailures: [
            { tenant: 'team', workerIds: 'team:w' as never, code: 'bundle-unavailable' },
          ],
        }),
        'team',
        'team:w'
      ).state
    ).toBe('rejected')
  })
})

describe('bounded activation ACK wait', () => {
  it('clamps the configured wait and defaults on non-finite input', () => {
    expect(activationAckTimeoutMs(undefined)).toBe(DEFAULT_ACTIVATION_ACK_TIMEOUT_MS)
    expect(activationAckTimeoutMs(Number.NaN)).toBe(DEFAULT_ACTIVATION_ACK_TIMEOUT_MS)
    expect(activationAckTimeoutMs(-5)).toBe(0)
    expect(activationAckTimeoutMs(MAX_ACTIVATION_ACK_TIMEOUT_MS * 10)).toBe(
      MAX_ACTIVATION_ACK_TIMEOUT_MS
    )
    expect(activationAckTimeoutMs(123.9)).toBe(123)
  })

  it('poll-returns a fast APPLIED ACK in one call', async () => {
    const store = {
      findPublication: async () => publication({ ackStatus: 'APPLIED' }),
    }
    const outcome = await waitForActivationAck(store, 'cell', 7, 'team', 'team:w', {
      timeoutMs: 50,
    })
    expect(outcome.classification.state).toBe('applied')
  })

  it('polls until the cell acknowledges, then stops', async () => {
    const statuses = ['PENDING', 'ACKED', 'APPLIED'] as const
    let reads = 0
    const store = {
      findPublication: async () => publication({ ackStatus: statuses[reads++] ?? 'APPLIED' }),
    }
    const outcome = await waitForActivationAck(store, 'cell', 7, 'team', 'team:w', {
      timeoutMs: 500,
      initialDelayMs: 1,
      maxDelayMs: 2,
    })
    expect(outcome.classification.state).toBe('applied')
    expect(reads).toBe(3)
  })

  it('returns pending within the bounded wait when no ACK arrives', async () => {
    const store = { findPublication: async () => publication({ ackStatus: 'PENDING' }) }
    const started = Date.now()
    const outcome = await waitForActivationAck(store, 'cell', 7, 'team', 'team:w', {
      timeoutMs: 30,
      initialDelayMs: 5,
      maxDelayMs: 10,
    })
    expect(outcome.classification.state).toBe('pending')
    expect(Date.now() - started).toBeLessThan(1_000)
  })

  it('stops promptly when the request is aborted', async () => {
    const controller = new AbortController()
    const store = {
      findPublication: async () => {
        controller.abort()
        return publication({ ackStatus: 'PENDING' })
      },
    }
    const started = Date.now()
    const outcome = await waitForActivationAck(store, 'cell', 7, 'team', 'team:w', {
      timeoutMs: 5_000,
      signal: controller.signal,
    })
    expect(outcome.classification.state).toBe('pending')
    expect(Date.now() - started).toBeLessThan(500)
  })

  it('projects only failures targeting the Worker and sanitizes reasons', () => {
    expect(
      activationPublicationView(
        publication({
          ackStatus: 'PARTIAL',
          ackReason: 'tenant-failed',
          ackTenantFailures: [
            {
              tenant: 'team',
              code: 'bundle-unavailable',
              detail: 'artifact: artifact digest mismatch',
            },
            { tenant: 'team', workerIds: ['team:other'], code: 'signature-or-key' },
            { tenant: 'other', code: 'config-load' },
          ],
        }),
        'team',
        'team:w'
      )
    ).toEqual({
      revision: 7,
      ackStatus: 'PARTIAL',
      ackReason: 'tenant-failed',
      ackTenantFailures: [
        {
          tenant: 'team',
          code: 'bundle-unavailable',
          detail: 'artifact: artifact digest mismatch',
        },
      ],
    })
  })
})
