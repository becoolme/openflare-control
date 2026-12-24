/* eslint-disable @typescript-eslint/no-explicit-any -- JSON assertions in this e2e test */
/** Deploy-hook e2e: per-request `env`/`build`/`cache` parameters on Workers
 * and standalone containers — env guard/selection, unknown-parameter
 * rejection, current vs latest redeploys, and `cache=0` landing on the
 * enqueued image build's cache policy. */
import { gzipSync } from 'node:zlib'
import { randomBytes } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { Pool } from 'pg'
import type { BundleStore } from 'openflare-control'
import { createApp } from './routes.js'
import { createPlaneStore } from './store.js'
import { resolvePlaneSigningKey } from './signing.js'
import { createSecretsCipher } from './secretsCipher.js'
import { testMetricsStore } from './metrics/testing.js'
import { MemoryContainerUploadStore } from './containerUploadStore.js'
import { containerLock } from './containerLocks.js'

const url = process.env.DATABASE_URL
const maybe = url ? describe : describe.skip
const TOKEN = 'deploy-hook-e2e-token'
const IMAGE_DIGEST = 'sha256:' + 'e'.repeat(64)

class NoBundles implements BundleStore {
  async put() {
    return { key: 'x', sha256: 'f'.repeat(64) }
  }
  async get() {
    return null
  }
}

maybe('deploy hook e2e', () => {
  let pool: Pool
  let app: ReturnType<typeof createApp>
  let store: ReturnType<typeof createPlaneStore>
  const suffix = `${Date.now()}-${Math.floor(Math.random() * 1e6)}`
  const cell = `hook-${suffix}`
  const team = `hook-a-${suffix}`
  const containers = `/api/v1/cells/${cell}/teams/${team}/containers`
  const workers = `/api/v1/cells/${cell}/teams/${team}/workers`

  async function call(
    method: string,
    path: string,
    body?: unknown,
    auth = `Bearer ${TOKEN}`
  ): Promise<any> {
    const res = await app.request(path, {
      method,
      headers: { authorization: auth, 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    })
    const text = await res.text()
    return { status: res.status, body: text ? JSON.parse(text) : null }
  }

  async function apiKey(scopes: string[]): Promise<string> {
    const created = await call('POST', '/api/v1/api-keys', { label: scopes.join(' '), scopes })
    expect(created.status).toBe(201)
    return `Bearer ${created.body.data.key.token}`
  }

  beforeAll(async () => {
    pool = new Pool({ connectionString: url })
    await pool.query(await readFile(new URL('./schema.sql', import.meta.url), 'utf8'))
    store = createPlaneStore(pool)
    app = createApp({
      metrics: testMetricsStore(),
      store,
      pool,
      bundleStore: new NoBundles(),
      adminToken: TOKEN,
      signing: resolvePlaneSigningKey('deploy-hook-signing-000000000001'),
      secrets: createSecretsCipher('deploy-hook-secrets-key-0000001'),
      activationAckTimeoutMs: 0,
      containerUploadStore: new MemoryContainerUploadStore(),
      imageBuilds: {
        enabled: true,
        uploadMaxBytes: 1_048_576,
        uploadTtlMs: 600_000,
        uploadStorageBytes: 10_000_000,
      },
      resolveImageDigest: async (image: string) =>
        image.includes('@') ? image : `${image.replace(/:[^:/]+$/, '')}@${IMAGE_DIGEST}`,
    })
    expect((await call('POST', '/api/v1/cells', { cellId: cell })).status).toBe(201)
    await pool.query(
      `update plane_cells set capabilities='{"standaloneContainers":true,"flagship":true}'::jsonb where cell_id=$1`,
      [cell]
    )
    expect((await call('POST', '/api/v1/teams', { teamId: team, name: 'hook-a' })).status).toBe(201)
    expect(
      (
        await call('PATCH', `/api/v1/teams/${team}`, {
          quotas: { buildConcurrency: 10, buildsMonth: 100, buildMinutesMonth: 1000 },
        })
      ).status
    ).toBe(200)
    await pool.query(
      `insert into plane_flagship_apps (team_id, app_id, config, updated_at)
       values ($1,'hook-flags',$2,now())`,
      [team, JSON.stringify({ appId: 'hook-flags', flags: {} })]
    )
    // A Worker row with a legacy environment name and no active version.
    await pool.query(
      `insert into plane_workers (id, team_id, cluster_id, name, environment_name)
       values ($1,$2,$3,'hook-worker','prod')`,
      [`${team}:hook-worker`, team, cell]
    )
  })

  afterAll(async () => {
    await pool.end()
  })

  async function createWorker(name: string): Promise<void> {
    const created = await call('POST', `/api/v1/cells/${cell}/workers`, { teamId: team, name })
    expect(created.status, JSON.stringify(created.body)).toBe(201)
  }

  async function deploySource(
    name: string,
    versionId: string,
    marker: string,
    options: Record<string, unknown> = {}
  ): Promise<any> {
    const deployed = await call('POST', `${workers}/${name}/deploy-source`, {
      versionId,
      modules: [
        {
          name: 'main.js',
          type: 'esModule',
          text: `export default { fetch() { return new Response(${JSON.stringify(marker)}) } }\n`,
        },
      ],
      ...options,
    })
    expect(deployed.status, JSON.stringify(deployed.body)).toBe(201)
    return deployed
  }

  function varsByKey(response: any): Record<string, string> {
    return Object.fromEntries(
      response.body.data.vars.map((entry: { key: string; value: string }) => [
        entry.key,
        entry.value,
      ])
    )
  }

  async function latestPublicationRevision(name: string): Promise<number> {
    const [row] = (
      await pool.query(
        'select coalesce(max(revision),0) as revision from plane_publications where cell_id=$1 and worker_id=$2',
        [cell, `${team}:${name}`]
      )
    ).rows
    return Number(row.revision)
  }

  async function publishedBindings(
    name: string,
    revision: number
  ): Promise<{ name: string; varRef?: string }[]> {
    const [row] = (
      await pool.query('select envelope from plane_publications where cell_id=$1 and revision=$2', [
        cell,
        revision,
      ])
    ).rows
    const workerIdValue = `${team}:${name}`
    for (const tenant of row?.envelope.payload.tenants ?? []) {
      for (const worker of tenant.workers) {
        if (worker.workerId === workerIdValue) return worker.bindings
      }
    }
    return []
  }

  it('rejects unknown hook parameters naming the key, on both targets', async () => {
    const worker = await call('POST', `${workers}/hook-worker/deploy-hook?bogus=1`)
    expect(worker.status).toBe(400)
    expect(worker.body.error.code).toBe('OF_DEPLOY_HOOK_PARAM_INVALID')
    expect(worker.body.error.message).toContain('"bogus"')

    const container = await call('POST', `${containers}/anything/deploy-hook?cache=maybe`)
    expect(container.status).toBe(400)
    expect(container.body.error.message).toContain('"cache" value "maybe"')
  })

  it('guards the Worker environment selection and reports a missing active version', async () => {
    const mismatch = await call('POST', `${workers}/hook-worker/deploy-hook?env=staging`)
    expect(mismatch.status).toBe(409)
    expect(mismatch.body.error.code).toBe('OF_DEPLOY_HOOK_ENV_MISMATCH')
    expect(mismatch.body.error.message).toContain('prod')

    const noActive = await call('POST', `${workers}/hook-worker/deploy-hook?env=prod&build=current`)
    expect(noActive.status).toBe(409)
    expect(noActive.body.error.code).toBe('OF_DEPLOY_HOOK_NO_ACTIVE_VERSION')

    const missing = await call('POST', `${workers}/no-such-worker/deploy-hook`)
    expect(missing.status).toBe(404)
  })

  it('preserves live Worker vars for current and unbound latest redeploys', async () => {
    for (const build of ['current', 'latest'] as const) {
      const name = `live-${build}-${suffix}`
      const versionId = `v1-${build}-${suffix}`
      await createWorker(name)
      await deploySource(name, versionId, `live-${build}`, {
        vars: { KEEP: 'version', DELETE_ME: 'version' },
      })
      expect((await call('PUT', `${workers}/${name}/vars/KEEP`, { value: 'edited' })).status).toBe(
        200
      )
      expect((await call('PUT', `${workers}/${name}/vars/ADDED`, { value: 'live' })).status).toBe(
        200
      )
      expect((await call('DELETE', `${workers}/${name}/vars/DELETE_ME`)).status).toBe(200)

      const before = await latestPublicationRevision(name)
      const hooked = await call('POST', `${workers}/${name}/deploy-hook?build=${build}`)
      expect(hooked.status, JSON.stringify(hooked.body)).toBe(200)
      expect(hooked.body.data.action).toBe('reactivate')
      expect(hooked.body.data.versionId).toBe(versionId)
      expect(hooked.body.data.revision).toBeGreaterThan(before)
      const live = await call('GET', `${workers}/${name}/vars`)
      expect(varsByKey(live)).toEqual({ ADDED: 'live', KEEP: 'edited' })
      const published = await publishedBindings(name, hooked.body.data.revision)
      const publishedNames = published.map((binding) => binding.name)
      expect(publishedNames).toContain('ADDED')
      expect(publishedNames).toContain('KEEP')
      expect(publishedNames).not.toContain('DELETE_ME')
      const addedRef = published.find((binding) => binding.name === 'ADDED')?.varRef
      const keepRef = published.find((binding) => binding.name === 'KEEP')?.varRef
      if (!addedRef || !keepRef) throw new Error('published live var bindings are missing varRef')
      const renderInputs = await call('GET', `/api/v1/cells/${cell}/render-inputs`)
      expect(renderInputs.status, JSON.stringify(renderInputs.body)).toBe(200)
      expect(renderInputs.body.data.tenants[team].vars[addedRef]).toBe('live')
      expect(renderInputs.body.data.tenants[team].vars[keepRef]).toBe('edited')

      if (build === 'current') {
        const activated = await call(
          'POST',
          `${workers}/${name}/versions/${versionId}/activate`,
          {}
        )
        expect(activated.status).toBe(202)
        const restored = await call('GET', `${workers}/${name}/vars`)
        expect(varsByKey(restored)).toEqual({ DELETE_ME: 'version', KEEP: 'version' })
      }
    }
  })

  it('retries with the fresh active version when activation races current and unbound latest hooks', async () => {
    for (const build of ['current', 'latest'] as const) {
      const name = `race-${build}-${suffix}`
      const workerIdValue = `${team}:${name}`
      const firstVersionId = `race-v1-${build}-${suffix}`
      const secondVersionId = `race-v2-${build}-${suffix}`
      await createWorker(name)
      await deploySource(name, firstVersionId, `race-one-${build}`, {
        vars: { MODE: 'v1', STALE: 'yes' },
        bindings: [
          {
            name: 'FLAGS',
            type: 'FLAGSHIP',
            resourceId: 'hook-flags',
            permissionRead: true,
            permissionWrite: false,
          },
        ],
      })
      await deploySource(name, secondVersionId, `race-two-${build}`, {
        activate: false,
        publish: false,
        vars: { MODE: 'v2' },
      })

      const original = store.getVersionByVersionId
      let releasePause!: () => void
      const pause = new Promise<void>((resolve) => {
        releasePause = resolve
      })
      let barrierUsed = false
      store.getVersionByVersionId = async (workerId, versionId) => {
        const version = await original.call(store, workerId, versionId)
        if (!barrierUsed && workerId === workerIdValue && versionId === firstVersionId) {
          barrierUsed = true
          await pause
        }
        return version
      }

      try {
        const hookPromise = call('POST', `${workers}/${name}/deploy-hook?build=${build}`)
        await vi.waitFor(() => expect(barrierUsed).toBe(true), { timeout: 10000 })
        const activated = await call(
          'POST',
          `${workers}/${name}/versions/${secondVersionId}/activate`,
          {}
        )
        expect(activated.status, JSON.stringify(activated.body)).toBe(202)
        expect(activated.body.data.revision).toBeGreaterThan(0)
        releasePause()
        const hooked = await hookPromise
        expect(hooked.status, JSON.stringify(hooked.body)).toBe(200)
        expect(hooked.body.data.versionId).toBe(secondVersionId)
        expect(hooked.body.data.revision).toBeGreaterThan(activated.body.data.revision)
        expect(barrierUsed).toBe(true)

        const limits = await call('GET', `${workers}/${name}/limits`)
        expect(limits.body.data.activeVersionId).toBe(secondVersionId)
        const live = await call('GET', `${workers}/${name}/vars`)
        expect(varsByKey(live)).toEqual({ MODE: 'v2' })
      } finally {
        releasePause()
        store.getVersionByVersionId = original
      }
    }
  })

  it('redeploys a direct-image container for build=current and build=latest, with env guarding', async () => {
    const created = await call('POST', containers, {
      name: 'hook-direct',
      image: 'ghcr.io/acme/api:1.2.3',
      ports: [{ name: 'http', containerPort: 8080 }],
      instance: 'basic',
    })
    expect(created.status, JSON.stringify(created.body)).toBe(201)
    const firstDeployment = created.body.data.deployment.deploymentId

    const mismatch = await call('POST', `${containers}/hook-direct/deploy-hook?env=staging`)
    expect(mismatch.status).toBe(409)
    expect(mismatch.body.error.code).toBe('OF_DEPLOY_HOOK_ENV_MISMATCH')

    const current = await call(
      'POST',
      `${containers}/hook-direct/deploy-hook?env=production&build=current`
    )
    expect(current.status, JSON.stringify(current.body)).toBe(201)
    expect(current.body.data.action).toBe('redeploy-current')
    expect(current.body.data.built).toBe(false)
    expect(current.body.data.hook).toEqual({ env: 'production', build: 'current', cache: true })
    expect(current.body.data.deployment.deploymentId).not.toBe(firstDeployment)

    const latest = await call('POST', `${containers}/hook-direct/deploy-hook?build=latest&cache=0`)
    expect(latest.status, JSON.stringify(latest.body)).toBe(201)
    expect(latest.body.data.action).toBe('image-redeploy')
    expect(latest.body.data.hook.cache).toBe(false)
    expect(latest.body.data.deployment.spec.imageDigest).toContain(IMAGE_DIGEST)
  })

  it('rebuilds a build-backed container and records cache=0 on the enqueued build', async () => {
    // Create from an uploaded context: the container sits in BUILDING with a
    // queued build and no active deployment, which is the build-backed
    // state a hook rebuilds from.
    const upload = await app.request(`${containers}/hook-built/uploads`, {
      method: 'POST',
      headers: { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/gzip' },
      body: gzipSync(Buffer.from(`context:${randomBytes(8).toString('hex')}`)) as never,
    })
    expect(upload.status).toBe(201)
    const { uploadId } = (await upload.json()).data
    const created = await call('POST', containers, {
      name: 'hook-built',
      ports: [{ name: 'http', containerPort: 8080 }],
      instance: 'basic',
      source: { upload: uploadId },
    })
    expect(created.status, JSON.stringify(created.body)).toBe(201)

    const hooked = await call('POST', `${containers}/hook-built/deploy-hook?cache=0`)
    expect(hooked.status, JSON.stringify(hooked.body)).toBe(202)
    expect(hooked.body.data.action).toBe('rebuild')
    expect(hooked.body.data.built).toBe(true)
    const buildId = hooked.body.data.build.buildId
    const [row] = (
      await pool.query('select cache_policy from plane_image_builds where build_id=$1', [buildId])
    ).rows
    expect(row.cache_policy).toEqual({ mode: 'off' })

    const cached = await call('POST', `${containers}/hook-built/deploy-hook`)
    expect(cached.status, JSON.stringify(cached.body)).toBe(202)
    const [row2] = (
      await pool.query('select cache_policy from plane_image_builds where build_id=$1', [
        cached.body.data.build.buildId,
      ])
    ).rows
    expect(row2.cache_policy).toEqual({ mode: 'per-project' })
  })

  it('requires the containers:write scope for a container hook called with an API key', async () => {
    const narrower = await apiKey(['workers:write'])
    const denied = await call(
      'POST',
      `${containers}/hook-direct/deploy-hook?build=current`,
      undefined,
      narrower
    )
    expect(denied.status).toBe(403)

    const allowed = await apiKey(['containers:write'])
    const ok = await call(
      'POST',
      `${containers}/hook-direct/deploy-hook?build=current`,
      undefined,
      allowed
    )
    expect(ok.status, JSON.stringify(ok.body)).toBe(201)
    expect(ok.body.data.action).toBe('redeploy-current')
  })

  it('mints Worker hook tokens master-only and triggers through the secret URL without a credential', async () => {
    const narrower = await apiKey(['workers:write'])
    const denied = await call(
      'POST',
      `${workers}/hook-worker/deploy-hooks`,
      { label: 'ci' },
      narrower
    )
    expect(denied.status).toBe(403)

    const created = await call('POST', `${workers}/hook-worker/deploy-hooks`, { label: 'ci' })
    expect(created.status, JSON.stringify(created.body)).toBe(201)
    const { secret, path } = created.body.data
    const hookId = created.body.data.hook.id as string
    expect(secret).toMatch(/^dhk_[0-9a-f]{64}$/)
    expect(path).toBe(`/api/v1/deploy-hooks/workers/${hookId}/${secret}/trigger`)

    // The stored row holds only the hash, never the secret itself.
    const [stored] = (
      await pool.query('select token_hash from plane_deploy_hooks where id=$1', [hookId])
    ).rows
    expect(JSON.stringify(stored)).not.toContain(secret)

    // Wrong secret and unknown id are the same indistinguishable 401.
    for (const p of [
      `/api/v1/deploy-hooks/workers/${hookId}/dhk_${'0'.repeat(64)}/trigger`,
      `/api/v1/deploy-hooks/workers/dh_missing/${secret}/trigger`,
    ]) {
      const bad = await app.request(p, { method: 'POST' })
      expect(bad.status).toBe(401)
      expect(((await bad.json()) as any).error.code).toBe('OF_DEPLOY_HOOK_INVALID')
    }

    // Correct secret, no credential at all: reaches the trigger core (the
    // test Worker has no active version, so the core answers its own 409).
    const res = await app.request(`${path}?build=current`, { method: 'POST' })
    expect(res.status).toBe(409)
    expect(((await res.json()) as any).error.code).toBe('OF_DEPLOY_HOOK_NO_ACTIVE_VERSION')

    // Neither the failed trigger nor the wrong-secret attempts above may
    // persist the secret into the audit log's resource id.
    const leaked = (
      await pool.query(
        `select count(*)::int as n from plane_audit_events where resource_id like $1`,
        [`%${secret}%`]
      )
    ).rows[0]
    expect(leaked.n).toBe(0)

    // Listing never returns the secret or its hash.
    const listed = await call('GET', `${workers}/hook-worker/deploy-hooks`)
    expect(listed.status).toBe(200)
    expect(JSON.stringify(listed.body)).not.toContain(secret)
    expect(JSON.stringify(listed.body)).not.toContain('token_hash')

    // Revocation kills the URL immediately.
    expect((await call('DELETE', `${workers}/hook-worker/deploy-hooks/${hookId}`)).status).toBe(200)
    const after = await app.request(`${path}?build=current`, { method: 'POST' })
    expect(after.status).toBe(401)
  })

  it('triggers a container through its secret URL and audits under the deploy_hook actor', async () => {
    const created = await call('POST', `${containers}/hook-direct/deploy-hooks`, { label: 'ci' })
    expect(created.status, JSON.stringify(created.body)).toBe(201)
    const { path } = created.body.data

    const res = await app.request(`${path}?build=current`, { method: 'POST' })
    const body = (await res.json()) as any
    expect(res.status, JSON.stringify(body)).toBe(201)
    expect(body.data.action).toBe('redeploy-current')
    expect(body.data.hook).toEqual({ env: 'production', build: 'current', cache: true })

    const [audit] = (
      await pool.query(
        `select actor_kind, actor_id from plane_audit_events
          where actor_kind='deploy_hook' order by id desc limit 1`
      )
    ).rows
    expect(audit?.actor_kind).toBe('deploy_hook')
    expect(audit?.actor_id).toMatch(/^dh_/)

    // A failing trigger (env guard) is audited as failed under the same
    // actor, and neither path writes the secret into the audit resource id.
    const secret = path.split('/')[6]
    const failed = await app.request(`${path}?env=staging&build=current`, { method: 'POST' })
    expect(failed.status).toBe(409)
    await failed.json()
    const leaked = (
      await pool.query(
        `select count(*)::int as n from plane_audit_events where resource_id like $1`,
        [`%${secret}%`]
      )
    ).rows[0]
    expect(leaked.n).toBe(0)
    const [failedAudit] = (
      await pool.query(
        `select outcome from plane_audit_events
          where actor_kind='deploy_hook' order by id desc limit 1`
      )
    ).rows
    expect(failedAudit?.outcome).toBe('failed')
  })

  it('revokes a Worker hook on delete and rejects it after same-name recreation', async () => {
    const name = `recreated-${suffix}`
    const firstVersion = `v-first-${suffix}`
    const secondVersion = `v-second-${suffix}`
    await createWorker(name)
    await deploySource(name, firstVersion, 'before-delete')

    const created = await call('POST', `${workers}/${name}/deploy-hooks`, { label: 'ci' })
    expect(created.status, JSON.stringify(created.body)).toBe(201)
    const { path } = created.body.data
    const hookId = created.body.data.hook.id as string

    const live = await app.request(`${path}?build=current`, { method: 'POST' })
    expect(live.status).toBe(200)
    await live.json()

    const deleted = await call('DELETE', `${workers}/${name}`)
    expect(deleted.status, JSON.stringify(deleted.body)).toBe(200)
    const [stored] = (
      await pool.query('select revoked_at from plane_deploy_hooks where id=$1', [hookId])
    ).rows
    expect(stored.revoked_at).not.toBeNull()

    await createWorker(name)
    await deploySource(name, secondVersion, 'after-recreate')
    const beforeTrigger = await latestPublicationRevision(name)
    const resurrected = await app.request(`${path}?build=current`, { method: 'POST' })
    expect(resurrected.status).toBe(401)
    expect(((await resurrected.json()) as any).error.code).toBe('OF_DEPLOY_HOOK_INVALID')
    expect(await latestPublicationRevision(name)).toBe(beforeTrigger)
  })

  it('rejects a Worker hook when delete and same-name recreation interleave with the trigger', async () => {
    const name = `trigger-race-${suffix}`
    const firstVersion = `v-race-first-${suffix}`
    const secondVersion = `v-race-second-${suffix}`
    await createWorker(name)
    await deploySource(name, firstVersion, 'race-before-delete')
    const created = await call('POST', `${workers}/${name}/deploy-hooks`, { label: 'ci' })
    expect(created.status, JSON.stringify(created.body)).toBe(201)
    const { path } = created.body.data

    const original = store.getVersionByVersionId
    let releasePause!: () => void
    const pause = new Promise<void>((resolve) => {
      releasePause = resolve
    })
    let barrierUsed = false
    store.getVersionByVersionId = async (workerId, versionId) => {
      const version = await original.call(store, workerId, versionId)
      if (!barrierUsed && workerId === `${team}:${name}` && versionId === firstVersion) {
        barrierUsed = true
        await pause
      }
      return version
    }

    try {
      const triggered = app.request(`${path}?build=current`, { method: 'POST' })
      await vi.waitFor(() => expect(barrierUsed).toBe(true), { timeout: 5000, interval: 20 })
      expect((await call('DELETE', `${workers}/${name}`)).status).toBe(200)
      await createWorker(name)
      await deploySource(name, secondVersion, 'race-after-recreate')
      const beforeTrigger = await latestPublicationRevision(name)
      releasePause()

      const response = await triggered
      expect(response.status).toBe(401)
      expect(((await response.json()) as any).error.code).toBe('OF_DEPLOY_HOOK_INVALID')
      expect(await latestPublicationRevision(name)).toBe(beforeTrigger)
    } finally {
      releasePause()
      store.getVersionByVersionId = original
    }
  })

  it('cannot mint a Worker hook while deletion holds the target row lock', async () => {
    const name = `mintrace-${suffix}`
    await createWorker(name)
    const locker = await pool.connect()
    let committed = false
    try {
      await locker.query('begin')
      await locker.query('select id from plane_workers where id=$1 and cluster_id=$2 for update', [
        `${team}:${name}`,
        cell,
      ])
      const pending = call('POST', `${workers}/${name}/deploy-hooks`, { label: 'ci' })
      await vi.waitFor(
        async () => {
          const [waiting] = (
            await pool.query(
              `select count(*)::int as n from pg_stat_activity
                where pid<>pg_backend_pid() and wait_event_type='Lock'
                  and query like '%select 1 from plane_workers%for update%'`
            )
          ).rows
          expect(waiting.n).toBeGreaterThan(0)
        },
        { timeout: 5000, interval: 20 }
      )
      await locker.query('delete from plane_workers where id=$1 and cluster_id=$2', [
        `${team}:${name}`,
        cell,
      ])
      await locker.query('commit')
      committed = true

      const minted = await pending
      expect(minted.status, JSON.stringify(minted.body)).toBe(404)
      expect(minted.body.error.code).toBe('OF_WORKER_NOT_FOUND')
      const [stored] = (
        await pool.query(
          'select count(*)::int as n from plane_deploy_hooks where target_kind=$1 and target_id=$2',
          ['worker', `${team}:${name}`]
        )
      ).rows
      expect(stored.n).toBe(0)
    } finally {
      if (!committed) await locker.query('rollback').catch(() => undefined)
      locker.release()
    }
  })

  it('revokes a container hook on delete and does not attach it to a recreated namesake', async () => {
    const name = `delapp-${suffix}`
    const createdContainer = await call('POST', containers, {
      name,
      image: 'ghcr.io/acme/api:1.2.3',
      ports: [{ name: 'http', containerPort: 8080 }],
      instance: 'basic',
    })
    expect(createdContainer.status, JSON.stringify(createdContainer.body)).toBe(201)

    const createdHook = await call('POST', `${containers}/${name}/deploy-hooks`, { label: 'ci' })
    expect(createdHook.status, JSON.stringify(createdHook.body)).toBe(201)
    const { path } = createdHook.body.data
    const hookId = createdHook.body.data.hook.id as string
    const live = await app.request(`${path}?build=current`, { method: 'POST' })
    expect(live.status).toBe(201)
    await live.json()

    const deleted = await call('DELETE', `${containers}/${name}`)
    expect(deleted.status, JSON.stringify(deleted.body)).toBe(200)
    const [stored] = (
      await pool.query('select revoked_at from plane_deploy_hooks where id=$1', [hookId])
    ).rows
    expect(stored.revoked_at).not.toBeNull()
    const after = await app.request(`${path}?build=current`, { method: 'POST' })
    expect(after.status).toBe(401)

    const recreated = await call('POST', containers, {
      name,
      image: 'ghcr.io/acme/api:1.2.3',
      ports: [{ name: 'http', containerPort: 8080 }],
      instance: 'basic',
    })
    expect(recreated.status, JSON.stringify(recreated.body)).toBe(201)
    const inherited = await call('GET', `${containers}/${name}/deploy-hooks`)
    expect(inherited.status).toBe(200)
    expect(inherited.body.data.hooks).toEqual([])
    const stillDead = await app.request(`${path}?build=current`, { method: 'POST' })
    expect(stillDead.status).toBe(401)
  })

  it('rejects a container hook when delete and same-name recreation interleave with the trigger', async () => {
    const name = `apprace-${suffix}`
    const createdContainer = await call('POST', containers, {
      name,
      image: 'ghcr.io/acme/api:1.2.3',
      ports: [{ name: 'http', containerPort: 8080 }],
      instance: 'basic',
    })
    expect(createdContainer.status, JSON.stringify(createdContainer.body)).toBe(201)
    const createdHook = await call('POST', `${containers}/${name}/deploy-hooks`, { label: 'ci' })
    expect(createdHook.status, JSON.stringify(createdHook.body)).toBe(201)
    const { path } = createdHook.body.data
    const hookId = String(createdHook.body.data.hook.id)
    const [target] = (
      await pool.query(
        `select container_id, environment_id, active_deployment_id from plane_containers
          where team_id=$1 and cluster_id=$2 and name=$3 and deleted_at is null`,
        [team, cell, name]
      )
    ).rows
    const originalContainerId = String(target.container_id)
    const replacementContainerId = `ctr_${randomBytes(10).toString('hex')}`
    const replacementDeploymentId = `dep_${randomBytes(10).toString('hex')}`

    const locker = await pool.connect()
    let committed = false
    try {
      await locker.query('begin')
      // Hold the same advisory lock as every container mutation. The trigger
      // blocks before it starts its target-row SELECT, so the replacement
      // committed below is guaranteed to be visible when it wakes.
      await containerLock(team, cell, name)(locker)
      const triggered = app.request(`${path}?build=current`, { method: 'POST' })
      await vi.waitFor(
        async () => {
          const [waiting] = (
            await pool.query(
              `select count(*)::int as n from pg_stat_activity
                where pid<>pg_backend_pid() and wait_event_type='Lock'
                  and query like '%pg_advisory_xact_lock(hashtext($1))%'`
            )
          ).rows
          expect(waiting.n).toBeGreaterThan(0)
        },
        { timeout: 5000, interval: 20 }
      )

      // Complete the delete plus same-name recreate while the trigger is
      // blocked. Give the replacement its own active deployment so the test
      // would deploy it if the hook lost its generation check.
      await locker.query(
        `update plane_containers
            set deleted_at=now(), status='DELETED', environment_id=null, updated_at=now()
          where container_id=$1`,
        [originalContainerId]
      )
      await locker.query('update plane_deploy_hooks set revoked_at=now() where id=$1', [hookId])
      await locker.query(
        `insert into plane_containers (container_id, team_id, cluster_id, environment_id, name, status)
         values ($1,$2,$3,$4,$5,'ACTIVE')`,
        [replacementContainerId, team, cell, String(target.environment_id), name]
      )
      await locker.query(
        `insert into plane_container_deployments
           (deployment_id, container_id, spec, cause, freeze_state, env_keys)
         select $1,$2,spec,'DEPLOY',freeze_state,env_keys
           from plane_container_deployments where deployment_id=$3`,
        [replacementDeploymentId, replacementContainerId, String(target.active_deployment_id)]
      )
      await locker.query(
        'update plane_containers set active_deployment_id=$2 where container_id=$1',
        [replacementContainerId, replacementDeploymentId]
      )
      await locker.query('commit')
      committed = true

      const response = await triggered
      expect(response.status).toBe(401)
      expect(((await response.json()) as any).error.code).toBe('OF_DEPLOY_HOOK_INVALID')
      const [deployments] = (
        await pool.query(
          `select count(*)::int as n from plane_container_deployments
            where container_id=$1 and deployment_id<>$2`,
          [replacementContainerId, replacementDeploymentId]
        )
      ).rows
      expect(deployments.n).toBe(0)
    } finally {
      if (!committed) await locker.query('rollback').catch(() => undefined)
      locker.release()
    }
  })

  it('revokes legacy orphan hooks when their team is deleted', async () => {
    const orphanTeam = `hook-team-${suffix}`
    expect(
      (await call('POST', '/api/v1/teams', { teamId: orphanTeam, name: 'hook-team' })).status
    ).toBe(201)
    const hookId = `dh-orphan-${suffix}`
    await pool.query(
      `insert into plane_deploy_hooks (id, target_kind, target_id, team_id, cell_id, label, token_hash)
       values ($1,'worker',$2,$3,$4,'legacy orphan',$5)`,
      [hookId, `${orphanTeam}:gone`, orphanTeam, cell, randomBytes(32).toString('hex')]
    )

    const deleted = await call('DELETE', `/api/v1/teams/${orphanTeam}`)
    expect(deleted.status, JSON.stringify(deleted.body)).toBe(200)
    const [stored] = (
      await pool.query('select revoked_at from plane_deploy_hooks where id=$1', [hookId])
    ).rows
    expect(stored.revoked_at).not.toBeNull()
  })

  it('revokes hooks when cell deletion removes their workers', async () => {
    const deletedCell = `hookcell-${suffix}`
    const name = `cellworker-${suffix}`
    expect((await call('POST', '/api/v1/cells', { cellId: deletedCell })).status).toBe(201)
    expect(
      (await call('POST', `/api/v1/cells/${deletedCell}/workers`, { teamId: team, name })).status
    ).toBe(201)
    const created = await call(
      'POST',
      `/api/v1/cells/${deletedCell}/teams/${team}/workers/${name}/deploy-hooks`,
      { label: 'ci' }
    )
    expect(created.status, JSON.stringify(created.body)).toBe(201)
    const { path } = created.body.data
    const hookId = created.body.data.hook.id as string

    const deleted = await call('DELETE', `/api/v1/cells/${deletedCell}`)
    expect(deleted.status, JSON.stringify(deleted.body)).toBe(200)
    const [stored] = (
      await pool.query('select revoked_at from plane_deploy_hooks where id=$1', [hookId])
    ).rows
    expect(stored.revoked_at).not.toBeNull()

    expect((await call('POST', '/api/v1/cells', { cellId: deletedCell })).status).toBe(201)
    expect(
      (await call('POST', `/api/v1/cells/${deletedCell}/workers`, { teamId: team, name })).status
    ).toBe(201)
    const resurrected = await app.request(`${path}?build=current`, { method: 'POST' })
    expect(resurrected.status).toBe(401)
  })
})
