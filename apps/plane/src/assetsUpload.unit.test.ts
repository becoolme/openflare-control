import { createHash } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import type { Pool, PoolClient } from 'pg'
import { MemoryAssetStore } from './assetStore.js'
import { createPlaneStore } from './store.js'
import {
  parsePlaneAssetManifest,
  uploadPlaneAssetManifest,
  uploadPlaneAssetObject,
  PLANE_TEAM_ASSET_QUOTA,
} from './admin/assets.js'

const sha = (bytes: Uint8Array): string => createHash('sha256').update(bytes).digest('hex')

type QueryResult = { rows: Record<string, unknown>[]; rowCount: number }

function clientWith(
  handler: (text: string, values: unknown[] | undefined) => QueryResult | undefined,
  queries: string[] = []
): PoolClient {
  return {
    query: async (text: string, values?: unknown[]) => {
      queries.push(text)
      return (
        handler(text, values) ?? {
          rows: [],
          rowCount: 0,
        }
      )
    },
    release: () => undefined,
  } as unknown as PoolClient
}

function manifestBytes(files: { path: string; sha256: string; size: number }[]) {
  return new TextEncoder().encode(
    JSON.stringify({
      schemaVersion: 1,
      files: files.map((file) => ({ ...file, mime: 'text/plain' })),
    })
  )
}

describe('asset manifest upload validation', () => {
  it('uses one batched object stat call and does not validate inside the claim', async () => {
    const store = new MemoryAssetStore()
    const team = 'team-batched'
    const files: { path: string; sha256: string; size: number }[] = []
    for (let index = 0; index < 40; index++) {
      const bytes = new TextEncoder().encode(`object-${index}`)
      const digest = sha(bytes)
      await store.putObject(team, digest, bytes)
      files.push({ path: `/f-${index}.txt`, sha256: digest, size: bytes.byteLength })
    }
    const bytes = manifestBytes(files)
    const digest = sha(bytes)
    let statCalls = 0
    const original = store.statObjects.bind(store)
    store.statObjects = async (teamId, digests) => {
      statCalls += 1
      return original(teamId, digests)
    }
    const claimInputs: Record<string, unknown>[] = []
    const deps = {
      assetStore: store,
      pool: { connect: async () => clientWith(() => undefined) },
      store: {
        claimAssetsManifest: async (input: Record<string, unknown>) => {
          claimInputs.push(input)
          await (input.persistManifest as () => Promise<void>)()
        },
      },
    } as unknown as Parameters<typeof uploadPlaneAssetManifest>[0]

    await expect(uploadPlaneAssetManifest(deps, team, `${team}:w`, digest, bytes)).resolves.toEqual(
      {
        files: files.length,
      }
    )
    expect(statCalls).toBe(1)
    expect(claimInputs).toHaveLength(1)
    expect(await store.hasManifest(team, digest)).toBe(true)
  })

  it('pins a large object closure with one batched UPDATE', async () => {
    const team = 'team-pin-batch'
    const digest = 'a'.repeat(64)
    const objects = Array.from({ length: 64 }, (_, index) => ({
      digest: index.toString(16).padStart(64, '0'),
      bytes: 1,
    }))
    const queries: { text: string; values: unknown[] | undefined }[] = []
    const client = {
      query: async (text: string, values?: unknown[]) => {
        queries.push({ text, values })
        if (text.includes('coalesce(sum(total_bytes),0)')) {
          return { rows: [{ n: 0 }], rowCount: 1 }
        }
        if (text.includes('update plane_asset_objects')) {
          return { rows: [], rowCount: objects.length }
        }
        return { rows: [], rowCount: 0 }
      },
      release: () => undefined,
    } as unknown as PoolClient
    const pool = { connect: async () => client } as unknown as Pool

    await createPlaneStore(pool).claimAssetsManifest({
      digest,
      teamId: team,
      workerId: `${team}:w`,
      objects,
      totalBytes: objects.length,
      quotaBytes: 1024,
    })

    const pins = queries.filter((query) => query.text.includes('update plane_asset_objects'))
    expect(pins).toHaveLength(1)
    expect(pins[0]!.text).toContain('unnest')
    expect(pins[0]!.values?.[1]).toHaveLength(objects.length)
  })
})

describe('parsePlaneAssetManifest validation errors', () => {
  it('names an unrecognized manifest key instead of an empty suffix', () => {
    const bytes = new TextEncoder().encode(
      JSON.stringify({ schemaVersion: 1, files: [], stray: 1 })
    )
    expect(() => parsePlaneAssetManifest(bytes)).toThrow(
      'Invalid asset manifest: unrecognized key(s) "stray"'
    )
  })

  it('keeps the plain field-path shape for field-level issues', () => {
    const bytes = new TextEncoder().encode(JSON.stringify({ schemaVersion: 1, files: 'nope' }))
    expect(() => parsePlaneAssetManifest(bytes)).toThrow('Invalid asset manifest: files')
  })
})

describe('asset upload cleanup guards', () => {
  async function uploadOverQuota(rowExists: boolean) {
    const store = new MemoryAssetStore()
    const team = 'team-cleanup'
    const bytes = new TextEncoder().encode('object bytes')
    const digest = sha(bytes)
    const queries: string[] = []
    const events: string[] = []
    let connections = 0
    const pool = {
      connect: async () => {
        const id = ++connections
        events.push(`connect${id}`)
        const client = clientWith((text) => {
          if (text.includes('coalesce(sum(bytes),0)')) {
            return { rows: [{ n: PLANE_TEAM_ASSET_QUOTA }], rowCount: 1 }
          }
          if (text.includes('from plane_asset_objects')) {
            return { rows: rowExists ? [{ '?column?': 1 }] : [], rowCount: rowExists ? 1 : 0 }
          }
          return undefined
        }, queries)
        client.release = () => events.push(`release${id}`)
        return client
      },
    }
    const deps = {
      assetStore: store,
      pool,
      store: {},
    } as unknown as Parameters<typeof uploadPlaneAssetObject>[0]
    await expect(uploadPlaneAssetObject(deps, team, digest, bytes)).rejects.toThrow(
      'Asset quota exceeded'
    )
    return { store, team, digest, events }
  }

  it('removes bytes after a rollback when no object row exists', async () => {
    const { store, team, digest, events } = await uploadOverQuota(false)
    expect(await store.hasObject(team, digest)).toBe(false)
    // The cleanup recheck uses a second pooled connection. The transaction
    // client must be released first, or a size-one pool cannot make progress.
    expect(events.indexOf('release1')).toBeLessThan(events.indexOf('connect2'))
  })

  it('keeps bytes after a rollback when a competing upload committed the row', async () => {
    const { store, team, digest } = await uploadOverQuota(true)
    expect(await store.hasObject(team, digest)).toBe(true)
  })

  it('keeps manifest bytes when a competing claim committed before cleanup', async () => {
    const store = new MemoryAssetStore()
    const team = 'team-manifest-race'
    const bytes = manifestBytes([])
    const digest = sha(bytes)
    const client = clientWith((text) => {
      if (text.includes('from plane_asset_manifests')) {
        return { rows: [{ '?column?': 1 }], rowCount: 1 }
      }
      return undefined
    })
    const deps = {
      assetStore: store,
      pool: { connect: async () => client },
      store: {
        claimAssetsManifest: async () => {
          throw new Error('claim failed')
        },
      },
    } as unknown as Parameters<typeof uploadPlaneAssetManifest>[0]

    await expect(uploadPlaneAssetManifest(deps, team, `${team}:w`, digest, bytes)).rejects.toThrow(
      'claim failed'
    )
    expect(await store.hasManifest(team, digest)).toBe(true)
  })
})
