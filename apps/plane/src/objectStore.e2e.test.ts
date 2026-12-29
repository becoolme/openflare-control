/**
 * S3 object store against a real S3-compatible server (#2540).
 *
 * Runs the same bundle, asset and artifact store contracts the unit suite
 * runs over the in-process fake (with the production multipart part size),
 * then the multi-replica acceptance: two plane apps that share one database
 * and one bucket each serve a bundle the other wrote, a retention sweep run
 * by either replica removes the bytes for both, and the artifact orphan
 * sweep leaves bytes another replica has not yet registered alone.
 *
 * Requires PLANE_OBJECT_STORE_TEST_S3_ENDPOINT, _BUCKET, _ACCESS_KEY_ID and
 * _SECRET_ACCESS_KEY (an existing bucket); the replica acceptance also
 * requires DATABASE_URL. Skipped otherwise.
 */
import { createHash, randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { Pool } from 'pg'
import { bundleKeyFor } from 'openflare-control'
import { createApp } from './routes.js'
import { createPlaneStore } from './store.js'
import { resolvePlaneSigningKey } from './signing.js'
import { createSecretsCipher } from './secretsCipher.js'
import { pruneBundleObjects } from './bundleRetention.js'
import { testMetricsStore } from './metrics/testing.js'
import { Readable } from 'node:stream'
import { S3AssetStore, S3BundleStore, OBJECT_STORE_TRANSPORT } from './objectStore.js'
import {
  OBJECT_STORE_PART_BYTES,
  S3BrowserRunArtifactStore,
  S3ContainerUploadStore,
  S3D1TransferArtifactStore,
} from './artifactObjectStores.js'
import {
  pruneBrowserRunArtifacts,
  BROWSER_RUN_ARTIFACT_ORPHAN_GRACE_MS,
} from './browserRunArtifacts.js'
import { pruneContainerUploads } from './containerUploadStore.js'
import {
  pruneD1TransferArtifacts,
  D1_TRANSFER_ARTIFACT_ORPHAN_GRACE_MS,
} from './d1TransferArtifacts.js'
import { deleteObject, listObjectsV2, prefixedKey, type S3Destination } from './s3Client.js'
import { assetStoreContract, bundleStoreContract } from './testing/objectStoreContract.js'
import {
  browserRunArtifactStoreContract,
  containerUploadStoreContract,
  d1TransferArtifactStoreContract,
} from './testing/artifactStoreContract.js'

const endpoint = process.env.PLANE_OBJECT_STORE_TEST_S3_ENDPOINT
const bucket = process.env.PLANE_OBJECT_STORE_TEST_S3_BUCKET
const accessKey = process.env.PLANE_OBJECT_STORE_TEST_S3_ACCESS_KEY_ID
const secretKey = process.env.PLANE_OBJECT_STORE_TEST_S3_SECRET_ACCESS_KEY
const databaseUrl = process.env.DATABASE_URL
const s3Configured = Boolean(endpoint && bucket && accessKey && secretKey)
const maybeS3 = s3Configured ? describe : describe.skip
const maybeReplicas = s3Configured && databaseUrl ? describe : describe.skip

const TOKEN = 'object-store-e2e-token-0123456789'
const sha256 = (bytes: Uint8Array | string) => createHash('sha256').update(bytes).digest('hex')
const runPrefix = `of-e2e/${Date.now().toString(36)}-${randomUUID().slice(0, 8)}`

function destination(prefix: string): S3Destination {
  return {
    endpoint: endpoint!,
    bucket: bucket!,
    region: process.env.PLANE_OBJECT_STORE_TEST_S3_REGION || 'us-east-1',
    accessKey: accessKey!,
    secretKey: secretKey!,
    prefix,
  }
}

/** Remove everything this run wrote so a shared test bucket stays clean. */
async function emptyPrefix(prefix: string): Promise<void> {
  const dest = destination(prefix)
  let token: string | null = null
  do {
    const page = await listObjectsV2(dest, prefixedKey(dest, ''), token, OBJECT_STORE_TRANSPORT)
    for (const object of page.objects) {
      await deleteObject({ ...dest, prefix: '' }, object.key, OBJECT_STORE_TRANSPORT)
    }
    token = page.nextContinuationToken
  } while (token)
}

maybeS3('S3 object store against a real server', () => {
  afterAll(() => emptyPrefix(runPrefix))

  describe('bundle store contract', () => {
    bundleStoreContract(async () => ({
      writer: new S3BundleStore(destination(runPrefix)),
      reader: new S3BundleStore(destination(runPrefix)),
    }))
  })

  describe('asset store contract', () => {
    assetStoreContract(async () => ({
      writer: new S3AssetStore(destination(runPrefix)),
      reader: new S3AssetStore(destination(runPrefix)),
    }))
  })

  // Past two production-sized parts, so the multipart path runs for real.
  const largeBytes = 2 * OBJECT_STORE_PART_BYTES + 1234

  describe('browser run artifact store contract', () => {
    browserRunArtifactStoreContract(async () => ({
      writer: new S3BrowserRunArtifactStore(destination(runPrefix), OBJECT_STORE_TRANSPORT),
      reader: new S3BrowserRunArtifactStore(destination(runPrefix), OBJECT_STORE_TRANSPORT),
    }))
  })

  describe('D1 transfer artifact store contract', () => {
    d1TransferArtifactStoreContract(
      async () => ({
        writer: new S3D1TransferArtifactStore(destination(runPrefix), OBJECT_STORE_TRANSPORT),
        reader: new S3D1TransferArtifactStore(destination(runPrefix), OBJECT_STORE_TRANSPORT),
      }),
      largeBytes
    )
  })

  describe('container upload store contract', () => {
    containerUploadStoreContract(
      async () => ({
        writer: new S3ContainerUploadStore(destination(runPrefix), OBJECT_STORE_TRANSPORT),
        reader: new S3ContainerUploadStore(destination(runPrefix), OBJECT_STORE_TRANSPORT),
      }),
      largeBytes
    )
  })
})

maybeReplicas('two plane replicas sharing one database and one bucket', () => {
  let pool: Pool
  const prefix = `${runPrefix}/replicas`
  const suffix = `${Date.now()}-${Math.floor(Math.random() * 1e6)}`
  const cell = `os-${suffix}`
  const team = `os-team-${suffix}`
  const auth = { authorization: `Bearer ${TOKEN}` }
  const replica = () =>
    createApp({
      metrics: testMetricsStore(),
      store: createPlaneStore(pool),
      pool,
      // Each replica builds its own store, as separate processes would.
      bundleStore: new S3BundleStore(destination(prefix)),
      adminToken: TOKEN,
      signing: resolvePlaneSigningKey('object-store-e2e-signing-secret-0123456789'),
      secrets: createSecretsCipher('object-store-e2e-secrets-key-0001'),
    })
  let replicaA: ReturnType<typeof createApp>
  let replicaB: ReturnType<typeof createApp>

  beforeAll(async () => {
    pool = new Pool({ connectionString: databaseUrl })
    await pool.query(await readFile(new URL('./schema.sql', import.meta.url), 'utf8'))
    replicaA = replica()
    replicaB = replica()
    await pool.query(
      'insert into plane_cells (cell_id, cluster_id) values ($1,$1) on conflict (cell_id) do nothing',
      [cell]
    )
    await pool.query(
      `insert into plane_cell_tokens (cell_id, token_hash) values ($1,$2)
       on conflict (cell_id) do update set token_hash=excluded.token_hash`,
      [cell, sha256(TOKEN)]
    )
  })
  afterAll(async () => {
    await pool.query('delete from plane_publications where cell_id=$1', [cell])
    await pool.end()
    await emptyPrefix(prefix)
  })

  async function publish(digest: string) {
    await pool.query('delete from plane_publications where cell_id=$1', [cell])
    await pool.query(
      `insert into plane_publications
         (cell_id,revision,envelope,payload_digest,envelope_digest,cause,issued_at,expires_at)
       values ($1,1,$2::jsonb,$3,$4,'TEST',now(),now()+interval '1 hour')`,
      [
        cell,
        JSON.stringify({
          payload: {
            tenants: [
              {
                tenantId: team,
                workers: [{ activeVersion: { versionId: 'v1', artifactDigest: digest } }],
              },
            ],
          },
        }),
        'a'.repeat(64),
        'b'.repeat(64),
      ]
    )
  }

  async function stage(app: ReturnType<typeof createApp>, label: string) {
    const body = new TextEncoder().encode(`export default { /* ${label}-${suffix} */ }`)
    const digest = sha256(body)
    const put = await app.request(`/api/v1/cells/${cell}/bundles/${digest}`, {
      method: 'PUT',
      headers: auth,
      body,
    })
    expect(put.status, await put.clone().text()).toBe(201)
    return { body, digest }
  }

  const fetchBundle = (app: ReturnType<typeof createApp>, digest: string) =>
    app.request(`/api/v1/cells/${cell}/bundles/${digest}`, { headers: auth })

  it('serves a bundle written by either replica from the other', async () => {
    const fromA = await stage(replicaA, 'from-a')
    await publish(fromA.digest)
    const servedByB = await fetchBundle(replicaB, fromA.digest)
    expect(servedByB.status).toBe(200)
    expect(new Uint8Array(await servedByB.arrayBuffer())).toEqual(fromA.body)

    const fromB = await stage(replicaB, 'from-b')
    await publish(fromB.digest)
    const servedByA = await fetchBundle(replicaA, fromB.digest)
    expect(servedByA.status).toBe(200)
    expect(new Uint8Array(await servedByA.arrayBuffer())).toEqual(fromB.body)
  })

  it('lets one replica retention sweep remove bytes for every replica', async () => {
    const doomed = await stage(replicaA, 'doomed')
    await pool.query('delete from plane_publications where cell_id=$1', [cell])
    // Unreferenced and past the window: eligible for the sweep.
    await pool.query(
      `update plane_bundle_objects
          set created_at = now() - interval '90 days',
              last_referenced_at = now() - interval '90 days'
        where digest = $1`,
      [doomed.digest]
    )
    const sweeper = new S3BundleStore(destination(prefix))
    await pruneBundleObjects(pool, sweeper, 7)
    expect(
      (await pool.query('select 1 from plane_bundle_objects where digest=$1', [doomed.digest]))
        .rowCount
    ).toBe(0)
    // The other replica's store sees the deletion: no stale local copy.
    expect(await new S3BundleStore(destination(prefix)).has(bundleKeyFor(doomed.digest))).toBe(
      false
    )
  })
})

maybeReplicas('artifact orphan sweeps over a shared bucket', () => {
  let pool: Pool
  const prefix = `${runPrefix}/artifact-sweeps`
  const suffix = randomUUID().slice(0, 8)
  const cell = `os-art-${suffix}`
  const d1Id = `${suffix}${'0'.repeat(26 - suffix.length)}`
  const browserOp = randomUUID()
  const uploadId = `upl_${randomUUID().replaceAll('-', '').slice(0, 24)}`
  const browser = () => new S3BrowserRunArtifactStore(destination(prefix), OBJECT_STORE_TRANSPORT)
  const d1 = () => new S3D1TransferArtifactStore(destination(prefix), OBJECT_STORE_TRANSPORT)
  const uploads = () => new S3ContainerUploadStore(destination(prefix), OBJECT_STORE_TRANSPORT)

  beforeAll(async () => {
    pool = new Pool({ connectionString: databaseUrl })
    await pool.query(await readFile(new URL('./schema.sql', import.meta.url), 'utf8'))
  })
  afterAll(async () => {
    await pool.end()
    await emptyPrefix(prefix)
  })

  it('keeps bytes a replica wrote before committing its row, then collects true orphans', async () => {
    // Replica A writes bytes; its metadata row has not committed yet.
    const bytes = new TextEncoder().encode(`artifact-${suffix}`)
    await browser().put(cell, browserOp, sha256(bytes), bytes)
    await d1().putStream(cell, d1Id, Readable.from([bytes]), bytes.byteLength)
    await uploads().putStream(uploadId, Readable.from([bytes]), bytes.byteLength)

    // Replica B sweeps the shared bucket meanwhile: nothing is collected.
    await pruneBrowserRunArtifacts(pool, browser())
    await pruneD1TransferArtifacts(pool, d1())
    await pruneContainerUploads(pool, uploads())
    expect(await browser().get(cell, browserOp, sha256(bytes))).toEqual(bytes)
    expect(await d1().stat(cell, d1Id)).toEqual({ bytes: bytes.byteLength })
    expect(await uploads().get(uploadId)).toEqual(bytes)

    // Past the grace period an unreferenced object is an orphan, and the
    // sweep on one replica removes it for every replica.
    await pruneBrowserRunArtifacts(pool, browser(), {
      now: Date.now() + BROWSER_RUN_ARTIFACT_ORPHAN_GRACE_MS + 60_000,
    })
    await pruneD1TransferArtifacts(pool, d1(), {
      now: Date.now() + D1_TRANSFER_ARTIFACT_ORPHAN_GRACE_MS + 60_000,
    })
    expect(await browser().get(cell, browserOp, sha256(bytes))).toBeNull()
    expect(await d1().stat(cell, d1Id)).toBeNull()
  })
})
