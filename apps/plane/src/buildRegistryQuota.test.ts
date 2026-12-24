import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  checkTeamStorageQuota,
  declaredBlobsFromManifest,
  invalidateTeamStorageUsageCache,
  teamStorageUsage,
  teamUploadAllowance,
} from './buildRegistryQuota.js'

const digest = (ch: string): string => `sha256:${ch.repeat(64)}`

const tempDirs: string[] = []
afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function storageFixture(): string {
  const root = mkdtempSync(join(tmpdir(), 'build-registry-quota-'))
  tempDirs.push(root)
  return root
}

/** Write a blob plus the distribution link files a manifest PUT creates. */
function linkBlob(
  storageDir: string,
  team: string,
  repo: string,
  blobDigest: string,
  bytes: number
) {
  const hex = blobDigest.slice('sha256:'.length)
  const blobDir = join(
    storageDir,
    'docker',
    'registry',
    'v2',
    'blobs',
    'sha256',
    hex.slice(0, 2),
    hex
  )
  mkdirSync(blobDir, { recursive: true })
  writeFileSync(join(blobDir, 'data'), Buffer.alloc(bytes))
  const linkDir = join(
    storageDir,
    'docker',
    'registry',
    'v2',
    'repositories',
    team,
    repo,
    '_layers',
    'sha256',
    hex
  )
  mkdirSync(linkDir, { recursive: true })
  writeFileSync(join(linkDir, 'link'), `${blobDigest}\n`)
}

describe('declaredBlobsFromManifest', () => {
  it('extracts config, layer and child-manifest digests once', () => {
    const body = JSON.stringify({
      schemaVersion: 2,
      mediaType: 'application/vnd.oci.image.manifest.v1+json',
      config: { digest: digest('a'), size: 100 },
      layers: [
        { digest: digest('b'), size: 200 },
        { digest: digest('b'), size: 200 },
        { digest: digest('c'), size: 300 },
      ],
      manifests: [{ digest: digest('d'), size: 400 }],
    })
    expect(declaredBlobsFromManifest(body)).toEqual([
      { digest: digest('a'), size: 100 },
      { digest: digest('b'), size: 200 },
      { digest: digest('c'), size: 300 },
      { digest: digest('d'), size: 400 },
    ])
  })

  it('ignores malformed entries and bodies', () => {
    expect(declaredBlobsFromManifest('not json')).toEqual([])
    expect(
      declaredBlobsFromManifest(
        JSON.stringify({
          layers: [
            { digest: 'sha256:nope', size: 1 },
            { digest: digest('e'), size: -1 },
          ],
        })
      )
    ).toEqual([])
  })
})

describe('team storage quota', () => {
  it('counts only blobs linked from the team repositories', async () => {
    const storage = storageFixture()
    linkBlob(storage, 'team-a', 'api', digest('a'), 100)
    linkBlob(storage, 'team-a', 'web', digest('b'), 200)
    linkBlob(storage, 'team-a', 'web', digest('a'), 100)
    linkBlob(storage, 'team-b', 'api', digest('c'), 999)
    const usage = await teamStorageUsage(storage, 'team-a')
    expect(usage.bytes).toBe(300)
    expect(usage.digests).toEqual(new Set([digest('a'), digest('b')]))
    expect((await teamStorageUsage(storage, 'team-missing')).bytes).toBe(0)
  })

  it('charges only digests the team does not already reference', async () => {
    const storage = storageFixture()
    linkBlob(storage, 'team-a', 'api', digest('a'), 100)
    const decision = await checkTeamStorageQuota({
      storageDir: storage,
      teamId: 'team-a',
      quotaBytes: 250,
      declared: [
        { digest: digest('a'), size: 100 },
        { digest: digest('b'), size: 100 },
      ],
    })
    expect(decision).toEqual({ allowed: true, usageBytes: 100, newBytes: 100, quotaBytes: 250 })
  })

  it('refuses a push that would exceed the quota', async () => {
    const storage = storageFixture()
    linkBlob(storage, 'team-a', 'api', digest('a'), 100)
    const decision = await checkTeamStorageQuota({
      storageDir: storage,
      teamId: 'team-a',
      quotaBytes: 250,
      declared: [
        { digest: digest('a'), size: 100 },
        { digest: digest('b'), size: 151 },
      ],
    })
    expect(decision.allowed).toBe(false)
    expect(decision.usageBytes + decision.newBytes).toBe(251)
  })

  it('treats a zero quota as disabled', async () => {
    const storage = storageFixture()
    const decision = await checkTeamStorageQuota({
      storageDir: storage,
      teamId: 'team-a',
      quotaBytes: 0,
      declared: [{ digest: digest('a'), size: 1_000_000 }],
    })
    expect(decision.allowed).toBe(true)
  })

  it('caches usage briefly and invalidates it on demand', async () => {
    vi.useFakeTimers()
    try {
      const storage = storageFixture()
      linkBlob(storage, 'team-a', 'api', digest('a'), 100)
      expect((await teamStorageUsage(storage, 'team-a')).bytes).toBe(100)

      linkBlob(storage, 'team-a', 'api', digest('b'), 200)
      expect((await teamStorageUsage(storage, 'team-a')).bytes).toBe(100)

      vi.advanceTimersByTime(1_001)
      expect((await teamStorageUsage(storage, 'team-a')).bytes).toBe(300)

      linkBlob(storage, 'team-a', 'api', digest('c'), 300)
      expect((await teamStorageUsage(storage, 'team-a')).bytes).toBe(300)
      invalidateTeamStorageUsageCache(storage, 'team-a')
      expect((await teamStorageUsage(storage, 'team-a')).bytes).toBe(600)
    } finally {
      vi.useRealTimers()
    }
  })

  it('keeps synchronous filesystem calls out of the quota scanner', async () => {
    const source = await readFile(new URL('./buildRegistryQuota.ts', import.meta.url), 'utf8')
    expect(source).not.toMatch(/\b(?:readdirSync|readFileSync|statSync)\b/)
  })
})

describe('team upload allowance', () => {
  const startUpload = (storageDir: string, team: string, repo: string, bytes: number) => {
    const dir = join(
      storageDir,
      'docker',
      'registry',
      'v2',
      'repositories',
      team,
      repo,
      '_uploads',
      `upload-${bytes}`
    )
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'data'), Buffer.alloc(bytes))
    writeFileSync(join(dir, 'startedat'), '2026-01-01T00:00:00Z')
  }

  it('counts in-progress uploads against the remaining quota', async () => {
    const storage = storageFixture()
    linkBlob(storage, 'team-a', 'api', digest('a'), 100)
    startUpload(storage, 'team-a', 'api', 40)
    startUpload(storage, 'team-b', 'api', 500)
    expect((await teamStorageUsage(storage, 'team-a')).uploadBytes).toBe(40)
    expect(
      await teamUploadAllowance({ storageDir: storage, teamId: 'team-a', quotaBytes: 200 })
    ).toEqual({ allowed: true, remainingBytes: 60, usageBytes: 140, quotaBytes: 200 })
  })

  it('lets a team exactly at its quota finish but not grow', async () => {
    const storage = storageFixture()
    linkBlob(storage, 'team-a', 'api', digest('a'), 100)
    startUpload(storage, 'team-a', 'web', 100)
    expect(
      await teamUploadAllowance({ storageDir: storage, teamId: 'team-a', quotaBytes: 200 })
    ).toEqual({ allowed: true, remainingBytes: 0, usageBytes: 200, quotaBytes: 200 })
  })

  it('refuses uploads once the team is over its quota', async () => {
    const storage = storageFixture()
    linkBlob(storage, 'team-a', 'api', digest('a'), 100)
    startUpload(storage, 'team-a', 'web', 101)
    const allowance = await teamUploadAllowance({
      storageDir: storage,
      teamId: 'team-a',
      quotaBytes: 200,
    })
    expect(allowance.allowed).toBe(false)
    expect(allowance.remainingBytes).toBe(0)
  })

  it('treats a zero quota as disabled', async () => {
    const storage = storageFixture()
    startUpload(storage, 'team-a', 'api', 1_000)
    const allowance = await teamUploadAllowance({
      storageDir: storage,
      teamId: 'team-a',
      quotaBytes: 0,
    })
    expect(allowance.allowed).toBe(true)
    expect(allowance.remainingBytes).toBe(Number.POSITIVE_INFINITY)
  })
})
