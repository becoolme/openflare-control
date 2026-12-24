/* eslint-disable @typescript-eslint/no-explicit-any -- JSON assertions in this e2e test */
import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { Pool } from 'pg'
import { bundleKeyFor, type BundleStore } from 'openflare-control'
import { createApp } from './routes.js'
import { MemoryAssetStore } from './assetStore.js'
import { pruneAssets } from './assetRetention.js'
import { createPlaneStore } from './store.js'
import { resolvePlaneSigningKey } from './signing.js'
import { createSecretsCipher } from './secretsCipher.js'
import { testMetricsStore } from './metrics/testing.js'

const url = process.env.DATABASE_URL
const maybe = url ? describe : describe.skip
const TOKEN = 'assets-token-0123456789abcdef'
const sha256 = (b: Uint8Array | string) => createHash('sha256').update(b).digest('hex')

class MemoryBundles implements BundleStore {
  readonly objects = new Map<string, Uint8Array>()
  async put(_key: string, body: Uint8Array) {
    const digest = sha256(body)
    this.objects.set(digest, body)
    return { key: bundleKeyFor(digest), sha256: digest }
  }
  async has(key: string) {
    return this.objects.has(key.slice(key.lastIndexOf('/') + 1))
  }
  async get(key: string) {
    const body = this.objects.get(key.slice(key.lastIndexOf('/') + 1))
    if (!body) return null
    return {
      stream: new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(body)
          controller.close()
        },
      }),
      bytes: body.byteLength,
    }
  }
}

maybe('assets', () => {
  let pool: Pool
  let app: ReturnType<typeof createApp>
  let deps: Parameters<typeof createApp>[0]
  let assets: MemoryAssetStore
  const suffix = `${Date.now()}-${Math.floor(Math.random() * 1e6)}`
  const cell = `assets-${suffix}`
  const team = `team-${suffix}`
  const worker = 'w'
  const workerId = `${team}:${worker}`
  const base = `/api/v1/cells/${cell}`
  const auth = { authorization: `Bearer ${TOKEN}` }
  const json = { ...auth, 'content-type': 'application/json' }

  const provisionCellToken = async (cellId: string) => {
    await pool.query(
      'insert into plane_cells (cell_id, cluster_id) values ($1,$1) on conflict (cell_id) do nothing',
      [cellId]
    )
    await pool.query(
      `insert into plane_cell_tokens (cell_id, token_hash) values ($1,$2)
         on conflict (cell_id) do update set token_hash=excluded.token_hash`,
      [cellId, createHash('sha256').update(TOKEN).digest('hex')]
    )
  }

  beforeAll(async () => {
    pool = new Pool({ connectionString: url })
    await pool.query(await readFile(new URL('./schema.sql', import.meta.url), 'utf8'))
    assets = new MemoryAssetStore()
    const store = createPlaneStore(pool)
    deps = {
      metrics: testMetricsStore(),
      store,
      pool,
      bundleStore: new MemoryBundles(),
      adminToken: TOKEN,
      signing: resolvePlaneSigningKey('assets-signing-secret-0123456789abcdef'),
      secrets: createSecretsCipher('assets-secrets-key'),
      assetStore: assets,
      activationAckTimeoutMs: 0,
    }
    app = createApp(deps)
    await provisionCellToken(cell)
    // The cell has acked with its inventory; null capabilities fail closed
    // (#911), so an ASSETS version needs the reported `assets` bit.
    await store.recordCellCapabilities(cell, { cron: true, assets: true })
  })
  afterAll(async () => {
    await pool.end()
  })

  async function call(method: string, path: string, body?: unknown): Promise<any> {
    const res = await app.request(path, {
      method,
      headers: json,
      body: body === undefined ? undefined : JSON.stringify(body),
    })
    const text = await res.text()
    return { status: res.status, body: text ? JSON.parse(text) : null }
  }

  it('uploads object + manifest and publishes ASSETS', async () => {
    expect((await call('POST', '/api/v1/cells', { cellId: cell })).status).toBe(201)
    expect((await call('POST', '/api/v1/teams', { teamId: team, name: 'E2E' })).status).toBe(201)
    expect((await call('POST', `${base}/workers`, { teamId: team, name: worker })).status).toBe(201)

    const object = new TextEncoder().encode('<h1>hello</h1>')
    const objectDigest = sha256(object)
    const objectPut = await app.request(`${base}/teams/${team}/assets/objects/${objectDigest}`, {
      method: 'PUT',
      headers: auth,
      body: object,
    })
    expect(objectPut.status).toBe(201)
    const workerAssets = `${base}/teams/${team}/workers/${worker}/assets`
    const browserUpload = await app.request(workerAssets + '/objects', {
      method: 'POST',
      headers: auth,
      body: object,
    })
    expect(browserUpload.status).toBe(201)
    expect(await browserUpload.json()).toMatchObject({
      data: { digest: objectDigest, bytes: object.byteLength },
    })
    expect(
      (
        await app.request(
          workerAssets.replace('/workers/' + worker, '/workers/missing-worker') + '/objects',
          { method: 'POST', headers: auth, body: object }
        )
      ).status
    ).toBe(404)

    const manifestBytes = new TextEncoder().encode(
      JSON.stringify({
        schemaVersion: 1,
        htmlHandling: 'auto-trailing-slash',
        files: [
          { path: '/index.html', sha256: objectDigest, size: object.byteLength, mime: 'text/html' },
        ],
      })
    )
    const manifestDigest = sha256(manifestBytes)
    const manifestPut = await app.request(
      `${base}/teams/${team}/assets/manifests/${manifestDigest}`,
      { method: 'PUT', headers: auth, body: manifestBytes }
    )
    expect(manifestPut.status).toBe(201)
    const browserManifest = await app.request(workerAssets + '/manifests', {
      method: 'POST',
      headers: json,
      body: manifestBytes,
    })
    expect(browserManifest.status).toBe(201)
    expect(await browserManifest.json()).toMatchObject({
      data: { digest: manifestDigest, files: 1 },
    })
    const readPath = workerAssets + '/manifests/' + manifestDigest
    const read = await call('GET', readPath)
    expect(read.status).toBe(200)
    expect(read.body.data).toEqual(JSON.parse(new TextDecoder().decode(manifestBytes)))
    const otherTeam = 'asset-reader-' + suffix
    expect((await call('POST', '/api/v1/teams', { teamId: otherTeam, name: 'Other' })).status).toBe(
      201
    )
    expect(
      (await call('POST', base + '/workers', { teamId: otherTeam, name: 'other-reader' })).status
    ).toBe(201)
    expect(
      (
        await call(
          'GET',
          base + '/teams/' + otherTeam + '/workers/other-reader/assets/manifests/' + manifestDigest
        )
      ).status
    ).toBe(404)
    expect(
      (await call('GET', readPath.replace('/workers/' + worker, '/workers/missing-worker'))).status
    ).toBe(404)
    expect(await assets.hasManifest(team, manifestDigest)).toBe(true)
    expect(await assets.hasObject(team, objectDigest)).toBe(true)

    const missingObject = new TextEncoder().encode(
      JSON.stringify({
        schemaVersion: 1,
        files: [{ path: '/missing', sha256: 'f'.repeat(64), size: 1, mime: 'text/plain' }],
      })
    )
    expect(
      (
        await app.request(`${base}/teams/${team}/assets/manifests/${sha256(missingObject)}`, {
          method: 'PUT',
          headers: auth,
          body: missingObject,
        })
      ).status
    ).toBe(400)

    const wrongSize = new TextEncoder().encode(
      JSON.stringify({
        schemaVersion: 1,
        files: [
          {
            path: '/index.html',
            sha256: objectDigest,
            size: object.byteLength + 1,
            mime: 'text/html',
          },
        ],
      })
    )
    expect(
      (
        await app.request(`${base}/teams/${team}/assets/manifests/${sha256(wrongSize)}`, {
          method: 'PUT',
          headers: auth,
          body: wrongSize,
        })
      ).status
    ).toBe(400)
    const badPath = new TextEncoder().encode(
      JSON.stringify({
        schemaVersion: 1,
        files: [
          { path: '/a/../b', sha256: objectDigest, size: object.byteLength, mime: 'text/html' },
        ],
      })
    )
    expect(
      (
        await app.request(`${base}/teams/${team}/assets/manifests/${sha256(badPath)}`, {
          method: 'PUT',
          headers: auth,
          body: badPath,
        })
      ).status
    ).toBe(400)
    expect(
      (
        await app.request(`${base}/teams/${team}/assets/objects/${'a'.repeat(64)}`, {
          method: 'PUT',
          headers: auth,
          body: object,
        })
      ).status
    ).toBe(400)
    expect(
      (
        await app.request(`${base}/teams/${team}/assets/manifests/${'a'.repeat(64)}`, {
          method: 'PUT',
          headers: auth,
          body: manifestBytes,
        })
      ).status
    ).toBe(400)

    const bundle = new TextEncoder().encode('export default { fetch: () => new Response("a") }')
    const bundleDigest = sha256(bundle)
    expect(
      (
        await app.request(`${base}/bundles/${bundleDigest}`, {
          method: 'PUT',
          headers: auth,
          body: bundle,
        })
      ).status
    ).toBe(201)
    const version = await call('POST', `${base}/teams/${team}/workers/${worker}/versions`, {
      versionId: `v-${suffix}`,
      bundleSha256: bundleDigest,
      bundleBytes: bundle.byteLength,
      bindings: [
        {
          name: 'ASSETS',
          type: 'ASSETS',
          resourceId: manifestDigest,
          permissionRead: true,
          permissionWrite: false,
        },
      ],
      assetsRouting: 'ASSETS_FIRST',
      assetsRunWorkerFirst: ['/api/*'],
    })
    expect(version.status).toBe(201)
    expect(
      (
        await call(
          'POST',
          `${base}/teams/${team}/workers/${worker}/versions/v-${suffix}/activate`,
          {}
        )
      ).status
    ).toBe(202)
    expect((await call('POST', `${base}/publish`, { cause: 'ASSETS' })).status).toBe(201)
    const desired = await app.request(`/api/internal/clusters/${cell}/of/desired`, {
      headers: auth,
    })
    const envelope = (await desired.json()) as any
    const served = envelope.payload.tenants
      .flatMap((tenant: any) => tenant.workers)
      .find((candidate: any) => candidate.workerId === workerId)
    expect(served.bindings).toContainEqual(
      expect.objectContaining({
        type: 'assets',
        name: 'ASSETS',
        manifestDigest,
        assetsFirst: true,
        runWorkerFirst: ['/api/*'],
      })
    )
    const pullManifest = await app.request(
      `/api/internal/clusters/${cell}/of/assets/manifests/${manifestDigest}`,
      { headers: auth }
    )
    expect(pullManifest.status).toBe(200)
    expect(await pullManifest.text()).toContain('/index.html')
    const pullObject = await app.request(
      `/api/internal/clusters/${cell}/of/assets/objects/${objectDigest}`,
      { headers: auth }
    )
    expect(pullObject.status).toBe(200)
    expect(await pullObject.text()).toBe('<h1>hello</h1>')
    expect(
      (
        await app.request(`/api/internal/clusters/${cell}/of/assets/objects/${'c'.repeat(64)}`, {
          headers: auth,
        })
      ).status
    ).toBe(404)

    // A repeated miss must not re-read every manifest: the parsed manifest
    // index is cached per app instance (the app above already warmed its own
    // cache, so this uses a fresh instance).
    const cacheApp = createApp(deps)
    const manifestReads = vi.spyOn(assets, 'getManifest')
    try {
      const absentDigest = 'd'.repeat(64)
      const missUrl = `/api/internal/clusters/${cell}/of/assets/objects/${absentDigest}`
      expect((await cacheApp.request(missUrl, { headers: auth })).status).toBe(404)
      const firstPass = manifestReads.mock.calls.length
      expect(firstPass).toBeGreaterThan(0)
      expect((await cacheApp.request(missUrl, { headers: auth })).status).toBe(404)
      expect(manifestReads.mock.calls.length).toBe(firstPass)
    } finally {
      manifestReads.mockRestore()
    }

    // A corrupt manifest digest stored inside a publication must skip the
    // row, not throw a 500 out of assertDigest inside the asset store. A cold
    // app is used because the cached manifest of the valid binding would
    // otherwise still satisfy the lookup after the publication is edited
    // behind the plane's back.
    await pool.query(
      `update plane_publications
          set envelope = jsonb_set(envelope, '{payload,tenants,0,workers,0,bindings,0,manifestDigest}', '"garbage"')
        where cell_id=$1`,
      [cell]
    )
    expect(
      (
        await createApp(deps).request(
          `/api/internal/clusters/${cell}/of/assets/objects/${objectDigest}`,
          { headers: auth }
        )
      ).status
    ).toBe(404)

    // A version referencing an un-uploaded manifest fails at create.
    expect(
      (
        await call('POST', `${base}/teams/${team}/workers/${worker}/versions`, {
          versionId: `missing-${suffix}`,
          bundleSha256: bundleDigest,
          bundleBytes: bundle.byteLength,
          bindings: [
            {
              name: 'ASSETS',
              type: 'ASSETS',
              resourceId: 'b'.repeat(64),
              permissionRead: true,
              permissionWrite: false,
            },
          ],
        })
      ).status
    ).toBe(400)
  })

  it('serializes asset retention with version creation', async () => {
    const raceCell = `${cell}-race`
    const raceTeam = `race-${suffix}`
    const raceWorker = 'assets-race'
    expect((await call('POST', '/api/v1/cells', { cellId: raceCell })).status).toBe(201)
    await provisionCellToken(raceCell)
    await pool.query('update plane_cells set capabilities=$2 where cluster_id=$1', [
      raceCell,
      JSON.stringify({ assets: true }),
    ])
    expect((await call('POST', '/api/v1/teams', { teamId: raceTeam, name: 'Race' })).status).toBe(
      201
    )
    expect(
      (
        await call('POST', `/api/v1/cells/${raceCell}/workers`, {
          teamId: raceTeam,
          name: raceWorker,
        })
      ).status
    ).toBe(201)

    const object = new TextEncoder().encode('race-object')
    const objectDigest = sha256(object)
    expect(
      (
        await app.request(
          `/api/v1/cells/${raceCell}/teams/${raceTeam}/assets/objects/${objectDigest}`,
          {
            method: 'PUT',
            headers: auth,
            body: object,
          }
        )
      ).status
    ).toBe(201)
    const manifestBytes = new TextEncoder().encode(
      JSON.stringify({
        schemaVersion: 1,
        files: [
          { path: '/race.txt', sha256: objectDigest, size: object.byteLength, mime: 'text/plain' },
        ],
      })
    )
    const manifestDigest = sha256(manifestBytes)
    expect(
      (
        await app.request(
          `/api/v1/cells/${raceCell}/teams/${raceTeam}/assets/manifests/${manifestDigest}`,
          { method: 'PUT', headers: auth, body: manifestBytes }
        )
      ).status
    ).toBe(201)
    await pool.query(
      `update plane_asset_manifests set created_at=now() - interval '30 days',
          last_referenced_at=now() - interval '30 days'
        where team_id=$1 and digest=$2`,
      [raceTeam, manifestDigest]
    )
    await pool.query(
      `update plane_asset_objects set created_at=now() - interval '30 days',
          last_referenced_at=now() - interval '30 days'
        where team_id=$1 and digest=$2`,
      [raceTeam, objectDigest]
    )

    const bundle = new TextEncoder().encode('race worker')
    const bundleDigest = sha256(bundle)
    expect(
      (
        await app.request(`/api/v1/cells/${raceCell}/bundles/${bundleDigest}`, {
          method: 'PUT',
          headers: auth,
          body: bundle,
        })
      ).status
    ).toBe(201)
    const deploy = call(
      'POST',
      `/api/v1/cells/${raceCell}/teams/${raceTeam}/workers/${raceWorker}/versions`,
      {
        versionId: `asset-race-${suffix}`,
        bundleSha256: bundleDigest,
        bundleBytes: bundle.byteLength,
        bindings: [{ type: 'ASSETS', name: 'ASSETS', resourceId: manifestDigest }],
      }
    )
    const [created] = await Promise.all([deploy, pruneAssets(pool, assets, 7)])
    const manifestKept = await assets.hasManifest(raceTeam, manifestDigest)
    const deployWon = created.status === 201 && manifestKept
    const pruneWon =
      created.status === 400 &&
      !manifestKept &&
      JSON.stringify(created.body).includes('Asset manifest is not uploaded')
    expect(deployWon || pruneWon).toBe(true)
  })

  it('serializes team deletion with asset uploads and removes the collected bytes', async () => {
    const doomed = `asset-delete-${suffix}`
    expect(
      (await call('POST', '/api/v1/teams', { teamId: doomed, name: 'Asset delete' })).status
    ).toBe(201)
    const blocker = await pool.connect()
    try {
      // Stand in for an upload holding the per-team asset lock: the delete
      // must wait for it before it collects digests, otherwise an upload that
      // commits in this window has its row deleted but its bytes leaked.
      await blocker.query('begin')
      await blocker.query('select pg_advisory_xact_lock(hashtext($1))', [`plane-assets:${doomed}`])
      let settled = false
      const deleting = call('DELETE', `/api/v1/teams/${doomed}`).finally(() => {
        settled = true
      })
      await new Promise((resolve) => setTimeout(resolve, 250))
      expect(settled).toBe(false)

      const object = new TextEncoder().encode('<h1>late</h1>')
      const objectDigest = sha256(object)
      await blocker.query(
        `insert into plane_asset_objects (team_id, digest, bytes, last_referenced_at)
         values ($1,$2,$3,now())`,
        [doomed, objectDigest, object.byteLength]
      )
      await assets.putObject(doomed, objectDigest, object)
      await blocker.query('commit')

      expect((await deleting).status).toBe(200)
      expect(await assets.hasObject(doomed, objectDigest)).toBe(false)
      expect(
        (await pool.query('select 1 from plane_asset_objects where team_id=$1', [doomed])).rowCount
      ).toBe(0)
    } finally {
      blocker.release()
    }
  })
})
