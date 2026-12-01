import { readFile } from 'node:fs/promises'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { Pool } from 'pg'
import {
  canonicalControlPlaneSnapshotV2,
  type VrtBindingRecord,
  type VrtCellTx,
  type VrtCellWorkerView,
  type VrtControlStore,
} from 'openflare-control'
import { createPlaneStore } from './store.js'
import { publishCell, publishCellInTransaction } from './publish.js'
import { resolvePlaneSigningKey } from './signing.js'

const url = process.env.DATABASE_URL
const maybe = url ? describe : describe.skip

maybe('publishCell', () => {
  let pool: Pool
  let store: VrtControlStore
  const cluster = `pub-${Date.now()}`
  const team = `pub-team-${Date.now()}`

  beforeAll(async () => {
    pool = new Pool({ connectionString: url })
    await pool.query(await readFile(new URL('./schema.sql', import.meta.url), 'utf8'))
    store = createPlaneStore(pool)
    await pool.query(
      `insert into plane_workers (id, team_id, cluster_id, name) values ($1,$2,$3,'w')`,
      [`${team}:w`, team, cluster]
    )
    const { version } = await store.createVersionWithBindings({
      workerId: `${team}:w`,
      versionId: `pv-${Date.now()}`,
      bundleSha256: 'd'.repeat(64),
      bundleKey: 'workers/v1/bundles/' + 'd'.repeat(64),
      bundleBytes: 8,
      mainModule: 'index.js',
      modules: [],
      compatibilityDate: '2024-01-01',
      compatibilityFlags: [],
      crons: [],
      quotas: { cpuMs: 50, memoryMb: 128, subrequests: 50, outboundConnections: 16 },
      varValues: {},
      bindingsFingerprint: 'd'.repeat(32),
      runtimeConfigDigest: 'd'.repeat(64),
      bindings: [],
      createdById: 'test',
    })
    await store.runCellTransaction(cluster, (tx) =>
      tx.activateVersion(`${team}:w`, version.versionId)
    )
  })
  afterAll(async () => {
    await pool.end()
  })

  it('increments the revision and records a verifiable signed envelope', async () => {
    const signing = resolvePlaneSigningKey('publish-test-secret-0123456789abcdef')
    const first = await publishCell(store, { cellId: cluster, signing })
    const second = await publishCell(store, {
      cellId: cluster,
      signing,
      cause: 'SYSTEM_RENEWAL',
    })
    expect(second).toBe(first + 1)

    const latest = await store.latestPublication(cluster)
    expect(latest?.revision).toBe(second)
    expect(latest?.payloadDigest).toBe(
      (await import('node:crypto'))
        .createHash('sha256')
        .update(canonicalControlPlaneSnapshotV2((latest!.envelope as { payload: unknown }).payload))
        .digest('hex')
    )
    const envelope = latest!.envelope as {
      kind: string
      payload: { tenants: { workers: { workerId: string }[] }[] }
    }
    expect(envelope.kind).toBe('compute.desired')
    expect(envelope.payload.tenants[0]!.workers[0]!.workerId).toBe(`${team}:w`)
  })

  it('serializes concurrent publishes on the cell row', async () => {
    const signing = resolvePlaneSigningKey('publish-test-secret-0123456789abcdef')
    const revisions = await Promise.all(
      Array.from({ length: 4 }, () => publishCell(store, { cellId: cluster, signing }))
    )
    expect(new Set(revisions).size).toBe(4)
    expect((await store.latestPublication(cluster))?.revision).toBe(Math.max(...revisions))
  })

  it('pins the exact asset manifest and object closure while publishing', async () => {
    const signing = resolvePlaneSigningKey('publish-test-secret-0123456789abcdef')
    const suffix = Math.random().toString(16).slice(2, 10)
    const pinCell = `pubpin-${suffix}`
    const pinTeam = `pubpt-${suffix}`
    const workerId = `${pinTeam}:assets`
    const versionId = `v-assets-${suffix}`
    const manifestDigest = '2'.repeat(64)
    const objectDigest = '3'.repeat(64)
    await pool.query(
      'insert into plane_workers (id, team_id, cluster_id, name) values ($1,$2,$3,$4)',
      [workerId, pinTeam, pinCell, 'assets']
    )
    await pool.query('insert into plane_asset_objects (team_id, digest, bytes) values ($1,$2,1)', [
      pinTeam,
      objectDigest,
    ])
    await pool.query(
      'insert into plane_asset_manifests (team_id, digest, total_bytes, objects) values ($1,$2,1,$3)',
      [pinTeam, manifestDigest, JSON.stringify([{ digest: objectDigest, bytes: 1 }])]
    )
    await store.createVersionWithBindings({
      workerId,
      versionId,
      bundleSha256: 'f'.repeat(64),
      bundleKey: `workers/v1/bundles/${'f'.repeat(64)}`,
      bundleBytes: 8,
      mainModule: 'index.js',
      modules: [],
      compatibilityDate: '2024-01-01',
      compatibilityFlags: [],
      crons: [],
      quotas: { cpuMs: 50, memoryMb: 128, subrequests: 50, outboundConnections: 16 },
      varValues: {},
      bindingsFingerprint: `fp-assets-${suffix}`,
      runtimeConfigDigest: `rc-assets-${suffix}`,
      bindings: [
        {
          type: 'ASSETS',
          name: 'ASSETS',
          resourceId: manifestDigest,
          permissionRead: true,
          permissionWrite: false,
        },
      ],
      createdById: 'test',
    })
    await store.runCellTransaction(pinCell, (tx) => tx.activateVersion(workerId, versionId))
    const revision = await publishCell(store, { cellId: pinCell, signing })
    expect(revision).toBe(1)
    for (const [table, digest] of [
      ['plane_asset_manifests', manifestDigest],
      ['plane_asset_objects', objectDigest],
    ] as const) {
      const result = await pool.query(
        `select last_referenced_at from ${table} where team_id=$1 and digest=$2`,
        [pinTeam, digest]
      )
      expect(result.rows[0]?.last_referenced_at).toBeTruthy()
    }
  })

  it('rolls back a publication whose asset closure cannot be pinned', async () => {
    const signing = resolvePlaneSigningKey('publish-test-secret-0123456789abcdef')
    const suffix = Math.random().toString(16).slice(2, 10)
    const pinCell = `pubpinmissing-${suffix}`
    const pinTeam = `pubpm-${suffix}`
    const workerId = `${pinTeam}:assets`
    const versionId = `v-assets-missing-${suffix}`
    const manifestDigest = '4'.repeat(64)
    const missingObjectDigest = '5'.repeat(64)
    await pool.query(
      'insert into plane_workers (id, team_id, cluster_id, name) values ($1,$2,$3,$4)',
      [workerId, pinTeam, pinCell, 'assets']
    )
    await pool.query(
      'insert into plane_asset_manifests (team_id, digest, total_bytes, objects) values ($1,$2,1,$3)',
      [pinTeam, manifestDigest, JSON.stringify([{ digest: missingObjectDigest, bytes: 1 }])]
    )
    await store.createVersionWithBindings({
      workerId,
      versionId,
      bundleSha256: '6'.repeat(64),
      bundleKey: `workers/v1/bundles/${'6'.repeat(64)}`,
      bundleBytes: 8,
      mainModule: 'index.js',
      modules: [],
      compatibilityDate: '2024-01-01',
      compatibilityFlags: [],
      crons: [],
      quotas: { cpuMs: 50, memoryMb: 128, subrequests: 50, outboundConnections: 16 },
      varValues: {},
      bindingsFingerprint: `fp-assets-missing-${suffix}`,
      runtimeConfigDigest: `rc-assets-missing-${suffix}`,
      bindings: [
        {
          type: 'ASSETS',
          name: 'ASSETS',
          resourceId: manifestDigest,
          permissionRead: true,
          permissionWrite: false,
        },
      ],
      createdById: 'test',
    })
    await store.runCellTransaction(pinCell, (tx) => tx.activateVersion(workerId, versionId))

    const error = await publishCell(store, { cellId: pinCell, signing }).catch((e: unknown) => e)
    expect(error).toMatchObject({ status: 409, errorCode: 'VRT_ASSET_PUBLICATION_PIN_MISSING' })
    expect(await store.latestPublication(pinCell)).toBeNull()
    expect(
      (
        await pool.query(
          'select last_referenced_at from plane_asset_manifests where team_id=$1 and digest=$2',
          [pinTeam, manifestDigest]
        )
      ).rows[0]?.last_referenced_at
    ).toBeNull()
  })

  it('fails only when the publication target itself is excluded', async () => {
    const signing = resolvePlaneSigningKey('publish-test-secret-0123456789abcdef')
    const suffix = Math.random().toString(16).slice(2, 10)
    const cycleCell = `pubcyc-${suffix}`
    const cycleTeam = `pubct-${suffix}`

    const seedActiveWorker = async (
      name: string,
      bindings: readonly VrtBindingRecord[]
    ): Promise<{ workerId: string; versionId: string }> => {
      const workerId = `${cycleTeam}:${name}`
      const versionId = `v-${name}-${suffix}`
      await pool.query(
        'insert into plane_workers (id, team_id, cluster_id, name) values ($1,$2,$3,$4)',
        [workerId, cycleTeam, cycleCell, name]
      )
      await store.createVersionWithBindings({
        workerId,
        versionId,
        bundleSha256: 'e'.repeat(64),
        bundleKey: `workers/v1/bundles/${'e'.repeat(64)}`,
        bundleBytes: 8,
        mainModule: 'index.js',
        modules: [],
        compatibilityDate: '2024-01-01',
        compatibilityFlags: [],
        crons: [],
        quotas: { cpuMs: 50, memoryMb: 128, subrequests: 50, outboundConnections: 16 },
        varValues: {},
        bindingsFingerprint: `fp-${name}-${suffix}`,
        runtimeConfigDigest: `rc-${name}-${suffix}`,
        bindings,
        createdById: 'test',
      })
      await store.runCellTransaction(cycleCell, (tx) => tx.activateVersion(workerId, versionId))
      return { workerId, versionId }
    }

    const a = await seedActiveWorker('a', [
      {
        type: 'SERVICE',
        name: 'B',
        resourceId: `${cycleTeam}:b`,
        permissionRead: true,
        permissionWrite: true,
      },
    ])
    await seedActiveWorker('b', [
      {
        type: 'SERVICE',
        name: 'A',
        resourceId: a.workerId,
        permissionRead: true,
        permissionWrite: true,
      },
    ])

    const rejected = await publishCell(store, {
      cellId: cycleCell,
      signing,
      workerId: a.workerId,
      versionId: a.versionId,
      requestTeamId: cycleTeam,
    }).catch((error: unknown) => error)
    expect(rejected).toMatchObject({
      status: 409,
      errorCode: 'VRT_PUBLICATION_TARGET_EXCLUDED',
    })
    expect((rejected as Error).message).toContain('service bindings form a cycle')
    expect(await store.latestPublication(cycleCell)).toBeNull()

    // Pre-existing poisoned workers do not block an unrelated valid target:
    // only the publication's own target exclusion is fatal.
    const c = await seedActiveWorker('c', [])
    const revision = await publishCell(store, {
      cellId: cycleCell,
      signing,
      workerId: c.workerId,
      versionId: c.versionId,
      requestTeamId: cycleTeam,
    })
    expect(revision).toBe(1)
    const latest = await store.latestPublication(cycleCell)
    const payload = (
      latest?.envelope as { payload: { tenants: { workers: { workerId: string }[] }[] } }
    ).payload
    expect(payload.tenants[0]?.workers.map((worker) => worker.workerId)).toEqual([c.workerId])
  })

  it('fails target publication after budget eviction and rejects an over-cap requester', async () => {
    const signing = resolvePlaneSigningKey('publish-test-secret-0123456789abcdef')
    const jsonVars = Object.fromEntries(
      Array.from({ length: 5 }, (_, index) => [`J${index}`, 'x'.repeat(15_000)])
    )
    const bigWorker = (workerId: string, teamId: string): VrtCellWorkerView => ({
      workerId,
      teamId,
      name: workerId.includes(':') ? workerId.slice(workerId.indexOf(':') + 1) : workerId,
      versionId: `v-${workerId}`,
      artifactDigest: 'a'.repeat(64),
      compatibilityDate: '2024-01-01',
      compatibilityFlags: [],
      bindings: [],
      hostnames: [],
      crons: [],
      jsonVars,
      quotas: { cpuMs: 50, memoryMb: 128, subrequests: 50, outboundConnections: 16 },
      changedAt: new Date('2025-01-01T00:00:00Z'),
    })
    const txFor = (workers: readonly VrtCellWorkerView[]): VrtCellTx =>
      ({
        cellId: 'budget-cell',
        lockCell: async () => true,
        allocateRevision: async () => 1,
        cellView: async () => workers,
        pendingDoTombstones: async () => [],
        flagshipApps: async () => [],
        createPublication: async (input: unknown) => input,
      }) as unknown as VrtCellTx

    // A worker id without the plane's `<team>:<name>` shape exercises the
    // no-requester path: the over-cap tenant is evicted, the target is in the
    // exclusion list, and the publish must fail instead of returning success.
    const evicted = await publishCellInTransaction(txFor([bigWorker('big', 'budget-team')]), {
      cellId: 'budget-cell',
      signing,
      workerId: 'big',
    }).catch((error: unknown) => error)
    expect(evicted).toMatchObject({
      status: 409,
      errorCode: 'VRT_PUBLICATION_TARGET_EXCLUDED',
    })
    expect((evicted as Error).message).toContain('tenant evicted: share cap exceeded')

    // On a request path the same tenant is never silently evicted: threading
    // requestTeamId makes the publication reject with the contract's 413.
    const overCap = await publishCellInTransaction(
      txFor([bigWorker('budget-team:big', 'budget-team')]),
      {
        cellId: 'budget-cell',
        signing,
        workerId: 'budget-team:big',
        requestTeamId: 'budget-team',
      }
    ).catch((error: unknown) => error)
    expect(overCap).toMatchObject({ status: 413, errorCode: 'VRT_CELL_BUDGET_EXCEEDED' })

    // Compatibility fallback: plane worker ids encode their team as
    // `<team>:<name>`, so older publish callers that cannot thread the new
    // option still protect the target tenant instead of silently evicting it.
    const fallback = await publishCellInTransaction(
      txFor([bigWorker('budget-team:big', 'budget-team')]),
      {
        cellId: 'budget-cell',
        signing,
        workerId: 'budget-team:big',
      }
    ).catch((error: unknown) => error)
    expect(fallback).toMatchObject({ status: 413, errorCode: 'VRT_CELL_BUDGET_EXCEEDED' })
  })
})
