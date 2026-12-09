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

function octal(value: number, width: number): string {
  return value.toString(8).padStart(width - 1, '0') + '\0'
}

function tarBlock(name: string, content: string): Buffer {
  const bytes = Buffer.from(content)
  const block = Buffer.alloc(512)
  block.write(name, 0, 100, 'utf8')
  block.write(octal(0o644, 8), 100, 'ascii')
  block.write(octal(0, 8), 108, 'ascii')
  block.write(octal(0, 8), 116, 'ascii')
  block.write(octal(bytes.byteLength, 12), 124, 'ascii')
  block.write(octal(0, 12), 136, 'ascii')
  block.write('        ', 148, 'ascii')
  block.write('0', 156, 'ascii')
  block.write('ustar\0', 257, 'ascii')
  block.write('00', 263, 'ascii')
  let sum = 0
  for (const byte of block) sum += byte
  block.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148, 'ascii')
  return block
}

function tarGz(files: Record<string, string>): Buffer {
  const blocks: Buffer[] = []
  for (const [name, content] of Object.entries(files)) {
    const bytes = Buffer.from(content)
    blocks.push(tarBlock(name, content))
    if (bytes.byteLength > 0) {
      const padded = Buffer.alloc(Math.ceil(bytes.byteLength / 512) * 512)
      bytes.copy(padded)
      blocks.push(padded)
    }
  }
  blocks.push(Buffer.alloc(1024))
  return gzipSync(Buffer.concat(blocks))
}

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

  async function preview(
    name: string,
    uploadId: string,
    targetTeam = team,
    target: ReturnType<typeof createApp> = app,
    auth = `Bearer ${TOKEN}`
  ): Promise<any> {
    return call(
      target,
      'GET',
      `/api/v1/cells/${cell}/teams/${targetTeam}/containers/${name}/uploads/${uploadId}/detection-preview`,
      undefined,
      auth
    )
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
      (await preview('member-denied', 'upl_' + 'a'.repeat(24), team, app, memberAuth)).status
    ).toBe(403)
    expect(
      (await call(app, 'PATCH', `/api/v1/teams/${team}`, { allowMemberContainerDeploy: true }))
        .status
    ).toBe(200)
    expect((await upload('member-ok', body, {}, team, memberAuth)).status).toBe(201)
    const memberContext = await upload(
      'member-detect',
      tarGz({ 'package.json': JSON.stringify({ dependencies: { vite: '^6.0.0' } }) }),
      {},
      team,
      memberAuth
    )
    expect(memberContext.status).toBe(201)
    expect(
      (await preview('member-detect', memberContext.body.data.uploadId, team, app, memberAuth))
        .status
    ).toBe(200)
  })

  it('streams an uploaded context and returns the same generated plan as a build', async () => {
    const body = tarGz({
      'package.json': JSON.stringify({
        scripts: { build: 'next build', start: 'next start' },
        dependencies: { next: '^15.0.0' },
      }),
      'pnpm-lock.yaml': 'lockfileVersion: 9\n',
      'src/index.ts': 'export const value = 1\n',
    })
    const uploaded = await upload('detect', body)
    expect(uploaded.status).toBe(201)

    const res = await preview('detect', uploaded.body.data.uploadId)
    expect(res.status).toBe(200)
    expect(res.body.data.dockerfilePresent).toBe(false)
    expect(res.body.data.portHint).toBe(3000)
    expect(res.body.data.portHintSource).toBe('detection')
    expect(res.body.data.plan.ok).toBe(true)
    expect(res.body.data.plan.plan.detection.framework).toBe('next')
    expect(res.body.data.plan.plan.detection.packageManager).toBe('pnpm')
  })

  it('reports a root Dockerfile and its EXPOSE port', async () => {
    const uploaded = await upload(
      'detect-dockerfile',
      tarGz({
        Dockerfile: 'FROM node:22-alpine\nEXPOSE 4567\nCMD ["node", "index.js"]\n',
        'index.js': 'console.log("ok")\n',
      })
    )
    expect(uploaded.status).toBe(201)

    const res = await preview('detect-dockerfile', uploaded.body.data.uploadId)
    expect(res.status).toBe(200)
    expect(res.body.data.dockerfilePresent).toBe(true)
    expect(res.body.data.plan.plan.strategy).toBe('dockerfile')
    expect(res.body.data.portHint).toBe(4567)
    expect(res.body.data.portHintSource).toBe('dockerfile')
  })

  it('refuses cross-team, unknown and expired upload ids', async () => {
    const uploaded = await upload('scoped', tarGz({ 'package.json': '{}' }))
    expect(uploaded.status).toBe(201)
    const uploadId = uploaded.body.data.uploadId

    const crossTeam = await preview('scoped', uploadId, otherTeam)
    expect(crossTeam.status).toBe(404)
    expect(crossTeam.body.error.code).toBe('OF_BUILD_CONTEXT_NOT_FOUND')

    const unknown = await preview('scoped', 'upl_' + 'a'.repeat(24))
    expect(unknown.status).toBe(404)
    expect(unknown.body.error.code).toBe('OF_BUILD_CONTEXT_NOT_FOUND')

    await pool.query(
      "update plane_container_uploads set expires_at=now()-interval '1 second' where upload_id=$1",
      [uploadId]
    )
    const expired = await preview('scoped', uploadId)
    expect(expired.status).toBe(410)
    expect(expired.body.error.code).toBe('OF_BUILD_CONTEXT_EXPIRED')
  })

  it('returns typed errors for malformed archives and the feature gate', async () => {
    const uploaded = await upload('malformed', payload('not-a-tar'))
    expect(uploaded.status).toBe(201)
    const malformed = await preview('malformed', uploaded.body.data.uploadId)
    expect(malformed.status).toBe(400)
    expect(malformed.body.error.code).toBe('OF_BUILD_CONTEXT_INVALID')

    const disabled = await preview('malformed', uploaded.body.data.uploadId, team, disabledApp)
    expect(disabled.status).toBe(409)
    expect(disabled.body.error.code).toBe('OF_IMAGE_BUILDS_DISABLED')
  })

  it('keeps the upload write requirement for the read preview', async () => {
    const uploaded = await upload('preview-auth', tarGz({ 'package.json': '{}' }))
    expect(uploaded.status).toBe(201)
    const uploadId = uploaded.body.data.uploadId

    const readKey = await apiKey(['containers:read'])
    expect((await preview('preview-auth', uploadId, team, app, readKey)).status).toBe(403)
    const workersKey = await apiKey(['workers:write'])
    expect((await preview('preview-auth', uploadId, team, app, workersKey)).status).toBe(403)
    const writeKey = await apiKey(['containers:write'])
    expect((await preview('preview-auth', uploadId, team, app, writeKey)).status).toBe(200)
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
