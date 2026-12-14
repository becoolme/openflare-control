import { describe, expect, it } from 'vitest'
import { MAX_VECTORIZE_PURGE_ATTEMPTS, nextVectorizePurgeOp } from './internal/cellOpsRoutes.js'

const NOW = Date.parse('2026-01-10T12:00:00Z')
const PAYLOAD = { storage: 'vectorize', storageId: 'idx-1', tenantId: 'team-a' }

describe('vectorize purge requeue', () => {
  it('keeps the payload, records the attempt, and backs off exponentially', () => {
    const first = nextVectorizePurgeOp(PAYLOAD, NOW)
    expect(first).not.toBeNull()
    expect(first!.payload).toEqual({ ...PAYLOAD, purgeAttempt: 1 })
    expect(first!.notBefore.getTime()).toBe(NOW + 60_000)
    expect(first!.expiresAt.getTime()).toBeGreaterThan(first!.notBefore.getTime())

    const second = nextVectorizePurgeOp(first!.payload, NOW)
    expect(second!.payload.purgeAttempt).toBe(2)
    expect(second!.notBefore.getTime()).toBe(NOW + 120_000)

    const third = nextVectorizePurgeOp(second!.payload, NOW)
    expect(third!.notBefore.getTime()).toBe(NOW + 240_000)
  })

  it('caps the delay and stops requeueing at the attempt cap', () => {
    const capped = nextVectorizePurgeOp({ ...PAYLOAD, purgeAttempt: 5 }, NOW)
    expect(capped!.notBefore.getTime()).toBe(NOW + 30 * 60_000)
    expect(
      nextVectorizePurgeOp({ ...PAYLOAD, purgeAttempt: MAX_VECTORIZE_PURGE_ATTEMPTS }, NOW)
    ).toBe(null)
  })

  it('treats a missing or corrupt attempt count as the first retry', () => {
    expect(nextVectorizePurgeOp(PAYLOAD, NOW)!.payload.purgeAttempt).toBe(1)
    expect(nextVectorizePurgeOp({ ...PAYLOAD, purgeAttempt: 'x' }, NOW)!.payload.purgeAttempt).toBe(
      1
    )
    expect(nextVectorizePurgeOp({ ...PAYLOAD, purgeAttempt: -3 }, NOW)!.payload.purgeAttempt).toBe(
      1
    )
  })
})
