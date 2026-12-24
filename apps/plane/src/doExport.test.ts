import { describe, expect, it } from 'vitest'
import {
  DO_EXPORT_MAX_BYTES,
  doExportInput,
  doExportResultRef,
  durableObjectIdFromName,
  isValidDurableObjectId,
} from './doExport.js'

// Goldens shared with snapshot-protocol/src/durable_object_id.rs (openflare)
// so the plane and the runtime agree on actor ids byte for byte.
const UKEY = 'e'.repeat(64)
const GOLDEN: [string, string][] = [
  ['one', 'd11a5693ae1f4b3a3d4c35c97457ddbadd15218f5372db4bc0aec8e1cda8d1e3'],
  ['lobby', '856c8e4b4501cf2bb220881ffcca90a13f403694eae4b0b3295d7caaed0f16f6'],
  ['room alpha', '6675fadae9137bb03d2232494c3989219b4046713f1120dd1cd4ca282ed5187d'],
]

describe('durable object ids', () => {
  it('matches the runtime idFromName goldens', () => {
    for (const [name, id] of GOLDEN) {
      expect(durableObjectIdFromName(UKEY, name)).toBe(id)
      expect(isValidDurableObjectId(UKEY, id)).toBe(true)
    }
  })

  it('rejects ids from another namespace, bad shapes and tampered MACs', () => {
    const id = GOLDEN[0]![1]
    expect(isValidDurableObjectId('f'.repeat(64), id)).toBe(false)
    expect(isValidDurableObjectId(UKEY, id.toUpperCase())).toBe(false)
    expect(isValidDurableObjectId(UKEY, id.slice(1))).toBe(false)
    expect(isValidDurableObjectId(UKEY, `${id.slice(0, 62)}00`)).toBe(false)
  })
})

describe('doExportInput', () => {
  it('is strict and bounds names', () => {
    expect(doExportInput.safeParse({ name: 'a' }).success).toBe(true)
    expect(doExportInput.safeParse({ id: 'x' }).success).toBe(true)
    expect(doExportInput.safeParse({ name: '' }).success).toBe(false)
    expect(doExportInput.safeParse({ name: 'x'.repeat(2049) }).success).toBe(false)
    expect(doExportInput.safeParse({ name: 'a', stem: 'b' }).success).toBe(false)
  })
})

describe('doExportResultRef', () => {
  const opId = '11111111-2222-4333-8444-555555555555'
  const good = {
    bytes: 4096,
    sha256: 'a'.repeat(64),
    incomplete: false,
    stop: 'latest',
    snapshot: { epoch: 3, seq: 9 },
    replayedThroughLsn: 77,
    artifactRef: { kind: 'plane-d1-transfer-artifact', opId },
  }

  it('accepts the cell DONE result', () => {
    expect(doExportResultRef(good, opId)).toEqual({
      bytes: 4096,
      sha256: 'a'.repeat(64),
      incomplete: false,
    })
  })

  it('rejects mismatched or malformed references', () => {
    const bad: unknown[] = [
      null,
      [],
      { ...good, bytes: 0 },
      { ...good, bytes: DO_EXPORT_MAX_BYTES + 1 },
      { ...good, sha256: 'A'.repeat(64) },
      { ...good, incomplete: 'no' },
      { ...good, artifactRef: { kind: 'plane-d1-transfer-artifact', opId: 'other' } },
      { ...good, artifactRef: { kind: 'other', opId } },
      { ...good, artifactRef: { kind: 'plane-d1-transfer-artifact', opId, extra: 1 } },
    ]
    for (const result of bad) expect(doExportResultRef(result, opId)).toBe('invalid')
  })
})
