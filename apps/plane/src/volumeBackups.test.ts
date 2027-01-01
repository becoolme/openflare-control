import { createHash } from 'node:crypto'
import { describe, expect, it, vi } from 'vitest'
import {
  defaultStopContainer,
  mapVolumeBackup,
  nextRunAt,
  parseAgeRecipients,
  partSizeFor,
  resolveRecordedDestination,
  volumeBackupRecoveryPoint,
  volumeObjectKey,
  type LoadedDestination,
} from './volumeBackups.js'
import {
  expectedMultipartEtag,
  verifyCompletedObject,
  volumeBackupDoneRef,
} from './cellVolumeBackups.js'
import { S3RequestError, type S3Destination } from './s3Client.js'
import {
  decodeVolumeBackupHistoryCursor,
  encodeVolumeBackupHistoryCursor,
} from './admin/volumeBackups.js'

const R1 = 'age1' + 'q'.repeat(58)
const R2 = 'age1' + 'z'.repeat(58)
const MIB = 1024 * 1024

describe('parseAgeRecipients', () => {
  it('accepts, splits and dedupes recipients', () => {
    expect(parseAgeRecipients(undefined)).toEqual([])
    expect(parseAgeRecipients('  ')).toEqual([])
    expect(parseAgeRecipients(`${R1}, ${R2}\n${R1}`)).toEqual([R1, R2])
    expect(parseAgeRecipients(`# comment\n ${R1} \n`)).toEqual([R1])
  })
  it('skips SSH and plugin recipients instead of failing the plane', () => {
    const skipped: string[] = []
    const ssh =
      'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl ops-laptop'
    expect(
      parseAgeRecipients(`${ssh},${R1},age1yubikey1${'q'.repeat(58)}`, (r) => skipped.push(r))
    ).toEqual([R1])
    expect(skipped).toHaveLength(2)
  })
  it('rejects identities without echoing them', () => {
    const secret = 'AGE-SECRET-KEY-1' + 'Q'.repeat(58)
    expect(() => parseAgeRecipients(secret)).toThrow(/identity/)
    try {
      parseAgeRecipients(secret)
    } catch (error) {
      expect(String(error)).not.toContain(secret)
    }
  })
  it('rejects anything that is not an X25519 recipient', () => {
    expect(() => parseAgeRecipients('ssh-dss AAAA')).toThrow(/not an age/)
    expect(() => parseAgeRecipients('age1short')).toThrow(/not an age/)
    expect(parseAgeRecipients('age1' + 'b'.repeat(58))).toEqual([]) // 'b' is not bech32: not native X25519
  })
})

describe('nextRunAt', () => {
  const from = new Date('2026-12-07T10:30:00Z')
  it('adds the interval', () => {
    expect(nextRunAt({ interval_hours: 6, daily_at_utc: null }, from).toISOString()).toBe(
      '2026-12-07T16:30:00.000Z'
    )
  })
  it('picks the next daily slot', () => {
    expect(nextRunAt({ interval_hours: null, daily_at_utc: 12 }, from).toISOString()).toBe(
      '2026-12-07T12:00:00.000Z'
    )
    expect(nextRunAt({ interval_hours: null, daily_at_utc: 3 }, from).toISOString()).toBe(
      '2026-12-08T03:00:00.000Z'
    )
    expect(
      nextRunAt(
        { interval_hours: null, daily_at_utc: 10 },
        new Date('2026-12-07T10:00:00Z')
      ).toISOString()
    ).toBe('2026-12-08T10:00:00.000Z')
  })
})

describe('partSizeFor', () => {
  it('stays within S3 multipart bounds', () => {
    expect(partSizeFor(1)).toBe(64 * MIB)
    expect(partSizeFor(1000)).toBeGreaterThanOrEqual(64 * MIB)
    expect(partSizeFor(1000) * 9000).toBeGreaterThanOrEqual(1000 * 1024 * MIB)
    // The cell accepts 5 MiB..=256 MiB per part (it buffers one part).
    expect(partSizeFor(3000)).toBe(256 * MIB)
    expect(partSizeFor(10_000_000)).toBe(256 * MIB)
  })
})

describe('mappers', () => {
  it('extracts error codes from cell and plane failures', () => {
    const base = {
      id: 'vbk_1',
      volume_id: 'vol_1',
      team_id: 't',
      cluster_id: 'c',
      container_id: 'ctr',
      kind: 'manual',
      status: 'FAILED',
      created_at: new Date(0),
    }
    expect(mapVolumeBackup({ ...base, error: 'E_VOLUME_BACKUP_IO: read' }).errorCode).toBe(
      'E_VOLUME_BACKUP_IO'
    )
    expect(mapVolumeBackup({ ...base, error: 'OF_VOLUME_BACKUP_BUSY: x' }).errorCode).toBe(
      'OF_VOLUME_BACKUP_BUSY'
    )
    expect(mapVolumeBackup({ ...base, error: 'plain' }).errorCode).toBeNull()
    expect(mapVolumeBackup({ ...base, error: null }).errorCode).toBeNull()
  })
  it('defaults stop-container on for database templates only', () => {
    expect(defaultStopContainer('postgres')).toBe(true)
    expect(defaultStopContainer('redis')).toBe(true)
    expect(defaultStopContainer('nginx')).toBe(false)
    expect(defaultStopContainer(null)).toBe(false)
  })
  it('builds object keys under the destination prefix', () => {
    const key = volumeObjectKey(
      {
        endpoint: 'http://s3',
        bucket: 'b',
        accessKey: 'a',
        secretKey: 's',
        region: 'auto',
        prefix: 'p',
      } as never,
      { team_id: 't', volume_id: 'vol_1', id: 'vbk_9' },
      new Date('2026-12-07T10:00:00.000Z')
    )
    expect(key).toBe('p/volumes/t/vol_1/2026-12-07T10-00-00-000Z-vbk_9.tar.zst.age')
    const restarted = volumeObjectKey(
      {
        endpoint: 'http://s3',
        bucket: 'b',
        accessKey: 'a',
        secretKey: 's',
        region: 'auto',
        prefix: 'p',
      } as never,
      { team_id: 't', volume_id: 'vol_1', id: 'vbk_9' },
      new Date('2026-12-07T10:00:00.000Z'),
      'abcdef123456'
    )
    expect(restarted).toBe(
      'p/volumes/t/vol_1/2026-12-07T10-00-00-000Z-abcdef123456-vbk_9.tar.zst.age'
    )
  })
})

describe('resolveRecordedDestination', () => {
  const live: LoadedDestination = {
    id: 'd1',
    name: 'primary',
    enabled: true,
    dest: {
      endpoint: 'https://s3.example',
      bucket: 'new-bucket',
      accessKey: 'ak',
      secretKey: 'sk',
      region: 'auto',
      prefix: 'new-prefix',
    },
  }
  const row = (snapshot: Record<string, unknown>) => ({
    destination_id: 'd1',
    object_key: 'old-prefix/k',
    ...snapshot,
  })

  it('deletes from the recorded bucket when only the bucket changed at the same endpoint', () => {
    const resolved = resolveRecordedDestination(
      row({
        destination_endpoint: 'https://s3.example/',
        destination_bucket: 'old-bucket',
        destination_region: 'eu-west-1',
      }),
      live
    )
    expect(resolved).toEqual({
      kind: 'recorded-bucket',
      dest: { ...live.dest, bucket: 'old-bucket', region: 'eu-west-1' },
    })
  })

  it('keeps current rotated credentials and region with the recorded bucket', () => {
    const rotated: LoadedDestination = {
      ...live,
      dest: {
        ...live.dest,
        accessKey: 'ak-rotated',
        secretKey: 'sk-rotated',
        region: 'us-east-1',
      },
    }
    const resolved = resolveRecordedDestination(
      row({
        destination_endpoint: 'https://s3.example/',
        destination_bucket: 'old-bucket',
        destination_region: 'eu-west-1',
      }),
      rotated
    )
    expect(resolved).toEqual({
      kind: 'recorded-bucket',
      dest: {
        ...rotated.dest,
        bucket: 'old-bucket',
        region: 'eu-west-1',
      },
    })
  })

  it('flags the copy orphaned when the endpoint changed', () => {
    const resolved = resolveRecordedDestination(
      row({
        destination_endpoint: 'https://old-s3.example',
        destination_bucket: 'old-bucket',
        destination_region: 'auto',
      }),
      live
    )
    expect(resolved).toEqual({
      kind: 'orphaned',
      snapshot: {
        endpoint: 'https://old-s3.example',
        bucket: 'old-bucket',
        region: 'auto',
      },
    })
  })

  it('flags a bucket-only snapshot with no endpoint to confirm against', () => {
    const resolved = resolveRecordedDestination(row({ destination_bucket: 'old-bucket' }), live)
    expect(resolved.kind).toBe('orphaned')
  })

  it('keeps the legacy live-row behaviour without a snapshot and reports a missing row', () => {
    expect(resolveRecordedDestination(row({}), live)).toEqual({ kind: 'current', dest: live.dest })
    expect(resolveRecordedDestination(row({ destination_bucket: 'old-bucket' }), null).kind).toBe(
      'missing'
    )
  })
})

describe('volumeBackupDoneRef', () => {
  const ok = { bytes: 10, sha256: 'a'.repeat(64), stoppedContainer: true, durationMs: 5 }
  it('accepts a complete result', () => {
    expect(volumeBackupDoneRef(ok)).toEqual(ok)
  })
  it.each([
    null,
    [],
    'x',
    { ...ok, bytes: -1 },
    { ...ok, bytes: 1.5 },
    { ...ok, sha256: 'A'.repeat(64) },
    { ...ok, stoppedContainer: 'yes' },
    { ...ok, durationMs: undefined },
  ])('rejects %j', (value) => {
    expect(volumeBackupDoneRef(value)).toBeNull()
  })
})

describe('volumeBackupDoneRef capture evidence', () => {
  const ok = {
    bytes: 10,
    sha256: 'a'.repeat(64),
    stoppedContainer: true,
    durationMs: 5,
  }
  const capture = {
    startedAtMs: 1_700_000_000_000,
    finishedAtMs: 1_700_000_001_000,
    consistency: 'offline',
  }
  it('accepts optional capture evidence and rejects malformed shapes', () => {
    expect(volumeBackupDoneRef({ ...ok, capture })).toEqual({ ...ok, capture })
    expect(
      volumeBackupDoneRef({ ...ok, capture: { ...capture, finishedAtMs: capture.startedAtMs - 1 } })
    ).toBeNull()
    expect(
      volumeBackupDoneRef({ ...ok, capture: { ...capture, consistency: 'online' } })
    ).toBeNull()
    expect(volumeBackupDoneRef({ ...ok, capture: { ...capture, extra: 1 } })).toBeNull()
  })
})

describe('volumeBackupRecoveryPoint', () => {
  const base = {
    status: 'DONE',
    created_at: '2026-01-01T00:00:00.000Z',
    started_at: '2026-01-01T01:00:00.000Z',
    finished_at: '2026-01-01T03:00:00.000Z',
    stopped_container: true,
  }
  it('uses reported offline capture start as a reliable point', () => {
    const recovery = volumeBackupRecoveryPoint({
      ...base,
      capture_started_at: '2026-01-01T02:00:00.000Z',
      capture_finished_at: '2026-01-01T02:10:00.000Z',
      capture_consistency: 'offline',
      capture_reported: true,
    })
    expect(recovery).toMatchObject({
      basis: 'captured',
      uncertain: false,
      consistency: 'offline',
    })
    expect(recovery?.at.toISOString()).toBe('2026-01-01T02:00:00.000Z')
  })
  it('keeps online or plane-bounded capture windows uncertain', () => {
    expect(
      volumeBackupRecoveryPoint({
        ...base,
        stopped_container: false,
        capture_started_at: '2026-01-01T02:00:00.000Z',
        capture_finished_at: '2026-01-01T02:10:00.000Z',
        capture_consistency: 'crash-consistent',
        capture_reported: true,
      })
    ).toMatchObject({ basis: 'captured', uncertain: true, consistency: 'crash-consistent' })
    expect(
      volumeBackupRecoveryPoint({
        ...base,
        capture_started_at: '2026-01-01T01:00:00.000Z',
        capture_finished_at: '2026-01-01T02:00:00.000Z',
        capture_reported: false,
      })
    ).toMatchObject({ basis: 'capture-window', uncertain: true })
  })
  it('falls back to the earliest known timestamp for legacy rows', () => {
    const recovery = volumeBackupRecoveryPoint(base)
    expect(recovery).toMatchObject({ basis: 'legacy-bound', uncertain: true })
    expect(recovery?.at.toISOString()).toBe('2026-01-01T00:00:00.000Z')
  })
  it('ignores capture evidence that finishes after the observed completion', () => {
    const recovery = volumeBackupRecoveryPoint({
      ...base,
      capture_started_at: '2026-01-01T02:30:00.000Z',
      capture_finished_at: '2026-01-01T03:30:00.000Z',
      capture_consistency: 'offline',
      capture_reported: true,
    })
    expect(recovery).toMatchObject({ basis: 'legacy-bound', uncertain: true })
    expect(recovery?.at.toISOString()).toBe('2026-01-01T00:00:00.000Z')
  })
})

describe('verifyCompletedObject', () => {
  const dest: S3Destination = {
    endpoint: 'http://s3.invalid',
    bucket: 'b',
    accessKey: 'ak',
    secretKey: 'sk',
    region: 'us-east-1',
    prefix: '',
  }
  const md5 = (data: string) => createHash('md5').update(data).digest('hex')
  const md5Parts = [
    { n: 1, etag: `"${md5('part-one')}"` },
    { n: 2, etag: `"${md5('part-two')}"` },
  ]
  // SHA-256 of the part-concatenated content the md5 Parts stand for.
  const BODY_SHA = createHash('sha256').update('part-onepart-two').digest('hex')
  const bodyDigest = { sha256: BODY_SHA, bytes: 16 }
  const s3 = (
    head: () => Promise<{ contentLength: number; etag: string | null; encrypted: boolean }>,
    digest: () => Promise<{ sha256: string; bytes: number }> = async () => bodyDigest
  ) => ({
    headObject: vi.fn(head),
    getObjectSha256: vi.fn(digest),
    deleteObject: vi.fn(async () => undefined),
  })
  const rejection = (promise: Promise<unknown>) =>
    promise.then(
      () => {
        throw new Error('expected a rejection')
      },
      (error: unknown) => error as { status: number; errorCode: string }
    )

  it('accepts a matching md5 composite', async () => {
    const fake = s3(async () => ({
      contentLength: 16,
      etag: expectedMultipartEtag(md5Parts),
      encrypted: false,
    }))
    await verifyCompletedObject(dest, 'k', { bytes: 16, sha256: BODY_SHA, parts: md5Parts }, fake)
    expect(fake.getObjectSha256).toHaveBeenCalledWith(dest, 'k', 16)
    expect(fake.deleteObject).not.toHaveBeenCalled()
  })

  it('keeps objects whose part ETags are not md5s (SSE-KMS, SSE-C, other stores)', async () => {
    // Before: expectedMultipartEtag threw 400 OF_VOLUME_BACKUP_ETAG after the
    // upload had completed, and the object was deleted.
    const parts = [
      { n: 1, etag: '"AAECAwQFBgcICQoLDA0ODw=="' },
      { n: 2, etag: '"kms-0a1b2c3d4e5f"' },
    ]
    expect(expectedMultipartEtag(parts)).toBeNull()
    const fake = s3(async () => ({ contentLength: 16, etag: '"opaque-etag-2"', encrypted: false }))
    await verifyCompletedObject(dest, 'k', { bytes: 16, sha256: BODY_SHA, parts }, fake)
    // The ETag proof is skipped here, but the stored bytes are still hashed.
    expect(fake.getObjectSha256).toHaveBeenCalledWith(dest, 'k', 16)
    expect(fake.deleteObject).not.toHaveBeenCalled()
  })

  it('skips the ETag proof when the object reports SSE-KMS/SSE-C or a non-multipart ETag', async () => {
    for (const head of [
      { contentLength: 16, etag: `"${'f'.repeat(32)}-2"`, encrypted: true },
      { contentLength: 16, etag: `"${'f'.repeat(32)}"`, encrypted: false },
      { contentLength: 16, etag: null, encrypted: false },
    ]) {
      const fake = s3(async () => head)
      await verifyCompletedObject(dest, 'k', { bytes: 16, sha256: BODY_SHA, parts: md5Parts }, fake)
      expect(fake.getObjectSha256).toHaveBeenCalledWith(dest, 'k', 16)
      expect(fake.deleteObject).not.toHaveBeenCalled()
    }
  })

  it('still rejects and deletes on a size mismatch even without an ETag proof', async () => {
    const fake = s3(async () => ({ contentLength: 3, etag: null, encrypted: true }))
    const error = await rejection(
      verifyCompletedObject(dest, 'k', { bytes: 16, sha256: BODY_SHA, parts: md5Parts }, fake)
    )
    expect(error).toMatchObject({ status: 502, errorCode: 'OF_VOLUME_BACKUP_SIZE' })
    expect(fake.getObjectSha256).not.toHaveBeenCalled()
    expect(fake.deleteObject).toHaveBeenCalledWith(dest, 'k')
  })

  it('rejects and deletes when md5-form ETags differ', async () => {
    const fake = s3(async () => ({
      contentLength: 16,
      etag: `"${md5('something else')}-2"`,
      encrypted: false,
    }))
    const error = await rejection(
      verifyCompletedObject(dest, 'k', { bytes: 16, sha256: BODY_SHA, parts: md5Parts }, fake)
    )
    expect(error).toMatchObject({ status: 502, errorCode: 'OF_VOLUME_BACKUP_ETAG_MISMATCH' })
    expect(fake.getObjectSha256).not.toHaveBeenCalled()
    expect(fake.deleteObject).toHaveBeenCalledWith(dest, 'k')
  })

  it('rejects same-size content whose streamed digest differs from the declaration', async () => {
    // Size and the md5 composite both agree with the listed parts; only the
    // stored bytes reveal that the content is not the declared archive.
    const wrongSha = createHash('sha256').update('part-onepart-TWO').digest('hex')
    const fake = s3(
      async () => ({
        contentLength: 16,
        etag: expectedMultipartEtag(md5Parts),
        encrypted: false,
      }),
      async () => ({ sha256: wrongSha, bytes: 16 })
    )
    const error = await rejection(
      verifyCompletedObject(dest, 'k', { bytes: 16, sha256: BODY_SHA, parts: md5Parts }, fake)
    )
    expect(error).toMatchObject({
      status: 502,
      errorCode: 'OF_VOLUME_BACKUP_SHA256_MISMATCH',
    })
    expect(fake.getObjectSha256).toHaveBeenCalledWith(dest, 'k', 16)
    expect(fake.deleteObject).toHaveBeenCalledWith(dest, 'k')
  })

  it('rejects when the streamed byte count differs from the declared size', async () => {
    const fake = s3(
      async () => ({
        contentLength: 16,
        etag: expectedMultipartEtag(md5Parts),
        encrypted: false,
      }),
      async () => ({ sha256: BODY_SHA, bytes: 15 })
    )
    const error = await rejection(
      verifyCompletedObject(dest, 'k', { bytes: 16, sha256: BODY_SHA, parts: md5Parts }, fake)
    )
    expect(error).toMatchObject({
      status: 502,
      errorCode: 'OF_VOLUME_BACKUP_SHA256_MISMATCH',
    })
    expect(fake.deleteObject).toHaveBeenCalledWith(dest, 'k')
  })

  it('maps a transient GET failure to the retryable S3 error and keeps the object', async () => {
    for (const failure of [
      new S3RequestError('S3 GetObject failed: HTTP 503', 503),
      new S3RequestError('S3 GET failed: The operation was aborted due to timeout', 0),
    ]) {
      const fake = s3(
        async () => ({
          contentLength: 16,
          etag: expectedMultipartEtag(md5Parts),
          encrypted: false,
        }),
        async () => {
          throw failure
        }
      )
      const error = await rejection(
        verifyCompletedObject(dest, 'k', { bytes: 16, sha256: BODY_SHA, parts: md5Parts }, fake)
      )
      expect(error).toMatchObject({ status: 502, errorCode: 'OF_VOLUME_BACKUP_S3' })
      expect(fake.deleteObject).not.toHaveBeenCalled()
    }
  })

  it('maps a transient HEAD failure to the retryable S3 error and keeps the object', async () => {
    for (const failure of [
      new S3RequestError('S3 HeadObject failed: HTTP 503', 503),
      new S3RequestError('S3 HEAD failed: The operation was aborted due to timeout', 0),
    ]) {
      const fake = s3(async () => {
        throw failure
      })
      const error = await rejection(
        verifyCompletedObject(dest, 'k', { bytes: 16, sha256: BODY_SHA, parts: md5Parts }, fake)
      )
      expect(error).toMatchObject({ status: 502, errorCode: 'OF_VOLUME_BACKUP_S3' })
      expect(fake.getObjectSha256).not.toHaveBeenCalled()
      expect(fake.deleteObject).not.toHaveBeenCalled()
    }
  })
})

describe('volume backup history cursor', () => {
  it('round-trips the microsecond timestamp and id tuple', () => {
    const encoded = encodeVolumeBackupHistoryCursor({
      createdAt: '2026-03-01T12:00:00.123456Z',
      id: 'vbk_abc',
    })
    expect(encoded).toMatch(/^[A-Za-z0-9_-]+$/)
    expect(decodeVolumeBackupHistoryCursor(encoded)).toEqual({
      createdAt: '2026-03-01T12:00:00.123456Z',
      id: 'vbk_abc',
    })
  })

  it('rejects malformed base64url, JSON and timestamp shapes with 400', () => {
    const bad = [
      'not valid!',
      Buffer.from('nope', 'utf8').toString('base64url'),
      Buffer.from(JSON.stringify({ createdAt: 'yesterday', id: 'vbk_abc' }), 'utf8').toString(
        'base64url'
      ),
      Buffer.from(
        JSON.stringify({ createdAt: '2026-02-30T00:00:00.000000Z', id: 'vbk_abc' }),
        'utf8'
      ).toString('base64url'),
      Buffer.from(
        JSON.stringify({ createdAt: '0000-01-01T00:00:00.000000Z', id: 'vbk_abc' }),
        'utf8'
      ).toString('base64url'),
      Buffer.from(
        JSON.stringify({ createdAt: '2026-03-01T12:00:00Z', id: 'vbk_abc' }),
        'utf8'
      ).toString('base64url'),
      Buffer.from(
        JSON.stringify({ createdAt: '2026-03-01T12:00:00.123456Z', id: '' }),
        'utf8'
      ).toString('base64url'),
      Buffer.from(
        JSON.stringify({ createdAt: '2026-03-01T12:00:00.123456Z', id: 'vbk_abc', extra: 1 }),
        'utf8'
      ).toString('base64url'),
    ]
    for (const value of bad) {
      expect(() => decodeVolumeBackupHistoryCursor(value), value).toThrowError(
        expect.objectContaining({ status: 400 })
      )
    }
  })
})
