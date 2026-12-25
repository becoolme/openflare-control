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
import {
  BROWSER_RUN_ARTIFACT_BYTES_HEADER,
  BROWSER_RUN_ARTIFACT_CONTENT_TYPE_HEADER,
  BROWSER_RUN_ARTIFACT_SHA256_HEADER,
  MemoryBrowserRunArtifactStore,
} from './browserRunArtifacts.js'
import { secretContexts } from './secretContexts.js'
import { databaseNow } from './testing/databaseNow.js'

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
  let artifactStore: MemoryBrowserRunArtifactStore
  const secrets = createSecretsCipher('browser-run-secrets-key-0001')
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
    artifactStore = new MemoryBrowserRunArtifactStore()
    app = createApp({
      metrics: testMetricsStore(),
      store,
      pool,
      bundleStore: new MemoryBundles(),
      adminToken: TOKEN,
      signing: resolvePlaneSigningKey('browser-run-signing-secret-0123456789abcdef'),
      secrets,
      activationAckTimeoutMs: 0,
      browserRunArtifactStore: artifactStore,
      browserRunDnsLookup: async (hostname) => {
        if (hostname === 'private-resolution.example.com') {
          return [{ address: '10.0.0.8', family: 4 }]
        }
        throw new Error(`unexpected Browser Run test lookup: ${hostname}`)
      },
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

  async function deploySource(name: string, extra: Record<string, unknown> = {}, cellBase = base) {
    return call('POST', `${cellBase}/teams/${team}/workers/${name}/deploy-source`, {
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
    expect(attached.body.data.version.rowId).toBe(attached.body.data.version.id)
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

  it('snapshots current text vars for attach, rename and removal while rollback keeps its own snapshot', async () => {
    const isolatedCell = `br-vars-${suffix}`
    const isolatedBase = `/api/v1/cells/${isolatedCell}`
    expect((await call('POST', '/api/v1/cells', { cellId: isolatedCell })).status).toBe(201)
    await store.recordCellCapabilities(isolatedCell, {
      assets: true,
      cron: true,
      browser: true,
      jsonBindings: true,
    })
    const name = `browser-vars-${suffix}`
    expect((await call('POST', `${isolatedBase}/workers`, { teamId: team, name })).status).toBe(201)
    const deployed = await deploySource(
      name,
      {
        vars: {
          KEEP_ME: 'yes',
          ATTACH_DELETE: 'attach',
          RENAME_DELETE: 'rename',
          REMOVE_DELETE: 'remove',
          JSON_CFG: { enabled: true },
        },
      },
      isolatedBase
    )
    expect(deployed.status, JSON.stringify(deployed.body)).toBe(201)
    const originalVersion = deployed.body.data.version.versionId
    const path = `${isolatedBase}/teams/${team}/workers/${name}`
    const varRows = (values: Record<string, string>) =>
      Object.entries(values)
        .sort(([left], [right]) => left.localeCompare(right))
        .map(([key, value]) => ({ key, value }))
    const expectLiveVars = async (values: Record<string, string>) => {
      const live = await call('GET', `${path}/vars`)
      expect(live.status, JSON.stringify(live.body)).toBe(200)
      expect(live.body.data.vars).toEqual(varRows(values))
    }

    expect((await call('PUT', `${path}/vars/KEEP_ME`, { value: 'edited' })).status).toBe(200)
    expect((await call('DELETE', `${path}/vars/ATTACH_DELETE`)).status).toBe(200)
    const beforeAttach = { KEEP_ME: 'edited', RENAME_DELETE: 'rename', REMOVE_DELETE: 'remove' }
    await expectLiveVars(beforeAttach)

    const attached = await call('POST', `${path}/browser-binding`, {
      action: 'upsert',
      name: 'BROWSER',
    })
    expect(attached.status, JSON.stringify(attached.body)).toBe(201)
    expect(attached.body.data.version.varValues).toEqual(beforeAttach)
    expect(attached.body.data.version.jsonVars).toEqual({ JSON_CFG: { enabled: true } })
    await expectLiveVars(beforeAttach)

    expect((await call('PUT', `${path}/vars/KEEP_ME`, { value: 'renamed' })).status).toBe(200)
    expect((await call('DELETE', `${path}/vars/RENAME_DELETE`)).status).toBe(200)
    const beforeRename = { KEEP_ME: 'renamed', REMOVE_DELETE: 'remove' }
    await expectLiveVars(beforeRename)
    const renamed = await call('POST', `${path}/browser-binding`, {
      action: 'upsert',
      name: 'BROWSER_ALT',
    })
    expect(renamed.status, JSON.stringify(renamed.body)).toBe(201)
    expect(renamed.body.data.version.varValues).toEqual(beforeRename)
    expect(renamed.body.data.version.jsonVars).toEqual({ JSON_CFG: { enabled: true } })
    await expectLiveVars(beforeRename)

    expect((await call('PUT', `${path}/vars/KEEP_ME`, { value: 'removed' })).status).toBe(200)
    expect((await call('DELETE', `${path}/vars/REMOVE_DELETE`)).status).toBe(200)
    const beforeRemove = { KEEP_ME: 'removed' }
    await expectLiveVars(beforeRemove)
    const removed = await call('POST', `${path}/browser-binding`, { action: 'remove' })
    expect(removed.status, JSON.stringify(removed.body)).toBe(201)
    expect(removed.body.data.version.varValues).toEqual(beforeRemove)
    expect(removed.body.data.version.jsonVars).toEqual({ JSON_CFG: { enabled: true } })
    expect(
      removed.body.data.version.bindings.some((binding: any) => binding.type === 'BROWSER')
    ).toBe(false)
    await expectLiveVars(beforeRemove)

    const rollback = await call('POST', `${path}/versions/${originalVersion}/activate`, {})
    expect(rollback.status, JSON.stringify(rollback.body)).toBe(202)
    await expectLiveVars({
      KEEP_ME: 'yes',
      ATTACH_DELETE: 'attach',
      RENAME_DELETE: 'rename',
      REMOVE_DELETE: 'remove',
    })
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

    const browserRunOpCount = async () =>
      Number(
        (
          await pool.query(
            "select count(*)::int as count from plane_cell_ops where cell_id=$1 and kind='BROWSER_RUN'",
            [cell]
          )
        ).rows[0].count
      )
    const opsBeforeEgressRejections = await browserRunOpCount()
    const runnerVersion = await pool.query(
      'select bundle_sha256 from plane_versions where worker_id=$1 and version_id=(select active_version_id from plane_workers where id=$1)',
      [`${team}:${runner}`]
    )
    const originalRunnerDigest = String(runnerVersion.rows[0].bundle_sha256)
    await pool.query('update plane_versions set bundle_sha256=$1 where worker_id=$2', [
      'stale-runner-bundle',
      `${team}:${runner}`,
    ])
    try {
      const outdated = await call(
        'POST',
        `${base}/teams/${team}/browser-run/quick-actions/content`,
        { input: { html: '<h1>Hello</h1>' } },
        scoped
      )
      expect(outdated.status, JSON.stringify(outdated.body)).toBe(409)
      expect(outdated.body.error.message).toContain('outdated; reprovision')
      expect(await browserRunOpCount()).toBe(opsBeforeEgressRejections)
    } finally {
      await pool.query('update plane_versions set bundle_sha256=$1 where worker_id=$2', [
        originalRunnerDigest,
        `${team}:${runner}`,
      ])
    }

    for (const [blockedUrl, expectedMessage] of [
      ['http://127.0.0.1:8787/internal', 'host is blocked by the egress policy'],
      ['http://10.0.0.8/internal', 'host is blocked by the egress policy'],
      ['http://[fd00:ec2::254]/metadata', 'host is blocked by the egress policy'],
      ['http://169.254.169.254/latest/meta-data', 'host is blocked by the egress policy'],
      ['http://service.internal/', 'host is blocked by the egress policy'],
      ['http://of-sql.openflare.svc:8082/', 'host is blocked by the egress policy'],
      ['http://node-service/', 'host is blocked by the egress policy'],
      ['https://private-resolution.example.com/', 'resolve only to public addresses'],
    ] as const) {
      const blocked = await call(
        'POST',
        `${base}/teams/${team}/browser-run/quick-actions/content`,
        { input: { url: blockedUrl } },
        scoped
      )
      expect(blocked.status, `${blockedUrl}: ${JSON.stringify(blocked.body)}`).toBe(400)
      expect(blocked.body.error.message, blockedUrl).toContain(expectedMessage)
    }
    expect(await browserRunOpCount()).toBe(opsBeforeEgressRejections)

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
    const tooLate = await call(
      'POST',
      `${base}/teams/${team}/browser-run/quick-actions/content`,
      {
        input: { html: '<h1>Hello</h1>' },
        expiresAt: Math.floor(Date.now() / 1000) + 3600,
      },
      scoped
    )
    expect(tooLate.status).toBe(400)
    expect(tooLate.body.error.message).toContain('expiresAt')
    const started = await call(
      'POST',
      `${base}/teams/${team}/browser-run/quick-actions/content`,
      { input: { html: '<h1>Hello</h1>' } },
      scoped
    )
    expect(started.status, JSON.stringify(started.body)).toBe(202)
    expect(started.body.data.statusUrl).toBe(`/api/v1/cells/${cell}/ops/${started.body.data.opId}`)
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
    const [runnerSecret] = await pool
      .query('select value from plane_secrets where worker_id=$1 and key=$2', [
        `${team}:${runner}`,
        'BROWSER_RUN_TOKEN',
      ])
      .then((r) => r.rows)
    const runnerToken = secrets.decrypt(
      String(runnerSecret.value),
      secretContexts.workerSecret(`${team}:${runner}`, 'BROWSER_RUN_TOKEN')
    )
    expect(op.payload.token).toMatch(/^enc:v2:/)
    expect(op.payload.token).not.toBe(runnerToken)
    expect(JSON.stringify(op.payload)).not.toContain(runnerToken)

    // The loopback cell executor still receives the plaintext token, but only
    // from the authenticated pull response, never from the stored row.
    const delivered = await app.request(`/api/internal/clusters/${cell}/of/cell-ops`, {
      headers: json,
    })
    expect(delivered.status).toBe(200)
    const deliveredOp = (await delivered.json()).data.ops.find(
      (item: any) => item.id === started.body.data.opId
    )
    expect(deliveredOp.payload.token).toBe(runnerToken)

    const ack = await app.request(`/api/internal/clusters/${cell}/of/cell-ops/ack`, {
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

    const completed = await call('GET', started.body.data.statusUrl, undefined, scoped)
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

  it('scrubs a sealed runner token from an expired pending op on the next retention pass', async () => {
    const [runnerSecret] = await pool
      .query('select value from plane_secrets where worker_id=$1 and key=$2', [
        `${team}:${runner}`,
        'BROWSER_RUN_TOKEN',
      ])
      .then((r) => r.rows)
    const runnerToken = secrets.decrypt(
      String(runnerSecret.value),
      secretContexts.workerSecret(`${team}:${runner}`, 'BROWSER_RUN_TOKEN')
    )
    const opId = `expired-${suffix}`
    await pool.query(
      `insert into plane_cell_ops (id, cell_id, worker_id, resource_key, kind, payload, expires_at)
       values ($1,$2,$3,$4,'BROWSER_RUN',$5, now() - interval '1 minute')`,
      [
        opId,
        cell,
        `${team}:${runner}`,
        'br-expired.browser-run.internal',
        {
          host: 'br-expired.browser-run.internal',
          action: 'content',
          input: { html: '<h1>stale</h1>' },
          token: secrets.encrypt(runnerToken, secretContexts.browserRunToken(opId)),
        },
      ]
    )

    // opsRetentionDays=0 disables row deletion, so the scrub must be
    // independent of the configured terminal-op window.
    const pruned = await call('POST', '/api/v1/maintenance/prune', {
      opsRetentionDays: 0,
      logRetentionDays: 0,
    })
    expect(pruned.status, JSON.stringify(pruned.body)).toBe(200)
    expect(pruned.body.data.browserRunTokensScrubbed).toBeGreaterThanOrEqual(1)

    const [stored] = await pool
      .query('select payload from plane_cell_ops where id=$1', [opId])
      .then((r) => r.rows)
    expect(stored).toBeDefined()
    expect(stored.payload.token).toBeUndefined()
    expect(JSON.stringify(stored.payload)).not.toContain(runnerToken)
    expect(stored.payload).toMatchObject({
      action: 'content',
      host: 'br-expired.browser-run.internal',
    })
  })

  it('stores large outputs as digest-checked artifacts and serves only authorized references', async () => {
    const keyCreated = await call('POST', '/api/v1/api-keys', {
      label: 'browser artifact writer',
      scopes: ['browser-run:write'],
    })
    const readKeyCreated = await call('POST', '/api/v1/api-keys', {
      label: 'browser artifact reader',
      scopes: ['browser-run:read'],
    })
    expect(keyCreated.status).toBe(201)
    expect(readKeyCreated.status).toBe(201)
    const scoped = {
      authorization: `Bearer ${keyCreated.body.data.key.token}`,
      'content-type': 'application/json',
    }
    const readScoped = {
      authorization: `Bearer ${readKeyCreated.body.data.key.token}`,
      'content-type': 'application/json',
    }
    const started = await call(
      'POST',
      `${base}/teams/${team}/browser-run/quick-actions/screenshot`,
      { input: { html: '<h1>large</h1>' } },
      scoped
    )
    expect(started.status, JSON.stringify(started.body)).toBe(202)
    const opId = started.body.data.opId
    const [op] = await pool
      .query('select * from plane_cell_ops where id=$1', [opId])
      .then((r) => r.rows)
    const bytes = Uint8Array.from({ length: 4096 }, (_, i) => (i * 31) % 251)
    const digest = sha256(bytes)
    const uploadHeaders = {
      authorization: `Bearer ${TOKEN}`,
      [BROWSER_RUN_ARTIFACT_SHA256_HEADER]: digest,
      [BROWSER_RUN_ARTIFACT_BYTES_HEADER]: String(bytes.byteLength),
      [BROWSER_RUN_ARTIFACT_CONTENT_TYPE_HEADER]: 'image/png',
    }
    const upload = await app.request(
      `/api/internal/clusters/${cell}/of/browser-run-artifacts/${opId}`,
      { method: 'PUT', headers: uploadHeaders, body: bytes }
    )
    expect(upload.status, await upload.text()).toBe(200)

    const badDigestUpload = await app.request(
      `/api/internal/clusters/${cell}/of/browser-run-artifacts/${opId}`,
      {
        method: 'PUT',
        headers: { ...uploadHeaders, [BROWSER_RUN_ARTIFACT_SHA256_HEADER]: '0'.repeat(64) },
        body: bytes,
      }
    )
    expect(badDigestUpload.status).toBe(400)

    const reference = {
      ok: true,
      action: 'screenshot',
      contentType: 'image/png',
      encoding: 'artifact',
      bodyBytes: bytes.byteLength,
      bodySha256: digest,
      bodyRef: { kind: 'plane-browser-run-artifact', opId },
    }
    const ack = await app.request(`/api/internal/clusters/${cell}/of/cell-ops/ack`, {
      method: 'POST',
      headers: json,
      body: JSON.stringify({ acks: [{ seq: Number(op.seq), status: 'DONE', result: reference }] }),
    })
    expect(ack.status).toBe(200)
    const [stored] = await pool
      .query('select result from plane_cell_ops where id=$1', [opId])
      .then((r) => r.rows)
    expect(stored.result).toMatchObject({ encoding: 'artifact', bodyBytes: bytes.byteLength })
    expect(stored.result.body).toBeUndefined()

    const downloaded = await app.request(
      `${base}/teams/${team}/browser-run/runs/${opId}/artifact`,
      { headers: readScoped }
    )
    expect(downloaded.status).toBe(200)
    expect(downloaded.headers.get('content-type')).toBe('image/png')
    expect(downloaded.headers.get('cache-control')).toBe('no-store')
    expect(downloaded.headers.get('x-content-type-options')).toBe('nosniff')
    expect(downloaded.headers.get('content-disposition')).toContain('attachment')
    expect(new Uint8Array(await downloaded.arrayBuffer())).toEqual(bytes)

    const runs = await call('GET', `${base}/teams/${team}/browser-run/runs`)
    const item = runs.body.data.runs.find((run: any) => run.id === opId)
    expect(item.result).toMatchObject({
      encoding: 'artifact',
      bytes: bytes.byteLength,
      sha256: digest,
      artifact: true,
    })
    expect(JSON.stringify(item)).not.toContain(Buffer.from(bytes).toString('base64'))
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

  it('refuses first runner placement on a lost cell', async () => {
    const lostCell = `br-lost-${suffix}`
    const lostTeam = `br-lost-team-${suffix}`
    expect((await call('POST', '/api/v1/cells', { cellId: lostCell })).status).toBe(201)
    expect(
      (await call('POST', '/api/v1/teams', { teamId: lostTeam, name: 'Lost BR' })).status
    ).toBe(201)
    const declared = await call('POST', `/api/v1/cells/${lostCell}/declare-lost`, {
      expectLastPollBefore: await databaseNow(pool),
      reason: 'browser runner placement test',
    })
    expect(declared.status, JSON.stringify(declared.body)).toBe(200)

    const denied = await call(
      'POST',
      `/api/v1/cells/${lostCell}/teams/${lostTeam}/browser-run/runner`,
      {}
    )
    expect(denied.status, JSON.stringify(denied.body)).toBe(409)
    expect(denied.body.error.code).toBe('OF_CELL_LOST')
    const worker = await pool.query('select 1 from plane_workers where team_id=$1 and name=$2', [
      lostTeam,
      'sys-browser-run-runner',
    ])
    expect(worker.rows).toEqual([])
  })
})
