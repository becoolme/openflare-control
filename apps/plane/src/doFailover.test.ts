import { describe, expect, it } from 'vitest'
import {
  doFailoverFenceClassesFromPublication,
  doFailoverFenceFailure,
  doFailoverIdForIdempotencyKey,
  doFailoverMoveId,
  parseDoFailoverFenceDone,
  DO_FAILOVER_FENCE_HELD_ELSEWHERE,
  DO_FAILOVER_ID_RE,
} from './doFailover.js'

describe('parseDoFailoverFenceDone', () => {
  const fenced = { fencedEpoch: 4, targetEpoch: 5, alreadyFenced: false, noRecord: false }

  it('accepts a new fence, a repeated fence and an absent record', () => {
    expect(parseDoFailoverFenceDone(fenced)).toEqual(fenced)
    expect(parseDoFailoverFenceDone({ ...fenced, alreadyFenced: true })).toEqual({
      ...fenced,
      alreadyFenced: true,
    })
    expect(
      parseDoFailoverFenceDone({
        fencedEpoch: 0,
        targetEpoch: 1,
        alreadyFenced: false,
        noRecord: false,
      })
    ).not.toBeNull()
    const none = { fencedEpoch: null, targetEpoch: null, alreadyFenced: false, noRecord: true }
    expect(parseDoFailoverFenceDone(none)).toEqual(none)
  })

  it('rejects anything that is not exactly the documented shape', () => {
    for (const bad of [
      null,
      [],
      'done',
      {},
      { ...fenced, extra: 1 },
      { fencedEpoch: 4, targetEpoch: 5, alreadyFenced: false },
      { ...fenced, targetEpoch: 6 },
      { ...fenced, targetEpoch: 4 },
      { ...fenced, fencedEpoch: -1, targetEpoch: 0 },
      { ...fenced, fencedEpoch: 1.5, targetEpoch: 2.5 },
      { ...fenced, fencedEpoch: '4' },
      { ...fenced, fencedEpoch: null },
      { ...fenced, alreadyFenced: 'no' },
      { fencedEpoch: 4, targetEpoch: 5, alreadyFenced: false, noRecord: true },
      { fencedEpoch: null, targetEpoch: null, alreadyFenced: true, noRecord: true },
      { ...fenced, fencedEpoch: Number.MAX_SAFE_INTEGER, targetEpoch: Number.MAX_SAFE_INTEGER + 1 },
    ]) {
      expect(parseDoFailoverFenceDone(bad), JSON.stringify(bad)).toBeNull()
    }
  })
})

describe('doFailoverFenceFailure', () => {
  it('reports expiry, typed cell answers and cell refusals', () => {
    expect(doFailoverFenceFailure({ status: 'EXPIRED', error: null })).toMatch(/^expired: /)
    expect(
      doFailoverFenceFailure({ status: 'FAILED', error: 'store: object store unavailable' })
    ).toBe('store: object store unavailable')
    expect(
      doFailoverFenceFailure({
        status: 'FAILED',
        error: 'precondition: record is held by another cell',
      })
    ).toBe(DO_FAILOVER_FENCE_HELD_ELSEWHERE)
    expect(doFailoverFenceFailure({ status: 'FAILED', error: 'worker.undeployed' })).toBe(
      'rejected: worker.undeployed'
    )
    expect(doFailoverFenceFailure({ status: 'FAILED', error: 'internal:\nboom' })).toBe(
      'internal: boom'
    )
    expect(doFailoverFenceFailure({ status: 'FAILED', error: null })).toBe('internal: fence failed')
    const long = doFailoverFenceFailure({ status: 'FAILED', error: 'x'.repeat(5000) })
    expect(long.length).toBeLessThanOrEqual('rejected: '.length + 512)
  })
})

describe('doFailoverFenceClassesFromPublication', () => {
  const classes = [
    { className: 'Lobby', uniqueKey: 'a'.repeat(64) },
    { className: 'Room', uniqueKey: 'b'.repeat(64) },
  ]
  const envelope = {
    payload: {
      tenants: [
        {
          tenantId: 'team',
          workers: [
            { workerId: 'team:api', durableObjectClasses: classes },
            { workerId: 'team:web' },
          ],
        },
      ],
    },
  }
  const input = {
    cause: 'WORKER_MOVE_TARGET:wmv_one',
    expectedCause: 'WORKER_MOVE_TARGET:wmv_one',
    ackStatus: 'PARTIAL',
    ackReason: 'tenant-failed',
    ackTenantFailures: [
      { tenant: 'team', code: 'launch-failed', detail: 'do-placement-unavailable' },
    ],
    envelope,
    teamId: 'team',
    workerId: 'team:api',
  }

  it('returns the classes in the intended publication for an attributed lease wait', () => {
    expect(doFailoverFenceClassesFromPublication(input)).toEqual(classes)
    expect(
      doFailoverFenceClassesFromPublication({
        ...input,
        ackTenantFailures: [
          {
            tenant: 'team',
            workerIds: ['team:api'],
            code: 'launch-failed',
            detail: 'do-placement-unavailable',
          },
        ],
      })
    ).toEqual(classes)
  })

  it('ignores partials and failures that are not tied to the intended publication and worker', () => {
    const variations = [
      { ...input, cause: 'DEPLOY' },
      { ...input, ackStatus: 'APPLIED' },
      { ...input, ackReason: 'pods-not-applied:pod-1' },
      {
        ...input,
        ackTenantFailures: [
          { tenant: 'team', code: 'bundle-unavailable', detail: 'do-placement-unavailable' },
        ],
      },
      {
        ...input,
        ackTenantFailures: [{ tenant: 'team', code: 'launch-failed', detail: 'lease held' }],
      },
      {
        ...input,
        ackTenantFailures: [
          {
            tenant: 'team',
            workerIds: ['team:api'],
            code: 'launch-failed',
            detail: ' do-placement-unavailable ',
          },
        ],
      },
      {
        ...input,
        ackTenantFailures: [
          { tenant: 'other', code: 'launch-failed', detail: 'do-placement-unavailable' },
        ],
      },
      {
        ...input,
        ackTenantFailures: [
          {
            tenant: 'team',
            workerIds: ['team:other'],
            code: 'launch-failed',
            detail: 'do-placement-unavailable',
          },
        ],
      },
      { ...input, workerId: 'team:web' },
    ]
    for (const variation of variations) {
      expect(doFailoverFenceClassesFromPublication(variation), JSON.stringify(variation)).toEqual(
        []
      )
    }
  })

  it('fails closed for malformed or ambiguous class evidence in the signed publication', () => {
    const withClasses = (value: unknown) => ({
      payload: {
        tenants: [
          {
            tenantId: 'team',
            workers: [{ workerId: 'team:api', durableObjectClasses: value }],
          },
        ],
      },
    })
    for (const value of [
      [{ className: 'Lobby', uniqueKey: 'a'.repeat(63) }],
      [
        { className: 'Lobby', uniqueKey: 'a'.repeat(64) },
        { className: 'Lobby', uniqueKey: 'b'.repeat(64) },
      ],
      [
        { className: 'Lobby', uniqueKey: 'a'.repeat(64) },
        { className: 'Room', uniqueKey: 'a'.repeat(64) },
      ],
    ]) {
      expect(
        doFailoverFenceClassesFromPublication({ ...input, envelope: withClasses(value) }),
        JSON.stringify(value)
      ).toEqual([])
    }
  })

  it('fails closed for an unattributed tenant-wide failure when several workers own classes', () => {
    const ambiguous = {
      payload: {
        tenants: [
          {
            tenantId: 'team',
            workers: [
              { workerId: 'team:api', durableObjectClasses: classes },
              {
                workerId: 'team:other',
                durableObjectClasses: [{ className: 'Other', uniqueKey: 'c'.repeat(64) }],
              },
            ],
          },
        ],
      },
    }
    expect(doFailoverFenceClassesFromPublication({ ...input, envelope: ambiguous })).toEqual([])
    expect(
      doFailoverFenceClassesFromPublication({
        ...input,
        envelope: ambiguous,
        ackTenantFailures: [
          {
            tenant: 'team',
            workerIds: ['team:api'],
            code: 'launch-failed',
            detail: 'do-placement-unavailable',
          },
        ],
      })
    ).toEqual(classes)
  })
})

describe('failover ids', () => {
  it('derives stable ids from an idempotency key', () => {
    const a = doFailoverIdForIdempotencyKey('team:api', 'k1')
    expect(a).toMatch(DO_FAILOVER_ID_RE)
    expect(doFailoverIdForIdempotencyKey('team:api', 'k1')).toBe(a)
    expect(doFailoverIdForIdempotencyKey('team:api', 'k2')).not.toBe(a)
    expect(doFailoverIdForIdempotencyKey('team:web', 'k1')).not.toBe(a)
    expect(doFailoverMoveId('team:api', a)).toBe(doFailoverMoveId('team:api', a))
    expect(doFailoverMoveId('team:api', a)).toMatch(/^wmv_/)
  })
})
