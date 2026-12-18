import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { Pool } from 'pg'
import { MemoryAssetStore } from './assetStore.js'
import { pruneAssets } from './assetRetention.js'
import { uploadPlaneAssetManifest } from './admin/assets.js'
import { createPlaneStore } from './store.js'

const url = process.env.DATABASE_URL
const maybe = url ? describe : describe.skip
const sha = (v: string) => createHash('sha256').update(v).digest('hex')

maybe('asset retention', () => {
  let pool: Pool
  const suffix = `${Date.now()}-${Math.floor(Math.random() * 1e6)}`
  const cell = `assets-gc-${suffix}`
  const team = `team-${suffix}`
  const liveManifest = sha('live')
  const deadManifest = sha('dead')
  const liveObject = sha('live-object')
  const deadObject = sha('dead-object')
  const pinnedManifest = sha(`pinned-${suffix}`)
  const pinnedObject = sha(`pinned-object-${suffix}`)

  beforeAll(async () => {
    pool = new Pool({ connectionString: url })
    await pool.query(await readFile(new URL('./schema.sql', import.meta.url), 'utf8'))
    await pool.query(`create table if not exists plane_cells (
      cell_id text primary key, cluster_id text not null unique,
      revision bigint not null default 0, capabilities jsonb)`)
    await pool.query(`create table if not exists plane_asset_manifests (
      team_id text not null, digest text not null, total_bytes bigint not null default 0,
      objects jsonb not null default '[]'::jsonb, created_at timestamptz not null default now(),
      primary key (team_id, digest))`)
    await pool.query(`create table if not exists plane_asset_objects (
      team_id text not null, digest text not null, bytes bigint not null,
      created_at timestamptz not null default now(), primary key (team_id, digest))`)
    await pool.query(
      'alter table plane_asset_manifests add column if not exists last_referenced_at timestamptz'
    )
    await pool.query(
      'alter table plane_asset_objects add column if not exists last_referenced_at timestamptz'
    )
    await pool.query(
      `create table if not exists plane_publications (
        id uuid primary key default gen_random_uuid(), cell_id text not null, revision bigint not null,
        envelope jsonb not null, payload_digest text not null, envelope_digest text not null,
        cause text not null, worker_id text, version_id text, published_by_id text,
        published_by_source text not null default 'USER', issued_at timestamptz not null,
        expires_at timestamptz not null, ack_status text not null default 'PENDING',
        acked_at timestamptz, ack_revision bigint, ack_envelope_digest text, ack_reason text,
        ack_tenant_failures jsonb, unique (cell_id, revision))`
    )
    await pool.query('insert into plane_cells (cell_id, cluster_id) values ($1,$1)', [cell])
    const envelope = {
      payload: {
        tenants: [
          {
            tenantId: team,
            workers: [{ bindings: [{ type: 'assets', manifestDigest: liveManifest }] }],
          },
        ],
      },
    }
    await pool.query(
      `insert into plane_publications
        (cell_id, revision, envelope, payload_digest, envelope_digest, cause, issued_at, expires_at)
       values ($1,1,$2,$3,$3,'GC',now(),now() + interval '1 hour')`,
      [cell, envelope, sha(`pub-${suffix}`)]
    )
    for (const [digest, objects] of [
      [liveManifest, [{ digest: liveObject, bytes: 1 }]],
      [deadManifest, [{ digest: deadObject, bytes: 1 }]],
    ] as const) {
      await pool.query(
        `insert into plane_asset_manifests (team_id, digest, total_bytes, objects, created_at)
         values ($1,$2,1,$3,now() - interval '30 days')`,
        [team, digest, JSON.stringify(objects)]
      )
    }
    for (const digest of [liveObject, deadObject]) {
      await pool.query(
        `insert into plane_asset_objects (team_id, digest, bytes, created_at)
         values ($1,$2,1,now() - interval '30 days')`,
        [team, digest]
      )
    }
    await pool.query(
      `insert into plane_asset_manifests
         (team_id, digest, total_bytes, objects, created_at, last_referenced_at)
       values ($1,$2,1,'[]',now() - interval '30 days',now())`,
      [team, pinnedManifest]
    )
    await pool.query(
      `insert into plane_asset_objects
         (team_id, digest, bytes, created_at, last_referenced_at)
       values ($1,$2,1,now() - interval '30 days',now())`,
      [team, pinnedObject]
    )
  })
  afterAll(async () => {
    await pool.end()
  })

  it('keeps publication-referenced manifests and their objects', async () => {
    const store = new MemoryAssetStore()
    await store.putManifest(team, liveManifest, new TextEncoder().encode('live'))
    await store.putManifest(team, deadManifest, new TextEncoder().encode('dead'))
    await store.putObject(team, liveObject, new TextEncoder().encode('live-object'))
    await store.putObject(team, deadObject, new TextEncoder().encode('dead-object'))
    const report = await pruneAssets(pool, store, 7)
    expect(report.manifestsDeleted).toBe(1)
    expect(report.objectsDeleted).toBe(1)
    expect(await store.hasManifest(team, liveManifest)).toBe(true)
    expect(await store.hasManifest(team, deadManifest)).toBe(false)
    expect(await store.hasObject(team, liveObject)).toBe(true)
    expect(await store.hasObject(team, deadObject)).toBe(false)
    expect(
      (
        await pool.query('select 1 from plane_asset_manifests where team_id=$1 and digest=$2', [
          team,
          liveManifest,
        ])
      ).rowCount
    ).toBe(1)
    expect(
      (
        await pool.query('select 1 from plane_asset_manifests where team_id=$1 and digest=$2', [
          team,
          deadManifest,
        ])
      ).rowCount
    ).toBe(0)
    // A first publication/claim inside the retention window pins old rows even
    // though their original upload timestamps are expired.
    for (const [table, digest] of [
      ['plane_asset_manifests', pinnedManifest],
      ['plane_asset_objects', pinnedObject],
    ] as const) {
      expect(
        (await pool.query(`select 1 from ${table} where team_id=$1 and digest=$2`, [team, digest]))
          .rowCount
      ).toBe(1)
    }
  })

  it('sweeps aged object bytes that have no metadata row', async () => {
    const orphanBytes = new TextEncoder().encode(`orphan-${suffix}`)
    const orphanDigest = createHash('sha256').update(orphanBytes).digest('hex')
    const liveBytes = new TextEncoder().encode(`live-orphan-test-${suffix}`)
    const liveDigest = createHash('sha256').update(liveBytes).digest('hex')
    const orphanTeam = `orphan-${suffix}`
    await pool.query(
      'insert into plane_asset_objects (team_id, digest, bytes, created_at) values ($1,$2,$3,now())',
      [orphanTeam, liveDigest, liveBytes.byteLength]
    )
    const store = new MemoryAssetStore()
    await store.putObject(orphanTeam, orphanDigest, orphanBytes)
    await store.putObject(orphanTeam, liveDigest, liveBytes)
    const writeTimes = (store as unknown as { writeTimes: Map<string, number> }).writeTimes
    for (const key of writeTimes.keys()) writeTimes.set(key, Date.now() - 2 * 86_400_000)

    const report = await pruneAssets(pool, store, 7)
    expect(report.orphanedObjectFilesDeleted).toBe(1)
    expect(await store.hasObject(orphanTeam, orphanDigest)).toBe(false)
    expect(await store.hasObject(orphanTeam, liveDigest)).toBe(true)
  })

  it('deletes orphaned files with bounded parallelism inside each lock batch', async () => {
    class TimedStore extends MemoryAssetStore {
      activeDeletes = 0
      maxActiveDeletes = 0

      override async deleteFile(
        teamId: string,
        kind: 'manifests' | 'objects',
        key: string
      ): Promise<void> {
        this.activeDeletes += 1
        this.maxActiveDeletes = Math.max(this.maxActiveDeletes, this.activeDeletes)
        await new Promise((resolve) => setTimeout(resolve, 1))
        try {
          await super.deleteFile(teamId, kind, key)
        } finally {
          this.activeDeletes -= 1
        }
      }
    }
    const parallelTeam = `parallel-orphan-${suffix}`
    const store = new TimedStore()
    for (let index = 0; index < 40; index++) {
      const bytes = new TextEncoder().encode(`parallel-orphan-${suffix}-${index}`)
      await store.putObject(parallelTeam, createHash('sha256').update(bytes).digest('hex'), bytes)
    }
    const writeTimes = (store as unknown as { writeTimes: Map<string, number> }).writeTimes
    for (const key of writeTimes.keys()) writeTimes.set(key, Date.now() - 2 * 86_400_000)

    const report = await pruneAssets(pool, store, 7)
    expect(report.orphanedObjectFilesDeleted).toBe(40)
    expect(store.maxActiveDeletes).toBeGreaterThan(1)
    expect(store.maxActiveDeletes).toBeLessThanOrEqual(16)
  })

  it('claiming an expired manifest repins the manifest and object closure', async () => {
    const manifest = sha(`claim-${suffix}`)
    const object = sha(`claim-object-${suffix}`)
    await pool.query(
      `insert into plane_asset_objects
         (team_id, digest, bytes, created_at, last_referenced_at)
       values ($1,$2,1,now() - interval '30 days',now() - interval '30 days')`,
      [team, object]
    )
    await pool.query(
      `insert into plane_asset_manifests
         (team_id, digest, total_bytes, objects, created_at, last_referenced_at)
       values ($1,$2,1,$3,now() - interval '30 days',now() - interval '30 days')`,
      [team, manifest, JSON.stringify([{ digest: object, bytes: 1 }])]
    )

    await createPlaneStore(pool).claimAssetsManifest({
      digest: manifest,
      teamId: team,
      workerId: `${team}:worker`,
      objects: [{ digest: object, bytes: 1 }],
      totalBytes: 1,
      quotaBytes: 1024,
    })
    for (const [table, digest] of [
      ['plane_asset_manifests', manifest],
      ['plane_asset_objects', object],
    ] as const) {
      expect(
        (
          await pool.query(
            `select last_referenced_at > now() - interval '1 day' as fresh
               from ${table} where team_id=$1 and digest=$2`,
            [team, digest]
          )
        ).rows[0]?.fresh
      ).toBe(true)
    }

    await pruneAssets(pool, new MemoryAssetStore(), 7)
    for (const [table, digest] of [
      ['plane_asset_manifests', manifest],
      ['plane_asset_objects', object],
    ] as const) {
      expect(
        (await pool.query(`select 1 from ${table} where team_id=$1 and digest=$2`, [team, digest]))
          .rowCount
      ).toBe(1)
    }
  })

  it('keeps manifests referenced by any retained version, active or not', async () => {
    const versionManifest = sha(`version-live-${suffix}`)
    const versionObject = sha(`version-object-${suffix}`)
    const workerId = `${team}:asset-versioned`
    await pool.query(
      'insert into plane_workers (id, team_id, cluster_id, name) values ($1,$2,$3,$4)',
      [workerId, team, cell, 'asset-versioned']
    )
    await pool.query(
      `insert into plane_versions (version_id, worker_id, bundle_sha256, bindings_fingerprint, row)
       values ($1,$2,$3,$4,$5)`,
      [
        `asset-version-${suffix}`,
        workerId,
        sha(`bundle-${suffix}`),
        `fp-${suffix}`,
        JSON.stringify({
          bindings: [{ type: 'ASSETS', name: 'ASSETS', resourceId: versionManifest }],
        }),
      ]
    )
    await pool.query(
      `insert into plane_asset_manifests (team_id, digest, total_bytes, objects, created_at)
       values ($1,$2,1,$3,now() - interval '30 days')`,
      [team, versionManifest, JSON.stringify([{ digest: versionObject, bytes: 1 }])]
    )
    await pool.query(
      `insert into plane_asset_objects (team_id, digest, bytes, created_at)
       values ($1,$2,1,now() - interval '30 days')`,
      [team, versionObject]
    )
    const store = new MemoryAssetStore()
    await store.putManifest(
      team,
      versionManifest,
      new TextEncoder().encode(`version-live-${suffix}`)
    )
    await store.putObject(team, versionObject, new TextEncoder().encode(`version-object-${suffix}`))
    const report = await pruneAssets(pool, store, 7)
    expect(report.manifestsDeleted).toBe(0)
    expect(await store.hasManifest(team, versionManifest)).toBe(true)
    expect(await store.hasObject(team, versionObject)).toBe(true)
  })

  it('fails closed when retention collects an expired object after pre-lock validation', async () => {
    const objectBytes = new TextEncoder().encode(`race-object-${suffix}`)
    const objectDigest = createHash('sha256').update(objectBytes).digest('hex')
    await pool.query(
      `insert into plane_asset_objects
         (team_id, digest, bytes, created_at, last_referenced_at)
       values ($1,$2,$3,now() - interval '30 days',now() - interval '30 days')`,
      [team, objectDigest, objectBytes.byteLength]
    )
    const store = new MemoryAssetStore()
    await store.putObject(team, objectDigest, objectBytes)

    let signalValidationStarted!: () => void
    let releaseValidation!: () => void
    const validationStarted = new Promise<void>((resolve) => {
      signalValidationStarted = resolve
    })
    const validationGate = new Promise<void>((resolve) => {
      releaseValidation = resolve
    })
    const statObjects = store.statObjects.bind(store)
    store.statObjects = async (teamId, digests) => {
      // The pre-lock probe has already observed the bytes. Holding its return
      // opens the race window in which retention can collect the expired row
      // before the claim's batched pin runs.
      const result = await statObjects(teamId, digests)
      signalValidationStarted()
      await validationGate
      return result
    }

    const manifestBytes = new TextEncoder().encode(
      JSON.stringify({
        schemaVersion: 1,
        files: [
          {
            path: '/race.txt',
            sha256: objectDigest,
            size: objectBytes.byteLength,
            mime: 'text/plain',
          },
        ],
      })
    )
    const manifestDigest = createHash('sha256').update(manifestBytes).digest('hex')
    const deps = {
      pool,
      store: createPlaneStore(pool),
      assetStore: store,
    } as unknown as Parameters<typeof uploadPlaneAssetManifest>[0]

    const upload = uploadPlaneAssetManifest(
      deps,
      team,
      `${team}:retention-race`,
      manifestDigest,
      manifestBytes
    )
    await validationStarted
    // Let retention finish collecting the expired row before the held probe
    // returns. Starting prune and releasing the probe together let the upload
    // win the team lock and pin the row first, which made this test flaky.
    const prune = pruneAssets(pool, store, 7)
    const [report] = await Promise.allSettled([prune])
    releaseValidation()
    const [uploaded] = await Promise.allSettled([upload])

    expect(uploaded.status).toBe('rejected')
    expect((uploaded as PromiseRejectedResult).reason).toMatchObject({
      errorCode: 'OF_ASSET_OBJECT_NOT_REGISTERED',
    })
    expect(report.status).toBe('fulfilled')
    expect((report as PromiseFulfilledResult<Awaited<typeof prune>>).value.objectsDeleted).toBe(1)
    expect(await store.getObject(team, objectDigest)).toBeNull()
    expect(
      (
        await pool.query('select 1 from plane_asset_manifests where team_id=$1 and digest=$2', [
          team,
          manifestDigest,
        ])
      ).rowCount
    ).toBe(0)
  })

  it('re-stores manifest bytes inside the claim lock when retention deletes them mid-upload', async () => {
    // The audit scenario: a same-digest manifest row has expired, retention
    // wins the team lock in the gap between the upload's pre-lock putManifest
    // and the claim, and deletes row and bytes. The claim must not leave a
    // live row pointing at missing bytes.
    const objectBytes = new TextEncoder().encode(`race2-object-${suffix}`)
    const objectDigest = createHash('sha256').update(objectBytes).digest('hex')
    const manifestBytes = new TextEncoder().encode(
      JSON.stringify({
        schemaVersion: 1,
        files: [
          {
            path: '/race2.txt',
            sha256: objectDigest,
            size: objectBytes.byteLength,
            mime: 'text/plain',
          },
        ],
      })
    )
    const manifestDigest = createHash('sha256').update(manifestBytes).digest('hex')
    const store = new MemoryAssetStore()
    await store.putObject(team, objectDigest, objectBytes)
    // The expired prior generation of the same-digest manifest.
    await pool.query(
      `insert into plane_asset_manifests (team_id, digest, total_bytes, objects, created_at, last_referenced_at)
       values ($1,$2,1,'[]',now() - interval '30 days',now() - interval '30 days')`,
      [team, manifestDigest]
    )
    await store.putManifest(team, manifestDigest, manifestBytes)
    await pool.query(
      `insert into plane_asset_objects (team_id, digest, bytes, created_at, last_referenced_at)
       values ($1,$2,$3,now(),now()) on conflict (team_id, digest) do nothing`,
      [team, objectDigest, objectBytes.byteLength]
    )
    const deps = {
      pool,
      store: createPlaneStore(pool),
      assetStore: store,
    } as unknown as Parameters<typeof uploadPlaneAssetManifest>[0]
    // Retention interleaves in the gap: when the claim fires, the sweep has
    // already deleted the expired row and the manifest bytes.
    const realClaim = deps.store.claimAssetsManifest.bind(deps.store)
    deps.store.claimAssetsManifest = async (input: never) => {
      await pruneAssets(pool, store, 7)
      expect(await store.hasManifest(team, manifestDigest)).toBe(false)
      return realClaim(input)
    }

    const uploaded = await uploadPlaneAssetManifest(
      deps,
      team,
      `${team}:manifest-race`,
      manifestDigest,
      manifestBytes
    )
    expect(uploaded.files).toBe(1)
    expect(
      (
        await pool.query('select 1 from plane_asset_manifests where team_id=$1 and digest=$2', [
          team,
          manifestDigest,
        ])
      ).rowCount
    ).toBe(1)
    expect(await store.getManifest(team, manifestDigest)).not.toBeNull()
  })

  it('keeps manifests recorded in the publication asset index until the publication is gone', async () => {
    const indexedManifest = sha(`indexed-${suffix}`)
    await pool.query(
      `insert into plane_asset_manifests (team_id, digest, total_bytes, objects, created_at)
       values ($1,$2,1,'[]',now() - interval '30 days')`,
      [team, indexedManifest]
    )
    const {
      rows: [publication],
    } = await pool.query(
      `insert into plane_publications
         (cell_id, revision, envelope, payload_digest, envelope_digest, cause,
          issued_at, expires_at, assets_indexed)
       values ($1,900001,'{"schemaVersion":1}'::jsonb,$2,$2,'INDEXED',now(),now() + interval '1 hour',true)
       returning id`,
      [cell, sha(`indexed-pub-${suffix}`)]
    )
    await pool.query(
      `insert into plane_publication_assets (publication_id, team_id, digest)
       values ($1,$2,$3)`,
      [publication.id, team, indexedManifest]
    )

    await pruneAssets(pool, new MemoryAssetStore(), 7)
    expect(
      (
        await pool.query('select 1 from plane_asset_manifests where team_id=$1 and digest=$2', [
          team,
          indexedManifest,
        ])
      ).rowCount
    ).toBe(1)

    // Deleting the publication cascades the index row, so the next pass no
    // longer counts the manifest live.
    await pool.query('delete from plane_publications where id=$1', [publication.id])
    expect(
      (
        await pool.query('select 1 from plane_publication_assets where publication_id=$1', [
          publication.id,
        ])
      ).rowCount
    ).toBe(0)
    const second = await pruneAssets(pool, new MemoryAssetStore(), 7)
    expect(second.manifestsDeleted).toBeGreaterThanOrEqual(1)
    expect(
      (
        await pool.query('select 1 from plane_asset_manifests where team_id=$1 and digest=$2', [
          team,
          indexedManifest,
        ])
      ).rowCount
    ).toBe(0)
  })

  it('reclaims rows with corrupt stored digests instead of aborting the sweep', async () => {
    // A malformed digest can't name a file: assertDigest would throw and
    // wedge every future sweep behind the same poisoned row. The sweep must
    // drop the row and carry on.
    await pool.query(
      `insert into plane_asset_manifests (team_id, digest, total_bytes, objects, created_at)
       values ($1,'not-a-digest',1,'[]',now() - interval '30 days')`,
      [team]
    )
    await pool.query(
      `insert into plane_asset_objects (team_id, digest, bytes, created_at)
       values ($1,'also-bad',1,now() - interval '30 days')`,
      [team]
    )
    const store = new MemoryAssetStore()
    const report = await pruneAssets(pool, store, 7)
    expect(report.manifestsDeleted).toBeGreaterThanOrEqual(1)
    expect(report.objectsDeleted).toBeGreaterThanOrEqual(1)
    expect(
      (
        await pool.query(
          "select count(*)::int as n from plane_asset_manifests where digest='not-a-digest'"
        )
      ).rows[0]!.n
    ).toBe(0)
    expect(
      (
        await pool.query(
          "select count(*)::int as n from plane_asset_objects where digest='also-bad'"
        )
      ).rows[0]!.n
    ).toBe(0)
  })
})
