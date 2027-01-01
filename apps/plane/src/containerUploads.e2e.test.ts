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
import { assertBuildClaimQuota, readTeamBuildQuota } from './imageBuildQuotas.js'

const url = process.env.DATABASE_URL
const maybe = url ? describe : describe.skip
const TOKEN = 'container-uploads-token'
const IMAGE_DIGEST = 'sha256:' + 'd'.repeat(64)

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
  const concurrentUploadTeam = `upl-cu-${suffix}`
  const declaredUploadTeam = `upl-du-${suffix}`
  const concurrentBuildTeam = `upl-cb-${suffix}`
  const monthlyBuildTeam = `upl-mb-${suffix}`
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
      resolveImageDigest: async (image: string) =>
        image.includes('@') ? image : `${image.replace(/:[^:/]+$/, '')}@${IMAGE_DIGEST}`,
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

  async function createContainer(
    name: string,
    targetTeam = team,
    targetCell = cell,
    target: ReturnType<typeof createApp> = app
  ): Promise<any> {
    const res = await call(
      target,
      'POST',
      `/api/v1/cells/${targetCell}/teams/${targetTeam}/containers`,
      {
        name,
        image: 'ghcr.io/acme/api:1.2.3',
        ports: [{ name: 'http', containerPort: 8080 }],
        instance: 'basic',
      }
    )
    expect(res.status).toBe(201)
    return res.body.data
  }

  async function deployUpload(
    name: string,
    uploadId: string,
    source: Record<string, unknown> = {},
    options: {
      team?: string
      cell?: string
      target?: ReturnType<typeof createApp>
      auth?: string
      extraBody?: Record<string, unknown>
    } = {}
  ): Promise<any> {
    return call(
      options.target ?? app,
      'POST',
      `/api/v1/cells/${options.cell ?? cell}/teams/${options.team ?? team}/containers/${name}/deployments`,
      {
        ...(options.extraBody ?? {}),
        source: { upload: uploadId, ...source },
      },
      options.auth ?? `Bearer ${TOKEN}`
    )
  }

  async function setBuildQuotas(
    targetTeam: string,
    quotas: Record<string, number | null>
  ): Promise<any> {
    const res = await call(app, 'PATCH', `/api/v1/teams/${targetTeam}`, { quotas })
    expect(res.status).toBe(200)
    return res.body.data.team.quotas
  }

  beforeAll(async () => {
    pool = new Pool({ connectionString: url })
    await pool.query(await readFile(new URL('./schema.sql', import.meta.url), 'utf8'))
    app = makeApp(true)
    disabledApp = makeApp(false)
    expect((await call(app, 'POST', '/api/v1/cells', { cellId: cell })).status).toBe(201)
    await pool.query(
      `update plane_cells set capabilities='{"standaloneContainers":true}'::jsonb where cell_id=$1`,
      [cell]
    )
    for (const [id, name] of [
      [team, 'uploads-a'],
      [otherTeam, 'uploads-b'],
      [quotaTeam, 'uploads-q'],
      [concurrentUploadTeam, 'uploads-cu'],
      [declaredUploadTeam, 'uploads-du'],
      [concurrentBuildTeam, 'uploads-cb'],
      [monthlyBuildTeam, 'uploads-mb'],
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

  it('validates create-from-upload ports and domains before enqueueing a build', async () => {
    const name = 'create-invalid'
    const uploaded = await upload(name, payload('create-invalid'))
    expect(uploaded.status).toBe(201)
    const uploadId = uploaded.body.data.uploadId
    const common = {
      name,
      source: { upload: uploadId },
      ports: [{ name: 'http', containerPort: 8080 }],
      instance: 'basic',
    }

    const duplicatePort = await call(app, 'POST', `${base}`, {
      ...common,
      ports: [
        { name: 'http', containerPort: 8080 },
        { name: 'http', containerPort: 8081 },
      ],
    })
    expect(duplicatePort.status).toBe(400)

    const invalidDomain = await call(app, 'POST', `${base}`, {
      ...common,
      domains: [{ hostname: 'create-invalid.example.test', portName: 'metrics' }],
    })
    expect(invalidDomain.status).toBe(400)
    expect(invalidDomain.body.error.message).toContain('domains.portName')

    const mixedSourceAndImage = await call(app, 'POST', `${base}`, {
      ...common,
      image: 'ghcr.io/acme/api:1.2.3',
    })
    expect(mixedSourceAndImage.status).toBe(400)

    // An unknown upload must roll the container insert back with the enqueue.
    const unknown = await call(app, 'POST', `${base}`, {
      ...common,
      source: { upload: 'upl_' + 'a'.repeat(24) },
    })
    expect(unknown.status).toBe(404)
    expect(unknown.body.error.code).toBe('OF_BUILD_CONTEXT_NOT_FOUND')

    const containers = await pool.query(
      'select count(*)::int as n from plane_containers where team_id=$1 and name=$2',
      [team, name]
    )
    expect(containers.rows[0].n).toBe(0)
    const builds = await pool.query(
      `select count(*)::int as n from plane_image_builds b
         join plane_containers c on c.container_id=b.container_id
        where c.team_id=$1 and c.name=$2`,
      [team, name]
    )
    expect(builds.rows[0].n).toBe(0)
    const storedUpload = await pool.query(
      'select used_at from plane_container_uploads where upload_id=$1',
      [uploadId]
    )
    expect(storedUpload.rows[0].used_at).toBeNull()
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

  it('reserves upload quota before streaming so concurrent uploads cannot overrun it', async () => {
    expect(await setBuildQuotas(concurrentUploadTeam, { uploadStorageBytes: 4096 })).toMatchObject({
      uploadStorageBytes: 4096,
    })
    // Chunked bodies carry no declared length, so each stream reserves the
    // whole remaining quota before it starts. Four concurrent 2 KiB streams
    // fit pairwise under a 4 KiB quota, so without the reservation two rows
    // commit instead of one. The winner streams slowly so its reservation is
    // still held when the others reach the quota check.
    const start = (body: Uint8Array) => {
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(body.subarray(0, 1))
          setTimeout(() => {
            try {
              controller.enqueue(body.subarray(1))
              controller.close()
            } catch {
              // ignore: a refused request never consumes its body, so the stream may already be closed
            }
          }, 500)
        },
      })
      return app.request(
        `/api/v1/cells/${cell}/teams/${concurrentUploadTeam}/containers/concurrent/uploads`,
        {
          method: 'POST',
          headers: { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/gzip' },
          body: stream,
          duplex: 'half',
        } as RequestInit
      )
    }
    const responses = await Promise.all(
      ['one', 'two', 'three', 'four'].map(() => start(randomBytes(2048)))
    )
    expect(responses.map((res) => res.status).sort()).toEqual([201, 429, 429, 429])
    for (const refused of responses.filter((res) => res.status === 429)) {
      expect((await refused.json()).error.code).toBe('OF_BUILD_QUOTA_EXCEEDED')
    }
    const stored = await pool.query(
      `select count(*)::int as n, coalesce(sum(bytes),0)::bigint as bytes
         from plane_container_uploads where team_id=$1`,
      [concurrentUploadTeam]
    )
    expect(stored.rows[0].n).toBe(1)
    expect(Number(stored.rows[0].bytes)).toBe(2048)
  })

  it('refuses a declared length above the remaining quota before reading the body', async () => {
    const body = payload('declared')
    expect(
      await setBuildQuotas(declaredUploadTeam, { uploadStorageBytes: body.byteLength - 1 })
    ).toMatchObject({ uploadStorageBytes: body.byteLength - 1 })
    const refused = await upload('declared', body, {}, declaredUploadTeam)
    expect(refused.status).toBe(429)
    expect(refused.body.error.code).toBe('OF_BUILD_QUOTA_EXCEEDED')
    const stored = await pool.query(
      'select count(*)::int as n from plane_container_uploads where team_id=$1',
      [declaredUploadTeam]
    )
    expect(stored.rows[0].n).toBe(0)
  })

  it('round-trips the image storage quota as explicit, null default and zero disabled', async () => {
    expect(await setBuildQuotas(monthlyBuildTeam, { imageStorageBytes: 4242 })).toMatchObject({
      imageStorageBytes: 4242,
    })
    const read = await call(app, 'GET', `/api/v1/teams/${monthlyBuildTeam}`)
    expect(read.status).toBe(200)
    expect(read.body.data.team.quotas).toMatchObject({ imageStorageBytes: 4242 })

    expect(await setBuildQuotas(monthlyBuildTeam, { imageStorageBytes: 0 })).toMatchObject({
      imageStorageBytes: 0,
    })
    expect(await setBuildQuotas(monthlyBuildTeam, { imageStorageBytes: null })).toMatchObject({
      imageStorageBytes: null,
    })

    const negative = await call(app, 'PATCH', `/api/v1/teams/${monthlyBuildTeam}`, {
      quotas: { imageStorageBytes: -1 },
    })
    expect(negative.status).toBe(400)
  })

  it('validates deployment source exclusivity and upload build input', async () => {
    const name = 'build-validation'
    await createContainer(name)
    const uploaded = await upload(name, tarGz({ Dockerfile: 'FROM scratch\n' }))
    expect(uploaded.status).toBe(201)
    const uploadId = uploaded.body.data.uploadId

    const both = await deployUpload(name, uploadId, {}, { extraBody: { image: 'example/app:1' } })
    expect(both.status).toBe(400)
    expect((await call(app, 'POST', `${base}/${name}/deployments`, {})).status).toBe(400)

    const invalidSources: Record<string, unknown>[] = [
      { dockerfile: '/Dockerfile' },
      { dockerfile: '../Dockerfile' },
      { dockerfile: 'build/../Dockerfile' },
      { dockerfile: `bad\u0000Dockerfile` },
      { target: 'bad target!' },
      { buildArgs: { '1BAD': 'x' } },
      { buildArgs: { GOOD: `bad\u0000value` } },
      { buildArgs: Object.fromEntries(Array.from({ length: 33 }, (_, i) => [`ARG_${i}`, 'x'])) },
      {
        buildArgs: Object.fromEntries(
          Array.from({ length: 17 }, (_, i) => [`ARG_${i}`, 'x'.repeat(4096)])
        ),
      },
    ]
    for (const source of invalidSources) {
      const res = await deployUpload(name, uploadId, source)
      expect(res.status, JSON.stringify(source)).toBe(400)
    }
    const builds = await pool.query(
      `select count(*)::int as n from plane_image_builds b
         join plane_containers c on c.container_id=b.container_id
        where c.name=$1`,
      [name]
    )
    expect(builds.rows[0].n).toBe(0)
  })

  it('rejects invalid build overrides with the app-build validator messages', async () => {
    const name = 'build-overrides-invalid'
    await createContainer(name)
    const uploaded = await upload(name, tarGz({ 'package.json': '{}' }))
    expect(uploaded.status).toBe(201)
    const uploadId = uploaded.body.data.uploadId

    const invalidOverrides: Record<string, unknown>[] = [
      { framework: 'rails' },
      { install: 'pnpm install\nnpm install' },
      { build: 'x'.repeat(513) },
      { start: 'node server.js\r\nrm -rf /' },
      { outputDir: '../outside' },
      { outputDir: '/absolute/out' },
      { port: 0 },
      { port: 70000 },
      { port: 3000.5 },
      { runtimeVersion: 'bad tag!' },
    ]
    for (const overrides of invalidOverrides) {
      const res = await deployUpload(name, uploadId, { strategy: 'generated', overrides })
      expect(res.status, JSON.stringify(overrides)).toBe(400)
      expect(res.body.error.code).toBe('OF_BUILD_OVERRIDES_INVALID')
      expect(res.body.error.message).toBeTruthy()
    }
    const badStrategy = await deployUpload(name, uploadId, { strategy: 'zero-config' })
    expect(badStrategy.status).toBe(400)
    const unknownField = await deployUpload(name, uploadId, {
      strategy: 'generated',
      overrides: { unknownField: 'x' },
    })
    expect(unknownField.status).toBe(400)

    const builds = await pool.query(
      `select count(*)::int as n from plane_image_builds b
         join plane_containers c on c.container_id=b.container_id
        where c.name=$1`,
      [name]
    )
    expect(builds.rows[0].n).toBe(0)
  })

  it('stores strategy preference, framework and validated overrides on the build', async () => {
    const name = 'build-strategy'
    await createContainer(name)
    const uploaded = await upload(
      name,
      tarGz({ 'package.json': JSON.stringify({ dependencies: { next: '^15.0.0' } }) })
    )
    expect(uploaded.status).toBe(201)
    const uploadId = uploaded.body.data.uploadId

    const generated = await deployUpload(name, uploadId, {
      strategy: 'generated',
      overrides: {
        framework: 'next',
        install: 'pnpm install --frozen-lockfile',
        build: 'pnpm run build',
        start: 'pnpm start',
        outputDir: '.next',
        port: 3000,
        runtimeVersion: '22',
      },
    })
    expect(generated.status).toBe(202)
    expect(generated.body.data.build).toMatchObject({
      strategy: 'generated',
      strategyVersion: 'generated-v1',
      strategyPreference: 'generated',
      framework: 'next',
      templateId: null,
      detection: null,
      evidence: [],
      overrides: {
        framework: 'next',
        install: 'pnpm install --frozen-lockfile',
        build: 'pnpm run build',
        start: 'pnpm start',
        outputDir: '.next',
        port: 3000,
        runtimeVersion: '22',
      },
    })
    const buildId = generated.body.data.build.buildId
    const stored = await pool.query(
      `select strategy, strategy_version, strategy_preference, framework, template_id,
              detection, build_overrides, effective_dockerfile
         from plane_image_builds where build_id=$1`,
      [buildId]
    )
    expect(stored.rows[0]).toMatchObject({
      strategy: 'generated',
      strategy_version: 'generated-v1',
      strategy_preference: 'generated',
      framework: 'next',
      template_id: null,
      detection: null,
      effective_dockerfile: null,
    })
    expect(stored.rows[0].build_overrides).toMatchObject({ framework: 'next', port: 3000 })

    // Audit names the override fields but never their values.
    const audit = await pool.query(
      'select details from plane_audit_events where action=$1 and resource_id=$2',
      ['container.build.enqueue', buildId]
    )
    expect(audit.rows[0].details).toMatchObject({
      strategy: 'generated',
      strategyPreference: 'generated',
      framework: 'next',
      overrideFields: [
        'framework',
        'install',
        'build',
        'start',
        'outputDir',
        'port',
        'runtimeVersion',
      ],
    })
    expect(JSON.stringify(audit.rows[0].details)).not.toContain('pnpm install')

    // The deployments list exposes the same build summary.
    const list = await call(app, 'GET', `${base}/${name}/deployments`)
    expect(list.status).toBe(200)
    const listed = list.body.data.deployments.find(
      (d: any) => d.deploymentId === generated.body.data.deployment.deploymentId
    )
    expect(listed.build).toMatchObject({
      buildId,
      strategy: 'generated',
      strategyPreference: 'generated',
      framework: 'next',
      evidence: [],
      overrides: { framework: 'next', port: 3000 },
    })

    // A pinned dockerfile build keeps the phase-1 shape.
    const pinned = await deployUpload(name, uploadId, { strategy: 'dockerfile' })
    expect(pinned.status).toBe(202)
    expect(pinned.body.data.build).toMatchObject({
      strategy: 'dockerfile',
      strategyVersion: 'dockerfile-v1',
      strategyPreference: 'dockerfile',
      framework: null,
      overrides: {},
    })

    // Leave no queued build behind for later quota-sensitive tests on this team.
    await pool.query(
      `update plane_image_builds b set status='SUPERSEDED', finished_at=now(), updated_at=now()
         from plane_containers c
        where c.container_id=b.container_id and c.name=$1 and b.status='QUEUED'`,
      [name]
    )
  })

  it('enqueues a build without moving the active deployment, then supersedes queued builds', async () => {
    const name = 'build-demo'
    const created = await createContainer(name)
    const activeBefore = created.container.activeDeploymentId
    const body = tarGz({ Dockerfile: 'FROM scratch\n' })
    const sha = createHash('sha256').update(body).digest('hex')
    const uploaded = await upload(name, body)
    expect(uploaded.status).toBe(201)
    const uploadId = uploaded.body.data.uploadId

    const first = await deployUpload(name, uploadId, {
      dockerfile: 'docker/Dockerfile.web',
      target: 'production',
      buildArgs: { NODE_ENV: 'production' },
    })
    expect(first.status).toBe(202)
    expect(first.body.data.revision).toBeNull()
    expect(first.body.data.container.activeDeploymentId).toBe(activeBefore)
    expect(first.body.data.deployment).toMatchObject({
      active: false,
      status: 'BUILDING',
      source: 'upload',
      sourceRef: sha,
      error: null,
    })
    expect(first.body.data.deployment.buildId).toMatch(/^bld_[0-9a-f]{24}$/)
    expect(first.body.data.deployment.spec).toBeNull()
    expect(first.body.data.build).toMatchObject({
      buildId: first.body.data.deployment.buildId,
      status: 'QUEUED',
      // No strategy was sent: the build is queued for runner resolution.
      strategy: 'auto',
      strategyVersion: 'auto-v1',
      strategyPreference: 'auto',
      framework: null,
      templateId: null,
      detection: null,
      evidence: [],
      overrides: {},
      dockerfilePath: 'docker/Dockerfile.web',
      target: 'production',
      buildArgs: { NODE_ENV: 'production' },
      sourceKind: 'upload',
      sourceRef: sha,
      sourceCommit: null,
      sourceBytes: body.byteLength,
    })
    expect(first.body.data.deployment.build).toMatchObject({
      buildId: first.body.data.deployment.buildId,
      strategy: 'auto',
      strategyPreference: 'auto',
    })
    expect(new Date(first.body.data.build.expiresAt).getTime()).toBeGreaterThan(Date.now())

    const firstBuildId = first.body.data.deployment.buildId
    const stored = await pool.query(
      `select d.status as deployment_status, d.spec, d.build_id, b.status as build_status,
              b.strategy, b.strategy_version, b.dockerfile_path, b.target, b.build_args,
              b.source_kind, b.source_ref, b.source_bytes, c.active_deployment_id
         from plane_container_deployments d
         join plane_image_builds b on b.build_id=d.build_id
         join plane_containers c on c.container_id=d.container_id
        where d.deployment_id=$1`,
      [first.body.data.deployment.deploymentId]
    )
    expect(stored.rows[0]).toMatchObject({
      deployment_status: 'BUILDING',
      spec: null,
      build_id: firstBuildId,
      build_status: 'QUEUED',
      strategy: 'auto',
      strategy_version: 'auto-v1',
      dockerfile_path: 'docker/Dockerfile.web',
      target: 'production',
      build_args: { NODE_ENV: 'production' },
      source_kind: 'upload',
      source_ref: sha,
      active_deployment_id: activeBefore,
    })

    const audit = await pool.query(
      `select details from plane_audit_events where action='container.build.enqueue' and resource_id=$1`,
      [firstBuildId]
    )
    expect(audit.rowCount).toBe(1)
    expect(audit.rows[0].details).toMatchObject({
      deploymentId: first.body.data.deployment.deploymentId,
      buildId: firstBuildId,
      uploadId,
      sha256: sha,
      strategy: 'auto',
      strategyVersion: 'auto-v1',
      strategyPreference: 'auto',
      overrideFields: [],
      dockerfilePath: 'docker/Dockerfile.web',
      buildArgCount: 1,
    })
    expect(audit.rows[0].details).not.toHaveProperty('buildArgs')

    const second = await deployUpload(name, uploadId)
    expect(second.status).toBe(202)
    const secondBuildId = second.body.data.deployment.buildId
    expect(secondBuildId).not.toBe(firstBuildId)
    expect(second.body.data.container.activeDeploymentId).toBe(activeBefore)

    const states = await pool.query(
      `select b.build_id, b.status as build_status, b.finished_at, d.status as deployment_status
         from plane_image_builds b join plane_container_deployments d on d.build_id=b.build_id
        where b.build_id = any($1::text[]) order by b.build_id`,
      [[firstBuildId, secondBuildId]]
    )
    expect(Object.fromEntries(states.rows.map((row) => [row.build_id, row]))).toMatchObject({
      [firstBuildId]: { build_status: 'SUPERSEDED', deployment_status: 'SUPERSEDED' },
      [secondBuildId]: { build_status: 'QUEUED', deployment_status: 'BUILDING' },
    })
    expect(states.rows.find((row) => row.build_id === firstBuildId).finished_at).toBeTruthy()
    const containerRow = await pool.query(
      'select active_deployment_id from plane_containers where container_id=$1',
      [created.container.containerId]
    )
    expect(containerRow.rows[0].active_deployment_id).toBe(activeBefore)

    // The superseded queued build and the stored upload emitted metrics.
    const metricSum = (metric: string, match: Record<string, string>): number =>
      testMetricsStore()
        .query('cell', {
          metric,
          match,
          from: Date.now() - 5 * 60_000,
          to: Date.now() + 60_000,
          step: 60_000,
          agg: 'sum',
        })
        .flatMap((s) => s.points)
        .reduce((total, p) => total + (p.v ?? 0), 0)
    expect(
      metricSum('image_build_terminal_total', {
        cell,
        // Superseded while queued, so the runner never resolved the strategy.
        strategy: 'auto',
        state: 'SUPERSEDED',
      })
    ).toBeGreaterThanOrEqual(1)
    expect(metricSum('image_build_upload_bytes', { cell })).toBeGreaterThanOrEqual(body.byteLength)
  })

  it('serializes concurrent enqueues at the team concurrency boundary', async () => {
    await setBuildQuotas(concurrentBuildTeam, {
      buildConcurrency: 1,
      buildsMonth: 100,
      buildMinutesMonth: 100,
    })
    const uploadIds: string[] = []
    for (const name of ['build-concurrent-a', 'build-concurrent-b']) {
      await createContainer(name, concurrentBuildTeam)
      const uploaded = await upload(
        name,
        tarGz({ Dockerfile: 'FROM scratch\n' }),
        {},
        concurrentBuildTeam
      )
      expect(uploaded.status).toBe(201)
      uploadIds.push(uploaded.body.data.uploadId)
    }

    const [first, second] = await Promise.all([
      deployUpload(
        'build-concurrent-a',
        uploadIds[0]!,
        {},
        {
          team: concurrentBuildTeam,
        }
      ),
      deployUpload(
        'build-concurrent-b',
        uploadIds[1]!,
        {},
        {
          team: concurrentBuildTeam,
        }
      ),
    ])
    expect([first.status, second.status].sort()).toEqual([202, 429])
    const refused = first.status === 429 ? first : second
    expect(refused.body.error.code).toBe('OF_BUILD_QUOTA_EXCEEDED')
    expect(refused.body.error.message).toContain('buildConcurrency')

    const active = await pool.query(
      `select count(*)::int as n from plane_image_builds
        where team_id=$1 and status in ('QUEUED','PREPARING','BUILDING','PUSHING')`,
      [concurrentBuildTeam]
    )
    expect(active.rows[0].n).toBe(1)

    // A team whose admitted queue is full can still claim its queued build:
    // claim counts builds a runner holds, not the queued build itself.
    const accepted = first.status === 202 ? first : second
    const acceptedBuildId = accepted.body.data.deployment.buildId
    const claimClient = await pool.connect()
    try {
      await claimClient.query('begin')
      await expect(assertBuildClaimQuota(claimClient, concurrentBuildTeam)).resolves.toMatchObject({
        concurrency: 1,
      })
      await claimClient.query(
        `update plane_image_builds set status='BUILDING', claimed_at=now() where build_id=$1`,
        [acceptedBuildId]
      )
      await expect(assertBuildClaimQuota(claimClient, concurrentBuildTeam)).rejects.toMatchObject({
        errorCode: 'OF_BUILD_QUOTA_EXCEEDED',
      })
    } finally {
      await claimClient.query('rollback')
      claimClient.release()
    }
  })

  it('derives monthly build usage from terminal rows and survives a plane restart', async () => {
    const name = 'build-monthly'
    await setBuildQuotas(monthlyBuildTeam, {
      buildConcurrency: 2,
      buildsMonth: 1,
      buildMinutesMonth: 10,
    })
    await createContainer(name, monthlyBuildTeam)
    const uploaded = await upload(
      name,
      tarGz({ Dockerfile: 'FROM scratch\n' }),
      {},
      monthlyBuildTeam
    )
    expect(uploaded.status).toBe(201)
    const uploadId = uploaded.body.data.uploadId

    const first = await deployUpload(name, uploadId, {}, { team: monthlyBuildTeam })
    expect(first.status).toBe(202)
    await pool.query(
      `update plane_image_builds
          set status='SUCCEEDED',
              claimed_at=now() - interval '2 minutes',
              finished_at=now(),
              updated_at=now()
        where build_id=$1`,
      [first.body.data.deployment.buildId]
    )

    const buildsRefused = await deployUpload(name, uploadId, {}, { team: monthlyBuildTeam })
    expect(buildsRefused.status).toBe(429)
    expect(buildsRefused.body.error.code).toBe('OF_BUILD_QUOTA_EXCEEDED')
    expect(buildsRefused.body.error.message).toContain('buildsMonth')

    await setBuildQuotas(monthlyBuildTeam, {
      buildConcurrency: null,
      buildsMonth: null,
      buildMinutesMonth: 2,
    })
    const minutesRefused = await deployUpload(name, uploadId, {}, { team: monthlyBuildTeam })
    expect(minutesRefused.status).toBe(429)
    expect(minutesRefused.body.error.message).toContain('buildMinutesMonth')

    // A fresh app instance has no in-memory counters; the terminal row still
    // provides the same two actual minutes.
    const restarted = makeApp(true)
    const afterRestart = await deployUpload(
      name,
      uploadId,
      {},
      {
        team: monthlyBuildTeam,
        target: restarted,
      }
    )
    expect(afterRestart.status).toBe(429)
    expect(afterRestart.body.error.message).toContain('buildMinutesMonth')

    await setBuildQuotas(monthlyBuildTeam, { buildMinutesMonth: 3 })
    const allowed = await deployUpload(
      name,
      uploadId,
      {},
      {
        team: monthlyBuildTeam,
        target: restarted,
      }
    )
    expect(allowed.status).toBe(202)

    await setBuildQuotas(monthlyBuildTeam, { buildConcurrency: 0 })
    const disabled = await deployUpload(
      name,
      uploadId,
      {},
      {
        team: monthlyBuildTeam,
        target: restarted,
      }
    )
    expect(disabled.status).toBe(429)
    expect(disabled.body.error.message).toContain('buildConcurrency (0/0')

    // A build canceled before any runner claimed it never ran, so its queue
    // wait is not charged as build minutes (it still counts as a build).
    await pool.query(
      `update plane_image_builds
          set status='CANCELED', created_at=now() - interval '30 minutes',
              finished_at=now(), updated_at=now()
        where build_id=$1`,
      [allowed.body.data.deployment.buildId]
    )
    const quotaClient = await pool.connect()
    try {
      const { usage } = await readTeamBuildQuota(quotaClient, monthlyBuildTeam)
      expect(usage).toMatchObject({ buildsThisMonth: 2, minutesThisMonth: 2, runningBuilds: 0 })
    } finally {
      quotaClient.release()
    }
  })

  it('refuses unknown, cross-team, expired, incapable-cell and disabled-plane build enqueues', async () => {
    const name = 'build-refusals'
    await createContainer(name)
    const uploaded = await upload(name, tarGz({ Dockerfile: 'FROM scratch\n' }))
    expect(uploaded.status).toBe(201)
    const uploadId = uploaded.body.data.uploadId

    for (const uploadId of ['upl_' + 'a'.repeat(24), 'not-an-upload']) {
      const unknown = await deployUpload(name, uploadId)
      expect(unknown.status).toBe(404)
      expect(unknown.body.error.code).toBe('OF_BUILD_CONTEXT_NOT_FOUND')
    }

    const other = await upload(name, tarGz({ Dockerfile: 'FROM scratch\n' }), {}, otherTeam)
    expect(other.status).toBe(201)
    const crossTeam = await deployUpload(name, other.body.data.uploadId)
    expect(crossTeam.status).toBe(404)
    expect(crossTeam.body.error.code).toBe('OF_BUILD_CONTEXT_NOT_FOUND')

    await pool.query(
      "update plane_container_uploads set expires_at=now()-interval '1 second' where upload_id=$1",
      [uploadId]
    )
    const expired = await deployUpload(name, uploadId)
    expect(expired.status).toBe(410)
    expect(expired.body.error.code).toBe('OF_BUILD_CONTEXT_EXPIRED')

    const disabled = await deployUpload(name, 'upl_' + 'b'.repeat(24), {}, { target: disabledApp })
    expect(disabled.status).toBe(409)
    expect(disabled.body.error.code).toBe('OF_IMAGE_BUILDS_DISABLED')

    const incapableCell = `upl-nocap-${suffix}`
    expect((await call(app, 'POST', '/api/v1/cells', { cellId: incapableCell })).status).toBe(201)
    await pool.query(
      `update plane_cells set capabilities='{"standaloneContainers":true}'::jsonb where cell_id=$1`,
      [incapableCell]
    )
    const incapableName = 'build-refusals-nocap'
    await createContainer(incapableName, team, incapableCell)
    const capableUpload = await app.request(
      `/api/v1/cells/${incapableCell}/teams/${team}/containers/${incapableName}/uploads`,
      {
        method: 'POST',
        headers: { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/gzip' },
        body: tarGz({ Dockerfile: 'FROM scratch\n' }) as BodyInit,
      }
    )
    expect(capableUpload.status).toBe(201)
    const capableUploadId = (await capableUpload.json()).data.uploadId
    await pool.query(`update plane_cells set capabilities='{}'::jsonb where cell_id=$1`, [
      incapableCell,
    ])
    const incapable = await deployUpload(
      incapableName,
      capableUploadId,
      {},
      { cell: incapableCell }
    )
    expect(incapable.status).toBe(409)
    expect(incapable.body.error.code).toBe('OF_CELL_CAPABILITY_MISSING')
    expect(incapable.body.error.missing).toEqual(['standaloneContainers'])
    expect(incapable.body.error.cellId).toBe(incapableCell)

    const builds = await pool.query(
      `select count(*)::int as n from plane_image_builds b
         join plane_containers c on c.container_id=b.container_id
        where c.name = any($1::text[])`,
      [[name, incapableName]]
    )
    expect(builds.rows[0].n).toBe(0)
  })

  it('extends upload expiry while its build is non-terminal and sweeps it after failure', async () => {
    const name = 'build-retention'
    await createContainer(name)
    const uploaded = await upload(name, tarGz({ Dockerfile: 'FROM scratch\n' }))
    expect(uploaded.status).toBe(201)
    const uploadId = uploaded.body.data.uploadId
    const enqueued = await deployUpload(name, uploadId)
    expect(enqueued.status).toBe(202)
    const buildId = enqueued.body.data.deployment.buildId

    await pool.query(
      "update plane_container_uploads set expires_at=now()-interval '1 second' where upload_id=$1",
      [uploadId]
    )
    await pruneContainerUploads(pool, objectStore, 100)
    const retained = await pool.query(
      'select expires_at from plane_container_uploads where upload_id=$1',
      [uploadId]
    )
    expect(retained.rowCount).toBe(1)
    expect(new Date(retained.rows[0].expires_at).getTime()).toBeGreaterThan(Date.now() + 5 * 60_000)
    expect(await objectStore.get(uploadId)).not.toBeNull()

    await pool.query(
      `update plane_image_builds
          set status='FAILED', error_code='BUILD_FAILED', finished_at=now(), updated_at=now()
        where build_id=$1`,
      [buildId]
    )
    await pool.query(
      "update plane_container_uploads set expires_at=now()-interval '1 second' where upload_id=$1",
      [uploadId]
    )
    await pruneContainerUploads(pool, objectStore, 100)
    const swept = await pool.query('select 1 from plane_container_uploads where upload_id=$1', [
      uploadId,
    ])
    expect(swept.rowCount).toBe(0)
    expect(await objectStore.get(uploadId)).toBeNull()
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
