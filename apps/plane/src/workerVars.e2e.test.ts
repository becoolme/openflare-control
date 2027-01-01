import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { Pool } from 'pg'
import type { BundleStore } from 'openflare-control'
import { createApp } from './routes.js'
import { createPlaneStore } from './store.js'
import { resolvePlaneSigningKey } from './signing.js'
import { createSecretsCipher } from './secretsCipher.js'
import { testMetricsStore } from './metrics/testing.js'

const url = process.env.DATABASE_URL
const maybe = url ? describe : describe.skip
const TOKEN = 'worker-vars-token-0123456789'
const sha256 = (value: Uint8Array) => createHash('sha256').update(value).digest('hex')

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

maybe('worker vars merge and revision', () => {
  let pool: Pool
  let store: ReturnType<typeof createPlaneStore>
  let app: ReturnType<typeof createApp>
  const suffix = `${Date.now()}-${Math.floor(Math.random() * 1e6)}`
  const cell = `vars-${suffix}`
  const team = `team-${suffix}`
  const base = `/api/v1/cells/${cell}`
  const bundle = new TextEncoder().encode('export default { fetch: () => new Response("ok") }')
  const bundleDigest = sha256(bundle)
  const auth = { authorization: `Bearer ${TOKEN}` }
  const json = { ...auth, 'content-type': 'application/json' }

  beforeAll(async () => {
    pool = new Pool({ connectionString: url })
    await pool.query(await readFile(new URL('./schema.sql', import.meta.url), 'utf8'))
    store = createPlaneStore(pool)
    app = createApp({
      metrics: testMetricsStore(),
      store,
      pool,
      bundleStore: new MemoryBundles(),
      adminToken: TOKEN,
      signing: resolvePlaneSigningKey('worker-vars-signing-secret-0123456789abcdef'),
      secrets: createSecretsCipher('worker-vars-secrets-key-0001'),
      activationAckTimeoutMs: 0,
    })
    await pool.query(
      'insert into plane_cells (cell_id, cluster_id) values ($1,$1) on conflict (cell_id) do nothing',
      [cell]
    )
    await pool.query(
      'insert into plane_cell_tokens (cell_id, token_hash) values ($1,$2) on conflict do nothing',
      [cell, createHash('sha256').update(TOKEN).digest('hex')]
    )
    expect((await call('POST', '/api/v1/cells', { cellId: cell })).status).toBe(201)
    expect((await call('POST', '/api/v1/teams', { teamId: team, name: 'Vars' })).status).toBe(201)
    await store.recordCellCapabilities(cell, { cron: false, assets: false, jsonBindings: true })
    const uploaded = await app.request(`${base}/bundles/${bundleDigest}`, {
      method: 'PUT',
      headers: auth,
      body: bundle,
    })
    expect(uploaded.status).toBe(201)
  })

  afterAll(async () => {
    await pool.end()
  })

  async function call(method: string, path: string, body?: unknown) {
    const res = await app.request(path, {
      method,
      headers: json,
      body: body === undefined ? undefined : JSON.stringify(body),
    })
    const text = await res.text()
    return { status: res.status, body: text ? JSON.parse(text) : null }
  }

  async function createWorker(name: string): Promise<string> {
    const created = await call('POST', `${base}/workers`, { teamId: team, name })
    expect(created.status).toBe(201)
    return `${base}/teams/${team}/workers/${name}`
  }

  async function deploy(
    workerPath: string,
    versionId: string,
    vars: Record<string, unknown>,
    extra: Record<string, unknown> = {}
  ) {
    return call('POST', `${workerPath}/deploy`, {
      versionId,
      bundleSha256: bundleDigest,
      bundleBytes: bundle.byteLength,
      vars,
      ...extra,
    })
  }

  async function textVars(workerPath: string): Promise<Record<string, string>> {
    const res = await call('GET', `${workerPath}/vars`)
    expect(res.status).toBe(200)
    return Object.fromEntries(
      res.body.data.vars.map((row: { key: string; value: string }) => [row.key, row.value])
    )
  }

  it('replaces remote-only vars by default and merges them with keepVars', async () => {
    const workerPath = await createWorker(`merge-${suffix}`)
    expect((await deploy(workerPath, `v1-${suffix}`, { SHARED: 'one', DROP: 'one' })).status).toBe(
      201
    )
    expect((await call('PUT', `${workerPath}/vars/CONSOLE`, { value: 'kept' })).status).toBe(200)

    expect((await deploy(workerPath, `v2-${suffix}`, { SHARED: 'two' })).status).toBe(201)
    expect(await textVars(workerPath)).toEqual({ SHARED: 'two' })

    expect((await call('PUT', `${workerPath}/vars/CONSOLE`, { value: 'kept' })).status).toBe(200)
    expect((await call('PUT', `${workerPath}/vars/SAME`, { value: 'remote' })).status).toBe(200)
    const merged = await deploy(
      workerPath,
      `v3-${suffix}`,
      { SHARED: 'three', SAME: 'deploy' },
      { keepVars: true }
    )
    expect(merged.status).toBe(201)
    expect(merged.body.data.version.keepVars).toBe(true)
    expect(await textVars(workerPath)).toEqual({
      CONSOLE: 'kept',
      SAME: 'deploy',
      SHARED: 'three',
    })
    const detail = await call('GET', workerPath)
    expect(
      detail.body.data.versions.find(
        (row: { versionId: string }) => row.versionId === `v3-${suffix}`
      )?.keepVars
    ).toBe(true)
  })

  it('drops remote-only JSON vars when keepVars is omitted', async () => {
    const workerPath = await createWorker(`json-default-${suffix}`)
    expect((await deploy(workerPath, `jd1-${suffix}`, { JSON_ONLY: { a: 1 } })).status).toBe(201)

    const replacement = await deploy(workerPath, `jd2-${suffix}`, { TEXT_ONLY: 'x' })
    expect(replacement.status).toBe(201)
    expect(replacement.body.data.version.jsonVars ?? null).toBeNull()

    const detail = await call('GET', workerPath)
    const active = detail.body.data.versions.find(
      (row: { versionId: string }) => row.versionId === `jd2-${suffix}`
    )
    expect(active.jsonVars ?? null).toBeNull()
  })

  it('carries forward remote JSON vars and lets deploy values replace them by name', async () => {
    const workerPath = await createWorker(`json-${suffix}`)
    expect(
      (await deploy(workerPath, `jv1-${suffix}`, { JSON_ONLY: { a: 1 }, TEXT_ONLY: 'x' })).status
    ).toBe(201)
    const second = await deploy(
      workerPath,
      `jv2-${suffix}`,
      { NEW_JSON: { b: 2 } },
      { keepVars: true }
    )
    expect(second.status).toBe(201)
    expect(second.body.data.version.jsonVars).toEqual({
      JSON_ONLY: { a: 1 },
      NEW_JSON: { b: 2 },
    })
    expect(await textVars(workerPath)).toEqual({ TEXT_ONLY: 'x' })

    const third = await deploy(
      workerPath,
      `jv3-${suffix}`,
      { JSON_ONLY: 'now-text' },
      { keepVars: true }
    )
    expect(third.status).toBe(201)
    expect(third.body.data.version.jsonVars).toEqual({ NEW_JSON: { b: 2 } })
    expect(await textVars(workerPath)).toEqual({ JSON_ONLY: 'now-text', TEXT_ONLY: 'x' })
  })

  it('validates expectedVarsRevision on upload-version creation without activating it', async () => {
    const workerPath = await createWorker(`upload-${suffix}`)
    const versionInput = {
      bundleSha256: bundleDigest,
      bundleBytes: bundle.byteLength,
      vars: { UPLOAD_ONLY: 'yes' },
      keepVars: true,
    }
    const stale = await call('POST', `${workerPath}/versions`, {
      ...versionInput,
      versionId: `uv-stale-${suffix}`,
      expectedVarsRevision: 1,
    })
    expect(stale.status).toBe(409)
    expect(stale.body.error.code).toBe('OF_WORKER_VARS_REVISION_CONFLICT')
    expect((await call('GET', workerPath)).body.data.versions).toHaveLength(0)

    const created = await call('POST', `${workerPath}/versions`, {
      ...versionInput,
      versionId: `uv-${suffix}`,
      expectedVarsRevision: 0,
    })
    expect(created.status).toBe(201)
    expect(created.body.data.version.keepVars).toBe(true)
    const detail = await call('GET', workerPath)
    expect(detail.body.data.varsRevision).toBe(0)
    expect(detail.body.data.versions[0].keepVars).toBe(true)
    expect(await textVars(workerPath)).toEqual({})
  })

  it('rejects a stale expectedVarsRevision before changing versions or vars', async () => {
    const workerPath = await createWorker(`rev-${suffix}`)
    const initial = await call('GET', workerPath)
    expect(initial.body.data.varsRevision).toBe(0)
    expect((await call('PUT', `${workerPath}/vars/REMOTE`, { value: 'one' })).status).toBe(200)
    const afterWrite = await call('GET', workerPath)
    expect(afterWrite.body.data.varsRevision).toBe(1)
    expect(
      (await call('PUT', `${workerPath}/vars`, { entries: [{ key: 'BATCH', value: 'two' }] }))
        .status
    ).toBe(200)
    expect((await call('GET', workerPath)).body.data.varsRevision).toBe(2)
    expect((await call('DELETE', `${workerPath}/vars/BATCH`)).status).toBe(200)
    expect((await call('GET', workerPath)).body.data.varsRevision).toBe(3)

    const deployed = await deploy(
      workerPath,
      `rv1-${suffix}`,
      { DEPLOYED: 'one' },
      { keepVars: true, expectedVarsRevision: 3 }
    )
    expect(deployed.status).toBe(201)
    const current = await call('GET', workerPath)
    expect(current.body.data.varsRevision).toBe(4)
    expect(current.body.data.vars).toEqual([
      { key: 'DEPLOYED', value: 'one' },
      { key: 'REMOTE', value: 'one' },
    ])
    const versionCount = current.body.data.versions.length

    const stale = await deploy(
      workerPath,
      `rv2-${suffix}`,
      { DEPLOYED: 'two' },
      { keepVars: true, expectedVarsRevision: 3 }
    )
    expect(stale.status).toBe(409)
    expect(stale.body.error.code).toBe('OF_WORKER_VARS_REVISION_CONFLICT')
    const unchanged = await call('GET', workerPath)
    expect(unchanged.body.data.varsRevision).toBe(4)
    expect(unchanged.body.data.vars).toEqual(current.body.data.vars)
    expect(unchanged.body.data.versions).toHaveLength(versionCount)

    const currentRevision = await deploy(
      workerPath,
      `rv3-${suffix}`,
      { DEPLOYED: 'three' },
      { keepVars: true, expectedVarsRevision: 4 }
    )
    expect(currentRevision.status).toBe(201)
    const afterDeploy = await call('GET', workerPath)
    expect(afterDeploy.body.data.varsRevision).toBe(5)

    expect(
      (await call('PUT', `${workerPath}/secrets/REMOTE_SECRET`, { value: 'hidden' })).status
    ).toBe(200)
    expect((await call('GET', workerPath)).body.data.varsRevision).toBe(5)

    const jsonWrite = await call('POST', `${workerPath}/json-vars`, {
      baseVersionId: afterDeploy.body.data.worker.activeVersionId,
      jsonVars: { REMOTE_JSON: { value: 1 } },
    })
    expect(jsonWrite.status).toBe(201)
    expect((await call('GET', workerPath)).body.data.varsRevision).toBe(6)
  })

  it('enforces expectedVarsRevision at activation of a staged version', async () => {
    const workerPath = await createWorker(`staged-${suffix}`)
    expect((await deploy(workerPath, `st1-${suffix}`, { KEEP: 'base' })).status).toBe(201)
    expect((await call('PUT', `${workerPath}/vars/LIVE`, { value: 'one' })).status).toBe(200)
    const revision = (await call('GET', workerPath)).body.data.varsRevision as number

    const versionId = `st2-${suffix}`
    const staged = await call('POST', `${workerPath}/versions`, {
      versionId,
      bundleSha256: bundleDigest,
      bundleBytes: bundle.byteLength,
      vars: { REPLACED: 'new' },
      keepVars: false,
      expectedVarsRevision: revision,
    })
    expect(staged.status).toBe(201)
    expect((await call('PUT', `${workerPath}/vars/LIVE`, { value: 'two' })).status).toBe(200)

    const activate = await call('POST', `${workerPath}/versions/${versionId}/activate`, {})
    expect(activate.status).toBe(409)
    expect(activate.body.error.code).toBe('OF_WORKER_VARS_REVISION_CONFLICT')
    const detail = await call('GET', workerPath)
    expect(detail.body.data.varsRevision).toBe(revision + 1)
    expect(detail.body.data.vars).toEqual([
      { key: 'KEEP', value: 'base' },
      { key: 'LIVE', value: 'two' },
    ])
    expect(detail.body.data.worker.activeVersionId).toBe(`st1-${suffix}`)
  })

  it('allows activation at the recorded revision and clears the precondition afterward', async () => {
    const workerPath = await createWorker(`staged-ok-${suffix}`)
    expect(
      (await deploy(workerPath, `so1-${suffix}`, { KEEP: 'base' }, { expectedVarsRevision: 0 }))
        .status
    ).toBe(201)
    const revision = (await call('GET', workerPath)).body.data.varsRevision as number

    const versionId = `so2-${suffix}`
    expect(
      (
        await call('POST', `${workerPath}/versions`, {
          versionId,
          bundleSha256: bundleDigest,
          bundleBytes: bundle.byteLength,
          vars: { REPLACED: 'new' },
          keepVars: false,
          expectedVarsRevision: revision,
        })
      ).status
    ).toBe(201)

    const activate = await call('POST', `${workerPath}/versions/${versionId}/activate`, {})
    expect(activate.status).toBe(202)
    let detail = await call('GET', workerPath)
    expect(detail.body.data.worker.activeVersionId).toBe(versionId)
    expect(await textVars(workerPath)).toEqual({ REPLACED: 'new' })
    expect(detail.body.data.varsRevision).toBe(revision + 1)

    expect((await call('PUT', `${workerPath}/vars/LIVE`, { value: 'later' })).status).toBe(200)
    const rollback = await call('POST', `${workerPath}/versions/${versionId}/activate`, {})
    expect(rollback.status).toBe(202)
    detail = await call('GET', workerPath)
    expect(detail.body.data.varsRevision).toBe(revision + 3)
    expect(await textVars(workerPath)).toEqual({ REPLACED: 'new' })
  })

  it('does not apply a staged precondition to a later identical deploy without one', async () => {
    const workerPath = await createWorker(`staged-dedupe-${suffix}`)
    expect((await deploy(workerPath, `sd1-${suffix}`, { KEEP: 'base' })).status).toBe(201)
    const revision = (await call('GET', workerPath)).body.data.varsRevision as number

    const staged = await call('POST', `${workerPath}/versions`, {
      versionId: `sd2-${suffix}`,
      bundleSha256: bundleDigest,
      bundleBytes: bundle.byteLength,
      vars: { REPLACED: 'new' },
      expectedVarsRevision: revision,
    })
    expect(staged.status).toBe(201)
    expect((await call('PUT', `${workerPath}/vars/LIVE`, { value: 'two' })).status).toBe(200)

    // Identical content resolves to the staged version, but this request did
    // not ask for a revision check.
    const deployed = await deploy(workerPath, `sd3-${suffix}`, { REPLACED: 'new' })
    expect(deployed.status).toBeLessThan(300)
    const detail = await call('GET', workerPath)
    expect(detail.body.data.worker.activeVersionId).toBe(`sd2-${suffix}`)
    expect(await textVars(workerPath)).toEqual({ REPLACED: 'new' })
  })

  it('does not pin expectedVarsRevision when keepVars is true', async () => {
    const workerPath = await createWorker(`staged-merge-${suffix}`)
    expect((await deploy(workerPath, `sm1-${suffix}`, { KEEP: 'base' })).status).toBe(201)
    const revision = (await call('GET', workerPath)).body.data.varsRevision as number

    const versionId = `sm2-${suffix}`
    expect(
      (
        await call('POST', `${workerPath}/versions`, {
          versionId,
          bundleSha256: bundleDigest,
          bundleBytes: bundle.byteLength,
          vars: { DEPLOYED: 'new' },
          keepVars: true,
          expectedVarsRevision: revision,
        })
      ).status
    ).toBe(201)
    expect((await call('PUT', `${workerPath}/vars/LIVE`, { value: 'kept' })).status).toBe(200)

    const activate = await call('POST', `${workerPath}/versions/${versionId}/activate`, {})
    expect(activate.status).toBe(202)
    const detail = await call('GET', workerPath)
    expect(detail.body.data.worker.activeVersionId).toBe(versionId)
    expect(await textVars(workerPath)).toEqual({
      DEPLOYED: 'new',
      KEEP: 'base',
      LIVE: 'kept',
    })
  })

  it('validates merged env name collisions and the merged env budget at activation', async () => {
    const collidingPath = await createWorker(`collision-${suffix}`)
    expect((await deploy(collidingPath, `cv1-${suffix}`, {})).status).toBe(201)
    expect((await call('PUT', `${collidingPath}/vars/COLLIDE`, { value: 'live' })).status).toBe(200)
    const collision = await deploy(
      collidingPath,
      `cv2-${suffix}`,
      {},
      {
        keepVars: true,
        bindings: [
          {
            name: 'COLLIDE',
            type: 'VAR',
            resourceId: 'some_other_var',
            permissionRead: true,
            permissionWrite: true,
          },
        ],
      }
    )
    expect(collision.status).toBe(409)
    expect(collision.body.error.code).toBe('OF_WORKER_ENV_NAME_CONFLICT')
    expect(await textVars(collidingPath)).toEqual({ COLLIDE: 'live' })

    const budgetPath = await createWorker(`budget-${suffix}`)
    expect((await deploy(budgetPath, `bv1-${suffix}`, {})).status).toBe(201)
    await pool.query(
      `insert into plane_vars (worker_id,key,value)
       select $1,'LIVE_'||g,'x' from generate_series(1,128) g`,
      [`${team}:budget-${suffix}`]
    )
    const overBudget = await deploy(
      budgetPath,
      `bv2-${suffix}`,
      { DEPLOYED_VAR: 'x' },
      { keepVars: true }
    )
    expect(overBudget.status).toBe(409)
    expect(overBudget.body.error.code).toBe('OF_WORKER_ENV_LIMIT')
    expect(Object.keys(await textVars(budgetPath))).toHaveLength(128)

    const jsonBudgetPath = await createWorker(`budget-json-${suffix}`)
    expect((await deploy(jsonBudgetPath, `jbv1-${suffix}`, { JSON_ONLY: { a: 1 } })).status).toBe(
      201
    )
    await pool.query(
      `insert into plane_vars (worker_id,key,value)
       select $1,'LIVE_'||g,'x' from generate_series(1,128) g`,
      [`${team}:budget-json-${suffix}`]
    )
    const jsonOverBudget = await deploy(jsonBudgetPath, `jbv2-${suffix}`, {}, { keepVars: true })
    expect(jsonOverBudget.status).toBe(409)
    expect(jsonOverBudget.body.error.code).toBe('OF_WORKER_ENV_LIMIT')
    expect(Object.keys(await textVars(jsonBudgetPath))).toHaveLength(128)
    const jsonBudgetDetail = await call('GET', jsonBudgetPath)
    expect(
      jsonBudgetDetail.body.data.versions.some(
        (row: { versionId: string }) => row.versionId === `jbv2-${suffix}`
      )
    ).toBe(false)
  })
})
