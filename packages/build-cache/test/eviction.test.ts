import { describe, expect, it } from 'vitest'
import {
  BuildCachePolicyError,
  planBuildCacheEviction,
  validateCacheDeletionTarget,
  type BuildCacheEvictionEntry,
} from '../src/index.js'
import { OTHER_OWNER, OWNER } from './fixtures.js'

const NOW = Date.parse('2026-12-08T12:00:00.000Z')
const HOUR = 3_600_000
const GIB = 1024 ** 3

function id(index: number): string {
  return index.toString(16).padStart(64, '0')
}

function entry(
  index: number,
  overrides: Partial<BuildCacheEvictionEntry> = {}
): BuildCacheEvictionEntry {
  return {
    storageId: id(index),
    owner: OWNER,
    sizeBytes: 10,
    lastUsedAt: NOW - HOUR,
    measurable: true,
    ...overrides,
  }
}

function plan(
  entries: readonly BuildCacheEvictionEntry[],
  overrides: Partial<Parameters<typeof planBuildCacheEviction>[0]> = {}
) {
  return planBuildCacheEviction({
    entries,
    capBytes: 1000,
    targetBytes: 900,
    ttlMs: 7 * 24 * HOUR,
    perOwnerMaxBytes: 0,
    now: NOW,
    ...overrides,
  })
}

describe('eviction planning', () => {
  it('deletes TTL-expired state oldest-first even below the cap', () => {
    const result = plan([
      entry(1, { lastUsedAt: NOW - 10 * 24 * HOUR }),
      entry(2, { lastUsedAt: NOW - 20 * 24 * HOUR }),
      entry(3, { lastUsedAt: NOW - HOUR }),
    ])
    expect(result.evictions.map((item) => [item.storageId, item.reason])).toEqual([
      [id(2), 'ttl'],
      [id(1), 'ttl'],
    ])
    expect(result.evictions.map((item) => item.storageId)).not.toContain(id(3))
    expect(result.totalBytes).toBe(30)
    expect(result.freedBytes).toBe(20)
    expect(result.remainingBytes).toBe(10)
    expect(result.targetMet).toBe(true)
    expect(result.overCapacity).toBe(false)
    expect(result.admitNewWrites).toBe(true)
  })

  it('never evicts protected, explicitly protected or queued-owner state', () => {
    const result = plan(
      [
        entry(1, { lastUsedAt: NOW - 20 * HOUR, protected: true }),
        entry(2, { lastUsedAt: NOW - 20 * HOUR }),
        entry(3, { lastUsedAt: NOW - 20 * HOUR, owner: OTHER_OWNER }),
      ],
      {
        protectedStorageIds: [id(2)],
        queuedOwners: [OTHER_OWNER],
      }
    )
    expect(result.evictions).toEqual([])
    expect(result.freedBytes).toBe(0)
    expect(result.remainingBytes).toBe(30)
  })

  it('evicts least-recently-used state until the target is reached', () => {
    const entries = [
      entry(1, { sizeBytes: 100, lastUsedAt: NOW - 5 * HOUR }),
      entry(2, { sizeBytes: 100, lastUsedAt: NOW - 4 * HOUR }),
      entry(3, { sizeBytes: 100, lastUsedAt: NOW - 3 * HOUR }),
      entry(4, { sizeBytes: 100, lastUsedAt: NOW - 2 * HOUR }),
      entry(5, { sizeBytes: 100, lastUsedAt: NOW - HOUR }),
    ]
    const result = plan(entries, { capBytes: 500, targetBytes: 300 })
    expect(result.evictions.map((item) => item.storageId)).toEqual([id(1), id(2)])
    expect(result.evictions.every((item) => item.reason === 'lru')).toBe(true)
    expect(result.remainingBytes).toBe(300)
    expect(result.freedBytes).toBe(200)
    expect(result.targetMet).toBe(true)
  })

  it('enforces a per-owner ceiling in LRU order without touching another owner', () => {
    const result = plan(
      [
        entry(1, { sizeBytes: 100, lastUsedAt: NOW - 5 * HOUR }),
        entry(2, { sizeBytes: 100, lastUsedAt: NOW - 4 * HOUR }),
        entry(3, { sizeBytes: 100, lastUsedAt: NOW - 3 * HOUR }),
        entry(4, { sizeBytes: 100, lastUsedAt: NOW - 2 * HOUR, owner: OTHER_OWNER }),
      ],
      { perOwnerMaxBytes: 150 }
    )
    expect(result.evictions.map((item) => item.storageId)).toEqual([id(1), id(2)])
    expect(result.evictions.every((item) => item.owner === OWNER)).toBe(true)
    expect(result.remainingBytes).toBe(200)
    expect(result.targetMet).toBe(true)
  })

  it('enforces a per-owner identity ceiling without touching protected state', () => {
    const result = plan(
      [
        entry(1, { lastUsedAt: NOW - 5 * HOUR }),
        entry(2, { lastUsedAt: NOW - 4 * HOUR }),
        entry(3, { lastUsedAt: NOW - 3 * HOUR, protected: true }),
        entry(4, { lastUsedAt: NOW - 2 * HOUR }),
        entry(5, { lastUsedAt: NOW - HOUR, owner: OTHER_OWNER }),
      ],
      { perOwnerMaxEntries: 2 }
    )
    // Protected state counts toward the retained set but is never selected,
    // so the two oldest unprotected identities are removed while the
    // protected one and the newest unprotected one remain.
    expect(result.evictions.map((item) => [item.storageId, item.reason])).toEqual([
      [id(1), 'lru'],
      [id(2), 'lru'],
    ])
    expect(result.evictions.every((item) => item.owner === OWNER)).toBe(true)
    expect(result.remainingBytes).toBe(30)
    expect(result.targetMet).toBe(true)
  })

  it('rejects an invalid per-owner identity ceiling', () => {
    expect(() => plan([entry(1)], { perOwnerMaxEntries: -1 })).toThrow(BuildCachePolicyError)
    expect(() => plan([entry(1)], { perOwnerMaxEntries: 1.5 })).toThrow(BuildCachePolicyError)
  })

  it('selects the same ordered victims for byte, count and combined per-owner limits', () => {
    const count = 64
    const entries = Array.from({ length: count }, (_, index) =>
      entry(index, { sizeBytes: 100, lastUsedAt: (index * 7919) % count })
    )
    const limits = {
      capBytes: 1_000_000_000,
      targetBytes: 1_000_000_000,
      ttlMs: 30_000,
      now: 20_000,
    }
    const byteOnly = plan(entries, { ...limits, perOwnerMaxBytes: 100 })
    const countOnly = plan(entries, { ...limits, perOwnerMaxEntries: 1 })
    const combined = plan(entries, {
      ...limits,
      perOwnerMaxBytes: 100,
      perOwnerMaxEntries: 1,
    })
    const victims = (result: typeof byteOnly) =>
      result.evictions.map((item) => [item.storageId, item.reason])
    const expected = victims(byteOnly)
    expect(expected).toHaveLength(count - 1)
    expect(expected.every(([, reason]) => reason === 'lru')).toBe(true)
    expect(victims(countOnly)).toEqual(expected)
    expect(victims(combined)).toEqual(expected)
  })

  it('keeps timestamp and storage ID tie breaks and protected state for combined limits', () => {
    const entries = [
      entry(5, { sizeBytes: 100, lastUsedAt: NOW - 5 * HOUR }),
      entry(0, { sizeBytes: 100, lastUsedAt: NOW - 4 * HOUR }),
      entry(4, { sizeBytes: 100, lastUsedAt: NOW - 5 * HOUR }),
      entry(2, { sizeBytes: 100, lastUsedAt: NOW - 4 * HOUR }),
      entry(1, { sizeBytes: 100, lastUsedAt: NOW - 4 * HOUR, protected: true }),
      entry(3, { sizeBytes: 100, lastUsedAt: NOW - 5 * HOUR }),
    ]
    const expected = [id(3), id(4), id(5), id(0)]
    for (const overrides of [
      { perOwnerMaxBytes: 200 },
      { perOwnerMaxEntries: 2 },
      { perOwnerMaxBytes: 200, perOwnerMaxEntries: 2 },
      { perOwnerMaxBytes: 300, perOwnerMaxEntries: 2 },
    ]) {
      const result = plan(entries, overrides)
      expect(result.evictions.map((item) => item.storageId)).toEqual(expected)
      expect(result.evictions.every((item) => item.reason === 'lru')).toBe(true)
      expect(result.evictions.map((item) => item.storageId)).not.toContain(id(1))
      expect(result.remainingBytes).toBe(200)
    }
  })

  it('orders a large per-owner group without quadratic comparator work', () => {
    const readsFor = (size: number): number => {
      let reads = 0
      const entries: BuildCacheEvictionEntry[] = Array.from({ length: size }, (_, index) => ({
        storageId: id(index),
        owner: OWNER,
        sizeBytes: 100,
        measurable: true,
        get lastUsedAt() {
          reads += 1
          return (index * 7919) % size
        },
      }))
      const result = plan(entries, {
        perOwnerMaxBytes: 100,
        capBytes: 1_000_000_000,
        targetBytes: 1_000_000_000,
        ttlMs: 30_000,
        now: 20_000,
      })
      expect(result.evictions).toHaveLength(size - 1)
      return reads
    }
    const small = readsFor(256)
    const large = readsFor(1024)
    expect(small).toBeGreaterThan(0)
    // Four times the entries should stay near n log n, not grow quadratically.
    expect(large).toBeLessThan(small * 9)
  })

  it('treats an unmeasurable idle state as corrupt and evictable', () => {
    const result = plan([
      entry(1, { measurable: false, lastUsedAt: NOW - HOUR }),
      entry(2, { measurable: false, lastUsedAt: NOW - 2 * HOUR, protected: true }),
    ])
    expect(result.evictions).toMatchObject([{ storageId: id(1), reason: 'corrupt', sizeBytes: 10 }])
    expect(result.remainingBytes).toBe(10)
  })

  it('evicts corrupt state without treating its complete measurement as unknown', () => {
    const result = plan([
      entry(1, { corrupt: true, measurable: true, lastUsedAt: NOW - HOUR }),
      entry(2, { corrupt: true, measurable: true, protected: true }),
    ])

    expect(result.evictions).toMatchObject([{ storageId: id(1), reason: 'corrupt' }])
    expect(result.remainingBytes).toBe(10)
    expect(result.capacityEstablished).toBe(true)
    expect(result.unmeasurableRetainedCount).toBe(0)
    expect(result.admitNewWrites).toBe(true)
  })

  it('fails closed while preserving protected and queued partial measurements', () => {
    const result = plan(
      [
        entry(1, { sizeBytes: 64, measurable: false, protected: true }),
        entry(2, { sizeBytes: 32, measurable: false }),
        entry(3, { sizeBytes: 16, measurable: false, owner: OTHER_OWNER }),
      ],
      {
        capBytes: 192,
        targetBytes: 128,
        protectedStorageIds: [id(2)],
        queuedOwners: [OTHER_OWNER],
      }
    )

    expect(result.evictions).toEqual([])
    expect(result.remainingBytes).toBe(112)
    expect(result.capacityEstablished).toBe(false)
    expect(result.unmeasurableRetainedCount).toBe(3)
    expect(result.overCapacity).toBe(true)
    expect(result.targetMet).toBe(false)
    expect(result.admitNewWrites).toBe(false)
  })

  it('does not treat an unmeasurable idle state as retained once it is planned for deletion', () => {
    const result = plan(
      [entry(1, { sizeBytes: 64, measurable: false }), entry(2, { sizeBytes: 32 })],
      { capBytes: 192, targetBytes: 128 }
    )

    expect(result.evictions).toMatchObject([{ storageId: id(1), reason: 'corrupt' }])
    expect(result.remainingBytes).toBe(32)
    expect(result.capacityEstablished).toBe(true)
    expect(result.unmeasurableRetainedCount).toBe(0)
    expect(result.overCapacity).toBe(false)
    expect(result.targetMet).toBe(true)
    expect(result.admitNewWrites).toBe(true)
  })

  it('protects attached state when the protected set exceeds the hard cap', () => {
    const result = plan(
      [
        entry(1, { sizeBytes: 150, lastUsedAt: NOW - HOUR, protected: true }),
        entry(2, { sizeBytes: 50, lastUsedAt: NOW - 2 * HOUR }),
      ],
      { capBytes: 100, targetBytes: 90 }
    )
    expect(result.evictions).toMatchObject([{ storageId: id(2), reason: 'lru' }])
    expect(result.remainingBytes).toBe(150)
    expect(result.protectedBytes).toBe(150)
    expect(result.overCapacity).toBe(true)
    expect(result.admitNewWrites).toBe(false)
    expect(result.targetMet).toBe(false)
  })

  it('admits new writes while protected state is under the hard cap', () => {
    const result = plan(
      [
        entry(1, { sizeBytes: 95, lastUsedAt: NOW - HOUR, protected: true }),
        entry(2, { sizeBytes: 5, lastUsedAt: NOW - 2 * HOUR }),
      ],
      { capBytes: 100, targetBytes: 90 }
    )
    expect(result.evictions).toHaveLength(1)
    expect(result.remainingBytes).toBe(95)
    expect(result.overCapacity).toBe(false)
    expect(result.admitNewWrites).toBe(true)
    expect(result.targetMet).toBe(false)
  })

  it('refuses new writes when the remaining state already uses the hard cap', () => {
    const result = plan([entry(1, { sizeBytes: 100, protected: true })], {
      capBytes: 100,
      targetBytes: 90,
    })
    expect(result.evictions).toEqual([])
    expect(result.remainingBytes).toBe(100)
    expect(result.overCapacity).toBe(false)
    expect(result.admitNewWrites).toBe(false)
    expect(result.targetMet).toBe(false)
  })

  it('counts freed bytes only from planned deletions', () => {
    const result = plan([
      entry(1, { sizeBytes: 50, lastUsedAt: NOW - 20 * 24 * HOUR }),
      entry(2, { sizeBytes: 25, lastUsedAt: NOW - HOUR }),
    ])
    expect(result.totalBytes).toBe(75)
    expect(result.freedBytes).toBe(50)
    expect(result.remainingBytes).toBe(25)
  })

  it('rejects an invalid snapshot or impossible limits', () => {
    expect(() => plan([entry(1), entry(1)])).toThrow(BuildCachePolicyError)
    expect(() => plan([entry(1, { sizeBytes: -1 })])).toThrow(BuildCachePolicyError)
    expect(() => plan([], { targetBytes: 1001, capBytes: 1000 })).toThrow(BuildCachePolicyError)
    expect(() => plan([], { now: -1 })).toThrow(BuildCachePolicyError)
    expect(() => plan([], { ttlMs: Number.NaN })).toThrow(BuildCachePolicyError)
  })
})

describe('scoped cache deletion', () => {
  const root = '/var/lib/openflare/build-cache'

  it('accepts exactly one hex storage id under the cache root', () => {
    const result = validateCacheDeletionTarget({ cacheRoot: root, storageId: id(1) })
    expect(result).toEqual({
      ok: true,
      target: {
        storageId: id(1),
        stateDirectory: `${root}/state/${id(1)}`,
        metadataPath: `${root}/meta/${id(1)}.json`,
      },
    })
  })

  it('rejects paths, globs, filters and ids outside the state root', () => {
    for (const storageId of [
      '',
      '../state',
      '/etc/passwd',
      '*',
      'not-hex',
      'A'.repeat(64),
      `${id(1)}/../../escape`,
    ])
      expect(validateCacheDeletionTarget({ cacheRoot: root, storageId })).toEqual({
        ok: false,
        reason: 'invalid-storage-id',
      })
  })

  it('refuses a protected id', () => {
    expect(
      validateCacheDeletionTarget({
        cacheRoot: root,
        storageId: id(1),
        protectedStorageIds: [id(1)],
      })
    ).toEqual({ ok: false, reason: 'protected' })
  })

  it('accounts sizes in GiB-scale values without rounding', () => {
    const result = plan([entry(1, { sizeBytes: 3 * GIB })], {
      capBytes: 10 * GIB,
      targetBytes: 5 * GIB,
    })
    expect(result.totalBytes).toBe(3 * GIB)
  })
})
