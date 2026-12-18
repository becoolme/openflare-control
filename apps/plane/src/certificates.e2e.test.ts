/* eslint-disable @typescript-eslint/no-explicit-any -- JSON assertions in route tests */
/**
 * Imported-certificate lifecycle against real Postgres: dry-run writes
 * nothing, an actual import seals the private key, the metadata listing never
 * returns key material, and the cell-side endpoint hands the materializer the
 * decrypted chain.
 */
import { readFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { Pool } from 'pg'
import { bundleKeyFor, type BundleStore } from 'openflare-control'
import { applySchema } from './applySchema.js'
import { createSecretsCipher } from './secretsCipher.js'
import { createPlaneStore } from './store.js'
import { createApp } from './routes.js'
import { resolvePlaneSigningKey } from './signing.js'
import { testMetricsStore } from './metrics/testing.js'
import { secretContexts } from './secretContexts.js'

const url = process.env.DATABASE_URL
const maybe = url ? describe : describe.skip
const TOKEN = 'certificates-test-admin-token'
const SECRETS_KEY = 'certificates-test-secrets-key-0001'

class MemoryBundles implements BundleStore {
  readonly objects = new Map<string, Uint8Array>()
  async put(_key: string, body: Uint8Array) {
    const digest = createHash('sha256').update(body).digest('hex')
    this.objects.set(digest, body)
    return { key: bundleKeyFor(digest), sha256: digest }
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

const fixture = (name: string): string =>
  readFileSync(new URL(`./fixtures/acme/${name}`, import.meta.url), 'utf8')

maybe('imported ACME certificates', () => {
  let pool: Pool
  let app: ReturnType<typeof createApp>
  const cell = `cert-cell-${Date.now().toString(36)}`

  async function call(
    method: string,
    path: string,
    body?: string
  ): Promise<{ status: number; body: any; text: string }> {
    const res = await app.request(path, {
      method,
      headers: {
        authorization: `Bearer ${TOKEN}`,
        'content-type': 'application/json',
      },
      body,
    })
    const text = await res.text()
    return { status: res.status, body: text ? JSON.parse(text) : null, text }
  }

  beforeAll(async () => {
    pool = new Pool({ connectionString: url })
    await applySchema(pool)
    app = createApp({
      metrics: testMetricsStore(),
      store: createPlaneStore(pool),
      pool,
      bundleStore: new MemoryBundles(),
      adminToken: TOKEN,
      signing: resolvePlaneSigningKey('test-certificates-signing-key-0123456789'),
      secrets: createSecretsCipher(SECRETS_KEY),
      certificateTakeoverDays: 7,
    })
    await pool.query('delete from plane_certificates')
    await pool.query(
      'insert into plane_cells (cell_id, cluster_id) values ($1,$1) on conflict (cell_id) do nothing',
      [cell]
    )
  })

  afterAll(async () => {
    await pool.query('delete from plane_certificates')
    await pool.end()
  })

  it('dry-runs without writing and reports skipped certificates', async () => {
    const result = await call(
      'POST',
      '/api/v1/certificates/import?dryRun=1&hostname=example.com&hostname=www.example.com',
      fixture('acme-v3.json')
    )
    expect(result.status).toBe(200)
    expect(result.body.data.dryRun).toBe(true)
    expect(result.body.data.imported).toHaveLength(1)
    expect(result.body.data.imported[0].hostnames).toEqual(['example.com', 'www.example.com'])
    expect(result.body.data.imported[0].renewalDue).toBe(false)
    expect(result.body.data.skipped.map((issue: any) => issue.code)).toEqual([
      'not-configured',
      'not-configured',
    ])
    const rows = await pool.query('select count(*)::int as n from plane_certificates')
    expect(rows.rows[0].n).toBe(0)
    expect(result.text).not.toContain('PRIVATE KEY')
  })

  it('stores the chain with a sealed private key and lists metadata only', async () => {
    const imported = await call(
      'POST',
      '/api/v1/certificates/import?hostname=example.com&hostname=www.example.com',
      fixture('acme-v3.json')
    )
    expect(imported.status).toBe(200)
    expect(imported.body.data.dryRun).toBe(false)
    expect(imported.text).not.toContain('PRIVATE KEY')

    const stored = await pool.query(
      'select fingerprint, certificate_pem, private_key_enc from plane_certificates'
    )
    expect(stored.rows).toHaveLength(1)
    expect(stored.rows[0].certificate_pem).toContain('BEGIN CERTIFICATE')
    expect(stored.rows[0].private_key_enc).toMatch(/^enc:v2:/)
    expect(stored.rows[0].private_key_enc).not.toContain('PRIVATE KEY')

    const list = await call('GET', '/api/v1/certificates')
    expect(list.status).toBe(200)
    expect(list.body.data.certificates).toHaveLength(1)
    expect(list.body.data.certificates[0].fingerprint).toBe(stored.rows[0].fingerprint)
    expect(list.body.data.certificates[0].renewalDue).toBe(false)
    expect(list.text).not.toContain('PRIVATE KEY')
    expect(list.text).not.toContain('BEGIN CERTIFICATE')
  })

  it('serves decrypted material only on the trusted cell endpoint', async () => {
    const served = await call('GET', `/api/v1/cells/${cell}/certificates`)
    expect(served.status).toBe(200)
    expect(served.body.data.certificates).toHaveLength(1)
    expect(served.body.data.certificates[0].hostnames).toEqual(['example.com', 'www.example.com'])
    expect(served.body.data.certificates[0].certificatePem).toContain('BEGIN CERTIFICATE')
    expect(served.body.data.certificates[0].privateKeyPem).toContain('PRIVATE KEY')
    expect(served.body.data.renewalTakeoverDays).toBe(7)
  })

  it('reports unusable entries without aborting the usable ones', async () => {
    const result = await call(
      'POST',
      '/api/v1/certificates/import?dryRun=1&hostnames=example.com,www.example.com,expired.example,mismatch.example,bad-base64.example',
      fixture('acme-invalid-entries.json')
    )
    expect(result.status).toBe(200)
    expect(result.body.data.imported).toEqual([])
    const codes = new Set(result.body.data.invalid.map((issue: any) => issue.code))
    expect(codes.has('key-mismatch')).toBe(true)
    expect(codes.has('expired')).toBe(true)
    expect(codes.has('chain-incomplete')).toBe(true)
    expect(codes.has('domain-mismatch')).toBe(true)
    expect(result.text).not.toContain('BEGIN')
  })

  it('rejects malformed and empty documents', async () => {
    const malformed = await call('POST', '/api/v1/certificates/import', '{')
    expect(malformed.status).toBe(400)
    expect(malformed.body.error.code).toBe('OF_ACME_IMPORT_INVALID')

    const empty = await call('POST', '/api/v1/certificates/import', ' \n')
    expect(empty.status).toBe(400)
    expect(empty.body.error.code).toBe('OF_ACME_IMPORT_EMPTY')
  })

  it('stops serving a certificate inside the renewal takeover window', async () => {
    const secrets = createSecretsCipher(SECRETS_KEY)
    const fingerprint = 'f'.repeat(64)
    await pool.query(
      `insert into plane_certificates
         (fingerprint, hostnames, certificate_pem, private_key_enc, source, source_resolver,
          not_before, not_after)
       values ($1,$2,$3,$4,'ACME_JSON','le', now()-interval '1 day', now()+interval '3 days')`,
      [
        fingerprint,
        ['renew.example'],
        'test-certificate-pem',
        secrets.encrypt('test-private-key', secretContexts.certificatePrivateKey(fingerprint)),
      ]
    )
    try {
      const list = await call('GET', '/api/v1/certificates')
      const renewal = list.body.data.certificates.find(
        (entry: any) => entry.fingerprint === fingerprint
      )
      expect(renewal?.renewalDue).toBe(true)

      const served = await call('GET', `/api/v1/cells/${cell}/certificates`)
      const fingerprints = served.body.data.certificates.map((entry: any) => entry.fingerprint)
      expect(fingerprints).not.toContain(fingerprint)
    } finally {
      await pool.query('delete from plane_certificates where fingerprint=$1', [fingerprint])
    }
  })
})
