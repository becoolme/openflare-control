/**
 * Behaviour beyond the shared conformance suite: the ACK state machine,
 * retention edge cases, hostname uniqueness and the explicit 501 for port
 * methods the reference plane does not implement yet.
 */
import { readFile } from 'node:fs/promises'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { Pool } from 'pg'
import { OfControlError, type OfControlStore } from 'openflare-control'
import { createPlaneStore } from './store.js'

const url = process.env.DATABASE_URL
const maybe = url ? describe : describe.skip

maybe('reference store behaviour', () => {
  let pool: Pool
  let store: OfControlStore
  const cluster = `beh-${Date.now()}`

  beforeAll(async () => {
    pool = new Pool({ connectionString: url })
    await pool.query(await readFile(new URL('./schema.sql', import.meta.url), 'utf8'))
    store = createPlaneStore(pool)
  })
  afterAll(async () => {
    await pool.end()
  })

  async function publish(envelopeDigest: string): Promise<number> {
    return store.runCellTransaction(cluster, async (tx) => {
      const revision = await tx.allocateRevision()
      await tx.createPublication({
        cause: 'DEPLOY',
        publishedById: null,
        revision,
        envelope: { schemaVersion: 1, revision },
        payloadDigest: 'a'.repeat(64),
        envelopeDigest,
        issuedAt: new Date(),
        expiresAt: new Date(Date.now() + 60 * 60 * 1000),
      })
      return revision
    })
  }

  it('enforces the ACK state machine atomically', async () => {
    const revision = await publish('e'.repeat(64))
    const ack = { status: 'APPLIED' as const, ackedAt: new Date(), envelopeDigest: 'e'.repeat(64) }
    expect(await store.recordPublicationAck(cluster, revision, ack)).toBe('written')
    expect(await store.recordPublicationAck(cluster, revision, ack)).toBe('idempotent')
    expect(
      await store.recordPublicationAck(cluster, revision, { ...ack, status: 'REJECTED' })
    ).toBe('terminal')
    expect(await store.recordPublicationAck(cluster, revision + 999, ack)).toBe('missing')
  })

  it('never lets two conflicting acks both win', async () => {
    const revision = await publish('f'.repeat(64))
    const base = { ackedAt: new Date(), envelopeDigest: 'f'.repeat(64) }
    const outcomes = await Promise.all([
      store.recordPublicationAck(cluster, revision, { ...base, status: 'APPLIED' }),
      store.recordPublicationAck(cluster, revision, { ...base, status: 'REJECTED' }),
    ])
    expect(outcomes.filter((o) => o === 'written')).toHaveLength(1)
    expect(outcomes.filter((o) => o === 'terminal')).toHaveLength(1)
    const row = await store.findPublication(cluster, revision)
    expect(['APPLIED', 'REJECTED']).toContain(row?.ackStatus)
  })

  it('retains pending publications and the latest APPLIED one regardless of keep-N', async () => {
    const terminal1 = await publish('1'.repeat(64))
    const terminal2 = await publish('2'.repeat(64))
    const pending = await publish('3'.repeat(64))
    for (const [rev, d] of [
      [terminal1, '1'.repeat(64)],
      [terminal2, '2'.repeat(64)],
    ] as const) {
      await store.recordPublicationAck(cluster, rev, {
        status: 'APPLIED',
        ackedAt: new Date(),
        envelopeDigest: d,
      })
    }
    await store.pruneTerminalPublications({
      keepPerCell: 0,
      batchSize: 10,
      maxRows: 100,
      deadlineMs: 5_000,
    })
    expect(await store.findPublication(cluster, terminal1)).toBeNull()
    // The latest APPLIED revision rebuilds render inputs, so it survives even
    // when newer unresolved revisions exist.
    expect(await store.findPublication(cluster, terminal2)).not.toBeNull()
    expect(await store.findPublication(cluster, pending)).not.toBeNull()
  })

  it('prunes every resolved status beyond keep-N but keeps the newest revisions', async () => {
    const pruneCluster = `${cluster}-prune`
    const publishPrune = (envelopeDigest: string): Promise<number> =>
      store.runCellTransaction(pruneCluster, async (tx) => {
        const revision = await tx.allocateRevision()
        await tx.createPublication({
          cause: 'DEPLOY',
          publishedById: null,
          revision,
          envelope: { schemaVersion: 1, revision },
          payloadDigest: 'a'.repeat(64),
          envelopeDigest,
          issuedAt: new Date(),
          expiresAt: new Date(Date.now() + 60 * 60 * 1000),
        })
        return revision
      })
    const revisions = []
    const statuses = ['APPLIED', 'EXPIRED', 'SUPERSEDED', 'ACKED', 'PARTIAL', 'REJECTED']
    for (const [index, status] of statuses.entries()) {
      const revision = await publishPrune(String(index + 1).repeat(64))
      await pool.query(
        'update plane_publications set ack_status=$3 where cell_id=$1 and revision=$2',
        [pruneCluster, revision, status]
      )
      revisions.push(revision)
    }
    const latestApplied = revisions[0]! // the only APPLIED row, older than keep
    const result = await store.pruneTerminalPublications({
      keepPerCell: 2,
      batchSize: 10,
      maxRows: 100,
      deadlineMs: 5_000,
    })
    expect(result.deletedRows).toBeGreaterThanOrEqual(3)
    expect(result.truncated).toBe(false)
    // The newest two revisions and the latest APPLIED row survive; the older
    // resolved statuses (including EXPIRED/SUPERSEDED/ACKED/PARTIAL) go.
    expect(await store.findPublication(pruneCluster, latestApplied)).not.toBeNull()
    expect(await store.findPublication(pruneCluster, revisions[1]!)).toBeNull()
    expect(await store.findPublication(pruneCluster, revisions[2]!)).toBeNull()
    expect(await store.findPublication(pruneCluster, revisions[3]!)).toBeNull()
    for (const revision of revisions.slice(4)) {
      expect(await store.findPublication(pruneCluster, revision)).not.toBeNull()
    }
  })

  it('indexes publication asset references for retention', async () => {
    const manifest = 'd'.repeat(64)
    const team = `${cluster}-team`
    await pool.query(
      'insert into plane_asset_manifests (team_id, digest, objects) values ($1,$2,$3)',
      [team, manifest, '[]']
    )
    const revision = await store.runCellTransaction(cluster, async (tx) => {
      const rev = await tx.allocateRevision()
      await tx.createPublication({
        cause: 'DEPLOY',
        publishedById: null,
        revision: rev,
        envelope: {
          schemaVersion: 1,
          revision: rev,
          payload: {
            tenants: [
              {
                tenantId: team,
                workers: [
                  {
                    workerId: `${team}:w`,
                    bindings: [{ type: 'assets', manifestDigest: manifest }],
                  },
                  { workerId: `${team}:x`, bindings: [{ type: 'assets' }] },
                ],
              },
            ],
          },
        },
        payloadDigest: 'b'.repeat(64),
        envelopeDigest: 'c'.repeat(64),
        issuedAt: new Date(),
        expiresAt: new Date(Date.now() + 60 * 60 * 1000),
      })
      return rev
    })
    const indexed = await pool.query(
      `select p.assets_indexed, a.team_id, a.digest
         from plane_publications p
         left join plane_publication_assets a on a.publication_id=p.id
        where p.cell_id=$1 and p.revision=$2`,
      [cluster, revision]
    )
    expect(indexed.rows).toEqual([{ assets_indexed: true, team_id: team, digest: manifest }])
  })

  it('keeps hostnames unique across workers', async () => {
    const shared = `shared-${cluster}.example.com`
    for (const name of ['a', 'b']) {
      await pool.query(
        `insert into plane_workers (id, team_id, cluster_id, name)
         values ($1,$2,$3,$4) on conflict do nothing`,
        [`${cluster}:${name}`, cluster, cluster, name]
      )
    }
    await pool.query('insert into plane_hostnames (id, hostname, worker_id) values ($1,$2,$3)', [
      `${cluster}:a:h`,
      shared,
      `${cluster}:a`,
    ])
    await expect(
      pool.query('insert into plane_hostnames (id, hostname, worker_id) values ($1,$2,$3)', [
        `${cluster}:b:h`,
        shared,
        `${cluster}:b`,
      ])
    ).rejects.toMatchObject({ code: '23505' })
    expect(await store.isHostnameTaken(shared)).toBe(true)
    expect(await store.isHostnameTaken(shared, { excludeWorkerId: `${cluster}:a` })).toBe(false)
    expect(await store.isHostnameTaken(`free-${cluster}.example.com`)).toBe(false)
  })

  it('fails activation unless the worker and version updates each affect one row', async () => {
    const workerId = `${cluster}:strict-activation`
    await pool.query(
      'insert into plane_workers (id, team_id, cluster_id, name) values ($1,$2,$3,$4)',
      [workerId, cluster, cluster, 'strict-activation']
    )
    const error = await store
      .runCellTransaction(cluster, (tx) => tx.activateVersion(workerId, 'missing-version'))
      .catch((e: unknown) => e)
    expect(error).toMatchObject({ status: 404, errorCode: 'OF_VERSION_NOT_FOUND' })
    expect(
      (await pool.query('select active_version_id from plane_workers where id=$1', [workerId]))
        .rows[0]?.active_version_id
    ).toBeNull()
  })

  it('answers unimplemented port methods with a typed 501', async () => {
    const error = await (store as unknown as { definitelyUnimplemented: () => Promise<void> })
      .definitelyUnimplemented()
      .catch((e) => e)
    expect(error).toBeInstanceOf(OfControlError)
    expect(error.status).toBe(501)
    expect(error.message).toMatch(/not implemented|does not implement/)
  })

  it('does not fake promise protocol members on the store proxy', () => {
    expect((store as unknown as { then?: unknown }).then).toBeUndefined()
  })
})

maybe('reference store revisions and versions', () => {
  let pool: Pool
  let store: OfControlStore
  const cluster = `rev-${Date.now()}`

  beforeAll(async () => {
    pool = new Pool({ connectionString: url })
    await pool.query(await readFile(new URL('./schema.sql', import.meta.url), 'utf8'))
    store = createPlaneStore(pool)
  })
  afterAll(async () => {
    await pool.end()
  })

  it('raises the revision floor only within the bounded delta', async () => {
    const revision = await store.runCellTransaction(cluster, (tx) => tx.allocateRevision())
    expect(await store.raiseCellRevisionFloor(cluster, revision)).toBe('ok')
    expect(await store.raiseCellRevisionFloor(cluster, revision + 5)).toBe('raised')
    expect(await store.raiseCellRevisionFloor(cluster, revision)).toBe('ok')
    expect(await store.raiseCellRevisionFloor(cluster, revision + 1_000_000)).toBe('rejected')
    expect(await store.raiseCellRevisionFloor(cluster, -1)).toBe('rejected')
  })

  it('lists newest versions first and honours alwaysInclude', async () => {
    await pool.query(
      `insert into plane_workers (id, team_id, cluster_id, name) values ($1,$2,$3,'v')`,
      [`${cluster}:v`, cluster, cluster]
    )
    const run = `${Date.now()}-${Math.random().toString(36).slice(2, 6)}`
    const make = (suffix: string) =>
      store.createVersionWithBindings({
        workerId: `${cluster}:v`,
        versionId: `ver-${suffix}-${run}`,
        bundleSha256: suffix.repeat(64).slice(0, 64),
        bundleKey: `workers/v1/bundles/${suffix.repeat(64).slice(0, 64)}`,
        bundleBytes: 1,
        mainModule: 'index.js',
        modules: [],
        compatibilityDate: '2024-01-01',
        compatibilityFlags: [],
        crons: [],
        quotas: { cpuMs: 1000, memoryMb: 64, subrequests: 1, outboundConnections: 1 },
        varValues: {},
        bindingsFingerprint: suffix.repeat(32),
        runtimeConfigDigest: suffix.repeat(64).slice(0, 64),
        bindings: [],
        createdById: 'test',
      })
    const first = await make('a')
    await make('b')
    const limited = await store.listVersions(`${cluster}:v`, { limit: 1 })
    expect(limited).toHaveLength(1)
    expect(limited[0]!.versionId).toBe(`ver-b-${run}`)
    const withOld = await store.listVersions(`${cluster}:v`, {
      limit: 1,
      alwaysIncludeVersionId: first.version.versionId,
    })
    expect(withOld.map((v) => v.versionId)).toContain(first.version.versionId)
  })

  it('supersedes previously active versions when activation moves the pointer', async () => {
    const run = `${Date.now()}-${Math.random().toString(36).slice(2, 6)}`
    const workerId = `${cluster}:activate-${run}`
    await pool.query(
      `insert into plane_workers (id, team_id, cluster_id, name) values ($1,$2,$3,'activate')`,
      [workerId, cluster, cluster]
    )
    const make = async (suffix: string) =>
      (
        await store.createVersionWithBindings({
          workerId,
          versionId: `activate-${suffix}-${run}`,
          bundleSha256: suffix.repeat(64).slice(0, 64),
          bundleKey: `workers/v1/bundles/${suffix.repeat(64).slice(0, 64)}`,
          bundleBytes: 1,
          mainModule: 'index.js',
          modules: [],
          compatibilityDate: '2024-01-01',
          compatibilityFlags: [],
          crons: [],
          quotas: { cpuMs: 1000, memoryMb: 64, subrequests: 1, outboundConnections: 1 },
          varValues: {},
          bindingsFingerprint: suffix.repeat(32),
          runtimeConfigDigest: suffix.repeat(64).slice(0, 64),
          bindings: [],
          createdById: 'test',
        })
      ).version
    const first = await make('c')
    const second = await make('d')
    await store.runCellTransaction(cluster, (tx) => tx.activateVersion(workerId, first.versionId))
    await store.runCellTransaction(cluster, (tx) => tx.activateVersion(workerId, second.versionId))
    expect((await store.getVersionByVersionId(workerId, first.versionId))?.status).toBe(
      'SUPERSEDED'
    )
    expect((await store.getVersionByVersionId(workerId, second.versionId))?.status).toBe('ACTIVE')
    await store.runCellTransaction(cluster, (tx) => tx.activateVersion(workerId, first.versionId))
    expect((await store.getVersionByVersionId(workerId, first.versionId))?.status).toBe('ACTIVE')
    expect((await store.getVersionByVersionId(workerId, second.versionId))?.status).toBe(
      'SUPERSEDED'
    )

    await pool.query(`update plane_versions set status='ACTIVE' where worker_id=$1`, [workerId])
    await pool.query(await readFile(new URL('./schema.sql', import.meta.url), 'utf8'))
    expect((await store.getVersionByVersionId(workerId, first.versionId))?.status).toBe('ACTIVE')
    expect((await store.getVersionByVersionId(workerId, second.versionId))?.status).toBe(
      'SUPERSEDED'
    )
  })

  it('marks an uploaded version failed but never an active one', async () => {
    const run = `${Date.now()}-${Math.random().toString(36).slice(2, 6)}`
    await pool.query(
      `insert into plane_workers (id, team_id, cluster_id, name, active_version_id)
       values ($1,$2,$3,'m','active-1')`,
      [`${cluster}:m-${run}`, cluster, cluster]
    )
    for (const [versionId, status] of [
      [`uploaded-${run}`, 'UPLOADED'],
      [`active-${run}`, 'ACTIVE'],
    ] as const) {
      await pool.query(
        `insert into plane_versions (version_id, worker_id, bundle_sha256, bindings_fingerprint, status, row)
         values ($1,$2,$3,$4,$5,$6)`,
        [
          versionId,
          `${cluster}:m-${run}`,
          versionId.padEnd(64, '0'),
          versionId.padEnd(32, '0'),
          status,
          { status },
        ]
      )
    }
    await store.markVersionFailed(`uploaded-${run}`, 'boom')
    await store.markVersionFailed(`active-${run}`, 'boom')
    expect(
      (await store.getVersionByVersionId(`${cluster}:m-${run}`, `uploaded-${run}`))?.status
    ).toBe('FAILED')
    expect(
      (await store.getVersionByVersionId(`${cluster}:m-${run}`, `active-${run}`))?.status
    ).toBe('ACTIVE')
  })
})
