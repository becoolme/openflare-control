import { describe, expect, it, vi } from 'vitest'
import type { OfStoreVersion } from 'openflare-control'
import { resolveVersionByIdentifier, workerVersionWire } from './workerVersionIdentifiers.js'
import type { AdminDeps } from './context.js'

const version = (versionId: string, id = '11111111-1111-4111-8111-111111111111') =>
  ({
    id,
    workerId: 'team:worker',
    versionId,
    bundleSha256: 'a'.repeat(64),
    bundleKey: 'key',
    bundleBytes: 1,
    mainModule: 'index.js',
    modules: [],
    compatibilityDate: '2025-01-01',
    compatibilityFlags: [],
    crons: [],
    quotas: { cpuMs: 1, memoryMb: 1, subrequests: 1, outboundConnections: 1 },
    varValues: {},
    bindingsFingerprint: 'b'.repeat(32),
    runtimeConfigDigest: 'c'.repeat(64),
    assetsRouting: null,
    assetsRunWorkerFirst: [],
    assetsBasePath: null,
    exportedClassNames: [],
    jsonVars: null,
    versionMetadata: null,
    tailConsumers: [],
    streamingTailConsumers: [],
    queueConsumers: [],
    status: 'ACTIVE',
    statusReason: null,
    createdAt: new Date('2026-01-01T00:00:00Z'),
    bindings: [],
  }) as OfStoreVersion

function depsFor(store: Partial<AdminDeps['store']>, query = vi.fn()) {
  return {
    deps: { store, pool: { query } } as unknown as AdminDeps,
    query,
  }
}

describe('workerVersionWire', () => {
  it('keeps the legacy id alias while naming rowId and the serving row explicitly', () => {
    const active = workerVersionWire(version('v-active'), 'v-active')
    const inactive = workerVersionWire(version('v-candidate'), 'v-active')
    expect(active.rowId).toBe(active.id)
    expect(active.isActive).toBe(true)
    expect(inactive.isActive).toBe(false)
    expect(workerVersionWire(version('v-create'))).not.toHaveProperty('isActive')
  })
})

describe('resolveVersionByIdentifier', () => {
  it('prefers an exact versionId even when it is UUID-shaped', async () => {
    const exactId = '22222222-2222-4222-8222-222222222222'
    const exact = version(exactId)
    const query = vi.fn(() => {
      throw new Error('rowId fallback must not run')
    })
    const { deps } = depsFor({ getVersionByVersionId: vi.fn(async () => exact) }, query)
    await expect(resolveVersionByIdentifier(deps, 'team:worker', exactId)).resolves.toBe(exact)
  })

  it('resolves a UUID rowId to its canonical versionId', async () => {
    const rowId = '33333333-3333-4333-8333-333333333333'
    const resolved = version('v-canonical', rowId)
    const getVersionByVersionId = vi
      .fn()
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(resolved)
    const query = vi.fn(async () => ({ rows: [{ version_id: 'v-canonical' }] }))
    const { deps } = depsFor({ getVersionByVersionId }, query)
    await expect(resolveVersionByIdentifier(deps, 'team:worker', rowId)).resolves.toBe(resolved)
    expect(query).toHaveBeenCalledWith(expect.stringContaining("row->>'id'"), [
      'team:worker',
      rowId,
    ])
    expect(getVersionByVersionId).toHaveBeenLastCalledWith('team:worker', 'v-canonical')
  })

  it('refuses a duplicated rowId instead of guessing', async () => {
    const rowId = '55555555-5555-4555-8555-555555555555'
    const query = vi.fn(async () => ({
      rows: [{ version_id: 'v-one' }, { version_id: 'v-two' }],
    }))
    const { deps } = depsFor({ getVersionByVersionId: vi.fn(async () => null) }, query)
    await expect(resolveVersionByIdentifier(deps, 'team:worker', rowId)).rejects.toMatchObject({
      status: 409,
      errorCode: 'OF_VERSION_IDENTIFIER_AMBIGUOUS',
    })
  })

  it('normalizes UUID text before the rowId lookup', async () => {
    const rowId = '44444444-4444-4444-8444-444444444444'
    const query = vi.fn(async () => ({ rows: [] }))
    const { deps } = depsFor({ getVersionByVersionId: vi.fn(async () => null) }, query)
    await expect(
      resolveVersionByIdentifier(deps, 'team:worker', rowId.toUpperCase())
    ).resolves.toBeNull()
    expect(query).toHaveBeenCalledWith(expect.anything(), ['team:worker', rowId])
  })

  it('does not scan rowIds for an identifier that cannot be a UUID rowId', async () => {
    const query = vi.fn()
    const { deps } = depsFor({ getVersionByVersionId: vi.fn(async () => null) }, query)
    await expect(resolveVersionByIdentifier(deps, 'team:worker', 'v-missing')).resolves.toBeNull()
    expect(query).not.toHaveBeenCalled()
  })
})
