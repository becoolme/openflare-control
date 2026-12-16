import { describe, expect, it } from 'vitest'
import {
  assertContainerUploadDetectionTimeoutMs,
  createContainerUploadDetectionLimiter,
  DEFAULT_CONTAINER_UPLOAD_DETECTION_MAX_CONCURRENT,
  DEFAULT_CONTAINER_UPLOAD_DETECTION_MAX_PER_PRINCIPAL,
  DEFAULT_CONTAINER_UPLOAD_DETECTION_MAX_PER_TEAM,
  DEFAULT_CONTAINER_UPLOAD_DETECTION_TIMEOUT_MS,
  MAX_CONTAINER_UPLOAD_DETECTION_TIMEOUT_MS,
} from './containerUploadDetectionLimiter.js'

describe('container upload detection limiter', () => {
  it('defaults to the documented process-wide, per-principal and per-team caps', () => {
    const limiter = createContainerUploadDetectionLimiter()
    expect(limiter.maxConcurrent).toBe(DEFAULT_CONTAINER_UPLOAD_DETECTION_MAX_CONCURRENT)
    expect(limiter.maxPerPrincipal).toBe(DEFAULT_CONTAINER_UPLOAD_DETECTION_MAX_PER_PRINCIPAL)
    expect(limiter.maxPerTeam).toBe(DEFAULT_CONTAINER_UPLOAD_DETECTION_MAX_PER_TEAM)
    expect(limiter.running).toBe(0)
    expect(DEFAULT_CONTAINER_UPLOAD_DETECTION_TIMEOUT_MS).toBe(30_000)
  })

  it('refuses a second concurrent preview from the same principal but admits another', () => {
    const limiter = createContainerUploadDetectionLimiter({
      maxConcurrent: 4,
      maxPerPrincipal: 1,
      maxPerTeam: 4,
    })
    const first = limiter.tryAcquire({ principal: 'api_key:a', team: 'team-a' })
    expect(first).not.toBeNull()
    expect(limiter.tryAcquire({ principal: 'api_key:a', team: 'team-a' })).toBeNull()
    const other = limiter.tryAcquire({ principal: 'api_key:b', team: 'team-b' })
    expect(other).not.toBeNull()
    expect(limiter.running).toBe(2)

    first!.release()
    expect(limiter.tryAcquire({ principal: 'api_key:a', team: 'team-a' })).not.toBeNull()
    other!.release()
  })

  it('refuses previews past the per-team cap even from distinct principals', () => {
    const limiter = createContainerUploadDetectionLimiter({
      maxConcurrent: 4,
      maxPerPrincipal: 2,
      maxPerTeam: 1,
    })
    expect(limiter.tryAcquire({ principal: 'member:alice', team: 'team-a' })).not.toBeNull()
    expect(limiter.tryAcquire({ principal: 'member:bob', team: 'team-a' })).toBeNull()
    expect(limiter.tryAcquire({ principal: 'member:bob', team: 'team-b' })).not.toBeNull()
  })

  it('refuses previews past the process-wide cap even from distinct principals and teams', () => {
    const limiter = createContainerUploadDetectionLimiter({
      maxConcurrent: 2,
      maxPerPrincipal: 2,
      maxPerTeam: 2,
    })
    expect(limiter.tryAcquire({ principal: 'api_key:a', team: 'team-a' })).not.toBeNull()
    expect(limiter.tryAcquire({ principal: 'api_key:b', team: 'team-b' })).not.toBeNull()
    expect(limiter.tryAcquire({ principal: 'api_key:c', team: 'team-c' })).toBeNull()
    expect(limiter.running).toBe(2)
  })

  it('release is idempotent and cannot free another holder’s slot', () => {
    const limiter = createContainerUploadDetectionLimiter({
      maxConcurrent: 1,
      maxPerPrincipal: 1,
      maxPerTeam: 1,
    })
    const first = limiter.tryAcquire({ principal: 'api_key:a', team: 'team-a' })!
    first.release()
    first.release()
    expect(limiter.running).toBe(0)

    const second = limiter.tryAcquire({ principal: 'api_key:a', team: 'team-a' })!
    // A stale double release must not open a second slot on top of `second`.
    first.release()
    expect(limiter.running).toBe(1)
    expect(limiter.tryAcquire({ principal: 'api_key:b', team: 'team-b' })).toBeNull()
    second.release()
    expect(limiter.running).toBe(0)
    expect(limiter.tryAcquire({ principal: 'api_key:b', team: 'team-b' })).not.toBeNull()
  })

  it('rejects cap combinations that cannot be enforced', () => {
    expect(() => createContainerUploadDetectionLimiter({ maxConcurrent: 0 })).toThrow(
      /maxConcurrent/
    )
    expect(() => createContainerUploadDetectionLimiter({ maxConcurrent: 1.5 })).toThrow(
      /maxConcurrent/
    )
    expect(() =>
      createContainerUploadDetectionLimiter({ maxConcurrent: 2, maxPerPrincipal: 3 })
    ).toThrow(/maxPerPrincipal/)
    expect(() =>
      createContainerUploadDetectionLimiter({ maxConcurrent: 2, maxPerTeam: 3 })
    ).toThrow(/maxPerTeam/)
  })

  it('validates the preview deadline at wiring time', () => {
    expect(() => assertContainerUploadDetectionTimeoutMs(0)).toThrow(/timeout/)
    expect(() =>
      assertContainerUploadDetectionTimeoutMs(MAX_CONTAINER_UPLOAD_DETECTION_TIMEOUT_MS + 1)
    ).toThrow(/timeout/)
    expect(() => assertContainerUploadDetectionTimeoutMs(Number.NaN)).toThrow(/timeout/)
    expect(() => assertContainerUploadDetectionTimeoutMs(1_000)).not.toThrow()
  })
})
