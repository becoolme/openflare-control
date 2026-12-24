/**
 * Lifecycle mutations (worker delete, hostname/vars/secrets changes, version
 * activation) must republish the cell's desired state automatically: the
 * console has no explicit "publish" step, so without it a deleted worker
 * would keep serving traffic on every cell indefinitely.
 */
import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { Pool } from 'pg'
import { createApp } from './routes.js'
import { createPlaneStore } from './store.js'
import { resolvePlaneSigningKey } from './signing.js'
import { createSecretsCipher } from './secretsCipher.js'
import { testMetricsStore } from './metrics/testing.js'

const url = process.env.DATABASE_URL
const maybe = url ? describe : describe.skip
const TOKEN = 'e2e-admin-token'

class MemoryBundles {
  readonly objects = new Map<string, Uint8Array>()
  async put(key: string, body: Uint8Array) {
    this.objects.set(key, body)
    return { key, sha256: 'x' }
  }
  async get() {
    return null
  }
}

maybe('auto-publish on lifecycle mutations', () => {
  const suffix = Math.random().toString(16).slice(2, 10)
  const cell = `ap-cell-${suffix}`
  const team = `ap-team-${suffix}`
  const worker = `ap-worker-${suffix}`
  const base = `/api/v1/cells/${cell}`
  const json = { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' }
  let pool: Pool
  let app: ReturnType<typeof createApp>
  let brokenSigningApp: ReturnType<typeof createApp>

  beforeAll(async () => {
    pool = new Pool({ connectionString: url })
    await pool.query(await readFile(new URL('./schema.sql', import.meta.url), 'utf8'))
    app = createApp({
      metrics: testMetricsStore(),
      store: createPlaneStore(pool),
      pool,
      bundleStore: new MemoryBundles() as never,
      adminToken: TOKEN,
      secrets: createSecretsCipher('test-secrets-cipher-key-0001'),
      signing: resolvePlaneSigningKey('e2e-signing-secret-0123456789abcdef'),
      activationAckTimeoutMs: 0,
    })
    // A signing context whose key cannot sign gives a deterministic publication
    // failure after the mutation write, letting the tests prove rollback rather
    // than merely asserting the happy-path revision count.
    brokenSigningApp = createApp({
      metrics: testMetricsStore(),
      store: createPlaneStore(pool),
      pool,
      bundleStore: new MemoryBundles() as never,
      adminToken: TOKEN,
      secrets: createSecretsCipher('test-secrets-cipher-key-0001'),
      signing: { keyId: 'broken', publicKey: 'broken', privateKey: 'not-a-key' as never },
    })
    await pool.query(
      'insert into plane_cells (cell_id, cluster_id) values ($1,$1) on conflict (cell_id) do nothing',
      [cell]
    )
    await pool.query(
      'insert into plane_cell_tokens (cell_id, token_hash) values ($1, $2) on conflict do nothing',
      [cell, createHash('sha256').update(TOKEN).digest('hex')]
    )
    expect((await call('POST', '/api/v1/teams', { teamId: team, name: 'AP' })).status).toBe(201)
    expect((await call('POST', `${base}/workers`, { teamId: team, name: worker })).status).toBe(201)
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

  async function revisionCount(): Promise<number> {
    const res = await call('GET', `${base}/publications`)
    return (res.body.data.publications as unknown[]).length
  }

  async function brokenCall(method: string, path: string, body?: unknown) {
    const errorLog = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      const res = await brokenSigningApp.request(path, {
        method,
        headers: json,
        body: body === undefined ? undefined : JSON.stringify(body),
      })
      const text = await res.text()
      return { status: res.status, body: text ? JSON.parse(text) : null }
    } finally {
      errorLog.mockRestore()
    }
  }

  async function uploadBundle(label: string): Promise<{ digest: string; bytes: Uint8Array }> {
    const bytes = new TextEncoder().encode(
      `export default { fetch: () => new Response(${JSON.stringify(label)}) }`
    )
    const digest = createHash('sha256').update(bytes).digest('hex')
    const res = await app.request(`${base}/bundles/${digest}`, {
      method: 'PUT',
      headers: { authorization: `Bearer ${TOKEN}` },
      body: bytes,
    })
    expect(res.status).toBe(201)
    return { digest, bytes }
  }

  it('reserves a new hostname until DNS verification', async () => {
    const before = await revisionCount()
    const res = await call('POST', `${base}/teams/${team}/workers/${worker}/hostnames`, {
      hostname: `ap-${suffix}.workers.local`,
    })
    expect(res.status).toBe(201)
    expect(res.body.data.status).toBe('PENDING')
    expect(res.body.data.revision).toBeNull()
    expect(await revisionCount()).toBe(before)
  })

  it('publishes when a var is written', async () => {
    const before = await revisionCount()
    const res = await call('PUT', `${base}/teams/${team}/workers/${worker}/vars/GREETING`, {
      value: 'hello',
    })
    expect(res.status).toBe(200)
    expect(res.body.data.revision).toEqual(expect.any(Number))
    expect(await revisionCount()).toBe(before + 1)
  })

  it('publishes when a secret is written and deleted', async () => {
    const before = await revisionCount()
    expect(
      (
        await call('PUT', `${base}/teams/${team}/workers/${worker}/secrets/TOKEN`, {
          value: 's3cret',
        })
      ).status
    ).toBe(200)
    expect(
      (await call('DELETE', `${base}/teams/${team}/workers/${worker}/secrets/TOKEN`)).status
    ).toBe(200)
    expect(await revisionCount()).toBe(before + 2)
  })

  it('publishes when a workflow is created and deleted', async () => {
    // The capability gate is real: a cell without workflows support rejects
    // the declaration. Grant the test cell the bits a full cell reports.
    await pool.query('update plane_cells set capabilities=$1 where cluster_id=$2', [
      JSON.stringify({ workflows: true, workflowsOps: true }),
      cell,
    ])
    const before = await revisionCount()
    const create = await call('POST', `${base}/teams/${team}/workers/${worker}/workflows`, {
      name: 'wfPublishTest',
      className: 'PublishTestWorkflow',
    })
    expect(create.status).toBe(201)
    expect(create.body.data.revision).toEqual(expect.any(Number))
    const afterCreate = await revisionCount()
    expect(afterCreate).toBe(before + 1)
    const deleted = await call(
      'DELETE',
      `${base}/teams/${team}/workers/${worker}/workflows/wfPublishTest`
    )
    expect(deleted.status).toBe(200)
    expect(await revisionCount()).toBe(afterCreate + 1)

    const classKey = createHash('sha256')
      .update(`${team}:${worker}:workflow:wfPublishTest`)
      .digest('hex')
    const tombstone = await pool.query(
      `select tenant_id, worker_id, class_key, revision from plane_do_tombstones
       where cell_id=$1 and worker_id=$2 and class_key=$3`,
      [cell, `${team}:${worker}`, classKey]
    )
    expect(tombstone.rows).toEqual([
      expect.objectContaining({
        tenant_id: team,
        worker_id: `${team}:${worker}`,
        class_key: classKey,
        revision: String(deleted.body.data.revision),
      }),
    ])
    const desired = await app.request(`/api/internal/clusters/${cell}/of/desired`, {
      headers: { authorization: `Bearer ${TOKEN}` },
    })
    expect(desired.status).toBe(200)
    const desiredBody = (await desired.json()) as { payload: { deletions?: unknown[] } }
    expect(desiredBody.payload.deletions).toContainEqual(
      expect.objectContaining({
        tenantId: team,
        workerId: `${team}:${worker}`,
        classKey,
        revision: deleted.body.data.revision,
      })
    )
  })

  it('publishes when a worker is suspended', async () => {
    const before = await revisionCount()
    const res = await call('PATCH', `${base}/teams/${team}/workers/${worker}`, {
      status: 'SUSPENDED',
    })
    expect(res.status).toBe(200)
    expect(res.body.data.revision).toEqual(expect.any(Number))
    expect(await revisionCount()).toBe(before + 1)
    await call('PATCH', `${base}/teams/${team}/workers/${worker}`, { status: 'ACTIVE' })
  })

  it('rolls back a deploy activation when its publication fails', async () => {
    const victim = `ap-deploy-rollback-${suffix}`
    const versionId = `ap-deploy-v-${suffix}`
    expect((await call('POST', `${base}/workers`, { teamId: team, name: victim })).status).toBe(201)
    const bundle = await uploadBundle(`deploy-rollback-${suffix}`)
    const before = await revisionCount()
    const res = await brokenCall('POST', `${base}/teams/${team}/workers/${victim}/deploy`, {
      versionId,
      bundleSha256: bundle.digest,
      bundleBytes: bundle.bytes.byteLength,
      activate: true,
      publish: true,
    })
    expect(res.status).toBe(500)
    expect(
      (await pool.query('select 1 from plane_versions where version_id=$1', [versionId])).rowCount
    ).toBe(0)
    expect(
      (
        await pool.query('select active_version_id from plane_workers where id=$1', [
          `${team}:${victim}`,
        ])
      ).rows[0]?.active_version_id
    ).toBeNull()
    expect(await revisionCount()).toBe(before)
  })

  it('rolls back version activation when its publication fails', async () => {
    const victim = `ap-activate-rollback-${suffix}`
    const firstVersion = `ap-active-a-${suffix}`
    const secondVersion = `ap-active-b-${suffix}`
    expect((await call('POST', `${base}/workers`, { teamId: team, name: victim })).status).toBe(201)
    const bundle = await uploadBundle(`activate-rollback-${suffix}`)
    const first = await call('POST', `${base}/teams/${team}/workers/${victim}/deploy`, {
      versionId: firstVersion,
      bundleSha256: bundle.digest,
      bundleBytes: bundle.bytes.byteLength,
      vars: {},
      bindings: [],
      activate: true,
      publish: false,
    })
    expect(first.status).toBe(201)
    const second = await call('POST', `${base}/teams/${team}/workers/${victim}/deploy`, {
      versionId: secondVersion,
      bundleSha256: bundle.digest,
      bundleBytes: bundle.bytes.byteLength,
      vars: { AP_STEP: 'two' },
      bindings: [],
      activate: false,
      publish: false,
    })
    expect(second.status).toBe(201)
    const before = await revisionCount()
    const res = await brokenCall(
      'POST',
      `${base}/teams/${team}/workers/${victim}/versions/${secondVersion}/activate`,
      {}
    )
    expect(res.status).toBe(500)
    expect(
      (
        await pool.query('select active_version_id from plane_workers where id=$1', [
          `${team}:${victim}`,
        ])
      ).rows[0]?.active_version_id
    ).toBe(firstVersion)
    expect(
      (await pool.query('select status from plane_versions where version_id=$1', [secondVersion]))
        .rows[0]?.status
    ).toBe('UPLOADED')
    expect(
      (
        await pool.query('select 1 from plane_vars where worker_id=$1 and key=$2', [
          `${team}:${victim}`,
          'AP_STEP',
        ])
      ).rowCount
    ).toBe(0)
    expect(await revisionCount()).toBe(before)
  })

  it('rolls back a resume when its publication fails', async () => {
    const victim = `ap-resume-rollback-${suffix}`
    expect((await call('POST', `${base}/workers`, { teamId: team, name: victim })).status).toBe(201)
    expect(
      (await call('PATCH', `${base}/teams/${team}/workers/${victim}`, { status: 'SUSPENDED' }))
        .status
    ).toBe(200)
    const before = await revisionCount()
    const res = await brokenCall('PATCH', `${base}/teams/${team}/workers/${victim}`, {
      status: 'ACTIVE',
    })
    expect(res.status).toBe(500)
    expect(
      (await pool.query('select status from plane_workers where id=$1', [`${team}:${victim}`]))
        .rows[0]?.status
    ).toBe('SUSPENDED')
    expect(await revisionCount()).toBe(before)
  })

  it('rolls back a config mutation when its publication fails', async () => {
    const victim = `ap-rollback-${suffix}`
    expect((await call('POST', `${base}/workers`, { teamId: team, name: victim })).status).toBe(201)
    const before = await revisionCount()
    const errorLog = vi.spyOn(console, 'error').mockImplementation(() => {})
    let res: Response
    try {
      res = await brokenSigningApp.request(
        `${base}/teams/${team}/workers/${victim}/vars/ROLLBACK_ME`,
        {
          method: 'PUT',
          headers: json,
          body: JSON.stringify({ value: 'must-not-commit' }),
        }
      )
    } finally {
      errorLog.mockRestore()
    }
    expect(res.status).toBe(500)
    expect(
      (
        await pool.query('select 1 from plane_vars where worker_id=$1 and key=$2', [
          `${team}:${victim}`,
          'ROLLBACK_ME',
        ])
      ).rowCount
    ).toBe(0)
    expect(await revisionCount()).toBe(before)
  })

  it('rolls back a worker delete, allows its retry, and keeps re-delete honest', async () => {
    const victim = `ap-delete-rollback-${suffix}`
    expect((await call('POST', `${base}/workers`, { teamId: team, name: victim })).status).toBe(201)
    const before = await revisionCount()
    const failed = await brokenCall('DELETE', `${base}/teams/${team}/workers/${victim}`)
    expect(failed.status).toBe(500)
    expect(
      (await pool.query('select 1 from plane_workers where id=$1', [`${team}:${victim}`])).rowCount
    ).toBe(1)
    expect(await revisionCount()).toBe(before)

    // Because the failed publication rolled the delete back, a retry deletes
    // the row and commits exactly one tombstone publication. A repeated DELETE
    // is an honest 404 and must not synthesize another publication.
    const retry = await call('DELETE', `${base}/teams/${team}/workers/${victim}`)
    expect(retry.status).toBe(200)
    expect(await revisionCount()).toBe(before + 1)
    const repeated = await call('DELETE', `${base}/teams/${team}/workers/${victim}`)
    expect(repeated.status).toBe(404)
    expect(await revisionCount()).toBe(before + 1)
  })

  it('publishes when a worker is deleted', async () => {
    const before = await revisionCount()
    const res = await call('DELETE', `${base}/teams/${team}/workers/${worker}`)
    expect(res.status).toBe(200)
    expect(res.body.data.revision).toEqual(expect.any(Number))
    const pubs = await call('GET', `${base}/publications`)
    expect(pubs.body.data.publications[0].cause).toBe('DELETE')
    expect(await revisionCount()).toBe(before + 1)
  })
})
