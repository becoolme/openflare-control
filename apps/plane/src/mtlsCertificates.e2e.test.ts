/* eslint-disable @typescript-eslint/no-explicit-any -- JSON assertions in route tests */
/**
 * mTLS client-certificate lifecycle against real Postgres: upload validates
 * and seals the private key, reads are metadata-only, rotation keeps the
 * stable certificate id and bumps its revision, expiry is visible in read
 * metadata, and deletion/team cleanup remove the sealed material.
 */
import 'reflect-metadata'
import { readFileSync } from 'node:fs'
import { createHash, randomBytes } from 'node:crypto'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { Pool } from 'pg'
import {
  BasicConstraintsExtension,
  ExtendedKeyUsage,
  ExtendedKeyUsageExtension,
  KeyUsageFlags,
  KeyUsagesExtension,
  PemConverter,
  X509CertificateGenerator,
} from '@peculiar/x509'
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
const TOKEN = 'mtls-certificates-test-admin-token'
const SECRETS_KEY = 'mtls-certificates-test-secrets-key-01'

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

const readAcme = (name: string) =>
  JSON.parse(readFileSync(new URL(`./fixtures/acme/${name}`, import.meta.url), 'utf8')) as {
    le: { Certificates: { certificate?: string; key?: string }[] }
  }
const acme = readAcme('acme-v3.json')
const invalidAcme = readAcme('acme-invalid-entries.json')

const generatedAlgorithm = { name: 'ECDSA', namedCurve: 'P-256', hash: 'SHA-256' } as const

async function generateClientCertificate(cn: string) {
  if (!globalThis.crypto?.subtle) throw new Error('WebCrypto is unavailable')
  const keys = await globalThis.crypto.subtle.generateKey(generatedAlgorithm, true, [
    'sign',
    'verify',
  ])
  const now = Date.now()
  const certificate = await X509CertificateGenerator.createSelfSigned({
    name: `CN=${cn}`,
    notBefore: new Date(now - 60_000),
    notAfter: new Date(now + 2 * 365 * 24 * 60 * 60 * 1000),
    signingAlgorithm: generatedAlgorithm,
    keys,
    extensions: [
      new BasicConstraintsExtension(false, undefined, true),
      new KeyUsagesExtension(KeyUsageFlags.digitalSignature, true),
      new ExtendedKeyUsageExtension([ExtendedKeyUsage.clientAuth]),
    ],
  })
  const pkcs8 = await globalThis.crypto.subtle.exportKey('pkcs8', keys.privateKey)
  return {
    certificatePem: certificate.toString('pem'),
    privateKeyPem: PemConverter.encode(pkcs8, PemConverter.PrivateKeyTag),
  }
}

const fixture = (index: number, source = acme) => ({
  certificatePem: Buffer.from(source.le.Certificates[index]!.certificate!, 'base64').toString(
    'utf8'
  ),
  privateKeyPem: Buffer.from(source.le.Certificates[index]!.key!, 'base64').toString('utf8'),
})
const body = (name: string, index: number, source = acme) => ({ name, ...fixture(index, source) })
const keyFragment = (pem: string) => pem.split('\n')[1]!

maybe('team mTLS certificates', () => {
  let pool: Pool
  let app: ReturnType<typeof createApp>
  const suffix = randomBytes(4).toString('hex')
  const team = `mtls-team-${suffix}`
  const otherTeam = `mtls-other-${suffix}`
  const generated: { certificatePem: string; privateKeyPem: string }[] = []

  async function call(
    method: string,
    path: string,
    payload?: unknown
  ): Promise<{ status: number; body: any; text: string }> {
    const res = await app.request(path, {
      method,
      headers: {
        authorization: `Bearer ${TOKEN}`,
        ...(payload === undefined ? {} : { 'content-type': 'application/json' }),
      },
      body: payload === undefined ? undefined : JSON.stringify(payload),
    })
    const text = await res.text()
    return { status: res.status, body: text ? JSON.parse(text) : null, text }
  }

  const createTeam = async (id: string) => {
    const result = await call('POST', '/api/v1/teams', { teamId: id, name: id })
    expect(result.status).toBe(201)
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
      signing: resolvePlaneSigningKey('test-mtls-certificates-signing-key-0123456789'),
      secrets: createSecretsCipher(SECRETS_KEY),
    })
    for (let index = 0; index < 5; index += 1) {
      generated.push(await generateClientCertificate(`generated-${suffix}-${index}.test`))
    }
    await createTeam(team)
    await createTeam(otherTeam)
  })

  afterAll(async () => {
    await pool.query('delete from plane_mtls_certificates where team_id = any($1)', [
      [team, otherTeam],
    ])
    await pool.query('delete from plane_teams where team_id = any($1)', [[team, otherTeam]])
    await pool.end()
  })

  it('uploads, seals and lists certificate metadata without key or chain material', async () => {
    const input = body('payments-client', 0)
    const created = await call('POST', `/api/v1/teams/${team}/mtls-certificates`, input)
    expect(created.status).toBe(201)
    const certificate = created.body.data
    expect(certificate.certificateId).toMatch(/^[a-z0-9]{26}$/)
    expect(certificate.name).toBe('payments-client')
    expect(certificate.fingerprint).toMatch(/^[0-9a-f]{64}$/)
    expect(certificate.status).toBe('active')
    expect(certificate.revision).toBe(1)
    expect(certificate.chainCertificates).toBe(2)
    expect(created.text).not.toContain('BEGIN CERTIFICATE')
    expect(created.text).not.toContain('BEGIN PRIVATE KEY')
    expect(created.text).not.toContain(keyFragment(input.privateKeyPem))

    const stored = await pool.query(
      `select certificate_pem, private_key_enc from plane_mtls_certificates
        where team_id=$1 and certificate_id=$2`,
      [team, certificate.certificateId]
    )
    expect(stored.rows).toHaveLength(1)
    expect(stored.rows[0].certificate_pem).toContain('BEGIN CERTIFICATE')
    expect(stored.rows[0].private_key_enc).toMatch(/^enc:v2:/)
    expect(stored.rows[0].private_key_enc).not.toContain('PRIVATE KEY')
    const cipher = createSecretsCipher(SECRETS_KEY)
    expect(
      cipher.decrypt(
        stored.rows[0].private_key_enc,
        secretContexts.mtlsCertificatePrivateKey(certificate.certificateId)
      )
    ).toBe(input.privateKeyPem.trim())

    const list = await call('GET', `/api/v1/teams/${team}/mtls-certificates`)
    expect(list.status).toBe(200)
    expect(list.body.data.certificates.map((entry: any) => entry.certificateId)).toContain(
      certificate.certificateId
    )
    expect(list.text).not.toContain('BEGIN CERTIFICATE')
    expect(list.text).not.toContain('BEGIN PRIVATE KEY')
    expect(list.text).not.toContain(keyFragment(input.privateKeyPem))

    const detail = await call(
      'GET',
      `/api/v1/teams/${team}/mtls-certificates/${certificate.certificateId}`
    )
    expect(detail.status).toBe(200)
    expect(detail.body.data.fingerprint).toBe(certificate.fingerprint)
    expect(detail.text).not.toContain('BEGIN CERTIFICATE')
    expect(detail.text).not.toContain('BEGIN PRIVATE KEY')
  })

  it('rejects malformed, expired and mismatched material before writing anything', async () => {
    const valid = body('invalid-candidate', 0)
    const mismatched = {
      ...valid,
      privateKeyPem: fixture(1).privateKeyPem,
    }
    for (const [payload, message] of [
      [{ ...valid, certificatePem: 'not pem' }, 'certificatePem'],
      [{ ...valid, privateKeyPem: 'not pem' }, 'privateKeyPem'],
      [mismatched, 'does not match'],
      [body('expired-candidate', 1, invalidAcme), 'expired'],
    ] as const) {
      const result = await call('POST', `/api/v1/teams/${team}/mtls-certificates`, payload)
      expect(result.status).toBe(400)
      expect(result.body.error.code).toBe('OF_MTLS_CERTIFICATE_INVALID')
      expect(result.body.error.message).toContain(message)
      expect(result.text).not.toContain('BEGIN PRIVATE KEY')
    }
    const stored = await pool.query(
      `select count(*)::int as n from plane_mtls_certificates
        where team_id=$1 and name in ('invalid-candidate','expired-candidate')`,
      [team]
    )
    expect(stored.rows[0].n).toBe(0)
  })

  it('rejects duplicate names and duplicate leaf material in one team', async () => {
    const input = body('duplicate-client', 1)
    const created = await call('POST', `/api/v1/teams/${team}/mtls-certificates`, input)
    expect(created.status).toBe(201)

    const sameName = await call('POST', `/api/v1/teams/${team}/mtls-certificates`, {
      ...body('duplicate-client', 0, readAcme('acme-v2.json')),
    })
    expect(sameName.status).toBe(409)
    expect(sameName.body.error.code).toBe('OF_MTLS_CERTIFICATE_EXISTS')

    const sameMaterial = await call('POST', `/api/v1/teams/${team}/mtls-certificates`, {
      ...input,
      name: 'same-material',
    })
    expect(sameMaterial.status).toBe(409)
    expect(sameMaterial.body.error.code).toBe('OF_MTLS_CERTIFICATE_EXISTS')

    const sameMaterialOtherTeam = await call(
      'POST',
      `/api/v1/teams/${otherTeam}/mtls-certificates`,
      { ...input, name: 'other-team-copy' }
    )
    expect(sameMaterialOtherTeam.status).toBe(201)
  })

  it('rotates under the stable id, audits public expiry metadata and never audits key material', async () => {
    const originalInput = { name: 'rotation-client', ...generated[0]! }
    const created = await call('POST', `/api/v1/teams/${team}/mtls-certificates`, originalInput)
    expect(created.status).toBe(201)
    const id = created.body.data.certificateId as string

    const replacementInput = { name: 'rotation-client', ...generated[1]! }
    const rotated = await call(
      'PUT',
      `/api/v1/teams/${team}/mtls-certificates/${id}`,
      replacementInput
    )
    expect(rotated.status).toBe(200)
    expect(rotated.body.data.certificateId).toBe(id)
    expect(rotated.body.data.revision).toBe(2)
    expect(rotated.body.data.fingerprint).not.toBe(created.body.data.fingerprint)
    expect(rotated.body.data.subject).toContain('generated-')
    expect(rotated.text).not.toContain('BEGIN PRIVATE KEY')

    const stored = await pool.query(
      'select private_key_enc from plane_mtls_certificates where team_id=$1 and certificate_id=$2',
      [team, id]
    )
    const cipher = createSecretsCipher(SECRETS_KEY)
    expect(
      cipher.decrypt(stored.rows[0].private_key_enc, secretContexts.mtlsCertificatePrivateKey(id))
    ).toBe(replacementInput.privateKeyPem.trim())

    const audit = await pool.query(
      `select action, details from plane_audit_events
        where resource_id=$1 and action like 'mtls_certificate.%' order by id`,
      [id]
    )
    expect(audit.rows.map((row) => row.action)).toEqual([
      'mtls_certificate.create',
      'mtls_certificate.rotate',
    ])
    const rotation = audit.rows.find((row) => row.action === 'mtls_certificate.rotate')
    expect(rotation.details.notAfter).toBe(rotated.body.data.notAfter)
    expect(rotation.details.previousFingerprint).toBe(created.body.data.fingerprint)
    expect(JSON.stringify(audit.rows)).not.toContain(keyFragment(replacementInput.privateKeyPem))
    expect(JSON.stringify(audit.rows)).not.toContain('BEGIN PRIVATE KEY')
  })

  it('exposes expired and not-yet-valid lifecycle states in metadata reads', async () => {
    const created = await call('POST', `/api/v1/teams/${team}/mtls-certificates`, {
      name: 'expiry-client',
      ...generated[2]!,
    })
    expect(created.status).toBe(201)
    const id = created.body.data.certificateId as string

    await pool.query(
      `update plane_mtls_certificates
        set not_before=now()-interval '2 days', not_after=now()-interval '1 day'
        where team_id=$1 and certificate_id=$2`,
      [team, id]
    )
    let detail = await call('GET', `/api/v1/teams/${team}/mtls-certificates/${id}`)
    expect(detail.status).toBe(200)
    expect(detail.body.data.status).toBe('expired')

    await pool.query(
      `update plane_mtls_certificates
        set not_before=now()+interval '1 day', not_after=now()+interval '2 days'
        where team_id=$1 and certificate_id=$2`,
      [team, id]
    )
    detail = await call('GET', `/api/v1/teams/${team}/mtls-certificates/${id}`)
    expect(detail.status).toBe(200)
    expect(detail.body.data.status).toBe('not-yet-valid')
  })

  it('deletes certificates and reports missing ids distinctly', async () => {
    const created = await call('POST', `/api/v1/teams/${team}/mtls-certificates`, {
      name: 'delete-client',
      ...generated[3]!,
    })
    expect(created.status).toBe(201)
    const id = created.body.data.certificateId as string

    const deleted = await call('DELETE', `/api/v1/teams/${team}/mtls-certificates/${id}`)
    expect(deleted.status).toBe(200)
    expect(deleted.body.data.deleted).toBe(true)

    const missing = await call('GET', `/api/v1/teams/${team}/mtls-certificates/${id}`)
    expect(missing.status).toBe(404)
    expect(missing.body.error.code).toBe('OF_MTLS_CERTIFICATE_NOT_FOUND')
    const stored = await pool.query(
      'select count(*)::int as n from plane_mtls_certificates where team_id=$1 and certificate_id=$2',
      [team, id]
    )
    expect(stored.rows[0].n).toBe(0)
  })

  it('removes certificate material when the owning team is deleted', async () => {
    const disposable = `mtls-disposable-${suffix}`
    await createTeam(disposable)
    const input = { name: 'team-delete-client', ...generated[4]! }
    const created = await call('POST', `/api/v1/teams/${disposable}/mtls-certificates`, input)
    expect(created.status).toBe(201)
    const id = created.body.data.certificateId as string

    const deletedTeam = await call('DELETE', `/api/v1/teams/${disposable}`)
    expect(deletedTeam.status).toBe(200)
    const stored = await pool.query(
      'select count(*)::int as n from plane_mtls_certificates where certificate_id=$1',
      [id]
    )
    expect(stored.rows[0].n).toBe(0)
  })
})
