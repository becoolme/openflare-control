/* eslint-disable @typescript-eslint/no-explicit-any -- JSON assertions in this e2e test */
/** Build-context upload intake e2e: feature gate, content type and streaming
 * byte caps, digest/idempotent retry, serialized upload quota, TTL cleanup,
 * team isolation, authorization and audit. */
import { createHash, randomBytes } from 'node:crypto'
import { gzipSync } from 'node:zlib'
import { readFile } from 'node:fs/promises'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { Pool } from 'pg'
import type { BundleStore } from 'openflare-control'
import { createApp } from './routes.js'
import { createPlaneStore } from './store.js'
import { resolvePlaneSigningKey } from './signing.js'
import { createSecretsCipher } from './secretsCipher.js'
import { testMetricsStore } from './metrics/testing.js'
import { MemoryContainerUploadStore, pruneContainerUploads } from './containerUploadStore.js'

const url = process.env.DATABASE_URL
const maybe = url ? describe : describe.skip
const TOKEN = 'container-uploads-token'

class NoBundles implements BundleStore {
  async put() {
    return { key: 'x', sha256: 'f'.repeat(64) }
  }
  async get() {
    return null
  }
}

const payload = (label: string): Buffer =>
  gzipSync(Buffer.from(`tar-ish:${label}:${randomBytes(8).toString('hex')}`))

maybe('container upload intake e2e', () => {
  let pool: Pool
  let app: ReturnType<typeof createApp>
  let disabledApp: ReturnType<typeof createApp>
  const objectStore = new MemoryContainerUploadStore()
  const suffix = `${Date.now()}-${Math.floor(Math.random() * 1e6)}`
  const cell = `upl-${suffix}`
  const team = `upl-a-${suffix}`
  const otherTeam = `upl-b-${suffix}`
  const quotaTeam = `upl-q-${suffix}`
  const base = `/api/v1/cells/${cell}/teams/${team}/containers`

  function makeApp(enabled: boolean) {
    return createApp({
      metrics: testMetricsStore(),
      store: createPlaneStore(pool),
      pool,
      bundleStore: new NoBundles(),
      adminToken: TOKEN,
      signing: resolvePlaneSigningKey('container-upload-signing-secret-00000001'),
      secrets: createSecretsCipher('container-upload-secrets-key'),
      containerUploadStore: objectStore,
      imageBuilds: {
        enabled,
        uploadMaxBytes: 4096,
        uploadTtlMs: 60_000,
        uploadStorageBytes: 1_000_000,
      },
    })
  }

  async function call(
    target: ReturnType<typeof createApp>,
    method: string,
    path: string,
    body?: unknown,
    auth = `Bearer ${TOKEN}`
  ): Promise<any> {
    const res = await target.request(path, {
      method,
      headers: { authorization: auth, 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    })
    const text = await res.text()
    return { status: res.status, body: text ? JSON.parse(text) : null }
  }

  async function upload(
    name: string,
    body: unknown,
    headers: Record<string, string> = {},
    targetTeam = team,
    auth = `Bearer ${TOKEN}`
  ): Promise<any> {
    const res = await app.request(
      `/api/v1/cells/${cell}/teams/${targetTeam}/containers/${name}/uploads`,
      {
        method: 'POST',
        headers: { authorization: auth, 'content-type': 'application/gzip', ...headers },
        body: body as BodyInit,
      }
    )
    const text = await res.text()
    return { status: res.status, body: text ? JSON.parse(text) : null }
  }

  async function apiKey(scopes: string[]): Promise<string> {
    const created = await call(app, 'POST', '/api/v1/api-keys', { label: scopes.join(' '), scopes })
    expect(created.status).toBe(201)
    return `Bearer ${created.body.data.key.token}`
  }

  beforeAll(async () => {
    pool = new Pool({ connectionString: url })
    await pool.query(await readFile(new URL('./schema.sql', import.meta.url), 'utf8'))
    app = makeApp(true)
    disabledApp = makeApp(false)
    expect((await call(app, 'POST', '/api/v1/cells', { cellId: cell })).status).toBe(201)
    for (const [id, name] of [
      [team, 'uploads-a'],
      [otherTeam, 'uploads-b'],
      [quotaTeam, 'uploads-q'],
    ]) {
      expect((await call(app, 'POST', '/api/v1/teams', { teamId: id, name })).status).toBe(201)
    }
  })

  afterAll(async () => {
    await pool.end()
  })

  it('fails closed while image builds are disabled', async () => {
    const res = await disabledApp.request(`${base}/closed/uploads`, {
      method: 'POST',
      headers: { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/gzip' },
      body: payload('closed') as unknown as BodyInit,
    })
    expect(res.status).toBe(409)
    expect((await res.json()).error.code).toBe('OF_IMAGE_BUILDS_DISABLED')
  })

  it('reports build availability and upload limits without opening uploads', async () => {
    const enabled = await call(app, 'GET', '/api/v1/image-builds/settings')
    expect(enabled.status).toBe(200)
    expect(enabled.body.data).toEqual({
      enabled: true,
      maxUploadBytes: 4096,
      uploadTtlMs: 60_000,
    })
    const disabled = await call(disabledApp, 'GET', '/api/v1/image-builds/settings')
    expect(disabled.status).toBe(200)
    expect(disabled.body.data.enabled).toBe(false)
  })

  it('requires authentication to read build settings', async () => {
    const anonymous = await app.request('/api/v1/image-builds/settings')
    expect(anonymous.status).toBe(401)
    const key = await apiKey(['containers:read'])
    const read = await call(app, 'GET', '/api/v1/image-builds/settings', undefined, key)
    expect(read.status).toBe(200)
    expect(read.body.data.enabled).toBe(true)
    const viewer = await apiKey(['cells:read'])
    const denied = await call(app, 'GET', '/api/v1/image-builds/settings', undefined, viewer)
    expect(denied.status).toBe(403)
  })

  it('requires application/gzip and rejects declared oversize bodies before streaming', async () => {
    const wrongType = await upload('ctype', payload('x'), { 'content-type': 'application/x-tar' })
    expect(wrongType.status).toBe(400)
    expect(wrongType.body.error.code).toBe('OF_BUILD_CONTEXT_CONTENT_TYPE')

    const tooBig = await upload('too-big', Buffer.alloc(4097), {
      'content-length': '4097',
    })
    expect(tooBig.status).toBe(413)
    expect(tooBig.body.error.code).toBe('OF_BUILD_CONTEXT_TOO_LARGE')

    const chunked = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array(4097))
        controller.close()
      },
    })
    const streamed = await app.request(`${base}/stream-too-big/uploads`, {
      method: 'POST',
      headers: { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/gzip' },
      body: chunked,
      duplex: 'half',
    } as RequestInit)
    expect(streamed.status).toBe(413)
    expect((await streamed.json()).error.code).toBe('OF_BUILD_CONTEXT_TOO_LARGE')
  })

  it('stores exact compressed bytes, audits metadata, and replays same-digest retries', async () => {
    const body = payload('one')
    const sha = createHash('sha256').update(body).digest('hex')
    const first = await upload('demo', body)
    expect(first.status).toBe(201)
    expect(first.body.data).toMatchObject({ sha256: sha, bytes: body.byteLength })
    expect(first.body.data.uploadId).toMatch(/^upl_[0-9a-f]{24}$/)
    expect(await objectStore.get(first.body.data.uploadId)).toEqual(new Uint8Array(body))

    const replay = await upload('demo', body)
    expect(replay.status).toBe(201)
    expect(replay.body.data.uploadId).toBe(first.body.data.uploadId)
    const count = await pool.query(
      'select count(*)::int as n from plane_container_uploads where team_id=$1 and container_name=$2',
      [team, 'demo']
    )
    expect(count.rows[0].n).toBe(1)
    expect(objectStore.objects.size).toBe(1)

    const audits = await pool.query(
      `select action, details from plane_audit_events
        where action='container.upload.create' and resource_id=$1 order by occurred_at`,
      [first.body.data.uploadId]
    )
    expect(audits.rowCount).toBe(2)
    expect(audits.rows[0].details).toMatchObject({ sha256: sha, bytes: body.byteLength })
    expect(audits.rows[1].details).toMatchObject({ idempotentReplay: true })
    expect(JSON.stringify(audits.rows)).not.toContain(body.toString('base64'))
  })

  it('scopes digest reuse by team and rejects keys or members without container write access', async () => {
    const body = payload('shared')
    const first = await upload('shared', body)
    expect(first.status).toBe(201)
    const other = await upload('shared', body, {}, otherTeam)
    expect(other.status).toBe(201)
    expect(other.body.data.uploadId).not.toBe(first.body.data.uploadId)

    expect((await upload('denied', body, {}, team, await apiKey(['containers:read']))).status).toBe(
      403
    )
    expect((await upload('denied', body, {}, team, await apiKey(['workers:write']))).status).toBe(
      403
    )
    const writeKey = await upload('keyed', body, {}, team, await apiKey(['containers:write']))
    expect(writeKey.status).toBe(201)

    const member = await call(app, 'POST', '/api/v1/members', {
      login: `upl-member-${suffix}`,
      teamId: team,
      role: 'deployer',
    })
    expect(member.status).toBe(201)
    const memberAuth = `Bearer ${member.body.data.credential}`
    expect((await upload('member-denied', body, {}, team, memberAuth)).status).toBe(403)
    expect(
      (await call(app, 'PATCH', `/api/v1/teams/${team}`, { allowMemberContainerDeploy: true }))
        .status
    ).toBe(200)
    expect((await upload('member-ok', body, {}, team, memberAuth)).status).toBe(201)
  })

  it('enforces team upload storage quota, including zero as disabled', async () => {
    const first = payload('quota-a')
    const second = payload('quota-b')
    expect(
      (
        await call(app, 'PATCH', `/api/v1/teams/${quotaTeam}`, {
          quotas: { uploadStorageBytes: first.byteLength },
        })
      ).status
    ).toBe(200)
    expect((await upload('quota-a', first, {}, quotaTeam)).status).toBe(201)
    const refused = await upload('quota-b', second, {}, quotaTeam)
    expect(refused.status).toBe(429)
    expect(refused.body.error.code).toBe('OF_BUILD_QUOTA_EXCEEDED')

    expect(
      (
        await call(app, 'PATCH', `/api/v1/teams/${quotaTeam}`, {
          quotas: { uploadStorageBytes: 0 },
        })
      ).status
    ).toBe(200)
    expect((await upload('quota-zero', payload('zero'), {}, quotaTeam)).status).toBe(429)
    expect(
      (
        await call(app, 'PATCH', `/api/v1/teams/${quotaTeam}`, {
          quotas: { uploadStorageBytes: null },
        })
      ).status
    ).toBe(200)
  })

  it('replaces expired same-digest rows transactionally and the TTL sweep removes objects and orphans', async () => {
    const body = payload('expiring')
    const first = await upload('expiring', body)
    expect(first.status).toBe(201)
    await pool.query(
      "update plane_container_uploads set expires_at=now()-interval '1 second' where upload_id=$1",
      [first.body.data.uploadId]
    )

    const replacement = await upload('expiring', body)
    expect(replacement.status).toBe(201)
    expect(replacement.body.data.uploadId).not.toBe(first.body.data.uploadId)
    const rows = await pool.query(
      `select upload_id,status from plane_container_uploads where team_id=$1 and container_name='expiring' order by created_at`,
      [team]
    )
    expect(rows.rows).toEqual([{ upload_id: replacement.body.data.uploadId, status: 'READY' }])
    expect(await objectStore.get(first.body.data.uploadId)).toBeNull()

    const orphan = 'upl_' + '0'.repeat(24)
    objectStore.objects.set(orphan, new Uint8Array([1]))
    objectStore.createdAt.set(orphan, Date.now() - 2 * 60 * 60 * 1000)
    await pool.query(
      "update plane_container_uploads set expires_at=now()-interval '1 second' where upload_id=$1",
      [replacement.body.data.uploadId]
    )
    const report = await pruneContainerUploads(pool, objectStore, 1)
    expect(report.expiredUploads).toBeGreaterThanOrEqual(1)
    expect(await objectStore.get(replacement.body.data.uploadId)).toBeNull()
    expect(await objectStore.get(orphan)).toBeNull()
    const final = await pool.query('select 1 from plane_container_uploads where upload_id=$1', [
      replacement.body.data.uploadId,
    ])
    expect(final.rowCount).toBe(0)
  })
})
