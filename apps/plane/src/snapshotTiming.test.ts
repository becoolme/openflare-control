import { describe, expect, it } from 'vitest'
import { resolvePlaneSigningKey } from './signing.js'
import { resolveSnapshotTiming, resolveSnapshotTtlMs } from './snapshotTiming.js'

describe('snapshot timing', () => {
  it('keeps the 1h TTL and 15 min sweep when unset', () => {
    expect(resolveSnapshotTiming({})).toEqual({ ttlMs: 3_600_000, heartbeatMs: 900_000 })
    expect(
      resolveSnapshotTiming({ PLANE_SNAPSHOT_TTL_MS: ' ', PLANE_PUBLISH_HEARTBEAT_MS: '' })
    ).toEqual({
      ttlMs: 3_600_000,
      heartbeatMs: 900_000,
    })
  })

  it('accepts the protocol range and rejects values outside it', () => {
    expect(resolveSnapshotTtlMs({ PLANE_SNAPSHOT_TTL_MS: '60000' })).toBe(60_000)
    expect(resolveSnapshotTtlMs({ PLANE_SNAPSHOT_TTL_MS: '86400000' })).toBe(86_400_000)
    for (const bad of ['59999', '86400001', '1.5', 'abc', '-1']) {
      expect(() => resolveSnapshotTtlMs({ PLANE_SNAPSHOT_TTL_MS: bad })).toThrow(
        /PLANE_SNAPSHOT_TTL_MS/
      )
    }
  })

  it('shortens the default sweep for a short TTL and keeps it for a long one', () => {
    expect(resolveSnapshotTiming({ PLANE_SNAPSHOT_TTL_MS: '600000' }).heartbeatMs).toBe(150_000)
    expect(resolveSnapshotTiming({ PLANE_SNAPSHOT_TTL_MS: '86400000' }).heartbeatMs).toBe(900_000)
  })

  it('refuses a sweep that would miss the renewal window', () => {
    expect(() =>
      resolveSnapshotTiming({
        PLANE_SNAPSHOT_TTL_MS: '900000',
        PLANE_PUBLISH_HEARTBEAT_MS: '600000',
      })
    ).toThrow(/two thirds/)
    expect(
      resolveSnapshotTiming({
        PLANE_SNAPSHOT_TTL_MS: '900000',
        PLANE_PUBLISH_HEARTBEAT_MS: '599999',
      })
    ).toEqual({ ttlMs: 900_000, heartbeatMs: 599_999 })
    expect(() => resolveSnapshotTiming({ PLANE_PUBLISH_HEARTBEAT_MS: '-5' })).toThrow(/HEARTBEAT/)
    expect(() => resolveSnapshotTiming({ PLANE_PUBLISH_HEARTBEAT_MS: 'soon' })).toThrow(/HEARTBEAT/)
  })

  it('keeps 0 as "sweep disabled"', () => {
    expect(resolveSnapshotTiming({ PLANE_PUBLISH_HEARTBEAT_MS: '0' }).heartbeatMs).toBe(0)
  })

  it('carries the TTL in the plane signing context', () => {
    const signing = resolvePlaneSigningKey('unit-test-secret-0123456789abcdef', 21_600_000)
    expect(signing.ttlMs).toBe(21_600_000)
  })
})
