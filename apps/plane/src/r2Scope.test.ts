import { describe, expect, it } from 'vitest'
import { isR2BucketDataId, isR2DataScope } from './r2Scope.js'

describe('R2 data-op scope', () => {
  it('accepts minted physical buckets, mounts and mount probes', () => {
    expect(isR2BucketDataId(`of-${'a'.repeat(26)}`)).toBe(true)
    expect(isR2BucketDataId(`ofp-${'b'.repeat(26)}`)).toBe(true)
    expect(isR2BucketDataId(`ofp_probe_${'c'.repeat(26)}`)).toBe(true)
    expect(isR2DataScope('team-a_1', `of-${'d'.repeat(26)}`)).toBe(true)
  })

  it('rejects pre-rename and malformed bucket identities', () => {
    expect(isR2BucketDataId(`vrt-${'a'.repeat(26)}`)).toBe(false)
    expect(isR2BucketDataId('of-')).toBe(false)
    expect(isR2BucketDataId(`ofp-${'a'.repeat(25)}`)).toBe(false)
    expect(isR2BucketDataId(`ofp_probe_${'a'.repeat(27)}`)).toBe(false)
    expect(isR2BucketDataId('of-bucket/other')).toBe(false)
    expect(isR2BucketDataId(`of-${'a'.repeat(126)}`)).toBe(false)
  })

  it('rejects tenants the runtime would reject', () => {
    expect(isR2DataScope('', `of-${'a'.repeat(26)}`)).toBe(false)
    expect(isR2DataScope('team:other', `of-${'a'.repeat(26)}`)).toBe(false)
    expect(isR2DataScope('t'.repeat(192), `of-${'a'.repeat(26)}`)).toBe(false)
  })
})
