/* eslint-disable @typescript-eslint/no-explicit-any -- JSON assertions in this e2e test */
/**
 * Worker labels e2e: label validation, set/remove idempotency, list filtering,
 * audit before/after, scope enforcement, desired-state isolation and labels
 * surviving a relocation between cells.
 */
import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { Pool } from 'pg'
import { bundleKeyFor, type BundleStore } from 'openflare-control'
import { createApp } from './routes.js'
import { createSecretsCipher } from './secretsCipher.js'
import { createPlaneStore } from './store.js'
import { resolvePlaneSigningKey } from './signing.js'
import { testMetricsStore } from './metrics/testing.js'

const url = process.env.DATABASE_URL
const maybe = url ? describe : describe.skip
const TOKEN = 'worker-labels-token'
const sha256 = (b: Uint8Array) => createHash('sha256').update(b).digest('hex')

class MemoryBundles implements BundleStore {
  readonly objects = new Map<string, Uint8Array>()
  async put(key: string, body: Uint8Array) {
    const digest = sha256(body)
    this.objects.set(key.slice(key.lastIndexOf('/') + 1), body)
    return { key: key ?? bundleKeyFor(digest), sha256: digest }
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
  async has(key: string) {
    return this.objects.has(key.slice(key.lastIndexOf('/') + 1))
  }
}

maybe('worker labels e2e', () => {
  let pool: Pool
  let app: ReturnType<typeof createApp>
  const suffix = `${Date.now()}-${Math.floor(Math.random() * 1e6)}`
  const cell = `labels-${suffix}`
  const otherCell = `labels-other-${suffix}`
  const team = `team-${suffix}`
  const worker = 'labelled'
  const secondWorker = 'other'
  const id = `${team}:${worker}`
  const auth = { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' }
  const json = auth

  async function call(
    method: string,
    path: string,
    body?: unknown,
    headers: Record<string, string> = json
  ): Promise<any> {
    const res = await app.request(path, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
    })
    const text = await res.text()
    return { status: res.status, body: text ? JSON.parse(text) : null }
  }

  const labelsPath = (workerId: string) => `/api/v1/workers/${encodeURIComponent(workerId)}/labels`
  const listPath = (cellId: string, query: string = '') =>
    `/api/v1/cells/${cellId}/workers?teamId=${team}${query}`

  beforeAll(async () => {
    pool = new Pool({ connectionString: url })
    await pool.query(await readFile(new URL('./schema.sql', import.meta.url), 'utf8'))
    app = createApp({
      metrics: testMetricsStore(),
      store: createPlaneStore(pool),
      pool,
      bundleStore: new MemoryBundles(),
      adminToken: TOKEN,
      signing: resolvePlaneSigningKey('worker-labels-signing-secret-0123456789abcdef'),
      secrets: createSecretsCipher('worker-labels-secrets-key-0123456789'),
      activationAckTimeoutMs: 0,
    })
    expect((await call('POST', '/api/v1/cells', { cellId: cell })).status).toBe(201)
    expect((await call('POST', '/api/v1/cells', { cellId: otherCell })).status).toBe(201)
    expect((await call('POST', '/api/v1/teams', { teamId: team, name: 'Labels E2E' })).status).toBe(
      201
    )
    expect(
      (await call('POST', `/api/v1/cells/${cell}/workers`, { teamId: team, name: worker })).status
    ).toBe(201)
    expect(
      (await call('POST', `/api/v1/cells/${cell}/workers`, { teamId: team, name: secondWorker }))
        .status
    ).toBe(201)
    await pool.query(
      `insert into plane_cell_tokens (cell_id, token_hash) values ($1,$2)
         on conflict (cell_id) do update set token_hash=excluded.token_hash`,
      [cell, createHash('sha256').update(TOKEN).digest('hex')]
    )
  })

  afterAll(async () => {
    await pool.end()
  })

  it('sets, removes and filters labels, audits before/after and survives a cell move', async () => {
    const initial = await call('GET', `/api/v1/cells/${cell}/teams/${team}/workers/${worker}`)
    expect(initial.status).toBe(200)
    expect(initial.body.data.worker.labels).toEqual({})

    const set = await call('PATCH', labelsPath(id), {
      set: { 'app.example.com/tier': 'critical', env: 'prod' },
    })
    expect(set.status).toBe(200)
    expect(set.body.data.labels).toEqual({ env: 'prod', 'app.example.com/tier': 'critical' })
    expect(set.body.data.worker.labels).toEqual(set.body.data.labels)

    // Idempotent replay (with the literal `team:name` id in the path)
    // produces the same map and a before==after audit record.
    const replay = await call('PATCH', `/api/v1/workers/${id}/labels`, {
      set: { env: 'prod' },
    })
    expect(replay.status).toBe(200)
    expect(replay.body.data.labels).toEqual(set.body.data.labels)
    const auditRows = (
      await pool.query(
        `select action, details, resource_kind, resource_id from plane_audit_events
          where action='worker.labels.updated' and resource_id=$1 order by id`,
        [id]
      )
    ).rows
    expect(auditRows).toHaveLength(2)
    expect(auditRows[0]).toMatchObject({
      action: 'worker.labels.updated',
      resource_kind: 'worker',
      resource_id: id,
    })
    expect(auditRows[0].details).toMatchObject({
      before: {},
      after: { env: 'prod', 'app.example.com/tier': 'critical' },
    })
    expect(auditRows[1].details.before).toEqual(auditRows[0].details.after)
    expect(auditRows[1].details.after).toEqual(auditRows[0].details.after)

    await call('PATCH', labelsPath(`${team}:${secondWorker}`), {
      set: { env: 'staging', tier: 'low' },
    })

    const byEnv = await call('GET', listPath(cell, '&label=env=prod'))
    expect(byEnv.status).toBe(200)
    expect(byEnv.body.data.workers.map((w: any) => w.name)).toEqual([worker])
    expect(byEnv.body.data.workers[0].labels).toEqual({
      env: 'prod',
      'app.example.com/tier': 'critical',
    })
    const combined = await call(
      'GET',
      listPath(cell, '&label=env=prod&label=app.example.com/tier=critical')
    )
    expect(combined.status).toBe(200)
    expect(combined.body.data.workers.map((w: any) => w.name)).toEqual([worker])
    const none = await call('GET', listPath(cell, '&label=env=prod&label=tier=low'))
    expect(none.status).toBe(200)
    expect(none.body.data.workers).toEqual([])

    // The member identity list also carries labels and honors the same filter.
    const login = `labels${suffix.replace(/[^a-z0-9]/g, '').slice(-8)}`
    const member = await call('POST', '/api/v1/members', { login, teamId: team, role: 'viewer' })
    expect(member.status).toBe(201)
    const identity = await call('GET', '/api/v1/identity/workers?label=env=prod', undefined, {
      authorization: `Bearer ${member.body.data.credential}`,
    })
    expect(identity.status).toBe(200)
    expect(identity.body.data.workers).toEqual([
      {
        workerId: id,
        name: worker,
        cellId: cell,
        teamId: team,
        role: 'viewer',
        labels: { env: 'prod', 'app.example.com/tier': 'critical' },
      },
    ])

    const removed = await call('PATCH', labelsPath(id), { remove: ['env'] })
    expect(removed.status).toBe(200)
    expect(removed.body.data.labels).toEqual({ 'app.example.com/tier': 'critical' })
    const removeAudit = (
      await pool.query(
        `select details from plane_audit_events
          where action='worker.labels.updated' and resource_id=$1 order by id desc limit 1`,
        [id]
      )
    ).rows[0]
    expect(removeAudit.details).toMatchObject({
      before: { env: 'prod', 'app.example.com/tier': 'critical' },
      after: { 'app.example.com/tier': 'critical' },
    })
    expect((await call('GET', listPath(cell, '&label=env=prod'))).body.data.workers).toEqual([])
    expect(
      (
        await call('GET', listPath(cell, '&label=app.example.com/tier=critical'))
      ).body.data.workers.map((w: any) => w.name)
    ).toEqual([worker])

    // Labels are plane metadata: an active Worker's desired envelope carries none.
    const bundle = new TextEncoder().encode('export default { fetch: () => new Response("ok") }')
    const digest = sha256(bundle)
    expect(
      (
        await app.request(`/api/v1/cells/${cell}/bundles/${digest}`, {
          method: 'PUT',
          headers: auth,
          body: bundle,
        })
      ).status
    ).toBe(201)
    expect(
      (
        await call('POST', `/api/v1/cells/${cell}/teams/${team}/workers/${worker}/deploy`, {
          versionId: `v1-${suffix}`,
          bundleSha256: digest,
          bundleBytes: bundle.byteLength,
          compatibilityDate: '2025-01-01',
          vars: {},
          bindings: [],
          activate: true,
          publish: true,
        })
      ).status
    ).toBe(201)
    const desired = await app.request(`/api/internal/clusters/${cell}/of/desired`, {
      headers: auth,
    })
    expect(desired.status).toBe(200)
    const desiredText = await desired.text()
    expect(desiredText).not.toContain('app.example.com/tier')
    expect(desiredText).not.toContain('"labels"')

    // A move between cells (updating cluster_id, the placement history trigger
    // records the move) keeps the Worker row's labels intact.
    await pool.query('update plane_workers set cluster_id=$2 where id=$1', [id, otherCell])
    const movedDetail = await call(
      'GET',
      `/api/v1/cells/${otherCell}/teams/${team}/workers/${worker}`
    )
    expect(movedDetail.status).toBe(200)
    expect(movedDetail.body.data.worker.labels).toEqual({ 'app.example.com/tier': 'critical' })
    expect((await call('GET', listPath(cell))).body.data.workers.map((w: any) => w.name)).toEqual([
      secondWorker,
    ])
    const movedList = await call('GET', listPath(otherCell, '&label=app.example.com/tier=critical'))
    expect(movedList.body.data.workers.map((w: any) => w.name)).toEqual([worker])
    expect(movedList.body.data.workers[0].labels).toEqual({ 'app.example.com/tier': 'critical' })
  })

  it('rejects invalid keys and values with 400 naming the offending key', async () => {
    const rejected = 'rejected'
    expect(
      (await call('POST', `/api/v1/cells/${otherCell}/workers`, { teamId: team, name: rejected }))
        .status
    ).toBe(201)
    const rejectedId = `${team}:${rejected}`
    const badKey = await call('PATCH', labelsPath(rejectedId), { set: { 'Bad Key': 'v' } })
    expect(badKey.status).toBe(400)
    expect(badKey.body.error.message).toContain('Bad Key')
    const badValue = await call('PATCH', labelsPath(rejectedId), { set: { env: 'has space' } })
    expect(badValue.status).toBe(400)
    expect(badValue.body.error.message).toContain('env')
    const reserved = await call('PATCH', labelsPath(rejectedId), {
      set: { 'openflare.app/system': 'x' },
    })
    expect(reserved.status).toBe(400)
    expect(reserved.body.error.message).toContain('openflare.app/system')
    const tooMany = Object.fromEntries(
      Array.from({ length: 33 }, (_, index) => [`label-${index}`, 'value'])
    )
    const limit = await call('PATCH', labelsPath(rejectedId), { set: tooMany })
    expect(limit.status).toBe(400)

    const badFilter = await call('GET', listPath(cell, '&label=Bad=value'))
    expect(badFilter.status).toBe(400)
    expect(badFilter.body.error.message).toContain('Bad')
    // Rejected patches leave the stored labels untouched.
    const unchanged = await call(
      'GET',
      `/api/v1/cells/${otherCell}/teams/${team}/workers/${rejected}`
    )
    expect(unchanged.body.data.worker.labels).toEqual({})
  })

  it('requires workers:write for PATCH and admits list reads with workers:read', async () => {
    const created = await call('POST', '/api/v1/api-keys', {
      label: `labels reader ${suffix}`,
      scopes: ['workers:read'],
    })
    expect(created.status).toBe(201)
    const keyAuth = {
      authorization: `Bearer ${created.body.data.key.token}`,
      'content-type': 'application/json',
    }
    const denied = await call('PATCH', labelsPath(id), { set: { tier: 'high' } }, keyAuth)
    expect(denied.status).toBe(403)
    expect(denied.body.error.code).toBe('OF_API_KEY_SCOPE')
    const list = await call('GET', listPath(otherCell), undefined, keyAuth)
    expect(list.status).toBe(200)
  })
})
