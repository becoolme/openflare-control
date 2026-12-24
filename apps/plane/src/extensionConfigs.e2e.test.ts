/* eslint-disable @typescript-eslint/no-explicit-any -- JSON assertions in this e2e test */
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Pool } from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createApp } from './routes.js'
import { createPlaneStore } from './store.js'
import { createSecretsCipher } from './secretsCipher.js'
import { secretContexts } from './secretContexts.js'
import { testMetricsStore } from './metrics/testing.js'
import type { BundleStore } from 'openflare-control'

const url = process.env.DATABASE_URL
const maybe = url ? describe : describe.skip
const ADMIN = 'extension-config-admin-token-0123456789ab'
const EXT_A = 'ext-alpha'
const EXT_B = 'ext-beta'

const hasPostgresDumpTools = (() => {
  try {
    execFileSync('pg_dump', ['--version'], { stdio: 'ignore' })
    execFileSync('pg_restore', ['--version'], { stdio: 'ignore' })
    return true
  } catch {
    // ignore: the probe only learns whether pg_dump/pg_restore exist; their absence skips the test
    return false
  }
})()

function pgToolArgs(databaseUrl: string, database?: string): string[] {
  const parsed = new URL(databaseUrl)
  return [
    '--host',
    parsed.hostname,
    '--port',
    parsed.port || '5432',
    '--username',
    decodeURIComponent(parsed.username),
    '--dbname',
    database ?? decodeURIComponent(parsed.pathname.replace(/^\//, '')),
  ]
}

function pgToolEnv(databaseUrl: string): NodeJS.ProcessEnv {
  const parsed = new URL(databaseUrl)
  return { ...process.env, PGPASSWORD: decodeURIComponent(parsed.password) }
}

class NoBundles implements BundleStore {
  async put() {
    return { key: 'x', sha256: 'f'.repeat(64) }
  }
  async get() {
    return null
  }
}

maybe('extension configuration e2e', () => {
  const schema = `extension_configs_${Date.now()}_${Math.floor(Math.random() * 100000)}`
  let pool: Pool
  let app: ReturnType<typeof createApp>
  let tokenA = ''
  let tokenB = ''
  const auth = { authorization: `Bearer ${ADMIN}` }

  async function response(method: string, path: string, init: RequestInit = {}) {
    const res = await app.request(path, {
      method,
      ...init,
      headers: { ...auth, ...(init.headers as Record<string, string> | undefined) },
    })
    return { status: res.status, body: await res.json().catch(() => null), headers: res.headers }
  }

  async function createExtensionKey(extensionId: string): Promise<string> {
    const res = await response('POST', '/api/v1/api-keys', {
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        label: `${extensionId} credential`,
        scopes: ['system:read'],
        extensionId,
      }),
    })
    expect(res.status, JSON.stringify(res.body)).toBe(201)
    const keyId = res.body.data.key.id as string
    expect(res.body.data.key.extensionId).toBe(extensionId)
    const listed = await response('GET', '/api/v1/api-keys')
    expect(listed.status).toBe(200)
    expect(
      listed.body.data.keys.find((candidate: any) => candidate.id === keyId)?.extensionId
    ).toBe(extensionId)
    const patched = await response('PATCH', `/api/v1/api-keys/${keyId}`, {
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ label: `${extensionId} credential (renamed)` }),
    })
    expect(patched.status, JSON.stringify(patched.body)).toBe(200)
    expect(patched.body.data.key.extensionId).toBe(extensionId)
    return res.body.data.key.token as string
  }

  async function putConfig(
    extensionId: string,
    key: string,
    bytes: Uint8Array,
    revision: number,
    contentType = 'application/vnd.openflare.test'
  ) {
    return response(
      'PUT',
      `/api/v1/system/extensions/${extensionId}/config/${key}?revision=${revision}`,
      {
        headers: { 'content-type': contentType },
        body: bytes as BodyInit,
      }
    )
  }

  async function internalConfig(token: string, query = '') {
    const res = await app.request(`/api/internal/extensions/config${query}`, {
      headers: { authorization: `Bearer ${token}` },
    })
    return { status: res.status, body: await res.json().catch(() => null) }
  }

  beforeAll(async () => {
    pool = new Pool({
      connectionString: url,
      options: '-c search_path=' + schema + ',public',
    })
    await pool.query('create schema ' + schema)
    await pool.query(await readFile(new URL('./schema.sql', import.meta.url), 'utf8'))
    app = createApp({
      metrics: testMetricsStore(),
      store: createPlaneStore(pool),
      pool,
      bundleStore: new NoBundles(),
      adminToken: ADMIN,
      secrets: createSecretsCipher('extension-config-test-secrets-key-0001'),
    })
    tokenA = await createExtensionKey(EXT_A)
    tokenB = await createExtensionKey(EXT_B)
  })

  afterAll(async () => {
    await pool.end()
    const cleanup = new Pool({ connectionString: url })
    try {
      await cleanup.query('drop schema if exists ' + schema + ' cascade')
    } finally {
      await cleanup.end()
    }
  })

  it('writes opaque bytes as owner and reads exactly those bytes as the owning extension', async () => {
    const plaintext = Buffer.concat([
      Buffer.from('extension-secret-marker:', 'utf8'),
      Buffer.from([0, 0xff, 0xfe, 0x80, 1, 10]),
    ])
    const written = await putConfig(EXT_A, 'endpoint', plaintext, 0)
    expect(written.status, JSON.stringify(written.body)).toBe(200)
    expect(written.body.data.config).toMatchObject({
      extensionId: EXT_A,
      key: 'endpoint',
      contentType: 'application/vnd.openflare.test',
      sizeBytes: plaintext.length,
      sha256: createHash('sha256').update(plaintext).digest('hex'),
      revision: 1,
      updatedBy: 'admin:master',
      updatedAt: expect.any(String),
    })
    expect(JSON.stringify(written.body)).not.toContain('value')
    expect(JSON.stringify(written.body)).not.toContain(plaintext.toString('base64'))

    const stored = await pool.query(
      'select value from plane_extension_configs where extension_id=$1 and key=$2',
      [EXT_A, 'endpoint']
    )
    const sealed = stored.rows[0]?.value as Buffer
    expect(sealed.subarray(0, 7).toString('utf8')).toBe('enc:v2:')
    expect(sealed.includes(plaintext)).toBe(false)
    expect(sealed.toString('utf8')).not.toContain('extension-secret-marker')

    const owned = await internalConfig(tokenA)
    expect(owned.status, JSON.stringify(owned.body)).toBe(200)
    const row = owned.body.data.configs.find((config: any) => config.key === 'endpoint')
    expect(row).toMatchObject({
      contentType: 'application/vnd.openflare.test',
      sizeBytes: plaintext.length,
      sha256: createHash('sha256').update(plaintext).digest('hex'),
      revision: 1,
    })
    expect(Buffer.from(row.valueBase64, 'base64')).toEqual(plaintext)

    const other = await internalConfig(tokenB)
    expect(other.status).toBe(200)
    expect(other.body.data.configs.some((config: any) => config.key === 'endpoint')).toBe(false)
    const cross = await internalConfig(tokenB, `?extensionId=${EXT_A}`)
    expect(cross.status).toBe(403)
    expect(cross.body.error.code).toBe('OF_EXTENSION_CONFIG_FORBIDDEN')

    const master = await internalConfig(ADMIN)
    expect(master.status).toBe(401)
  })

  it('returns metadata only on the product API and enforces optimistic revisions', async () => {
    const first = await putConfig(EXT_A, 'token', Buffer.from('product-api-never-shows-this'), 0)
    expect(first.status).toBe(200)
    const metadata = await response('GET', `/api/v1/system/extensions/${EXT_A}/config/token`)
    expect(metadata.status).toBe(200)
    expect(metadata.body.data.config).toMatchObject({
      revision: 1,
      extensionId: EXT_A,
      key: 'token',
      contentType: 'application/vnd.openflare.test',
      sizeBytes: Buffer.byteLength('product-api-never-shows-this'),
      sha256: createHash('sha256').update('product-api-never-shows-this').digest('hex'),
      updatedBy: 'admin:master',
      updatedAt: expect.any(String),
    })
    expect(JSON.stringify(metadata.body)).not.toContain('product-api-never-shows-this')
    expect(JSON.stringify(metadata.body)).not.toContain('valueBase64')
    expect(metadata.body.data.config.value).toBeUndefined()

    expect((await putConfig(EXT_A, 'token', Buffer.from('create-conflict'), 0)).status).toBe(409)
    expect((await putConfig(EXT_A, 'token', Buffer.from('stale'), 99)).status).toBe(409)
    const updated = await putConfig(EXT_A, 'token', Buffer.from('replacement-secret'), 1)
    expect(updated.status).toBe(200)
    expect(updated.body.data.config.revision).toBe(2)

    expect(
      (
        await response('DELETE', `/api/v1/system/extensions/${EXT_A}/config/token?revision=1`, {
          method: 'DELETE',
        })
      ).status
    ).toBe(409)
    const deleted = await response(
      'DELETE',
      `/api/v1/system/extensions/${EXT_A}/config/token?revision=2`,
      {
        method: 'DELETE',
      }
    )
    expect(deleted.status, JSON.stringify(deleted.body)).toBe(200)
    expect(deleted.body.data).toEqual({ deleted: true })
    const deleteAudit = await pool.query(
      `select details from plane_audit_events
        where action='extension_config.delete' and resource_id=$1
        order by occurred_at desc limit 1`,
      [`${EXT_A}/token`]
    )
    expect(deleteAudit.rows[0]?.details).toMatchObject({
      key: 'token',
      sizeBytes: Buffer.byteLength('replacement-secret'),
      sha256: createHash('sha256').update('replacement-secret').digest('hex'),
      revision: 2,
    })
    expect((await response('GET', `/api/v1/system/extensions/${EXT_A}/config/token`)).status).toBe(
      404
    )
    const owned = await internalConfig(tokenA)
    expect(owned.body.data.configs.some((config: any) => config.key === 'token')).toBe(false)
  })

  it('audits key, size, content type and revision with a digest but without the value', async () => {
    const secret = 'audit-secret-value-never-in-log'
    const written = await putConfig(EXT_A, 'audit-key', Buffer.from(secret), 0, 'text/plain')
    expect(written.status).toBe(200)
    const audit = await pool.query(
      `select details from plane_audit_events
        where action='extension_config.set' and resource_id=$1
        order by occurred_at desc limit 1`,
      [`${EXT_A}/audit-key`]
    )
    expect(audit.rowCount).toBe(1)
    expect(audit.rows[0].details).toMatchObject({
      key: 'audit-key',
      sizeBytes: secret.length,
      sha256: createHash('sha256').update(secret).digest('hex'),
      contentType: 'text/plain',
      revision: 1,
    })
    expect(JSON.stringify(audit.rows[0].details)).not.toContain(secret)
    expect(JSON.stringify(audit.rows[0].details)).not.toContain(
      Buffer.from(secret).toString('base64')
    )
  })

  it('accepts exactly 64 KiB and rejects one byte more', async () => {
    const exact = new Uint8Array(64 * 1024).fill(7)
    expect((await putConfig(EXT_A, 'exact-limit', exact, 0)).status).toBe(200)
    const tooLarge = new Uint8Array(64 * 1024 + 1).fill(7)
    const rejected = await putConfig(EXT_A, 'too-large', tooLarge, 0)
    expect(rejected.status).toBe(413)
  })

  it.skipIf(!hasPostgresDumpTools)('survives a logical plane backup and restore', async () => {
    const plaintext = Buffer.concat([
      Buffer.from('restored-extension-secret:', 'utf8'),
      Buffer.from([0, 0xff, 33]),
    ])
    const written = await putConfig(EXT_A, 'backup-key', plaintext, 0)
    expect(written.status).toBe(200)
    const database = `extension_restore_${Date.now()}_${Math.floor(Math.random() * 100000)}`
    const dir = await mkdtemp(join(tmpdir(), 'extension-config-backup-'))
    const dump = join(dir, 'plane.pgdump')
    const admin = new Pool({ connectionString: url })
    try {
      execFileSync(
        'pg_dump',
        [...pgToolArgs(url!), '--format=custom', '--schema', schema, '--file', dump],
        { env: pgToolEnv(url!), stdio: 'pipe' }
      )
      await admin.query(`create database "${database}"`)
      execFileSync('pg_restore', [...pgToolArgs(url!, database), dump], {
        env: pgToolEnv(url!),
        stdio: 'pipe',
      })
      const restoredUrl = new URL(url!)
      restoredUrl.pathname = `/${database}`
      const restoredPool = new Pool({
        connectionString: restoredUrl.toString(),
        options: '-c search_path=' + schema + ',public',
      })
      try {
        const { rows } = await restoredPool.query(
          'select value from plane_extension_configs where extension_id=$1 and key=$2',
          [EXT_A, 'backup-key']
        )
        expect(rows).toHaveLength(1)
        const cipher = createSecretsCipher('extension-config-test-secrets-key-0001')
        expect(
          cipher.decryptBytes(
            rows[0].value as Uint8Array,
            secretContexts.extensionConfigValue(EXT_A, 'backup-key')
          )
        ).toEqual(plaintext)
      } finally {
        await restoredPool.end()
      }
    } finally {
      await admin.query(`drop database if exists "${database}" with (force)`).catch(() => {})
      await admin.end()
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('refuses scoped API keys on the owner/admin configuration routes', async () => {
    const created = await response('POST', '/api/v1/api-keys', {
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ label: 'star operator key', scopes: ['*'] }),
    })
    expect(created.status).toBe(201)
    const keyAuth = { authorization: `Bearer ${created.body.data.key.token as string}` }
    for (const [method, path] of [
      ['GET', `/api/v1/system/extensions/${EXT_A}/config/endpoint`],
      ['PUT', `/api/v1/system/extensions/${EXT_A}/config/endpoint?revision=1`],
      ['DELETE', `/api/v1/system/extensions/${EXT_A}/config/endpoint?revision=1`],
    ] as const) {
      const res = await app.request(path, { method, headers: keyAuth })
      expect(res.status, `${method} ${path}`).toBe(403)
      await res.body?.cancel()
    }
  })

  it('rejects management credentials without an extension binding on the internal channel', async () => {
    const created = await response('POST', '/api/v1/api-keys', {
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ label: 'ordinary operator key', scopes: ['system:read'] }),
    })
    expect(created.status).toBe(201)
    const denied = await internalConfig(created.body.data.key.token)
    expect(denied.status).toBe(403)
    expect(denied.body.error.code).toBe('OF_EXTENSION_CREDENTIAL_REQUIRED')
  })
})
