/* eslint-disable @typescript-eslint/no-explicit-any -- JSON assertions in this e2e test */
/**
 * Browser Run management surface: CF-style singleton browser binding edits,
 * platform-runner provisioning, quick-action op admission/scope and redacted
 * run inventory. Requires DATABASE_URL; skipped otherwise.
 */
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
const TOKEN = 'browser-run-token-0123456789'
const sha256 = (b: Uint8Array | string) => createHash('sha256').update(b).digest('hex')

class MemoryBundles implements BundleStore {
  readonly objects = new Map<string, Uint8Array>()
  async put(key: string, body: Uint8Array) {
    this.objects.set(key.slice(key.lastIndexOf('/') + 1), body)
    return { key, sha256: sha256(body) }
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

maybe('browser-run management API', () => {
  let pool: Pool
  let store: ReturnType<typeof createPlaneStore>
  let app: ReturnType<typeof createApp>
  const suffix = Math.random().toString(16).slice(2, 10)
  const cell = `br-${suffix}`
  const team = `team-${suffix}`
  const worker = 'browser-app'
  const runner = 'sys-browser-run-runner'
  const base = `/api/v1/cells/${cell}`
  const json = { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' }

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
      signing: resolvePlaneSigningKey('browser-run-signing-secret-0123456789abcdef'),
      secrets: createSecretsCipher('browser-run-secrets-key-0001'),
    })
    await pool.query(
      'insert into plane_cells (cell_id, cluster_id) values ($1,$1) on conflict (cell_id) do nothing',
      [cell]
    )
    await pool.query(
      'insert into plane_cell_tokens (cell_id, token_hash) values ($1,$2) on conflict (cell_id) do nothing',
      [cell, sha256(TOKEN)]
    )
    expect((await call('POST', '/api/v1/cells', { cellId: cell })).status).toBe(201)
    expect((await call('POST', '/api/v1/teams', { teamId: team, name: 'BR' })).status).toBe(201)
  })
  afterAll(async () => {
    await pool.end()
  })

  async function call(method: string, path: string, body?: unknown, headers = json) {
    const res = await app.request(path, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
    })
    const text = await res.text()
    return { status: res.status, body: text ? JSON.parse(text) : null }
  }

  async function deploySource(name: string, extra: Record<string, unknown> = {}) {
    return call('POST', `${base}/teams/${team}/workers/${name}/deploy-source`, {
      modules: [
        {
          name: 'main.js',
          type: 'esModule',
          text: 'export default { fetch() { return new Response("ok") } }\n',
        },
      ],
      ...extra,
    })
  }

  it('clones the serving version for upsert/rename/remove and aggregates the overview', async () => {
    await store.recordCellCapabilities(cell, { assets: true, cron: true, browser: true })
    expect((await call('POST', `${base}/workers`, { teamId: team, name: worker })).status).toBe(201)
    const deployed = await deploySource(worker, { vars: { KEEP_ME: 'yes' } })
    expect(deployed.status, JSON.stringify(deployed.body)).toBe(201)
    const originalVersion = deployed.body.data.version.versionId

    const attached = await call('POST', `${base}/teams/${team}/workers/${worker}/browser-binding`, {
      action: 'upsert',
      name: 'BROWSER',
    })
    expect(attached.status, JSON.stringify(attached.body)).toBe(201)
    expect(attached.body.data.browserBinding).toMatchObject({
      name: 'BROWSER',
      type: 'BROWSER',
      resourceId: 'browser',
    })
    expect(attached.body.data.activated).toBe(true)
    expect(typeof attached.body.data.revision).toBe('number')
    expect(attached.body.data.version.versionId).not.toBe(originalVersion)
    expect(attached.body.data.version.varValues).toMatchObject({ KEEP_ME: 'yes' })

    const detail = await call('GET', `${base}/teams/${team}/workers/${worker}`)
    expect(detail.body.data.bindings).toContainEqual(
      expect.objectContaining({ name: 'BROWSER', type: 'BROWSER' })
    )
    const overview = await call('GET', `${base}/browser-run`)
    expect(overview.status).toBe(200)
    expect(overview.body.data).toMatchObject({
      capability: true,
      runnerName: runner,
      totals: { workers: 1, bindings: 1 },
    })
    expect(overview.body.data.support.quickActions.status).toBe('unsupported')

    const repeated = await call('POST', `${base}/teams/${team}/workers/${worker}/browser-binding`, {
      action: 'upsert',
      name: 'BROWSER',
    })
    expect(repeated.status).toBe(200)
    expect(repeated.body.data.changed).toBe(false)
    expect(repeated.body.data.revision).toBeNull()

    const renamed = await call('POST', `${base}/teams/${team}/workers/${worker}/browser-binding`, {
      action: 'upsert',
      name: 'BROWSER_ALT',
    })
    expect(renamed.status).toBe(201)
    expect(
      renamed.body.data.version.bindings.filter((binding: any) => binding.type === 'BROWSER')
    ).toHaveLength(1)

    const removed = await call('POST', `${base}/teams/${team}/workers/${worker}/browser-binding`, {
      action: 'remove',
    })
    expect([200, 201]).toContain(removed.status)
    expect(
      removed.body.data.version.bindings.some((binding: any) => binding.type === 'BROWSER')
    ).toBe(false)
  })

  it('provisions the system runner, enforces browser-run op scope and redacts tokens after ack', async () => {
    await store.recordCellCapabilities(cell, {
      assets: true,
      cron: true,
      browser: true,
      browserRun: true,
    })
    const provisioned = await call('POST', `${base}/teams/${team}/browser-run/runner`)
    expect(provisioned.status, JSON.stringify(provisioned.body)).toBe(200)
    expect(provisioned.body.data).toMatchObject({
      name: runner,
      actions: ['content', 'screenshot', 'pdf'],
    })
    expect(provisioned.body.data.host).toMatch(/^br-[0-9a-f]{16}\.browser-run\.internal$/)

    const detail = await call('GET', `${base}/teams/${team}/workers/${runner}`)
    expect(detail.status).toBe(200)
    expect(detail.body.data.bindings).toContainEqual(
      expect.objectContaining({ name: 'BROWSER', type: 'BROWSER', resourceId: 'browser' })
    )
    expect(detail.body.data.secretKeys).toContain('BROWSER_RUN_TOKEN')
    expect(JSON.stringify(detail.body.data.vars)).not.toContain('BROWSER_RUN_TOKEN')

    const keyCreated = await call('POST', '/api/v1/api-keys', {
      label: 'browser runner',
      scopes: ['browser-run:write'],
    })
    expect(keyCreated.status).toBe(201)
    const scoped = {
      authorization: `Bearer ${keyCreated.body.data.key.token}`,
      'content-type': 'application/json',
    }
    const workersOnlyCreated = await call('POST', '/api/v1/api-keys', {
      label: 'workers only',
      scopes: ['workers:write'],
    })
    const workersOnly = {
      authorization: `Bearer ${workersOnlyCreated.body.data.key.token}`,
      'content-type': 'application/json',
    }

    expect(
      (
        await call(
          'POST',
          `${base}/teams/${team}/browser-run/quick-actions/content`,
          { input: { html: '<h1>Hello</h1>' } },
          workersOnly
        )
      ).status
    ).toBe(403)
    const started = await call(
      'POST',
      `${base}/teams/${team}/browser-run/quick-actions/content`,
      { input: { html: '<h1>Hello</h1>' } },
      scoped
    )
    expect(started.status, JSON.stringify(started.body)).toBe(202)
    const [op] = await pool
      .query('select * from plane_cell_ops where id=$1', [started.body.data.opId])
      .then((r) => r.rows)
    expect(op).toMatchObject({
      cell_id: cell,
      worker_id: `${team}:${runner}`,
      kind: 'BROWSER_RUN',
      status: 'PENDING',
    })
    expect(op.payload).toMatchObject({
      host: provisioned.body.data.host,
      action: 'content',
      input: { html: '<h1>Hello</h1>' },
    })
    expect(String(op.payload.token).length).toBeGreaterThanOrEqual(32)

    const ack = await app.request(`/api/internal/clusters/${cell}/vrt/cell-ops/ack`, {
      method: 'POST',
      headers: json,
      body: JSON.stringify({
        acks: [
          {
            seq: Number(op.seq),
            status: 'DONE',
            result: {
              ok: true,
              action: 'content',
              contentType: 'text/html',
              encoding: 'utf8',
              body: '<h1>Hello</h1>',
            },
          },
        ],
      }),
    })
    expect(ack.status).toBe(200)
    const [afterAck] = await pool
      .query('select payload from plane_cell_ops where id=$1', [started.body.data.opId])
      .then((r) => r.rows)
    expect(afterAck.payload.token).toBeUndefined()

    const completed = await call('GET', `${base}/ops/${started.body.data.opId}`, undefined, scoped)
    expect(completed.status).toBe(200)
    expect(completed.body.data.op.status).toBe('DONE')
    const runs = await call('GET', `${base}/teams/${team}/browser-run/runs`)
    expect(runs.status).toBe(200)
    expect(runs.body.data.runs[0]).toMatchObject({
      id: started.body.data.opId,
      status: 'DONE',
      action: 'content',
      input: { type: 'html', bytes: 14 },
      result: { contentType: 'text/html', encoding: 'utf8' },
    })
    expect(JSON.stringify(runs.body.data.runs[0])).not.toContain('<h1>Hello</h1>')
  })

  it('rejects multiple browser bindings and fails closed without the browser capability', async () => {
    const multi = 'multi-browser'
    expect((await call('POST', `${base}/workers`, { teamId: team, name: multi })).status).toBe(201)
    const rejected = await deploySource(multi, {
      bindings: [
        { name: 'BROWSER', type: 'BROWSER', resourceId: 'browser' },
        { name: 'BROWSER_TWO', type: 'BROWSER', resourceId: 'browser' },
      ],
    })
    expect(rejected.status).toBe(400)
    expect(rejected.body.error.message).toContain('Only one BROWSER binding')

    const noCapWorker = 'no-cap'
    expect(
      (await call('POST', `${base}/workers`, { teamId: team, name: noCapWorker })).status
    ).toBe(201)
    expect((await deploySource(noCapWorker)).status).toBe(201)
    await store.recordCellCapabilities(cell, { assets: true, cron: true, browser: false })
    const noCap = await call(
      'POST',
      `${base}/teams/${team}/workers/${noCapWorker}/browser-binding`,
      {
        action: 'upsert',
      }
    )
    expect(noCap.status).toBe(409)
    expect(noCap.body.error.message).toContain('browser')
    await store.recordCellCapabilities(cell, {
      assets: true,
      cron: true,
      browser: true,
      browserRun: true,
    })
  })
})
