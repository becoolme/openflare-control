/* eslint-disable @typescript-eslint/no-explicit-any -- JSON assertions in this e2e test */
/**
 * Version-scoped wire fields: queue consumers, tail consumers, observability,
 * version metadata, typed vars, assets routing, and the content fingerprint.
 * Requires DATABASE_URL; skipped otherwise.
 */
import { createHash, randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { Pool } from 'pg'
import type { BundleStore } from 'openflare-control'
import { workerEnvRef } from './workerEnvRefs.js'
import { createApp } from './routes.js'
import { createPlaneStore } from './store.js'
import { resolvePlaneSigningKey } from './signing.js'
import { createSecretsCipher } from './secretsCipher.js'
import { secretContexts } from './secretContexts.js'
import { MemoryAssetStore } from './assetStore.js'
import { testMetricsStore } from './metrics/testing.js'

const url = process.env.DATABASE_URL
const maybe = url ? describe : describe.skip
const TOKEN = 'version-fields-token-0123456789'
const SECRETS = createSecretsCipher('version-fields-secrets-key')
const sha256 = (b: Uint8Array | string) => createHash('sha256').update(b).digest('hex')

class MemoryBundles implements BundleStore {
  readonly objects = new Map<string, Uint8Array>()
  async put(key: string, body: Uint8Array) {
    this.objects.set(key, body)
    return { key, sha256: sha256(body) }
  }
  async has(key: string) {
    return this.objects.has(key)
  }
  async delete(key: string) {
    this.objects.delete(key)
  }
  async get(key: string) {
    const body = this.objects.get(key)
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
maybe('version-scoped fields', () => {
  let pool: Pool
  let store: ReturnType<typeof createPlaneStore>
  let app: ReturnType<typeof createApp>
  const bundles = new MemoryBundles()
  const suffix = `${Date.now()}-${Math.floor(Math.random() * 1e6)}`
  const cell = `fields-${suffix}`
  const team = `team-${suffix}`
  const worker = 'hello'
  const tail = 'tail'
  const workerId = `${team}:${worker}`
  const tailId = `${team}:${tail}`
  let queueId = ''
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
    store = createPlaneStore(pool)
    app = createApp({
      metrics: testMetricsStore(),
      store,
      pool,
      bundleStore: bundles,
      adminToken: TOKEN,
      signing: resolvePlaneSigningKey('version-fields-signing-secret-0123456789abcdef'),
      secrets: SECRETS,
      activationAckTimeoutMs: 0,
      assetStore: (() => {
        const assets = new MemoryAssetStore()
        assets.manifests.set(`${team}:${'a'.repeat(64)}`, new Uint8Array())
        assets.manifests.set(`${team}:${'b'.repeat(64)}`, new Uint8Array())
        return assets
      })(),
    })
    await pool.query(
      `insert into plane_asset_manifests (team_id, digest, total_bytes, objects)
       values ($1,$2,0,'[]'::jsonb) on conflict do nothing`,
      [team, 'a'.repeat(64)]
    )
    await pool.query(
      `insert into plane_asset_manifests (team_id, digest, total_bytes, objects)
       values ($1,$2,0,'[]'::jsonb) on conflict do nothing`,
      [team, 'b'.repeat(64)]
    )
    await provisionCellToken(cell)
  })
  afterAll(async () => {
    await pool.end()
  })

  async function call(
    method: string,
    path: string,
    body?: unknown,
    headers = json
  ): Promise<{ status: number; body: any }> {
    const res = await app.request(path, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
    })
    const text = await res.text()
    return { status: res.status, body: text ? JSON.parse(text) : null }
  }

  async function completeStoragePurge(cellId: string, started: { status: number; body: any }) {
    expect(started.status, JSON.stringify(started.body)).toBe(202)
    const ack = await call('POST', `/api/internal/clusters/${cellId}/of/cell-ops/ack`, {
      acks: [
        {
          seq: Number(started.body.data.seq),
          status: 'DONE',
          result: { complete: true, deletedKeys: 0 },
        },
      ],
    })
    expect(ack.status, JSON.stringify(ack.body)).toBe(200)
  }

  it('publishes every version-scoped field and fingerprints the full config', async () => {
    expect((await call('POST', '/api/v1/cells', { cellId: cell })).status).toBe(201)
    expect((await call('POST', '/api/v1/teams', { teamId: team, name: 'E2E' })).status).toBe(201)
    await store.recordCellCapabilities(cell, {
      cron: true,
      assets: true,
      queue: true,
      tailConsumers: true,
      streamingTailConsumers: true,
      observability: true,
      versionMetadata: true,
      jsonBindings: true,
      cache: true,
    })
    for (const name of [worker, tail]) {
      expect((await call('POST', `${base}/workers`, { teamId: team, name })).status).toBe(201)
    }

    const bundle = new TextEncoder().encode(`export default { fetch: () => new Response('ok') }`)
    const digest = sha256(bundle)
    const put = await app.request(`${base}/bundles/${digest}`, {
      method: 'PUT',
      headers: auth,
      body: bundle,
    })
    expect(put.status).toBe(201)

    const queue = await call('POST', `${base}/queues`, { teamId: team, name: 'jobs' })
    expect(queue.status).toBe(201)
    queueId = queue.body.data.queue.queue_id

    const create = (versionId: string, extra: Record<string, unknown> = {}) =>
      call('POST', `${base}/teams/${team}/workers/${worker}/versions`, {
        versionId,
        bundleSha256: digest,
        bundleBytes: bundle.byteLength,
        vars: {
          GREETING: 'hi',
          COUNT: 3,
          ENABLED: true,
          CONFIG: { mode: 'x' },
        },
        bindings: [
          {
            name: 'ASSETS',
            type: 'ASSETS',
            resourceId: 'a'.repeat(64),
            permissionRead: true,
            permissionWrite: false,
          },
        ],
        queueConsumers: [{ queueId, queueName: 'jobs' }],
        tailConsumers: [tailId],
        tag: 'release-7',
        versionMetadata: 'CF_VERSION_METADATA',
        observability: {
          enabled: true,
          logsEnabled: true,
          invocationLogs: false,
          headSamplingRatePpm: 250_000,
        },
        cache: {
          enabled: true,
          crossVersionCache: true,
          key: { includeQuery: ['page', 'q'], excludeQuery: ['utm_source'] },
        },
        assetsRouting: 'ASSETS_FIRST',
        assetsRunWorkerFirst: ['/api/*'],
        assetsBasePath: '/blog/',
        ...extra,
      })

    // Tail consumer must be an existing same-team/cell worker with a serving
    // version, so create that version first.
    const tailVersion = await call('POST', `${base}/teams/${team}/workers/${tail}/versions`, {
      versionId: `tv-${suffix}`,
      bundleSha256: digest,
      bundleBytes: bundle.byteLength,
    })
    expect(tailVersion.status).toBe(201)
    expect(tailVersion.body.data.version.rowId).toBe(tailVersion.body.data.version.id)
    expect(
      (
        await call(
          'POST',
          `${base}/teams/${team}/workers/${tail}/versions/tv-${suffix}/activate`,
          {}
        )
      ).status
    ).toBe(202)

    const created = await create(`v-${suffix}`)
    expect(created.status).toBe(201)
    const noted = await create(`note-${suffix}`, { changeNote: 'Review new checkout' })
    expect(noted.status).toBe(201)
    expect(noted.body.data.version).toMatchObject({
      changeNote: 'Review new checkout',
      createdById: 'plane-api',
      runtimeConfigDigest: created.body.data.version.runtimeConfigDigest,
    })
    const retry = await create(`note-retry-${suffix}`, { changeNote: 'Review new checkout' })
    expect(retry.status).toBe(200)
    expect(retry.body.data.version.versionId).toBe(noted.body.data.version.versionId)
    expect((await create(`long-note-${suffix}`, { changeNote: 'a'.repeat(513) })).status).toBe(400)
    expect(
      (await call('GET', `/api/v1/cells/elsewhere/teams/${team}/workers/${worker}/versions`)).status
    ).toBe(404)
    // Asset activation publication now pins the exact manifest closure it
    // signs, so this fixture must register the digest instead of using an
    // opaque never-uploaded value.
    const assetDigest = 'a'.repeat(64)
    await pool.query(
      `insert into plane_asset_objects (team_id, digest, bytes) values ($1,$2,1)
       on conflict (team_id, digest) do nothing`,
      [team, assetDigest]
    )
    await pool.query(
      `insert into plane_asset_manifests (team_id, digest, total_bytes, objects)
       values ($1,$2,1,$3) on conflict (team_id, digest) do nothing`,
      [team, assetDigest, JSON.stringify([{ digest: assetDigest, bytes: 1 }])]
    )
    const activation = await call(
      'POST',
      `${base}/teams/${team}/workers/${worker}/versions/v-${suffix}/activate`,
      {}
    )
    expect(activation.status).toBe(202)

    const published = await call('POST', `${base}/publish`, { cause: 'FIELDS' })
    expect(published.status).toBe(201)
    const desired = await app.request(`/api/internal/clusters/${cell}/of/desired`, {
      headers: auth,
    })
    expect(desired.status).toBe(200)
    const envelope = (await desired.json()) as any
    const hello = envelope.payload.tenants[0].workers.find((w: any) => w.workerId === workerId)
    expect(hello).toBeTruthy()
    expect(hello.queueConsumers).toEqual([expect.objectContaining({ queueId, queueName: 'jobs' })])
    expect(hello.tailConsumers).toEqual([{ workerId: tailId }])
    expect(hello.observability).toMatchObject({
      enabled: true,
      logsEnabled: true,
      invocationLogs: false,
      headSamplingRatePpm: 250_000,
    })
    expect(hello.cache).toEqual({
      enabled: true,
      crossVersionCache: true,
      key: { includeQuery: ['page', 'q'], excludeQuery: ['utm_source'] },
    })
    const assets = hello.bindings.find((b: any) => b.type === 'assets')
    expect(assets).toMatchObject({
      assetsFirst: true,
      runWorkerFirst: ['/api/*'],
      basePath: '/blog/',
    })
    const jsonBindings = Object.fromEntries(
      hello.bindings.filter((b: any) => b.type === 'json').map((b: any) => [b.name, b.value])
    )
    expect(jsonBindings.COUNT).toBe('3')
    expect(jsonBindings.ENABLED).toBe('true')
    expect(jsonBindings.CONFIG).toBe('{"mode":"x"}')
    expect(hello.bindings).toContainEqual({ type: 'versionMetadata', name: 'CF_VERSION_METADATA' })
    expect(hello.activeVersion).toMatchObject({
      versionId: `v-${suffix}`,
      tag: 'release-7',
      createdAt: expect.stringMatching(/Z$/),
    })

    const detail = await call('GET', `${base}/teams/${team}/workers/${worker}`)
    expect(detail.status).toBe(200)
    expect(detail.body.data.vars).toEqual([{ key: 'GREETING', value: 'hi' }])
    expect(detail.body.data.jsonVars).toMatchObject({
      COUNT: 3,
      ENABLED: true,
      CONFIG: { mode: 'x' },
    })
    expect(detail.body.data.queueConsumers).toHaveLength(1)
    expect(detail.body.data.tailConsumers).toEqual([tailId])
    expect(detail.body.data.assetsRouting).toBe('ASSETS_FIRST')

    // A different queue consumer set is a different version; identical
    // content still reuses the row.
    const changed = await create(`v2-${suffix}`, { queueConsumers: [] })
    expect(changed.status).toBe(201)
    expect(changed.body.data.created).toBe(true)
    const same = await create(`v3-${suffix}`, { queueConsumers: [] })
    expect(same.status).toBe(200)
    expect(same.body.data.created).toBe(false)
    const rootless = await create(`rootless-${suffix}`, {
      queueConsumers: [],
      assetsBasePath: null,
    })
    expect(rootless.status).toBe(201)
    const explicitRoot = await create(`explicit-root-${suffix}`, {
      queueConsumers: [],
      assetsBasePath: '/',
    })
    expect(explicitRoot.status).toBe(200)
    expect(explicitRoot.body.data.created).toBe(false)

    // Staging a version must not mutate the serving version's render-inputs.
    const staged = await create(`staged-${suffix}`, { vars: { GREETING: 'staged' } })
    expect(staged.status).toBe(201)
    const stillServing = await app.request(`/api/internal/clusters/${cell}/of/render-inputs`, {
      headers: auth,
    })
    expect((await stillServing.json()).tenants[team].vars[workerEnvRef(workerId, 'GREETING')]).toBe(
      'hi'
    )

    const multiAssetBindings = [
      {
        name: 'ASSETS',
        type: 'ASSETS',
        resourceId: 'a'.repeat(64),
        permissionRead: true,
        permissionWrite: false,
      },
      {
        name: 'PRECOMPUTED',
        type: 'ASSETS',
        resourceId: 'b'.repeat(64),
        permissionRead: true,
        permissionWrite: false,
      },
    ]
    expect(
      (
        await create(`multi-assets-${suffix}`, {
          queueConsumers: [],
          bindings: multiAssetBindings,
          assetsRouting: null,
          assetsRunWorkerFirst: [],
          assetsBasePath: null,
        })
      ).status
    ).toBe(201)
    expect(
      (
        await create(`multi-assets-routing-${suffix}`, {
          queueConsumers: [],
          bindings: multiAssetBindings,
        })
      ).status
    ).toBe(400)
    expect(
      (
        await create(`routing-without-assets-${suffix}`, {
          queueConsumers: [],
          bindings: [],
        })
      ).status
    ).toBe(400)
    expect(
      (
        await create(`rules-without-routing-${suffix}`, {
          queueConsumers: [],
          assetsRouting: null,
          assetsBasePath: null,
        })
      ).status
    ).toBe(400)
    expect(
      (
        await create(`worker-first-rules-${suffix}`, {
          queueConsumers: [],
          assetsRouting: 'WORKER_FIRST',
        })
      ).status
    ).toBe(400)
    expect(
      (
        await create(`duplicate-rules-${suffix}`, {
          queueConsumers: [],
          assetsRunWorkerFirst: ['/api/*', '/api/*'],
        })
      ).status
    ).toBe(400)

    // Fail-fast edges.
    expect(
      (
        await create(`bad-queue-${suffix}`, {
          queueConsumers: [{ queueId: 'q'.repeat(26), queueName: 'jobs' }],
        })
      ).status
    ).toBe(400)
    expect((await create(`collision-${suffix}`, { versionMetadata: 'GREETING' })).status).toBe(400)
    expect((await create(`long-tag-${suffix}`, { tag: 'x'.repeat(129) })).status).toBe(400)
    // Each exported class drives one plane_do_classes insert inside the deploy
    // transaction, so the alias array is capped like durableObjectClasses.
    expect(
      (
        await create(`too-many-classes-${suffix}`, {
          exportedClassNames: Array.from({ length: 65 }, (_, index) => `Class${index}`),
        })
      ).status
    ).toBe(400)
    expect((await create(`bad-base-${suffix}`, { assetsBasePath: '/blog' })).status).toBe(400)
    expect((await create(`escaped-base-${suffix}`, { assetsBasePath: '/%62log/' })).status).toBe(
      400
    )
    expect(
      (await create(`bad-tail-${suffix}`, { tailConsumers: [`other-team:${tail}`] })).status
    ).toBe(400)
    expect((await create(`self-tail-${suffix}`, { tailConsumers: [workerId] })).status).toBe(400)
    expect(
      (
        await create(`dual-tail-${suffix}`, {
          tailConsumers: [tailId],
          streamingTailConsumers: [tailId],
        })
      ).status
    ).toBe(400)
    expect(
      (
        await create(`bad-observability-${suffix}`, {
          observability: {
            enabled: true,
            logsEnabled: true,
            invocationLogs: true,
            headSamplingRatePpm: 1_000_001,
          },
        })
      ).status
    ).toBe(400)
    expect(
      (
        await create(`bad-cache-${suffix}`, {
          cache: { enabled: true, key: { includeQuery: [''] } },
        })
      ).status
    ).toBe(400)
    expect(
      (
        await create(`bad-cache-unknown-${suffix}`, {
          cache: { enabled: true, unknownKey: true },
        })
      ).status
    ).toBe(400)
    expect(
      (
        await create(`big-var-${suffix}`, {
          vars: { BIG: { value: 'x'.repeat(17 * 1024) } },
        })
      ).status
    ).toBe(400)
    // Referential integrity: an active tail target and a consumed queue
    // cannot be deleted or suspended out from under the serving worker.
    expect((await call('DELETE', `${base}/teams/${team}/workers/${tail}`)).status).toBe(409)
    expect(
      (
        await call('PATCH', `${base}/teams/${team}/workers/${tail}`, {
          status: 'SUSPENDED',
        })
      ).status
    ).toBe(409)
    expect((await call('DELETE', `${base}/queues/${queueId}`)).status).toBe(409)
    // Rollback restores the older version's string vars.
    expect(
      (
        await call(
          'POST',
          `${base}/teams/${team}/workers/${worker}/versions/staged-${suffix}/activate`,
          {}
        )
      ).status
    ).toBe(202)
    let rolled = await app.request(`/api/internal/clusters/${cell}/of/render-inputs`, {
      headers: auth,
    })
    expect((await rolled.json()).tenants[team].vars[workerEnvRef(workerId, 'GREETING')]).toBe(
      'staged'
    )
    expect(
      (
        await call(
          'POST',
          `${base}/teams/${team}/workers/${worker}/versions/v-${suffix}/activate`,
          {}
        )
      ).status
    ).toBe(202)
    rolled = await app.request(`/api/internal/clusters/${cell}/of/render-inputs`, {
      headers: auth,
    })
    expect((await rolled.json()).tenants[team].vars[workerEnvRef(workerId, 'GREETING')]).toBe('hi')

    // Activation is scoped to the URL cell.
    expect(
      (
        await call(
          'POST',
          `/api/v1/cells/other-${suffix}/teams/${team}/workers/${worker}/versions/v-${suffix}/activate`,
          {}
        )
      ).status
    ).toBe(404)

    // A secret cannot reuse a var/env name, even after the version exists.
    expect(
      (
        await call('PUT', `${base}/teams/${team}/workers/${worker}/secrets/GREETING`, {
          value: 'x',
        })
      ).status
    ).toBe(409)

    // Queue name/timeout validation is fail-fast.
    expect(
      (
        await create(`queue-name-${suffix}`, {
          queueConsumers: [{ queueId, queueName: 'other' }],
        })
      ).status
    ).toBe(400)
    expect(
      (
        await create(`queue-timeout-${suffix}`, {
          queueConsumers: [{ queueId, queueName: 'jobs', maxBatchTimeoutMs: 1500 }],
        })
      ).status
    ).toBe(400)

    // Optional fields fail closed on a cell that does not report the bit.
    const capsCell = `caps-${suffix}`
    expect((await call('POST', '/api/v1/cells', { cellId: capsCell })).status).toBe(201)
    expect(
      (await call('POST', `/api/v1/cells/${capsCell}/workers`, { teamId: team, name: 'obs' }))
        .status
    ).toBe(201)
    await store.recordCellCapabilities(capsCell, { cron: true, assets: true })
    expect(
      (
        await call('POST', `/api/v1/cells/${capsCell}/teams/${team}/workers/obs/versions`, {
          versionId: `obs-${suffix}`,
          bundleSha256: digest,
          bundleBytes: bundle.byteLength,
          observability: {
            enabled: true,
            logsEnabled: true,
            invocationLogs: true,
            headSamplingRatePpm: 1,
          },
        })
      ).status
    ).toBe(409)
  })

  it('gates declared limits on upload and reactivation and reports the selected version only', async () => {
    const target = 'limits-' + suffix
    const owner = 'limits-team-' + suffix
    const root = '/api/v1/cells/' + target
    const path = root + '/teams/' + owner + '/workers/limits'
    await call('POST', '/api/v1/cells', { cellId: target })
    await call('POST', '/api/v1/teams', { teamId: owner, name: 'Limits' })
    await call('POST', root + '/workers', { teamId: owner, name: 'limits' })
    const peek = () => call('GET', path + '/limits')
    expect((await peek()).body.data).toMatchObject({ activeVersionId: null, publication: null })
    const src = new TextEncoder().encode('export default {fetch(){return new Response("limits")}}')
    const digest = sha256(src)
    expect(
      (await app.request(root + '/bundles/' + digest, { method: 'PUT', headers: auth, body: src }))
        .status
    ).toBe(201)
    const defaults = { cpuMs: 50, memoryMb: 128, subrequests: 50, outboundConnections: 16 }
    const create = (name: string, overrides: Partial<typeof defaults>) =>
      call('POST', path + '/versions', {
        versionId: name + suffix,
        bundleSha256: digest,
        bundleBytes: src.length,
        quotas: { ...defaults, ...overrides },
      })
    const activate = (name: string) =>
      call('POST', path + '/versions/' + name + suffix + '/activate', {})
    const baseline = { cron: true, assets: true }
    await store.recordCellCapabilities(target, baseline)
    expect((await create('default', {})).status).toBe(201)
    expect((await activate('default')).status).toBe(202)
    expect((await create('cpu', { cpuMs: 25 })).status).toBe(409)
    expect((await create('zero', { subrequests: 0 })).status).toBe(201)
    await store.recordCellCapabilities(target, { ...baseline, quotas: true })
    expect((await create('outbound', { outboundConnections: 8 })).status).toBe(409)
    expect((await create('outbound-zero', { outboundConnections: 0 })).status).toBe(409)
    await store.recordCellCapabilities(target, {
      ...baseline,
      quotas: true,
      quotasOutboundConnections: true,
    })
    expect((await create('outbound', { outboundConnections: 8 })).status).toBe(201)
    await store.recordCellCapabilities(target, baseline)
    expect((await activate('outbound')).status).toBe(409)
    expect((await peek()).body.data.activeVersionId).toBe('default' + suffix)
    await store.recordCellCapabilities(target, {
      ...baseline,
      quotas: true,
      quotasOutboundConnections: true,
    })
    const activatedOutbound = await activate('outbound')
    expect(activatedOutbound.status).toBe(202)
    expect(activatedOutbound.body.data.deploymentState).toEqual({
      revision: activatedOutbound.body.data.revision,
      path: path + '/deployment-state?revision=' + activatedOutbound.body.data.revision,
    })
    const current = (await peek()).body.data
    const published = await pool.query(
      'select revision::text, ack_status from plane_publications where cell_id=$1 and version_id=$2 order by revision desc limit 1',
      [target, 'outbound' + suffix]
    )
    expect(current.publication).toEqual({
      revision: published.rows[0].revision,
      ackStatus: published.rows[0].ack_status,
    })
    expect(current.limits).toContainEqual(
      expect.objectContaining({
        key: 'outboundConnections',
        value: 8,
        source: 'override',
        support: 'supported',
      })
    )
    expect(current.limits).toContainEqual(
      expect.objectContaining({
        key: 'cpuMs',
        value: 50,
        source: 'default',
        support: 'not_required',
      })
    )
    expect((await activate('zero')).status).toBe(202)
    expect((await peek()).body.data.limits).toContainEqual(
      expect.objectContaining({ key: 'subrequests', value: 0, source: 'no_budget' })
    )
    expect(
      (await call('GET', path.replace('/teams/' + owner, '/teams/no-such-team') + '/limits')).status
    ).toBe(404)
  })
  it('checks compatibility before storing source or selecting a legacy candidate', async () => {
    const target = 'compat-' + suffix
    const root = '/api/v1/cells/' + target
    const path = root + '/teams/' + target + '/workers/app'
    const policy = (await call('GET', '/api/v1/worker-compatibility')).body.data
    expect(policy.flags).toContain('nodejs_compat')
    expect(policy.maxFlags).toBe(32)
    await call('POST', '/api/v1/cells', { cellId: target })
    await call('POST', '/api/v1/teams', { teamId: target, name: target })
    expect(
      (
        await call('POST', root + '/workers', {
          teamId: target,
          name: 'app',
          compatibilityDate: '2025-02-30',
        })
      ).status
    ).toBe(422)
    await call('POST', root + '/workers', { teamId: target, name: 'app' })
    expect((await call('PATCH', path, { compatibilityDate: '2100-01-01' })).status).toBe(422)
    const source = { modules: [{ name: 'main.js', type: 'esModule', text: 'export default {}' }] }
    const initial = await call('POST', path + '/deploy-source', {
      ...source,
      compatibilityDate: policy.maxDate,
      compatibilityFlags: ['nodejs_compat'],
    })
    expect(initial.status).toBe(201)
    expect(initial.body.data.deploymentState).toEqual({
      revision: initial.body.data.revision,
      path: path + '/deployment-state?revision=' + initial.body.data.revision,
    })
    const active = initial.body.data.version
    const count = async () =>
      Number((await pool.query('select count(*) as n from plane_bundle_objects')).rows[0].n)
    const originalCount = await count()
    for (const [patch, code] of [
      [{ compatibilityDate: '2100-01-01' }, 'OF_COMPATIBILITY_DATE_INVALID'],
      [{ compatibilityFlags: ['nodejs_compat', 'no_nodejs_compat'] }, 'COMPAT_FLAG_CONFLICT'],
      [
        { compatibilityFlags: ['r2_list_honor_include', 'r2_list_honor_include'] },
        'COMPAT_FLAG_CONFLICT',
      ],
      [{ compatibilityFlags: ['speling'] }, 'OF_COMPATIBILITY_FLAG_UNSUPPORTED'],
    ] as const) {
      const invalid = await call('POST', path + '/deploy-source', {
        ...source,
        ...patch,
        baseVersionId: active.versionId,
        activate: false,
        publish: false,
      })
      expect(invalid.status).toBe(422)
      expect(invalid.body.error.code).toBe(code)
    }
    expect(await count()).toBe(originalCount)
    const raw = {
      versionId: 'bad',
      bundleSha256: active.bundleSha256,
      compatibilityDate: '2023-02-29',
    }
    for (const endpoint of ['/versions', '/deploy'])
      expect((await call('POST', path + endpoint, raw)).status).toBe(422)
    const uploaded = await call('POST', path + '/deploy', {
      versionId: `compat-${suffix}`,
      bundleSha256: active.bundleSha256,
      bundleBytes: active.bundleBytes,
      compatibilityDate: policy.maxDate,
      compatibilityFlags: [],
      tag: 'compat-check',
      activate: false,
      publish: false,
    })
    expect(uploaded.status).toBe(201)
    expect(uploaded.body.data.version.rowId).toBe(uploaded.body.data.version.id)
    const saved = await call('POST', path + '/deploy-source', {
      ...source,
      baseVersionId: active.versionId,
      compatibilityFlags: [],
      activate: false,
      publish: false,
    })
    expect(saved.status).toBe(201)
    expect(saved.body.data.revision).toBeNull()
    expect(saved.body.data.deploymentState).toBeUndefined()
    const candidate = saved.body.data.version.versionId
    await pool.query(
      `update plane_versions set row=jsonb_set(row,'{compatibilityFlags}','["nodejs_compat","no_nodejs_compat"]') where worker_id=$1 and version_id=$2`,
      [target + ':app', candidate]
    )
    const rollback = await call('POST', path + '/versions/' + candidate + '/activate', {})
    expect(rollback.status).toBe(422)
    expect(rollback.body.error.code).toBe('COMPAT_FLAG_CONFLICT')
    const detail = (await call('GET', path)).body.data
    expect(detail.worker.activeVersionId).toBe(active.versionId)
    expect(detail.activeCompatibility).toEqual({ date: policy.maxDate, flags: ['nodejs_compat'] })
  })
  it('stores no bundle bytes or rows when a deploy-source deploy fails', async () => {
    const target = 'reclaim-' + suffix
    const root = '/api/v1/cells/' + target
    const path = root + '/teams/' + target + '/workers/app'
    await call('POST', '/api/v1/cells', { cellId: target })
    await call('POST', '/api/v1/teams', { teamId: target, name: target })
    await call('POST', root + '/workers', { teamId: target, name: 'app' })
    await store.recordCellCapabilities(target, {
      cron: true,
      assets: false,
      kv: true,
      jsonBindings: true,
    })
    const source = (label: string) => ({
      modules: [
        { name: 'main.js', type: 'esModule', text: `// ${label}-${suffix}\nexport default {}` },
      ],
      compatibilityDate: '2025-04-01',
      compatibilityFlags: ['nodejs_compat'],
    })
    const rows = async () =>
      Number((await pool.query('select count(*) as n from plane_bundle_objects')).rows[0].n)

    // Positive control: a successful deploy persists exactly one bundle.
    const beforeSuccess = { bytes: bundles.objects.size, rows: await rows() }
    const initial = await call('POST', path + '/deploy-source', source('initial'))
    expect(initial.status, JSON.stringify(initial.body)).toBe(201)
    expect(bundles.objects.size).toBe(beforeSuccess.bytes + 1)
    expect(await rows()).toBe(beforeSuccess.rows + 1)

    // A second successful deploy moves the active version forward.
    const second = await call('POST', path + '/deploy-source', {
      ...source('second'),
      baseVersionId: initial.body.data.version.versionId,
    })
    expect(second.status, JSON.stringify(second.body)).toBe(201)

    // Failing deploy one — rejected by the in-transaction concurrency
    // check (the base version is stale now): no bytes are even written.
    const beforeStale = { bytes: bundles.objects.size, rows: await rows() }
    const stale = await call('POST', path + '/deploy-source', {
      ...source('stale'),
      baseVersionId: initial.body.data.version.versionId,
    })
    expect(stale.status).toBe(409)
    expect(bundles.objects.size).toBe(beforeStale.bytes)
    expect(await rows()).toBe(beforeStale.rows)

    // Failing deploy two — passes every cheap check and is rejected deep
    // inside version creation (the referenced K2 stream is not declared):
    // the byte write already happened, so the failure cleanup must reclaim
    // it and the registry row must roll back.
    const beforeKv = { bytes: bundles.objects.size, rows: await rows() }
    const broken = await call('POST', path + '/deploy-source', {
      ...source('broken'),
      bindings: [{ name: 'STREAM', type: 'K2', resourceId: 'k2-no-such-stream-0000000' }],
    })
    expect(broken.status).toBe(400)
    expect(bundles.objects.size).toBe(beforeKv.bytes)
    expect(await rows()).toBe(beforeKv.rows)

    // The store still serves the successful deploys: cleanup never touches
    // referenced digests.
    const referenced = await pool.query(
      'select count(*)::int as n from plane_versions v join plane_bundle_objects b on b.digest=v.bundle_sha256 where v.worker_id=$1',
      [`${target}:app`]
    )
    expect(Number(referenced.rows[0].n)).toBeGreaterThanOrEqual(2)
  })

  it('edits typed variables on the existing bundle with an active-version fence', async () => {
    const target = 'json-' + suffix
    const root = '/api/v1/cells/' + target
    const path = root + '/teams/' + target + '/workers/app'
    await call('POST', '/api/v1/cells', { cellId: target })
    await call('POST', '/api/v1/teams', { teamId: target, name: target })
    await call('POST', root + '/workers', { teamId: target, name: 'app' })
    const kv = (await call('POST', root + '/kv/namespaces', { teamId: target, title: 'scoped' }))
      .body.data.namespace
    const caps = { cron: true, assets: false, kv: true, jsonBindings: true }
    await store.recordCellCapabilities(target, caps)
    const deploy = await call('POST', path + '/deploy-source', {
      compatibilityDate: '2025-04-01',
      compatibilityFlags: ['nodejs_compat'],
      crons: [{ scheduleId: 'hour', expression: '0 * * * *' }],
      vars: { COLOR: 'red', OLD: false },
      bindings: [{ name: 'DB', type: 'KV', resourceId: kv.namespaceId }],
      modules: [
        {
          name: 'main.js',
          type: 'esModule',
          text: 'export default {fetch(){return Response.json(true)}}',
        },
      ],
    })
    expect(deploy.status).toBe(201)
    const initial = deploy.body.data.version
    expect(initial.rowId).toMatch(/^[0-9a-f-]{36}$/)
    expect(initial.id).toBe(initial.rowId)
    expect((await call('PUT', path + '/vars/COLOR', { value: 'blue' })).status).toBe(200)
    expect((await call('PUT', path + '/secrets/TOKEN', { value: 'secret-value' })).status).toBe(200)
    const change = (jsonVars: unknown, activate = true, baseVersionId = initial.versionId) =>
      call('POST', path + '/json-vars', { baseVersionId, jsonVars, activate })
    const vars = {
      OPTIONS: { levels: [1, true, null], title: '字' },
      ZERO: 0,
      OFF: false,
      EMPTY: null,
    }
    const staged = await change(vars, false, initial.rowId)
    expect(staged.status, JSON.stringify(staged.body)).toBe(201)
    const candidate = staged.body.data.versionId
    expect(staged.body.data.revision).toBeNull()
    const detail = async () => (await call('GET', path)).body.data
    expect((await detail()).jsonVars).toEqual({ OLD: false })
    expect((await change(vars, false)).body.data.versionId).toBe(candidate)
    for (const invalid of [
      { COLOR: 2 },
      { TOKEN: 2 },
      { DB: [] },
      { X: 'text' },
      [],
      null,
      { TOO_LARGE: ['字'.repeat(5500)] },
    ])
      expect([400, 409]).toContain((await change(invalid)).status)
    await store.recordCellCapabilities(target, { ...caps, jsonBindings: false })
    const rewrite = await call('PUT', path + '/vars/COLOR', { value: 'unpublished' })
    expect(rewrite.status).toBe(409)
    expect(rewrite.body.error.code).toBe('OF_CELL_CAPABILITY_MISSING')
    expect((await detail()).vars).toEqual([{ key: 'COLOR', value: 'blue' }])
    const unsupported = await change(vars)
    expect(unsupported.status).toBe(409)
    expect(unsupported.body.error.code).toBe('OF_CELL_CAPABILITY_MISSING')
    expect((await call('POST', path + '/versions/' + candidate + '/activate', {})).status).toBe(409)
    expect((await detail()).worker.activeVersionId).toBe(initial.versionId)
    await store.recordCellCapabilities(target, caps)
    const pair = await Promise.all([change(vars), change(vars)])
    expect(pair.map((r) => r.status).sort()).toEqual([200, 409])
    const now = await detail()
    expect(now.worker.activeVersionId).toBe(candidate)
    expect(now.jsonVars).toEqual(vars)
    const activeRows = now.versions.filter((v: any) => v.isActive === true)
    expect(activeRows.map((v: any) => v.versionId)).toEqual([candidate])
    expect(now.versions.find((v: any) => v.versionId === initial.versionId)).toMatchObject({
      rowId: initial.rowId,
      isActive: false,
      status: 'SUPERSEDED',
    })
    const listed = (await call('GET', path + '/versions')).body.data.versions
    expect(listed.filter((v: any) => v.isActive === true).map((v: any) => v.versionId)).toEqual([
      candidate,
    ])
    const candidateRowId = now.versions.find((v: any) => v.versionId === candidate)?.rowId
    expect(candidateRowId).toMatch(/^[0-9a-f-]{36}$/)
    expect(now.vars).toEqual([{ key: 'COLOR', value: 'blue' }])
    expect(now.secretKeys).toEqual(['TOKEN'])
    expect(now.versions.find((v: any) => v.versionId === candidate)).toMatchObject({
      bundleSha256: initial.bundleSha256,
      mainModule: initial.mainModule,
      modules: initial.modules,
      bindings: initial.bindings,
      compatibilityDate: initial.compatibilityDate,
      compatibilityFlags: initial.compatibilityFlags,
      crons: initial.crons,
    })
    const applied = pair.find((r) => r.status === 200)!
    const snap = await pool.query(
      'select envelope from plane_publications where cell_id=$1 and revision=$2',
      [target, applied.body.data.revision]
    )
    const emitted = snap.rows[0].envelope.payload.tenants[0].workers[0].bindings
    expect(emitted).toContainEqual(
      expect.objectContaining({ type: 'kv', namespaceId: kv.physicalId })
    )
    for (const [name, value] of Object.entries(vars)) {
      const entry = emitted.find((b: any) => b.type === 'json' && b.name === name)
      expect(JSON.parse(entry.value)).toEqual(value)
    }
    const remove = await change({}, true, candidate)
    expect(remove.status).toBe(201)
    expect((await detail()).jsonVars).toBeNull()
    const rollback = await call('POST', path + '/versions/' + candidateRowId + '/activate', {})
    expect(rollback.status).toBe(202)
    expect(rollback.body.data.versionId).toBe(candidate)
    expect((await detail()).jsonVars).toEqual(vars)
    const missing = await call('POST', path + '/versions/' + randomUUID() + '/activate', {})
    expect(missing.status).toBe(404)
    expect(missing.body.error.message).toContain('versionId')
    expect(missing.body.error.message).toContain('rowId')
    const missingBase = await change({}, true, randomUUID())
    expect(missingBase.status).toBe(409)
    expect(missingBase.body.error.message).toContain('versionId')
    expect(missingBase.body.error.message).toContain('rowId')
    const stale = await change({}, true, initial.rowId)
    expect(stale.status).toBe(409)
    expect(stale.body.error.message).toContain('baseVersionId')
    expect(stale.body.error.message).toContain('versionId')
    expect(stale.body.error.message).toContain('rowId')
  })
  it('includes the serving row in worker detail even outside the newest-version window', async () => {
    const name = `paged-${suffix}`
    const id = `${team}:${name}`
    await pool.query(
      'insert into plane_teams (team_id, name) values ($1,$2) on conflict (team_id) do nothing',
      [team, 'E2E']
    )
    await pool.query(
      `insert into plane_workers (id, team_id, cluster_id, name) values ($1,$2,$3,$4)
       on conflict (id) do nothing`,
      [id, team, cell, name]
    )
    const make = async (versionId: string, ordinal: number) => {
      const digest = sha256(`${versionId}-${ordinal}`)
      return (
        await store.createVersionWithBindings({
          workerId: id,
          versionId,
          bundleSha256: digest,
          bundleKey: `workers/v1/bundles/${digest}`,
          bundleBytes: 1,
          mainModule: 'index.js',
          modules: [],
          compatibilityDate: '2024-01-01',
          compatibilityFlags: [],
          crons: [],
          quotas: { cpuMs: 1000, memoryMb: 64, subrequests: 1, outboundConnections: 1 },
          varValues: {},
          bindingsFingerprint: digest,
          runtimeConfigDigest: digest,
          bindings: [],
          createdById: 'test',
        })
      ).version
    }
    const active = await make(`v-paged-active-${suffix}`, 0)
    for (let ordinal = 1; ordinal <= 105; ordinal += 1) {
      await make(`v-paged-${ordinal}-${suffix}`, ordinal)
    }
    await store.runCellTransaction(cell, (tx) => tx.activateVersion(id, active.versionId))
    await pool.query(
      `update plane_versions set created_at=clock_timestamp() - interval '1 hour'
       where worker_id=$1 and version_id=$2`,
      [id, active.versionId]
    )

    const detail = await call('GET', `${base}/teams/${team}/workers/${name}`)
    expect(detail.status).toBe(200)
    expect(detail.body.data.versions).toHaveLength(51)
    const serving = detail.body.data.versions.find((v: any) => v.versionId === active.versionId)
    expect(serving).toMatchObject({ isActive: true, rowId: active.id })
    expect(detail.body.data.versions.filter((v: any) => v.isActive === true)).toHaveLength(1)

    const workerPath = `${base}/teams/${team}/workers/${name}`
    const listed = await call('GET', workerPath + '/versions')
    expect(listed.status).toBe(200)
    expect(listed.body.data.versions).toHaveLength(101)
    expect(
      listed.body.data.versions.find((v: any) => v.versionId === active.versionId)
    ).toMatchObject({ isActive: true, rowId: active.id })
    expect(listed.body.data.versions.filter((v: any) => v.isActive === true)).toHaveLength(1)

    expect((await call('PATCH', workerPath, { status: 'SUSPENDED' })).status).toBe(200)
    const suspended = await call('GET', workerPath)
    expect(suspended.body.data.worker.status).toBe('SUSPENDED')
    expect(suspended.body.data.versions.some((v: any) => v.isActive === true)).toBe(false)
    const suspendedList = await call('GET', workerPath + '/versions')
    expect(suspendedList.body.data.versions.some((v: any) => v.isActive === true)).toBe(false)

    expect((await call('PATCH', workerPath, { status: 'ACTIVE' })).status).toBe(200)
    const restored = await call('GET', workerPath)
    expect(
      restored.body.data.versions.find((v: any) => v.versionId === active.versionId)?.isActive
    ).toBe(true)
  })

  it('refuses typed variables the runtime JSON parser cannot read at every intake path', async () => {
    const target = 'jsonlim-' + suffix
    const root = '/api/v1/cells/' + target
    const path = root + '/teams/' + target + '/workers/app'
    await call('POST', '/api/v1/cells', { cellId: target })
    await call('POST', '/api/v1/teams', { teamId: target, name: target })
    await call('POST', root + '/workers', { teamId: target, name: 'app' })
    await store.recordCellCapabilities(target, { cron: true, assets: false, jsonBindings: true })
    const nest = (levels: number): unknown => {
      let value: unknown = 1
      for (let i = 0; i < levels; i++) value = { k: value }
      return value
    }
    const modules = [
      {
        name: 'main.js',
        type: 'esModule',
        text: 'export default {fetch(){return new Response()}}',
      },
    ]
    const deploy = (vars: Record<string, unknown>) =>
      call('POST', path + '/deploy-source', { compatibilityDate: '2025-04-01', vars, modules })

    // Deploy-time `vars`: depth 64 is stored, 65 and lone surrogates are not.
    const ok = await deploy({ DEEP: nest(64), PAIR: ['😀'] })
    expect(ok.status, JSON.stringify(ok.body)).toBe(201)
    const base = ok.body.data.version.versionId
    expect(ok.body.data.version.jsonVars).toEqual({ DEEP: nest(64), PAIR: ['😀'] })
    for (const [vars, message] of [
      [{ DEEP: nest(65) }, 'vars.DEEP nests deeper than 64 levels'],
      [{ LONE: ['\ud800'] }, 'vars.LONE contains a lone UTF-16 surrogate'],
      [{ LONE: { '\udc00': 1 } }, 'vars.LONE contains a lone UTF-16 surrogate'],
      [{ BIG: ['字'.repeat(5500)] }, 'vars.BIG exceeds the JSON binding limit'],
    ] as const) {
      const refused = await deploy(vars)
      expect(refused.status).toBe(400)
      expect(refused.body.error.message).toBe(message)
    }

    // POST .../json-vars and deploy-source's `jsonVars` patch share one schema.
    const jsonVars = (value: Record<string, unknown>) =>
      call('POST', path + '/json-vars', { baseVersionId: base, jsonVars: value, activate: false })
    const patch = (value: Record<string, unknown>) =>
      call('POST', path + '/deploy-source', {
        baseVersionId: base,
        jsonVars: value,
        modules,
        activate: false,
        publish: false,
      })
    for (const [send, prefix] of [
      [jsonVars, 'jsonVars.'],
      [patch, ''],
    ] as const) {
      for (const [value, field, detail] of [
        [{ DEEP: nest(65) }, 'DEEP', 'JSON value nests deeper than 64 levels'],
        [
          { LONE: 'x\ud800'.split('') },
          'LONE',
          'JSON strings and keys must be well-formed UTF-16 (no lone surrogates)',
        ],
        [
          { KEY: { '\ud800': true } },
          'KEY',
          'JSON strings and keys must be well-formed UTF-16 (no lone surrogates)',
        ],
      ] as const) {
        const refused = await send(value)
        expect(refused.status).toBe(400)
        expect(refused.body.error.message).toBe(`Invalid request: ${prefix}${field}: ${detail}`)
      }
      // A string value is a text variable, not a JSON variable: the error
      // must name the text-var endpoint instead of only the field path.
      const stringRefused = await send({ NAME: 'text' })
      expect(stringRefused.status).toBe(400)
      expect(stringRefused.body.error.message).toBe(
        `Invalid request: ${prefix}NAME: String values are text variables, not JSON variables: ` +
          'use PUT .../vars/{key} for string values'
      )
      // Both senders stage the same config, so the second may dedupe (200).
      const accepted = await send({ DEEP: nest(64) })
      expect([200, 201], JSON.stringify(accepted.body)).toContain(accepted.status)
    }
    expect((await call('GET', path)).body.data.worker.activeVersionId).toBe(base)
  })

  it('pins name-based R2 routes across retries, removal, and same-name recreation', async () => {
    const target = 'r2-' + suffix
    const root = '/api/v1/cells/' + target
    const workerPath = root + '/teams/' + target + '/workers/app'
    const bucketPath = root + '/r2/buckets'
    const bucket = () => call('POST', bucketPath, { teamId: target, bucketName: target })
    const deploy = (id?: string) =>
      call('POST', workerPath + '/deploy-source', {
        bindings: id ? [{ name: 'BUCKET', type: 'R2', resourceId: id }] : [],
        modules: [{ name: 'main.js', type: 'esModule', text: 'export default {}' }],
      })
    await call('POST', '/api/v1/cells', { cellId: target })
    await provisionCellToken(target)
    // The cell has reported an R2 backend: null capabilities fail closed (#911).
    await store.recordCellCapabilities(target, {
      cron: true,
      assets: true,
      r2: true,
      storagePurge: true,
    })
    await call('POST', '/api/v1/teams', { teamId: target, name: target })
    await call('POST', root + '/workers', { teamId: target, name: 'app' })
    const original = (await bucket()).body.data.bucket
    expect(original.shared_storage).toBe(true)
    expect((await bucket()).body.data.bucket.bucket_id).toBe(original.bucket_id)
    const publish = await deploy(target)
    expect(publish.status, JSON.stringify(publish.body.error)).toBe(201)
    const version = publish.body.data.version.versionId
    expect(publish.body.data.version.bindings[0].resourceId).toBe(target)
    expect((await deploy(target)).body.data.version.versionId).toBe(version)
    const signedBucket = async (revision: number) => {
      const result = await pool.query(
        'select envelope from plane_publications where cell_id=$1 and revision=$2',
        [target, revision]
      )
      return result.rows[0].envelope.payload.tenants[0].workers[0].bindings.find(
        (b: any) => b.type === 'r2'
      ).bucket
    }
    expect(await signedBucket(publish.body.data.revision)).toBe(original.bucket_id)
    expect((await call('DELETE', bucketPath + '/' + target)).status).toBe(409)
    expect((await deploy()).status).toBe(201)
    await completeStoragePurge(target, await call('DELETE', bucketPath + '/' + target))
    expect((await deploy(target)).status).toBe(409)
    const replacement = (await bucket()).body.data.bucket
    expect(replacement.bucket_id).not.toBe(original.bucket_id)
    expect((await call('POST', workerPath + '/versions/' + version + '/activate', {})).status).toBe(
      409
    )
    expect((await deploy(original.bucket_id)).status).toBe(409)
    const latest = await deploy(target)
    expect(latest.body.data.version.versionId).not.toBe(version)
    expect(await signedBucket(latest.body.data.revision)).toBe(replacement.bucket_id)
    const legacyName = 'old-' + target
    const legacyPhysicalId = 'of-' + sha256(legacyName).slice(0, 26)
    await pool.query(
      'insert into plane_r2_buckets(bucket_name,bucket_id,team_id,cluster_id) values($1,$2,$3,$3)',
      [legacyName, legacyPhysicalId, target]
    )
    const legacyByPhysicalId = await deploy(legacyPhysicalId)
    expect(legacyByPhysicalId.status).toBe(400)
    expect(legacyByPhysicalId.body.error.message).toBe('R2 bucket is not declared')
    const legacy = await deploy(legacyName)
    expect(legacy.status).toBe(201)
    expect(await signedBucket(legacy.body.data.revision)).toBe(legacyName)
  })
  it('rejects missing and foreign KV/R2 binding targets at version creation', async () => {
    const target = 'refs-' + suffix
    const root = '/api/v1/cells/' + target
    const workerPath = root + '/teams/' + target + '/workers/app'
    await call('POST', '/api/v1/cells', { cellId: target })
    await call('POST', '/api/v1/teams', { teamId: target, name: target })
    await call('POST', root + '/workers', { teamId: target, name: 'app' })
    await store.recordCellCapabilities(target, { cron: true, assets: true, kv: true, r2: true })

    const ownedKv = (
      await call('POST', root + '/kv/namespaces', { teamId: target, title: 'owned-cache' })
    ).body.data.namespace
    const ownedBucket = (
      await call('POST', root + '/r2/buckets', { teamId: target, bucketName: target })
    ).body.data.bucket
    const deploy = (bindings: readonly Record<string, unknown>[]) =>
      call('POST', workerPath + '/deploy-source', {
        bindings,
        modules: [{ name: 'main.js', type: 'esModule', text: 'export default {}' }],
      })

    // Positive controls: the catalog spellings version insertion resolves
    // today keep deploying, including the physical-id alias of a shared R2 bucket.
    expect(
      (await deploy([{ name: 'KV', type: 'KV', resourceId: ownedKv.namespaceId }])).status
    ).toBe(201)
    expect((await deploy([{ name: 'BUCKET', type: 'R2', resourceId: target }])).status).toBe(201)
    expect(
      (await deploy([{ name: 'BUCKET', type: 'R2', resourceId: ownedBucket.bucket_id }])).status
    ).toBe(201)

    const missingKv = await deploy([
      { name: 'KV', type: 'KV', resourceId: sha256('missing-kv-' + suffix).slice(0, 26) },
    ])
    expect(missingKv.status).toBe(400)
    expect(missingKv.body.error.message).toBe('KV namespace is not declared')
    const missingR2 = await deploy([
      { name: 'BUCKET', type: 'R2', resourceId: 'missing-' + target },
    ])
    expect(missingR2.status).toBe(400)
    expect(missingR2.body.error.message).toBe('R2 bucket is not declared')

    const foreignTeam = 'foreign-' + target
    expect(
      (await call('POST', '/api/v1/teams', { teamId: foreignTeam, name: foreignTeam })).status
    ).toBe(201)
    const foreignKv = (
      await call('POST', root + '/kv/namespaces', { teamId: foreignTeam, title: 'foreign-cache' })
    ).body.data.namespace
    const foreignBucketName = 'foreign-' + target
    const foreignBucket = (
      await call('POST', root + '/r2/buckets', {
        teamId: foreignTeam,
        bucketName: foreignBucketName,
      })
    ).body.data.bucket

    for (const [bindings, message] of [
      [
        [{ name: 'KV', type: 'KV', resourceId: foreignKv.namespaceId }],
        'KV namespace is not declared',
      ],
      [
        [{ name: 'BUCKET', type: 'R2', resourceId: foreignBucketName }],
        'R2 bucket is not declared',
      ],
      [
        [{ name: 'BUCKET', type: 'R2', resourceId: foreignBucket.bucket_id }],
        'R2 bucket is not declared',
      ],
    ] as const) {
      const rejected = await deploy(bindings)
      expect(rejected.status).toBe(400)
      expect(rejected.body.error.message).toBe(message)
    }
  })

  it('rejects rollback to KV, D1, queue, hyperdrive, or R2 targets that disappeared', async () => {
    const target = 'rb-targets-' + suffix
    const root = '/api/v1/cells/' + target
    const teamPath = root + '/teams/' + target
    await call('POST', '/api/v1/cells', { cellId: target })
    await call('POST', '/api/v1/teams', { teamId: target, name: target })
    await store.recordCellCapabilities(target, {
      cron: true,
      assets: true,
      kv: true,
      d1: true,
      queue: true,
      r2: true,
      storagePurge: true,
    })

    const kv = (
      await call('POST', root + '/kv/namespaces', { teamId: target, title: 'rollback-kv' })
    ).body.data.namespace
    const bucketName = 'rollback-r2-' + suffix
    expect(
      (
        await call('POST', root + '/r2/buckets', {
          teamId: target,
          bucketName,
        })
      ).status
    ).toBe(201)
    const database = (
      await call('POST', root + '/d1/databases', { teamId: target, name: 'rollback-db' })
    ).body.data.database
    const queue = (await call('POST', root + '/queues', { teamId: target, name: 'rollback-queue' }))
      .body.data.queue
    const hyperdriveId = sha256(`hyperdrive-${suffix}`).slice(0, 26)
    await pool.query(
      `insert into plane_hyperdrives
         (hyperdrive_id, team_id, cluster_id, name, origin, caching, credential_user, credential_password)
       values ($1,$2,$3,$4,$5,true,$6,$7)`,
      [
        hyperdriveId,
        target,
        target,
        'rollback-hyperdrive',
        'postgres://db.example.com:5432/app',
        'hduser',
        SECRETS.encrypt('hd-pass', secretContexts.hyperdriveCredentialPassword(hyperdriveId)),
      ]
    )

    const cases = [
      {
        type: 'KV',
        bindingName: 'KV_TARGET',
        resourceId: kv.namespaceId as string,
        label: 'KV namespace',
        remove: async () => {
          // KV/R2 deletion is an async purge: the catalog row stays until the
          // cell acks completion, and activation refuses it meanwhile.
          expect((await call('DELETE', `${root}/kv/namespaces/${kv.namespaceId}`)).status).toBe(202)
        },
      },
      {
        type: 'D1',
        bindingName: 'D1_TARGET',
        resourceId: database.database_id as string,
        label: 'D1 database',
        remove: async () => {
          await pool.query('delete from plane_d1_databases where database_id=$1', [
            database.database_id,
          ])
        },
      },
      {
        type: 'QUEUE',
        bindingName: 'QUEUE_TARGET',
        resourceId: queue.queue_id as string,
        label: 'Queue',
        remove: async () => {
          await pool.query('delete from plane_queues where queue_id=$1', [queue.queue_id])
        },
      },
      {
        type: 'HYPERDRIVE',
        bindingName: 'HD_TARGET',
        resourceId: `ofdb:${hyperdriveId}`,
        label: 'Hyperdrive resource',
        remove: async () => {
          await pool.query('delete from plane_hyperdrives where hyperdrive_id=$1', [hyperdriveId])
        },
      },
      {
        type: 'R2',
        bindingName: 'R2_TARGET',
        resourceId: bucketName,
        label: 'R2 bucket',
        remove: async () => {
          expect((await call('DELETE', `${root}/r2/buckets/${bucketName}`)).status).toBe(202)
        },
      },
    ]

    for (const [index, resource] of cases.entries()) {
      const name = `app-${index}`
      const workerPath = `${teamPath}/workers/${name}`
      expect((await call('POST', root + '/workers', { teamId: target, name })).status).toBe(201)
      const deploy = (bindings: unknown[], label: string) =>
        call('POST', workerPath + '/deploy-source', {
          bindings,
          modules: [
            {
              name: 'main.js',
              type: 'esModule',
              text: `export default {}//rollback-${suffix}-${index}-${label}`,
            },
          ],
        })
      const bound = await deploy(
        [{ name: resource.bindingName, type: resource.type, resourceId: resource.resourceId }],
        'bound'
      )
      expect(bound.status, JSON.stringify(bound.body)).toBe(201)
      const boundVersion = bound.body.data.version.versionId
      const unbound = await deploy([], 'unbound')
      expect(unbound.status, JSON.stringify(unbound.body)).toBe(201)
      const servingVersion = unbound.body.data.version.versionId

      await resource.remove()
      const rollback = await call('POST', `${workerPath}/versions/${boundVersion}/activate`, {})
      expect(rollback.status, JSON.stringify(rollback.body)).toBe(409)
      expect(rollback.body.error.message).toContain(resource.label)
      expect(rollback.body.error.message).toContain(`binding "${resource.bindingName}"`)
      expect(rollback.body.error.message).toContain(resource.resourceId)
      const detail = await call('GET', workerPath)
      expect(detail.body.data.worker.activeVersionId).toBe(servingVersion)
    }
  })

  it('refuses binding-carrying versions and templates on a cell with null capabilities (#911)', async () => {
    const target = 'nullcaps-' + suffix
    const owner = target
    const root = '/api/v1/cells/' + target
    await call('POST', '/api/v1/cells', { cellId: target })
    await call('POST', '/api/v1/teams', { teamId: owner, name: 'NullCaps' })
    await provisionCellToken(target)
    // No recordCellCapabilities: the cell's inventory is unknown, which must
    // fail closed rather than skip the gate.

    // Template creation refuses up front — the kv-d1 template ships KV and D1
    // bindings a never-reported cell cannot prove.
    const templated = await call('POST', root + '/workers', {
      teamId: owner,
      name: 'templated',
      creationKey: randomUUID(),
      template: 'kv-d1',
    })
    expect(templated.status).toBe(409)
    expect(templated.body.error.code).toBe('OF_CELL_CAPABILITY_MISSING')
    // The message names the unreported state (retryable), not a verdict
    // that the cell lacks the feature.
    expect(templated.body.error.message).toContain('has not reported its capabilities yet')

    // A version carrying a cron trigger is refused at creation the same way.
    expect((await call('POST', root + '/workers', { teamId: owner, name: 'crony' })).status).toBe(
      201
    )
    const bundle = new TextEncoder().encode(`export default { fetch: () => new Response('ok') }`)
    const digest = sha256(bundle)
    const put = await app.request(`${root}/bundles/${digest}`, {
      method: 'PUT',
      headers: auth,
      body: bundle,
    })
    expect(put.status).toBe(201)
    const cronned = await call('POST', `${root}/teams/${owner}/workers/crony/versions`, {
      versionId: `v-cron-${suffix}`,
      bundleSha256: digest,
      bundleBytes: bundle.byteLength,
      crons: [{ scheduleId: 's1', expression: '*/5 * * * *' }],
    })
    expect(cronned.status).toBe(409)
    expect(cronned.body.error.code).toBe('OF_CELL_CAPABILITY_MISSING')
    expect(cronned.body.error.message).toContain('has not reported its capabilities yet')
    expect(cronned.body.error.message).toContain('cron')

    // A version needing nothing still passes: the closure is precise, not a
    // blanket refusal of null-inventory cells.
    const plain = await call('POST', `${root}/teams/${owner}/workers/crony/versions`, {
      versionId: `v-plain-${suffix}`,
      bundleSha256: digest,
      bundleBytes: bundle.byteLength,
    })
    expect(plain.status).toBe(201)

    // The refusal is retryable: once the cell acks with its inventory the
    // same cron-carrying version is admitted.
    await store.recordCellCapabilities(target, { cron: true, assets: true })
    const retried = await call('POST', `${root}/teams/${owner}/workers/crony/versions`, {
      versionId: `v-cron-${suffix}`,
      bundleSha256: digest,
      bundleBytes: bundle.byteLength,
      crons: [{ scheduleId: 's1', expression: '*/5 * * * *' }],
    })
    expect(retried.status).toBe(201)
  })

  it('refuses R2 bindings on a cell without the r2 capability', async () => {
    // #991: a version carrying an R2 binding must not be admitted onto a
    // cell that reports no R2 backend — the unbacked binding would render
    // into the signed snapshot and fail the shared cell's config load.
    const target = 'r2cap-' + suffix
    const root = '/api/v1/cells/' + target
    const workerPath = root + '/teams/' + target + '/workers/app'
    await call('POST', '/api/v1/cells', { cellId: target })
    await call('POST', '/api/v1/teams', { teamId: target, name: target })
    await call('POST', root + '/workers', { teamId: target, name: 'app' })
    const bucket = (
      await call('POST', root + '/r2/buckets', { teamId: target, bucketName: target })
    ).body.data.bucket
    const deploy = () =>
      call('POST', workerPath + '/deploy-source', {
        bindings: [{ name: 'BUCKET', type: 'R2', resourceId: target }],
        modules: [{ name: 'main.js', type: 'esModule', text: 'export default {}' }],
      })
    await store.recordCellCapabilities(target, { cron: true, assets: true })
    const refused = await deploy()
    expect(refused.status).toBe(409)
    expect(refused.body.error.code).toBe('OF_CELL_CAPABILITY_MISSING')
    expect(refused.body.error.message).toContain('r2')
    // A same-name bucket lookup id still refuses: the gate is on the
    // binding type, not on how the resourceId was written.
    const byId = await call('POST', workerPath + '/deploy-source', {
      bindings: [{ name: 'BUCKET', type: 'R2', resourceId: bucket.bucket_id }],
      modules: [{ name: 'main.js', type: 'esModule', text: 'export default {}' }],
    })
    expect(byId.status).toBe(409)
    // Non-R2 deploys are unaffected, and claiming the bit admits the version.
    expect(
      (
        await call('POST', workerPath + '/deploy-source', {
          modules: [{ name: 'main.js', type: 'esModule', text: 'export default {}' }],
        })
      ).status
    ).toBe(201)
    await store.recordCellCapabilities(target, { cron: true, assets: true, r2: true })
    expect((await deploy()).status).toBe(201)
  })
  it('resumes exactly one template publication and rolls back resource collisions', async () => {
    const target = 'tpl-' + suffix
    const owner = target
    const root = '/api/v1/cells/' + target
    const path = root + '/teams/' + owner + '/workers/'
    await call('POST', '/api/v1/cells', { cellId: target })
    await provisionCellToken(target)
    await call('POST', '/api/v1/teams', { teamId: owner, name: 'Templates' })
    // Templates whose versions carry bindings need the cell capabilities for
    // them; null capabilities fail closed since #911, so this lifecycle suite
    // records the inventory its templates require.
    await store.recordCellCapabilities(target, {
      kv: true,
      d1: true,
      cron: true,
      assets: true,
      storagePurge: true,
    })
    const creation = { teamId: owner, name: 'shop', creationKey: randomUUID(), template: 'kv-d1' }
    const create = (overrides: Record<string, unknown> = {}) =>
      call('POST', root + '/workers', { ...creation, ...overrides })
    const first = await create()
    expect(first.status).toBe(201)
    expect(first.body.data.worker.status).toBe('PENDING_TEMPLATE')
    const { attemptId } = first.body.data.worker.pendingTemplate
    expect(first.body.data.worker.pendingTemplate.deploy).toEqual({
      method: 'POST',
      path: path + 'shop/template-deployment',
      body: { attemptId },
    })
    const resumedCreate = await create()
    expect(resumedCreate.body.data.worker.status).toBe('PENDING_TEMPLATE')
    expect(resumedCreate.body.data.worker.pendingTemplate.attemptId).toBe(attemptId)
    const pendingDetail = (await call('GET', path + 'shop')).body.data.worker
    expect(pendingDetail.status).toBe('PENDING_TEMPLATE')
    expect(pendingDetail.pendingTemplate.deploy).toEqual(
      first.body.data.worker.pendingTemplate.deploy
    )
    const pendingList = await call('GET', root + '/workers?teamId=' + owner)
    const listedShop = pendingList.body.data.workers.find((worker: any) => worker.name === 'shop')
    expect(listedShop.status).toBe('PENDING_TEMPLATE')
    expect(listedShop.pendingTemplate.deploy).toEqual(first.body.data.worker.pendingTemplate.deploy)
    expect((await create({ template: 'hello' })).status).toBe(409)
    const finish = (attempt = attemptId) =>
      call('POST', path + 'shop/template-deployment', { attemptId: attempt })
    expect((await finish(randomUUID())).status).toBe(409)
    const legacyKey = randomUUID()
    expect(
      (await create({ template: undefined, name: 'legacy', creationKey: legacyKey })).status
    ).toBe(201)
    expect(
      (await create({ name: 'legacy', creationKey: randomUUID(), template: 'hello' })).status
    ).toBe(409)
    expect(
      (await create({ name: 'legacy', creationKey: legacyKey, template: 'hello' })).body.data.worker
        .pendingTemplate.name
    ).toBe('hello')
    const patched = await call('PATCH', path + 'legacy', { compatibilityDate: '2025-01-01' })
    expect(patched.status).toBe(200)
    expect(patched.body.data.worker.status).toBe('PENDING_TEMPLATE')
    expect(patched.body.data.worker.pendingTemplate.deploy).toEqual({
      method: 'POST',
      path: path + 'legacy/template-deployment',
      body: { attemptId: patched.body.data.worker.pendingTemplate.attemptId },
    })
    // Fences remain effective when the logical name is reused after deletion.
    const old = await create({ name: 'recreated', creationKey: randomUUID(), template: 'hello' })
    await call('DELETE', path + 'recreated')
    const replacement = await create({
      name: 'recreated',
      creationKey: randomUUID(),
      template: 'redirect',
      entrypoint: 'src/redirect.js',
      compatibilityDate: '2025-02-01',
    })
    expect(replacement.status).toBe(201)
    expect(
      (
        await call('POST', path + 'recreated/template-deployment', {
          attemptId: old.body.data.worker.pendingTemplate.attemptId,
        })
      ).status
    ).toBe(409)
    expect(
      (
        await call('POST', path + 'recreated/template-deployment', {
          attemptId: replacement.body.data.worker.pendingTemplate.attemptId,
        })
      ).status
    ).toBe(201)
    expect((await call('GET', path + 'recreated')).body.data.versions[0]).toMatchObject({
      mainModule: 'src/redirect.js',
      compatibilityDate: '2025-02-01',
    })
    const collision = await call('POST', root + '/d1/databases', { teamId: owner, name: 'shop-db' })
    expect(collision.status).toBe(201)
    const blocked = await finish()
    expect(blocked.body.error.code).toBe('OF_TEMPLATE_RESOURCE_CONFLICT')
    const namespaces = () =>
      pool.query('select namespace_id from plane_kv_namespaces where team_id=$1 and title=$2', [
        owner,
        'shop-kv',
      ])
    expect((await namespaces()).rowCount).toBe(0)
    const originalId = collision.body.data.database.database_id
    // Model the operator resolving the naming conflict without removing their database.
    await pool.query("update plane_d1_databases set name='existing-shop' where database_id=$1", [
      originalId,
    ])
    const results = await Promise.all([finish(), finish()])
    expect(results.map((r) => r.status).sort(), JSON.stringify(results)).toEqual([200, 201])
    const receipt = results[0]!.body.data
    expect(receipt).toEqual(results[1]!.body.data)
    expect(receipt.deploymentState).toEqual({
      revision: receipt.revision,
      path: path + 'shop/deployment-state?revision=' + receipt.revision,
    })
    expect((await finish()).body.data).toEqual(receipt)
    const kv = await call('POST', root + '/kv/namespaces', { teamId: owner, title: 'shop-kv' })
    expect(kv.status).toBe(201)
    expect(kv.body.data.namespace.namespaceId).toBe((await namespaces()).rows[0].namespace_id)
    const details = (await call('GET', path + 'shop')).body.data
    expect(details.worker.status).toBe('ACTIVE')
    expect(details.worker.pendingTemplate).toBeUndefined()
    expect(details.worker.activeVersionId).toBe(receipt.versionId)
    expect(details.versions[0].bindings).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          name: 'KV',
          resourceId: (await namespaces()).rows[0].namespace_id,
        }),
        expect.objectContaining({ name: 'DB', resourceId: expect.not.stringMatching(originalId) }),
      ])
    )
    expect(
      (
        await pool.query(
          'select revision from plane_publications where cell_id=$1 and worker_id=$2',
          [target, owner + ':shop']
        )
      ).rows
    ).toEqual([{ revision: String(receipt.revision) }])
    const logical = kv.body.data.namespace.namespaceId
    const physical = kv.body.data.namespace.physicalId
    const snapshot = await pool.query(
      'select envelope from plane_publications where cell_id=$1 and revision=$2',
      [target, receipt.revision]
    )
    const workers = snapshot.rows[0].envelope.payload.tenants.flatMap((t: any) => t.workers)
    expect(workers.find((w: any) => w.workerId === owner + ':shop').bindings).toContainEqual(
      expect.objectContaining({ type: 'kv', namespaceId: physical })
    )
    const resource = root + '/kv/namespaces/' + logical
    expect((await call('DELETE', resource)).status).toBe(409)
    const unbound = await call('POST', path + 'shop/deploy-source', {
      baseVersionId: receipt.versionId,
      bindings: [],
      modules: [
        {
          name: 'main.js',
          type: 'esModule',
          text: 'export default {fetch(){return new Response("detached")}}',
        },
      ],
    })
    expect(unbound.status).toBe(201)
    await completeStoragePurge(target, await call('DELETE', resource))
    expect(
      (await call('POST', path + 'shop/versions/' + receipt.versionId + '/activate', {})).status
    ).toBe(409)
    const stale = await call('POST', path + 'shop/deploy-source', {
      bindings: [{ name: 'KV', type: 'KV', resourceId: logical }],
      modules: [{ name: 'main.js', type: 'esModule', text: 'export default {}' }],
    })
    expect(stale.status).toBe(409)
    const newKv = await call('POST', root + '/kv/namespaces', { teamId: owner, title: 'shop-kv' })
    expect(newKv.body.data.namespace.namespaceId).not.toBe(logical)
    const legacyId = sha256('legacy-' + suffix).slice(0, 26)
    await pool.query(
      'insert into plane_kv_namespaces(namespace_id,physical_id,team_id,cluster_id,title) values($1,$2,$3,$4,$5)',
      [legacyId, 'ofkv_' + legacyId, owner, target, 'legacy-storage']
    )
    const legacyByPhysicalId = await call('POST', path + 'shop/deploy-source', {
      bindings: [{ name: 'KV', type: 'KV', resourceId: 'ofkv_' + legacyId }],
      modules: [{ name: 'main.js', type: 'esModule', text: 'export default {}' }],
    })
    expect(legacyByPhysicalId.status).toBe(400)
    expect(legacyByPhysicalId.body.error.message).toBe('KV namespace is not declared')
    const legacy = await call('POST', path + 'shop/deploy-source', {
      bindings: [{ name: 'KV', type: 'KV', resourceId: legacyId }],
      modules: [{ name: 'main.js', type: 'esModule', text: 'export default {}' }],
    })
    expect(legacy.status).toBe(201)
    const oldSnapshot = await pool.query(
      'select envelope from plane_publications where cell_id=$1 and revision=$2',
      [target, legacy.body.data.revision]
    )
    const oldWorkers = oldSnapshot.rows[0].envelope.payload.tenants.flatMap((t: any) => t.workers)
    expect(oldWorkers.find((w: any) => w.workerId === owner + ':shop').bindings).toContainEqual(
      expect.objectContaining({ type: 'kv', namespaceId: legacyId })
    )
    // A separate deployment wins before the pending template gets its first activation.
    const other = await create({ name: 'api', creationKey: randomUUID(), template: 'json-api' })
    const manual = await call('POST', path + 'api/deploy-source', {
      modules: [
        {
          type: 'esModule',
          name: 'index.js',
          text: 'export default {fetch(){return new Response("manual")}}',
        },
      ],
    })
    expect(manual.status).toBe(201)
    expect(
      (
        await call('POST', path + 'api/template-deployment', {
          attemptId: other.body.data.worker.pendingTemplate.attemptId,
        })
      ).status
    ).toBe(409)
    expect((await call('GET', path + 'api')).body.data.worker.activeVersionId).toBe(
      manual.body.data.version.versionId
    )
  })

  it('deploys the r2 and analytics-engine templates with capability, conflict and replay fences', async () => {
    const target = 'tpl2-' + suffix
    const owner = target
    const root = '/api/v1/cells/' + target
    const path = root + '/teams/' + owner + '/workers/'
    await call('POST', '/api/v1/cells', { cellId: target })
    await provisionCellToken(target)
    await call('POST', '/api/v1/teams', { teamId: owner, name: 'Templates2' })
    await store.recordCellCapabilities(target, { cron: true, assets: true })
    const create = (body: Record<string, unknown>) => call('POST', root + '/workers', body)

    // A cell lacking the capability refuses before any Worker row exists.
    for (const [name, template, missing] of [
      ['files', 'r2', 'r2'],
      ['metrics', 'analytics-engine', 'analyticsEngine'],
    ] as const) {
      const refused = await create({ teamId: owner, name, creationKey: randomUUID(), template })
      expect(refused.status).toBe(409)
      expect(refused.body.error.code).toBe('OF_CELL_CAPABILITY_MISSING')
      expect(refused.body.error.message).toContain(missing)
      expect((await call('GET', path + name)).status).toBe(404)
    }

    // The r2 bucket name is `<worker>-bucket` (63 max), so the Worker name caps at 56.
    const tooLong = await create({
      teamId: owner,
      name: 'a'.repeat(57),
      creationKey: randomUUID(),
      template: 'r2',
    })
    expect(tooLong.status).toBe(400)
    expect(tooLong.body.error.message).toContain('56')

    await store.recordCellCapabilities(target, {
      cron: true,
      assets: true,
      kv: true,
      r2: true,
      storagePurge: true,
      analyticsEngine: true,
    })

    // R2: template-deployment provisions the bucket and replays exactly once.
    const filesKey = randomUUID()
    const files = await create({
      teamId: owner,
      name: 'files',
      creationKey: filesKey,
      template: 'r2',
    })
    expect(files.status).toBe(201)
    const filesAttempt = files.body.data.worker.pendingTemplate.attemptId
    const finishFiles = () =>
      call('POST', path + 'files/template-deployment', { attemptId: filesAttempt })
    const deployed = await finishFiles()
    expect(deployed.status, JSON.stringify(deployed.body)).toBe(201)
    const receipt = deployed.body.data
    const resumed = await create({
      teamId: owner,
      name: 'files',
      creationKey: filesKey,
      template: 'r2',
    })
    expect(resumed.status).toBe(200)
    expect(resumed.body.data.worker.activeVersionId).toBe(receipt.versionId)
    expect(resumed.body.data.worker.pendingTemplate).toBeUndefined()
    expect((await finishFiles()).body.data).toEqual(receipt)
    const buckets = await pool.query(
      'select bucket_id, team_id, cluster_id, shared_storage from plane_r2_buckets where bucket_name=$1',
      ['files-bucket']
    )
    expect(buckets.rowCount).toBe(1)
    expect(buckets.rows[0]).toMatchObject({
      team_id: owner,
      cluster_id: target,
      shared_storage: true,
    })
    const filesDetail = (await call('GET', path + 'files')).body.data
    expect(filesDetail.worker.activeVersionId).toBe(receipt.versionId)
    expect(filesDetail.versions).toHaveLength(1)
    expect(filesDetail.versions[0].bindings).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ name: 'BUCKET', type: 'R2', resourceId: 'files-bucket' }),
      ])
    )
    const filesSnapshot = await pool.query(
      'select envelope from plane_publications where cell_id=$1 and revision=$2',
      [target, receipt.revision]
    )
    const filesWorkers = filesSnapshot.rows[0].envelope.payload.tenants.flatMap(
      (t: any) => t.workers
    )
    expect(filesWorkers.find((w: any) => w.workerId === owner + ':files').bindings).toContainEqual(
      expect.objectContaining({ type: 'r2', bucket: buckets.rows[0].bucket_id })
    )

    // A pre-existing bucket with the derived name conflicts and rolls back;
    // freeing the name lets the same attempt deploy with a fresh bucket id.
    const takenBucket = await call('POST', root + '/r2/buckets', {
      teamId: owner,
      bucketName: 'taken-bucket',
    })
    expect(takenBucket.status).toBe(201)
    const taken = await create({
      teamId: owner,
      name: 'taken',
      creationKey: randomUUID(),
      template: 'r2',
    })
    expect(taken.status).toBe(201)
    const takenAttempt = taken.body.data.worker.pendingTemplate.attemptId
    const blocked = await call('POST', path + 'taken/template-deployment', {
      attemptId: takenAttempt,
    })
    expect(blocked.status).toBe(409)
    expect(blocked.body.error.code).toBe('OF_TEMPLATE_RESOURCE_CONFLICT')
    const takenDetail = (await call('GET', path + 'taken')).body.data
    expect(takenDetail.worker.activeVersionId).toBeNull()
    expect(takenDetail.worker.pendingTemplate.attemptId).toBe(takenAttempt)
    const removeTaken = await call('DELETE', root + '/r2/buckets/taken-bucket')
    expect(removeTaken.status).toBe(202)
    const removeTakenAck = await call('POST', `/api/internal/clusters/${target}/of/cell-ops/ack`, {
      acks: [
        {
          seq: Number(removeTaken.body.data.seq),
          status: 'DONE',
          result: { complete: true, deletedKeys: 0 },
        },
      ],
    })
    expect(removeTakenAck.status).toBe(200)
    expect(
      (await call('POST', path + 'taken/template-deployment', { attemptId: takenAttempt })).status
    ).toBe(201)
    const takenRows = await pool.query(
      'select bucket_id from plane_r2_buckets where bucket_name=$1',
      ['taken-bucket']
    )
    expect(takenRows.rowCount).toBe(1)
    expect(takenRows.rows[0].bucket_id).not.toBe(takenBucket.body.data.bucket.bucket_id)

    // Analytics Engine: no row to provision; the dataset name is the binding.
    const metricsKey = randomUUID()
    const metrics = await create({
      teamId: owner,
      name: 'metrics',
      creationKey: metricsKey,
      template: 'analytics-engine',
    })
    expect(metrics.status).toBe(201)
    const metricsAttempt = metrics.body.data.worker.pendingTemplate.attemptId
    const metricsResumed = await create({
      teamId: owner,
      name: 'metrics',
      creationKey: metricsKey,
      template: 'analytics-engine',
    })
    expect(metricsResumed.body.data.worker.pendingTemplate.attemptId).toBe(metricsAttempt)
    const finishMetrics = () =>
      call('POST', path + 'metrics/template-deployment', { attemptId: metricsAttempt })
    const aeDeployed = await finishMetrics()
    expect(aeDeployed.status).toBe(201)
    const aeReceipt = aeDeployed.body.data
    expect((await finishMetrics()).body.data).toEqual(aeReceipt)
    const metricsDetail = (await call('GET', path + 'metrics')).body.data
    expect(metricsDetail.versions).toHaveLength(1)
    expect(metricsDetail.versions[0].bindings).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          name: 'ANALYTICS',
          type: 'ANALYTICS_ENGINE',
          resourceId: 'metrics',
        }),
      ])
    )
    const aeSnapshot = await pool.query(
      'select envelope from plane_publications where cell_id=$1 and revision=$2',
      [target, aeReceipt.revision]
    )
    const aeWorkers = aeSnapshot.rows[0].envelope.payload.tenants.flatMap((t: any) => t.workers)
    expect(aeWorkers.find((w: any) => w.workerId === owner + ':metrics').bindings).toContainEqual(
      expect.objectContaining({ type: 'analyticsEngine', dataset: 'metrics' })
    )
  })

  it('deploys the workflow and queue templates with capability, conflict and replay fences', async () => {
    const target = 'tpl3-' + suffix
    const owner = target
    const root = '/api/v1/cells/' + target
    const path = root + '/teams/' + owner + '/workers/'
    await call('POST', '/api/v1/cells', { cellId: target })
    await call('POST', '/api/v1/teams', { teamId: owner, name: 'Templates3' })
    await store.recordCellCapabilities(target, { cron: true, assets: true })
    const create = (body: Record<string, unknown>) => call('POST', root + '/workers', body)

    // A cell lacking the capability refuses before any Worker row exists.
    const refusedWorkflow = await create({
      teamId: owner,
      name: 'orders',
      creationKey: randomUUID(),
      template: 'workflow',
    })
    expect(refusedWorkflow.status).toBe(409)
    expect(refusedWorkflow.body.error.code).toBe('OF_CELL_CAPABILITY_MISSING')
    expect(refusedWorkflow.body.error.message).toContain('workflows')
    expect((await call('GET', path + 'orders')).status).toBe(404)
    const refusedQueue = await create({
      teamId: owner,
      name: 'jobs',
      creationKey: randomUUID(),
      template: 'queue',
    })
    expect(refusedQueue.status).toBe(409)
    expect(refusedQueue.body.error.code).toBe('OF_CELL_CAPABILITY_MISSING')
    expect(refusedQueue.body.error.message).toContain('d1')
    expect(refusedQueue.body.error.message).toContain('queue')
    expect((await call('GET', path + 'jobs')).status).toBe(404)

    // The queue name is `<worker>-queue` (63 max), so the Worker name caps at 57.
    const tooLong = await create({
      teamId: owner,
      name: 'a'.repeat(58),
      creationKey: randomUUID(),
      template: 'queue',
    })
    expect(tooLong.status).toBe(400)
    expect(tooLong.body.error.message).toContain('57')

    await store.recordCellCapabilities(target, {
      cron: true,
      assets: true,
      d1: true,
      queue: true,
      workflows: true,
    })

    // Queue: a pre-existing queue with the derived name conflicts and rolls
    // back; freeing the name lets the same attempt deploy exactly one queue,
    // bound as producer and registered as consumer on the first version.
    const takenQueue = await call('POST', root + '/queues', {
      teamId: owner,
      name: 'taken-queue',
    })
    expect(takenQueue.status).toBe(201)
    const takenKey = randomUUID()
    const taken = await create({
      teamId: owner,
      name: 'taken',
      creationKey: takenKey,
      template: 'queue',
    })
    expect(taken.status).toBe(201)
    const takenAttempt = taken.body.data.worker.pendingTemplate.attemptId
    const finishTaken = () =>
      call('POST', path + 'taken/template-deployment', { attemptId: takenAttempt })
    const blockedTaken = await finishTaken()
    expect(blockedTaken.status).toBe(409)
    expect(blockedTaken.body.error.code).toBe('OF_TEMPLATE_RESOURCE_CONFLICT')
    const takenPending = (await call('GET', path + 'taken')).body.data
    expect(takenPending.worker.activeVersionId).toBeNull()
    expect(takenPending.worker.pendingTemplate.attemptId).toBe(takenAttempt)
    await pool.query('update plane_queues set name=$1 where queue_id=$2', [
      'moved-taken-queue',
      takenQueue.body.data.queue.queue_id,
    ])
    const deployedTaken = await finishTaken()
    expect(deployedTaken.status).toBe(201)
    const takenReceipt = deployedTaken.body.data
    expect((await finishTaken()).body.data).toEqual(takenReceipt)
    const resumedTaken = await create({
      teamId: owner,
      name: 'taken',
      creationKey: takenKey,
      template: 'queue',
    })
    expect(resumedTaken.status).toBe(200)
    expect(resumedTaken.body.data.worker.activeVersionId).toBe(takenReceipt.versionId)
    const provisionedQueues = () =>
      pool.query(
        'select queue_id from plane_queues where team_id=$1 and cluster_id=$2 and name=$3',
        [owner, target, 'taken-queue']
      )
    const takenQueues = await provisionedQueues()
    expect(takenQueues.rowCount).toBe(1)
    expect(takenQueues.rows[0].queue_id).not.toBe(takenQueue.body.data.queue.queue_id)
    const takenDetail = (await call('GET', path + 'taken')).body.data
    expect(takenDetail.versions).toHaveLength(1)
    expect(takenDetail.versions[0].bindings).toEqual([
      expect.objectContaining({
        name: 'QUEUE',
        type: 'QUEUE',
        resourceId: takenQueues.rows[0].queue_id,
      }),
    ])
    expect(takenDetail.queueConsumers).toEqual([
      expect.objectContaining({
        queueId: takenQueues.rows[0].queue_id,
        queueName: 'taken-queue',
      }),
    ])
    const takenSnapshot = await pool.query(
      'select envelope from plane_publications where cell_id=$1 and revision=$2',
      [target, takenReceipt.revision]
    )
    const takenWorkers = takenSnapshot.rows[0].envelope.payload.tenants.flatMap(
      (t: any) => t.workers
    )
    const takenWire = takenWorkers.find((w: any) => w.workerId === owner + ':taken')
    expect(takenWire.bindings).toContainEqual(
      expect.objectContaining({
        type: 'queue',
        name: 'QUEUE',
        queueId: takenQueues.rows[0].queue_id,
      })
    )
    expect(takenWire.queueConsumers).toEqual([
      expect.objectContaining({
        queueId: takenQueues.rows[0].queue_id,
        queueName: 'taken-queue',
      }),
    ])

    // Workflow: a conflicting manual declaration blocks the template
    // deployment; removing it lets the same attempt declare exactly one
    // workflow, published with the first version.
    const ordersKey = randomUUID()
    const orders = await create({
      teamId: owner,
      name: 'orders',
      creationKey: ordersKey,
      template: 'workflow',
    })
    expect(orders.status).toBe(201)
    const ordersAttempt = orders.body.data.worker.pendingTemplate.attemptId
    const finishOrders = () =>
      call('POST', path + 'orders/template-deployment', { attemptId: ordersAttempt })
    const manual = await call('POST', path + 'orders/workflows', {
      name: 'order-workflow',
      className: 'OtherFlow',
      binding: 'OTHER',
    })
    expect(manual.status).toBe(201)
    const blockedOrders = await finishOrders()
    expect(blockedOrders.status).toBe(409)
    expect(blockedOrders.body.error.code).toBe('OF_TEMPLATE_RESOURCE_CONFLICT')
    const ordersPending = (await call('GET', path + 'orders')).body.data
    expect(ordersPending.worker.activeVersionId).toBeNull()
    expect(ordersPending.worker.pendingTemplate.attemptId).toBe(ordersAttempt)
    expect((await call('DELETE', path + 'orders/workflows/order-workflow')).status).toBe(200)
    const deployedOrders = await finishOrders()
    expect(deployedOrders.status).toBe(201)
    const ordersReceipt = deployedOrders.body.data
    expect((await finishOrders()).body.data).toEqual(ordersReceipt)
    const resumedOrders = await create({
      teamId: owner,
      name: 'orders',
      creationKey: ordersKey,
      template: 'workflow',
    })
    expect(resumedOrders.status).toBe(200)
    expect(resumedOrders.body.data.worker.activeVersionId).toBe(ordersReceipt.versionId)
    const workflowRows = await pool.query(
      `select name, class_name, binding, unique_key, service_worker_id
         from plane_workflows where worker_id=$1 order by name`,
      [owner + ':orders']
    )
    expect(workflowRows.rowCount).toBe(1)
    expect(workflowRows.rows[0]).toMatchObject({
      name: 'order-workflow',
      class_name: 'OrderWorkflow',
      binding: 'ORDER_WORKFLOW',
      service_worker_id: null,
    })
    expect(workflowRows.rows[0].unique_key).toMatch(/^[0-9a-f]{64}$/)
    const listedWorkflows = (await call('GET', path + 'orders/workflows')).body.data.workflows
    expect(listedWorkflows).toEqual([
      expect.objectContaining({
        name: 'order-workflow',
        class_name: 'OrderWorkflow',
        binding: 'ORDER_WORKFLOW',
      }),
    ])
    const ordersDetail = (await call('GET', path + 'orders')).body.data
    expect(ordersDetail.versions).toHaveLength(1)
    expect(ordersDetail.versions[0].bindings).toEqual([])
    const ordersSnapshot = await pool.query(
      'select envelope from plane_publications where cell_id=$1 and revision=$2',
      [target, ordersReceipt.revision]
    )
    const ordersWorkers = ordersSnapshot.rows[0].envelope.payload.tenants.flatMap(
      (t: any) => t.workers
    )
    const ordersWire = ordersWorkers.find((w: any) => w.workerId === owner + ':orders')
    expect(ordersWire.workflows).toEqual([
      expect.objectContaining({
        name: 'order-workflow',
        binding: 'ORDER_WORKFLOW',
        className: 'OrderWorkflow',
        uniqueKey: workflowRows.rows[0].unique_key,
      }),
    ])

    // Workflow: another Worker's cross-Worker declaration targeting this
    // Worker under the same workflow name also conflicts, while an identical
    // manual declaration is adopted instead of duplicated.
    const invoices = await create({
      teamId: owner,
      name: 'invoices',
      creationKey: randomUUID(),
      template: 'workflow',
    })
    expect(invoices.status).toBe(201)
    const invoicesAttempt = invoices.body.data.worker.pendingTemplate.attemptId
    const finishInvoices = () =>
      call('POST', path + 'invoices/template-deployment', { attemptId: invoicesAttempt })
    expect((await call('POST', root + '/workers', { teamId: owner, name: 'other' })).status).toBe(
      201
    )
    await pool.query(
      `insert into plane_workflows
       (workflow_id,worker_id,team_id,cluster_id,name,class_name,binding,unique_key,service_worker_id)
       values ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
      [
        'wf-cross-' + suffix,
        owner + ':other',
        owner,
        target,
        'order-workflow',
        'OrderWorkflow',
        'OTHER',
        sha256(owner + ':other:workflow:order-workflow'),
        owner + ':invoices',
      ]
    )
    const blockedCross = await finishInvoices()
    expect(blockedCross.status).toBe(409)
    expect(blockedCross.body.error.code).toBe('OF_TEMPLATE_RESOURCE_CONFLICT')
    await pool.query('delete from plane_workflows where workflow_id=$1', ['wf-cross-' + suffix])
    // The same applies to this Worker's own cross-Worker declaration: the
    // template promises its own OrderWorkflow, so it conflicts rather than
    // adopting a declaration that resolves to another Worker.
    await pool.query(
      `insert into plane_workflows
       (workflow_id,worker_id,team_id,cluster_id,name,class_name,binding,unique_key,service_worker_id)
       values ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
      [
        'wf-self-cross-' + suffix,
        owner + ':invoices',
        owner,
        target,
        'order-workflow',
        'OrderWorkflow',
        'ORDER_WORKFLOW',
        sha256(owner + ':invoices:workflow:order-workflow'),
        owner + ':other',
      ]
    )
    const blockedSelfCross = await finishInvoices()
    expect(blockedSelfCross.status).toBe(409)
    expect(blockedSelfCross.body.error.code).toBe('OF_TEMPLATE_RESOURCE_CONFLICT')
    await pool.query('delete from plane_workflows where workflow_id=$1', [
      'wf-self-cross-' + suffix,
    ])
    const identical = await call('POST', path + 'invoices/workflows', {
      name: 'order-workflow',
      className: 'OrderWorkflow',
      binding: 'ORDER_WORKFLOW',
    })
    expect(identical.status).toBe(201)
    expect((await finishInvoices()).status).toBe(201)
    const invoiceRows = await pool.query(
      'select count(*)::int as n from plane_workflows where worker_id=$1',
      [owner + ':invoices']
    )
    expect(invoiceRows.rows[0].n).toBe(1)
  })
})
