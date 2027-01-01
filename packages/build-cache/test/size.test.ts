import { describe, expect, it } from 'vitest'
import { accountBuildCacheSize } from '../src/index.js'

describe('cache size accounting', () => {
  it('sums allocated bytes and deduplicates hardlinks by device and inode', () => {
    const result = accountBuildCacheSize({
      entries: [
        { device: 1, inode: 10, allocatedBytes: 4096 },
        { device: 1, inode: 10, allocatedBytes: 4096 },
        { device: 1, inode: 11, allocatedBytes: 8192 },
        { device: 2, inode: 11, allocatedBytes: 1024 },
      ],
    })
    expect(result).toEqual({
      sizeBytes: 4096 + 8192 + 1024,
      entryCount: 4,
      uniqueCount: 3,
      hardlinkSavingsBytes: 4096,
      measurable: true,
    })
  })

  it('supports string device and inode identities', () => {
    const result = accountBuildCacheSize({
      entries: [
        { device: 'sda1', inode: '42', allocatedBytes: 10 },
        { device: 'sda1', inode: '42', allocatedBytes: 10 },
      ],
    })
    expect(result.sizeBytes).toBe(10)
    expect(result.hardlinkSavingsBytes).toBe(10)
    expect(result.measurable).toBe(true)
  })

  it('skips directories and empty states are measurable', () => {
    expect(accountBuildCacheSize({ entries: [] })).toEqual({
      sizeBytes: 0,
      entryCount: 0,
      uniqueCount: 0,
      hardlinkSavingsBytes: 0,
      measurable: true,
    })
    expect(
      accountBuildCacheSize({
        entries: [{ device: 1, inode: 1, allocatedBytes: 4096, kind: 'directory' }],
      }).sizeBytes
    ).toBe(0)
  })

  it('marks failed, truncated or malformed traversals as unmeasurable', () => {
    expect(accountBuildCacheSize({ entries: [], error: 'EACCES' }).measurable).toBe(false)
    expect(accountBuildCacheSize({ entries: [], truncated: true }).measurable).toBe(false)
    expect(
      accountBuildCacheSize({
        entries: [{ device: 1, inode: 1, allocatedBytes: -1 }],
      }).measurable
    ).toBe(false)
    expect(
      accountBuildCacheSize({
        entries: [{ device: -1, inode: 1, allocatedBytes: 1 }],
      }).measurable
    ).toBe(false)
  })

  it('still returns the known bytes for a partially invalid traversal', () => {
    const result = accountBuildCacheSize({
      entries: [
        { device: 1, inode: 1, allocatedBytes: 4096 },
        { device: 1, inode: 2, allocatedBytes: Number.NaN },
      ],
    })
    expect(result.sizeBytes).toBe(4096)
    expect(result.measurable).toBe(false)
  })
})
