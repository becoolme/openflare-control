/* eslint-disable @typescript-eslint/no-explicit-any -- JSON assertions in this e2e test */
/**
 * S3-compatible R2 endpoint e2e: token lifecycle, SigV4 header/presigned
 * authentication, path-style bucket and object operations over the cell-op
 * channel, expiry/revocation, scope isolation and audit records.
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
import { presignUrl, signRequest } from './s3Client.js'

const url = process.env.DATABASE_URL
const maybe = url ? describe : describe.skip
const ADMIN = 'r2-s3-e2e-admin-token'
const CELL_TOKEN = 'r2-s3-e2e-cell-token'
const SECRETS_KEY = 'r2-s3-e2e-secrets-key-0001'
const CIPHER = createSecretsCipher(SECRETS_KEY)

class NoBundles implements BundleStore {
  async put() {
    return { key: 'x', sha256: 'f'.repeat(64) }
  }
  async get() {
    return null
  }
}

interface TokenView {
  id: string
  label: string
  accessKeyId: string
  bucketId: string | null
  bucketName: string | null
  createdAt: string | null
  expiresAt: string | null
  revokedAt: string | null
  lastUsedAt: string | null
  secretAccessKey?: string
}

maybe('R2 S3-compatible endpoint e2e', () => {
  let pool: Pool
  let app: ReturnType<typeof createApp>
  const suffix = `${Date.now()}-${Math.floor(Math.random() * 1e6)}`
  const cell = `s3cell-${suffix}`
  const team = `s3team-${suffix}`
  const otherTeam = `s3other-${suffix}`
  const bucket = `s3bucket-${suffix}`
  const otherBucket = `s3otherbucket-${suffix}`
  const admin = { authorization: `Bearer ${ADMIN}` }
  const json = { ...admin, 'content-type': 'application/json' }
  let accessKey = ''
  let secretKey = ''
  let tokenId = ''

  beforeAll(async () => {
    pool = new Pool({ connectionString: url })
    await pool.query(await readFile(new URL('./schema.sql', import.meta.url), 'utf8'))
    app = createApp({
      metrics: testMetricsStore(),
      store: createPlaneStore(pool),
      pool,
      bundleStore: new NoBundles(),
      adminToken: ADMIN,
      secrets: CIPHER,
      signing: resolvePlaneSigningKey('r2-s3-e2e-signing-secret-0123456789'),
    })
    expect(
      (
        await call('POST', '/api/v1/cells', {
          cellId: cell,
        })
      ).status
    ).toBe(201)
    await pool.query(
      `insert into plane_cell_tokens (cell_id, token_hash) values ($1,$2)
         on conflict (cell_id) do update set token_hash=excluded.token_hash`,
      [cell, createHash('sha256').update(CELL_TOKEN).digest('hex')]
    )
    expect((await call('POST', '/api/v1/teams', { teamId: team, name: 'S3 Team' })).status).toBe(
      201
    )
    expect(
      (await call('POST', '/api/v1/teams', { teamId: otherTeam, name: 'Other S3 Team' })).status
    ).toBe(201)
    expect(
      (await call('POST', `/api/v1/cells/${cell}/r2/buckets`, { teamId: team, bucketName: bucket }))
        .status
    ).toBe(201)
    expect(
      (
        await call('POST', `/api/v1/cells/${cell}/r2/buckets`, {
          teamId: otherTeam,
          bucketName: otherBucket,
        })
      ).status
    ).toBe(201)
  })

  afterAll(async () => {
    await pool.end()
  })

  async function call(
    method: string,
    path: string,
    body?: unknown,
    headers: Record<string, string> = json
  ): Promise<{ status: number; body: Record<string, any> }> {
    const res = await app.request(path, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
    })
    const text = await res.text()
    return { status: res.status, body: text ? JSON.parse(text) : null }
  }

  function signedRequest(
    method: string,
    path: string,
    options: {
      body?: string | Buffer
      accessKey?: string
      secret?: string
      now?: Date
      headers?: Record<string, string>
    } = {}
  ): { path: string; init: RequestInit } {
    const host = 's3.test'
    const target = `http://${host}${path}`
    const signed = signRequest({
      method,
      url: target,
      region: 'auto',
      accessKey: options.accessKey ?? accessKey,
      secretKey: options.secret ?? secretKey,
      body: options.body === undefined ? undefined : options.body.toString(),
      now: options.now,
    })
    return {
      path: new URL(signed.url).pathname + new URL(signed.url).search,
      init: {
        method,
        headers: { host, ...signed.headers, ...options.headers },
        body:
          options.body === undefined
            ? undefined
            : typeof options.body === 'string'
              ? options.body
              : new Uint8Array(options.body),
      },
    }
  }

  async function ackOp(opId: string, seq: number, result: unknown): Promise<void> {
    const res = await app.request(`/api/internal/clusters/${cell}/of/cell-ops/ack`, {
      method: 'POST',
      headers: { authorization: `Bearer ${CELL_TOKEN}`, 'content-type': 'application/json' },
      body: JSON.stringify({ acks: [{ seq, status: 'DONE', result }] }),
    })
    expect(res.status).toBe(200)
    expect((await res.json()).data.acked).toBe(1)
  }

  async function withCellOp<T>(
    kind: string,
    result: unknown | ((op: { payload: Record<string, unknown> }) => unknown),
    send: () => Promise<T>
  ): Promise<{
    response: T
    op: { payload: Record<string, unknown> } | null
    ops: { payload: Record<string, unknown> }[]
  }> {
    let finished = false
    const seen: { payload: Record<string, unknown> }[] = []
    const watcher = (async () => {
      for (;;) {
        const { rows } = await pool.query(
          `select id,seq,payload from plane_cell_ops
            where cell_id=$1 and kind=$2 and status='PENDING'
            order by seq asc limit 1`,
          [cell, kind]
        )
        if (rows[0]) {
          const op = rows[0]
          const payload = op.payload as Record<string, unknown>
          const ackResult =
            typeof result === 'function'
              ? (result as (op: { payload: Record<string, unknown> }) => unknown)({ payload })
              : result
          await ackOp(String(op.id), Number(op.seq), ackResult)
          seen.push({ payload })
          continue
        }
        if (finished) return
        await new Promise((resolve) => setTimeout(resolve, 10))
      }
    })()
    try {
      const response = await send()
      finished = true
      await watcher
      return { response, op: seen[0] ?? null, ops: seen }
    } catch (error) {
      finished = true
      await watcher.catch(() => undefined)
      throw error
    }
  }

  async function s3(
    method: string,
    path: string,
    init: {
      body?: string | Buffer
      headers?: Record<string, string>
      now?: Date
      accessKey?: string
      secret?: string
    } = {}
  ): Promise<Response> {
    const signed = signedRequest(method, path, init)
    return app.request(signed.path, signed.init)
  }

  it('manages revocable team and bucket-scoped tokens with audit and sealed storage', async () => {
    const created = await call('POST', `/api/v1/teams/${team}/r2/tokens`, {
      label: 'backup tool',
    })
    expect(created.status).toBe(201)
    const token = created.body.data.token as TokenView
    expect(token.accessKeyId).toMatch(/^OF[0-9A-F]{20}$/)
    expect(token.secretAccessKey).toMatch(/^[0-9a-f]{64}$/)
    expect(token.bucketName).toBeNull()
    tokenId = token.id
    accessKey = token.accessKeyId
    secretKey = token.secretAccessKey!

    const stored = await pool.query('select secret_enc from plane_r2_s3_tokens where id=$1', [
      token.id,
    ])
    expect(stored.rows[0].secret_enc).toMatch(/^enc:v2:/)
    expect(stored.rows[0].secret_enc).not.toContain(secretKey)

    const listed = await call('GET', `/api/v1/teams/${team}/r2/tokens`)
    expect(listed.status).toBe(200)
    expect(listed.body.data.truncated).toBe(false)
    expect(listed.body.data.tokens).toHaveLength(1)
    expect(listed.body.data.tokens[0]).toMatchObject({
      id: token.id,
      label: 'backup tool',
      accessKeyId: token.accessKeyId,
      bucketName: null,
      revokedAt: null,
    })
    expect(JSON.stringify(listed.body)).not.toContain(secretKey)

    // Creation refuses non-master credentials and unknown buckets/teams.
    const apiKey = await call('POST', '/api/v1/api-keys', { label: 's3 test', scopes: ['*'] })
    expect(apiKey.status).toBe(201)
    const nonMaster = await call(
      'POST',
      `/api/v1/teams/${team}/r2/tokens`,
      { label: 'nope' },
      {
        authorization: `Bearer ${apiKey.body.data.key.token}`,
        'content-type': 'application/json',
      }
    )
    expect(nonMaster.status).toBe(403)
    const nonMasterList = await call('GET', `/api/v1/teams/${team}/r2/tokens`, undefined, {
      authorization: `Bearer ${apiKey.body.data.key.token}`,
    })
    expect(nonMasterList.status).toBe(403)
    const nonS3 = await app.request('/definitely-not-an-s3-request')
    expect(nonS3.status).toBe(404)
    expect(nonS3.headers.get('content-type')).toContain('application/json')
    expect(
      (
        await call('POST', `/api/v1/teams/${team}/r2/tokens`, {
          label: 'missing bucket',
          bucketName: `missing-${suffix}`,
        })
      ).status
    ).toBe(404)
    expect(
      (
        await call('POST', `/api/v1/teams/${team}/r2/tokens`, {
          label: 'past expiry',
          expiresAt: new Date(Date.now() - 60_000).toISOString(),
        })
      ).status
    ).toBe(400)
    expect((await call('POST', `/api/v1/teams/${team}/r2/tokens`, { label: '' })).status).toBe(400)

    const audit = await pool.query(
      `select action, actor_kind, team_id, resource_kind, resource_id, details
         from plane_audit_events
        where action='r2.s3_token.create' and resource_id=$1`,
      [token.id]
    )
    expect(audit.rows).toHaveLength(1)
    expect(audit.rows[0]).toMatchObject({
      actor_kind: 'admin',
      team_id: team,
      resource_kind: 'r2_s3_token',
    })
    expect(JSON.stringify(audit.rows[0].details)).not.toContain(secretKey)

    // Team token lists only its team's bucket, never the other team's.
    const list = await s3('GET', '/')
    expect(list.status).toBe(200)
    const listXml = await list.text()
    expect(listXml).toContain(`<Name>${bucket}</Name>`)
    expect(listXml).not.toContain(otherBucket)

    const head = await s3('HEAD', `/s3/${bucket}`)
    expect(head.status).toBe(200)
    expect(head.headers.get('x-amz-bucket-region')).toBe('auto')
    const location = await s3('GET', `/s3/${bucket}?location`)
    expect(location.status).toBe(200)
    expect(await location.text()).toContain('>auto<')

    // Wrong key and skewed timestamps are refused.
    const wrongKey = await s3('GET', '/', { secret: 'wrong-secret-key' })
    expect(wrongKey.status).toBe(403)
    expect(await wrongKey.text()).toContain('<Code>SignatureDoesNotMatch</Code>')
    const skewed = await s3('GET', '/', { now: new Date(Date.now() - 20 * 60_000) })
    expect(skewed.status).toBe(403)
    expect(await skewed.text()).toContain('<Code>RequestTimeTooSkewed</Code>')

    // Bucket-scoped token is limited to its own physical bucket.
    const scopedCreated = await call('POST', `/api/v1/teams/${team}/r2/tokens`, {
      label: 'bucket scoped',
      bucketName: bucket,
    })
    expect(scopedCreated.status).toBe(201)
    const scoped = scopedCreated.body.data.token as TokenView
    expect(scoped.bucketName).toBe(bucket)
    const secondBucket = `s3bucket2-${suffix}`
    expect(
      (
        await call('POST', `/api/v1/cells/${cell}/r2/buckets`, {
          teamId: team,
          bucketName: secondBucket,
        })
      ).status
    ).toBe(201)
    const scopedOther = await s3('GET', `/s3/${secondBucket}`, {
      accessKey: scoped.accessKeyId,
      secret: scoped.secretAccessKey!,
    })
    expect(scopedOther.status).toBe(403)
    expect(await scopedOther.text()).toContain('<Code>AccessDenied</Code>')
    const scopedList = await s3('GET', '/', {
      accessKey: scoped.accessKeyId,
      secret: scoped.secretAccessKey!,
    })
    expect(scopedList.status).toBe(200)
    const scopedXml = await scopedList.text()
    expect(scopedXml).toContain(`<Name>${bucket}</Name>`)
    expect(scopedXml).not.toContain(`<Name>${secondBucket}</Name>`)

    // Cross-team bucket access fails with a valid signature and creates no op.
    const opsBefore = await pool.query(
      'select count(*)::int as n from plane_cell_ops where cell_id=$1',
      [cell]
    )
    const crossTeam = await s3('GET', `/s3/${otherBucket}/secret.txt`)
    expect(crossTeam.status).toBe(404)
    expect(await crossTeam.text()).toContain('<Code>NoSuchBucket</Code>')
    const opsAfter = await pool.query(
      'select count(*)::int as n from plane_cell_ops where cell_id=$1',
      [cell]
    )
    expect(opsAfter.rows[0].n).toBe(opsBefore.rows[0].n)
  })

  it('treats a bucket with a pending storage purge as deleted and queues no ops for it', async () => {
    const purgingBucket = `s3purging-${suffix}`
    expect(
      (
        await call('POST', `/api/v1/cells/${cell}/r2/buckets`, {
          teamId: team,
          bucketName: purgingBucket,
        })
      ).status
    ).toBe(201)
    const {
      rows: [row],
    } = await pool.query('select bucket_id from plane_r2_buckets where bucket_name=$1', [
      purgingBucket,
    ])
    const purgeId = `purge-${suffix}`
    await pool.query(
      `insert into plane_cell_ops (id,cell_id,resource_key,kind,payload)
       values ($1,$2,$3,'STORAGE_PURGE',$4::jsonb)`,
      [purgeId, cell, row.bucket_id, { storage: 'r2', bucketId: row.bucket_id }]
    )
    try {
      const countOps = async () =>
        (
          await pool.query(
            "select count(*)::int as n from plane_cell_ops where cell_id=$1 and kind<>'STORAGE_PURGE'",
            [cell]
          )
        ).rows[0].n as number
      const before = await countOps()
      const put = await s3('PUT', `/s3/${purgingBucket}/late.txt`, { body: 'late write' })
      expect(put.status).toBe(404)
      expect(await put.text()).toContain('<Code>NoSuchBucket</Code>')
      const list = await s3('GET', '/')
      expect(list.status).toBe(200)
      const xml = await list.text()
      expect(xml).toContain(`<Name>${bucket}</Name>`)
      expect(xml).not.toContain(`<Name>${purgingBucket}</Name>`)
      expect(await countOps()).toBe(before)
    } finally {
      await pool.query('delete from plane_cell_ops where id=$1', [purgeId])
    }
  })

  it('serves object PUT/GET/HEAD/LIST/DELETE with SigV4 and presigned URLs', async () => {
    const putBody = 'hello world'
    const put = await withCellOp('R2_PUT', { key: 'hello.txt' }, async () =>
      s3('PUT', `/s3/${bucket}/hello.txt`, {
        body: putBody,
        headers: {
          'content-type': 'text/plain',
          'x-amz-meta-owner': 'team-a',
        },
      })
    )
    expect(put.response.status).toBe(200)
    expect(put.response.headers.get('etag')).toBe(
      `"${createHash('md5').update(putBody).digest('hex')}"`
    )
    expect(put.op?.payload).toMatchObject({
      key: 'hello.txt',
      bodyBase64: Buffer.from(putBody).toString('base64'),
      contentType: 'text/plain',
      customMetadata: { owner: 'team-a' },
      tenantId: team,
    })
    expect(typeof put.op?.payload.bucketId).toBe('string')

    const metadata = {
      key: 'hello.txt',
      size: Buffer.byteLength(putBody),
      etag: createHash('md5').update(putBody).digest('hex'),
      uploaded: '2026-12-17T10:00:00.000Z',
      httpMetadata: { contentType: 'text/plain' },
      customMetadata: { owner: 'team-a' },
    }
    const get = await withCellOp(
      'R2_GET',
      {
        found: true,
        bodyBase64: Buffer.from(putBody).toString('base64'),
        object: metadata,
      },
      async () => s3('GET', `/s3/${bucket}/hello.txt`)
    )
    expect(get.response.status).toBe(200)
    expect(await get.response.text()).toBe(putBody)
    expect(get.response.headers.get('content-type')).toBe('text/plain')
    expect(get.response.headers.get('x-amz-meta-owner')).toBe('team-a')
    expect(get.response.headers.get('etag')).toBe(`"${metadata.etag}"`)

    const head = await withCellOp('R2_HEAD', { found: true, object: metadata }, async () =>
      s3('HEAD', `/s3/${bucket}/hello.txt`)
    )
    expect(head.response.status).toBe(200)
    expect(head.response.headers.get('content-length')).toBe(String(metadata.size))
    expect(await head.response.text()).toBe('')

    const ranged = await withCellOp(
      'R2_GET',
      { found: true, bodyBase64: Buffer.from(putBody).toString('base64'), object: metadata },
      async () => s3('GET', `/s3/${bucket}/hello.txt`, { headers: { range: 'bytes=0-4' } })
    )
    expect(ranged.response.status).toBe(206)
    expect(ranged.response.headers.get('content-range')).toBe('bytes 0-4/11')
    expect(await ranged.response.text()).toBe('hello')

    const missing = await withCellOp('R2_GET', { found: false }, async () =>
      s3('GET', `/s3/${bucket}/missing.txt`)
    )
    expect(missing.response.status).toBe(404)
    expect(await missing.response.text()).toContain('<Code>NoSuchKey</Code>')

    const badMd5 = await s3('PUT', `/s3/${bucket}/bad.txt`, {
      body: 'x',
      headers: { 'content-md5': Buffer.from('wrong').toString('base64') },
    })
    expect(badMd5.status).toBe(400)
    expect(await badMd5.text()).toContain('<Code>BadDigest</Code>')

    // Encoded keys round-trip through canonicalization and cell payloads.
    const encodedPut = await withCellOp('R2_PUT', { key: 'a b/é.txt' }, async () =>
      s3('PUT', `/s3/${bucket}/a%20b/%C3%A9.txt`, { body: 'utf8' })
    )
    expect(encodedPut.response.status).toBe(200)
    expect(encodedPut.op?.payload.key).toBe('a b/é.txt')

    // ListObjectsV2 pages through the cell cursor.
    const listPage1 = await withCellOp(
      'R2_LIST',
      {
        objects: [
          { ...metadata, key: 'docs/a.txt' },
          { ...metadata, key: 'docs/b.txt' },
        ],
        prefixes: [],
        truncated: true,
        cursor: 'page-2',
      },
      async () => s3('GET', `/s3/${bucket}?list-type=2&prefix=docs/&max-keys=2`)
    )
    expect(listPage1.op?.payload).toMatchObject({
      prefix: 'docs/',
      limit: 2,
      tenantId: team,
    })
    expect(listPage1.response.status).toBe(200)
    const page1Xml = await listPage1.response.text()
    expect(page1Xml).toContain('<Key>docs/a.txt</Key>')
    expect(page1Xml).toContain('<IsTruncated>true</IsTruncated>')
    const tokenMatch = /<NextContinuationToken>([^<]+)<\/NextContinuationToken>/.exec(page1Xml)
    expect(tokenMatch).toBeTruthy()
    const continuation = tokenMatch![1]!

    const listPage2 = await withCellOp(
      'R2_LIST',
      {
        objects: [{ ...metadata, key: 'docs/c.txt' }],
        prefixes: ['docs/sub/'],
        truncated: false,
        cursor: null,
      },
      async () =>
        s3(
          'GET',
          `/s3/${bucket}?list-type=2&prefix=docs/&max-keys=2&continuation-token=${encodeURIComponent(continuation)}`
        )
    )
    expect(listPage2.op?.payload.cursor).toBe('page-2')
    const page2Xml = await listPage2.response.text()
    expect(page2Xml).toContain('<Key>docs/c.txt</Key>')
    expect(page2Xml).toContain('<Prefix>docs/sub/</Prefix>')
    expect(page2Xml).toContain('<IsTruncated>false</IsTruncated>')

    // start-after filters out earlier keys across cell pages.
    const startAfter = await withCellOp(
      'R2_LIST',
      (op: { payload: Record<string, unknown> }) =>
        op.payload.cursor
          ? {
              objects: [
                { ...metadata, key: 'm.txt' },
                { ...metadata, key: 'n.txt' },
              ],
              prefixes: [],
              truncated: false,
              cursor: null,
            }
          : {
              objects: [
                { ...metadata, key: 'a.txt' },
                { ...metadata, key: 'b.txt' },
              ],
              prefixes: [],
              truncated: true,
              cursor: 'after-page-1',
            },
      async () => s3('GET', `/s3/${bucket}?list-type=2&start-after=m.txt&max-keys=2`)
    )
    expect(startAfter.response.status).toBe(200)
    expect(startAfter.ops).toHaveLength(2)
    expect(startAfter.ops[1]?.payload.cursor).toBe('after-page-1')
    const startAfterXml = await startAfter.response.text()
    expect(startAfterXml).toContain('<Key>n.txt</Key>')
    expect(startAfterXml).not.toContain('<Key>m.txt</Key>')
    expect(startAfterXml).not.toContain('<Key>a.txt</Key>')

    // Presigned GET verifies and serves; expired/wrong-secret URLs are refused.
    // Presigned GET verifies and serves; expired/wrong-secret URLs are refused.
    const presigned = presignUrl({
      method: 'GET',
      url: `http://s3.test/s3/${bucket}/hello.txt`,
      region: 'auto',
      accessKey,
      secretKey,
      expiresSec: 60,
      now: new Date(),
    })
    const presignedUrl = new URL(presigned)
    const presignedGet = await withCellOp(
      'R2_GET',
      { found: true, bodyBase64: Buffer.from(putBody).toString('base64'), object: metadata },
      async () =>
        app.request(presignedUrl.pathname + presignedUrl.search, {
          method: 'GET',
          headers: { host: presignedUrl.host },
        })
    )
    expect(presignedGet.response.status).toBe(200)
    expect(await presignedGet.response.text()).toBe(putBody)

    const expiredPresigned = new URL(
      presignUrl({
        method: 'GET',
        url: `http://s3.test/s3/${bucket}/hello.txt`,
        region: 'auto',
        accessKey,
        secretKey,
        expiresSec: 30,
        now: new Date(Date.now() - 120_000),
      })
    )
    const expired = await app.request(expiredPresigned.pathname + expiredPresigned.search, {
      method: 'GET',
      headers: { host: expiredPresigned.host },
    })
    expect(expired.status).toBe(403)
    expect(await expired.text()).toContain('Request has expired')
    const wrongPresigned = new URL(
      presignUrl({
        method: 'GET',
        url: `http://s3.test/s3/${bucket}/hello.txt`,
        region: 'auto',
        accessKey,
        secretKey: 'wrong-secret',
        expiresSec: 60,
        now: new Date(),
      })
    )
    const wrong = await app.request(wrongPresigned.pathname + wrongPresigned.search, {
      method: 'GET',
      headers: { host: wrongPresigned.host },
    })
    expect(wrong.status).toBe(403)
    expect(await wrong.text()).toContain('SignatureDoesNotMatch')

    // Single and bulk deletes map to R2_DELETE.
    const del = await withCellOp('R2_DELETE', { ok: true }, async () =>
      s3('DELETE', `/s3/${bucket}/hello.txt`)
    )
    expect(del.response.status).toBe(204)
    expect(del.op?.payload.keys).toEqual(['hello.txt'])

    const bulkXml = `<Delete><Quiet>false</Quiet><Object><Key>one.txt</Key></Object><Object><Key>two&amp;three.txt</Key></Object></Delete>`
    const bulk = await withCellOp('R2_DELETE', { ok: true }, async () =>
      s3('POST', `/s3/${bucket}?delete`, {
        body: bulkXml,
        headers: { 'content-type': 'application/xml' },
      })
    )
    expect(bulk.response.status).toBe(200)
    expect(bulk.op?.payload.keys).toEqual(['one.txt', 'two&three.txt'])
    expect(await bulk.response.text()).toContain('<Key>two&amp;three.txt</Key>')

    // Access audit records the token actor without leaking credentials.
    const audit = await pool.query(
      `select actor_kind, actor_id, team_id, action, resource_id, details
         from plane_audit_events
        where action='r2.object.write' and resource_id=$1
        order by id desc limit 1`,
      [`${bucket}/hello.txt`]
    )
    expect(audit.rows[0]).toMatchObject({
      actor_kind: 'r2_token',
      actor_id: tokenId,
      team_id: team,
    })
    expect(JSON.stringify(audit.rows[0].details)).not.toContain(secretKey)

    // Revocation takes effect on the next request and is audited.
    const revoked = await call('DELETE', `/api/v1/teams/${team}/r2/tokens/${tokenId}`)
    expect(revoked.status).toBe(200)
    expect(revoked.body.data.token.revokedAt).toBeTruthy()
    const afterRevoke = await s3('GET', '/')
    expect(afterRevoke.status).toBe(403)
    expect(await afterRevoke.text()).toContain('<Code>InvalidAccessKeyId</Code>')
    const revokeAudit = await pool.query(
      `select action from plane_audit_events where action='r2.s3_token.revoke' and resource_id=$1`,
      [tokenId]
    )
    expect(revokeAudit.rows).toHaveLength(1)

    // Expired tokens are refused even while unrevoked.
    const expiring = await call('POST', `/api/v1/teams/${team}/r2/tokens`, {
      label: 'short lived',
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
    })
    expect(expiring.status).toBe(201)
    const expiringToken = expiring.body.data.token as TokenView
    await pool.query(
      "update plane_r2_s3_tokens set expires_at=now()-interval '1 second' where id=$1",
      [expiringToken.id]
    )
    const expiredToken = await s3('GET', '/', {
      accessKey: expiringToken.accessKeyId,
      secret: expiringToken.secretAccessKey!,
    })
    expect(expiredToken.status).toBe(403)
    expect(await expiredToken.text()).toContain('<Code>InvalidAccessKeyId</Code>')
  })
})
