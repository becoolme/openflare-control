import { createHash } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import type { Pool, PoolClient } from 'pg'
import { MemoryAssetStore } from './assetStore.js'
import { pruneAssets, pruneOrphanedAssetFiles } from './assetRetention.js'

const sha = (bytes: Uint8Array): string => createHash('sha256').update(bytes).digest('hex')

function poolWithAssetRows(
  manifestDigests: readonly string[],
  objectDigests: readonly string[],
  counts?: { connects: number }
) {
  const client = {
    query: async (text: string) => {
      if (text.includes('from plane_asset_manifests')) {
        return {
          rows: manifestDigests.map((digest) => ({ digest })),
          rowCount: manifestDigests.length,
        }
      }
      if (text.includes('from plane_asset_objects')) {
        return { rows: objectDigests.map((digest) => ({ digest })), rowCount: objectDigests.length }
      }
      return { rows: [], rowCount: 0 }
    },
    release: () => undefined,
  } as unknown as PoolClient
  return {
    connect: async () => {
      if (counts) counts.connects += 1
      return client
    },
  } as unknown as Pool
}

describe('orphaned asset file sweep', () => {
  it('deletes only aged store files that have no metadata row', async () => {
    const store = new MemoryAssetStore()
    const team = 'team-orphans'
    const encode = (value: string) => new TextEncoder().encode(value)
    const orphanObject = encode('orphan object')
    const orphanObjectDigest = sha(orphanObject)
    const liveObject = encode('live object')
    const liveObjectDigest = sha(liveObject)
    const orphanManifest = encode(JSON.stringify({ schemaVersion: 1, files: [] }))
    const orphanManifestDigest = sha(orphanManifest)
    const liveManifest = encode(JSON.stringify({ schemaVersion: 1, files: [], live: true }))
    const liveManifestDigest = sha(liveManifest)
    await store.putObject(team, orphanObjectDigest, orphanObject)
    await store.putObject(team, liveObjectDigest, liveObject)
    await store.putManifest(team, orphanManifestDigest, orphanManifest)
    await store.putManifest(team, liveManifestDigest, liveManifest)

    const writeTimes = (store as unknown as { writeTimes: Map<string, number> }).writeTimes
    const old = Date.now() - 8 * 86_400_000
    for (const key of writeTimes.keys()) writeTimes.set(key, old)

    const freshObject = encode('fresh orphan object')
    const freshObjectDigest = sha(freshObject)
    await store.putObject(team, freshObjectDigest, freshObject)

    const result = await pruneOrphanedAssetFiles(
      poolWithAssetRows([liveManifestDigest], [liveObjectDigest]),
      store
    )
    expect(result).toEqual({ manifests: 1, objects: 1 })
    expect(await store.hasObject(team, freshObjectDigest)).toBe(true)
    expect(await store.hasObject(team, orphanObjectDigest)).toBe(false)
    expect(await store.hasManifest(team, orphanManifestDigest)).toBe(false)
    expect(await store.hasObject(team, liveObjectDigest)).toBe(true)
    expect(await store.hasManifest(team, liveManifestDigest)).toBe(true)
  })

  it('reacquires the team lock for each bounded orphan batch', async () => {
    const store = new MemoryAssetStore()
    const team = 'team-orphan-batches'
    // 501 is one over the sweep's 500-file query batch. Unique content gives
    // each MemoryAssetStore entry its valid content-addressed digest.
    for (let index = 0; index < 501; index++) {
      const bytes = new TextEncoder().encode(`orphan-${index}`)
      await store.putObject(team, sha(bytes), bytes)
    }
    const writeTimes = (store as unknown as { writeTimes: Map<string, number> }).writeTimes
    for (const key of writeTimes.keys()) writeTimes.set(key, Date.now() - 2 * 86_400_000)
    const counts = { connects: 0 }

    const result = await pruneOrphanedAssetFiles(poolWithAssetRows([], [], counts), store)
    expect(result.objects).toBe(501)
    expect(counts.connects).toBe(2)
  })

  it('still sweeps aged orphans when row retention is disabled', async () => {
    const store = new MemoryAssetStore()
    const team = 'team-disabled-retention'
    const bytes = new TextEncoder().encode('orphan with disabled retention')
    const digest = sha(bytes)
    await store.putObject(team, digest, bytes)
    const writeTimes = (store as unknown as { writeTimes: Map<string, number> }).writeTimes
    for (const key of writeTimes.keys()) writeTimes.set(key, Date.now() - 2 * 86_400_000)

    const report = await pruneAssets(poolWithAssetRows([], []), store, 0)
    expect(report.orphanedObjectFilesDeleted).toBe(1)
    expect(await store.hasObject(team, digest)).toBe(false)
  })
})
