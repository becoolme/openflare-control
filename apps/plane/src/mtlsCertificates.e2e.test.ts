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

maybe('mTLS certificate worker bindings', () => {
  let pool: Pool
  let app: ReturnType<typeof createApp>
  const suffix = randomBytes(4).toString('hex')
  const cell = `mtlsb-cell-${suffix}`
  const team = `mtlsb-team-${suffix}`
  const otherTeam = `mtlsb-other-${suffix}`
  const worker = 'w'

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

  async function deploySource(bindings: unknown[], publish = true) {
    return call('POST', `/api/v1/cells/${cell}/teams/${team}/workers/${worker}/deploy-source`, {
      modules: [{ name: 'index.js', text: 'export default { fetch: () => new Response("ok") }' }],
      bindings,
      publish,
    })
  }

  async function latestEnvelope() {
    const result = await pool.query(
      `select revision, envelope from plane_publications
        where cell_id=$1 order by revision desc limit 1`,
      [cell]
    )
    return result.rows[0] as { revision: string | number; envelope: any } | undefined
  }

  async function renderInputs() {
    const res = await app.request(`/api/internal/clusters/${cell}/of/render-inputs`, {
      headers: { authorization: `Bearer ${TOKEN}` },
    })
    expect(res.status).toBe(200)
    return (await res.json()) as any
  }

  const mtlsBinding = (certificateId: string, name = 'MTLS') => ({
    type: 'MTLS_CERTIFICATE',
    name,
    resourceId: certificateId,
    permissionRead: true,
    permissionWrite: true,
  })

  async function uploadCert(
    name: string,
    targetTeam = team,
    input?: { certificatePem: string; privateKeyPem: string }
  ) {
    const material =
      input ?? (await generateClientCertificate(`cn-${name}-${randomBytes(3).toString('hex')}`))
    const created = await call('POST', `/api/v1/teams/${targetTeam}/mtls-certificates`, {
      name,
      ...material,
    })
    expect(created.status).toBe(201)
    return { certificateId: created.body.data.certificateId as string, input: material }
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
    await pool.query(
      'insert into plane_cells (cell_id, cluster_id) values ($1,$1) on conflict (cell_id) do nothing',
      [cell]
    )
    await pool.query(
      `insert into plane_cell_tokens (cell_id, token_hash) values ($1,$2)
         on conflict (cell_id) do update set token_hash=excluded.token_hash`,
      [cell, createHash('sha256').update(TOKEN).digest('hex')]
    )
    for (const id of [team, otherTeam]) {
      const created = await call('POST', '/api/v1/teams', { teamId: id, name: id })
      expect(created.status).toBe(201)
    }
    expect(
      (await call('POST', `/api/v1/cells/${cell}/workers`, { teamId: team, name: worker })).status
    ).toBe(201)
  })

  afterAll(async () => {
    await pool.end()
  })

  it('refuses admission on a cell that never claimed the mtlsCertificates capability', async () => {
    const { certificateId } = await uploadCert('binding-capability')
    const denied = await deploySource([mtlsBinding(certificateId)], false)
    expect(denied.status).toBe(409)
    expect(denied.body.error.code).toBe('OF_CELL_CAPABILITY_MISSING')
    expect(denied.body.error.message).toContain('mtlsCertificates')
    // The exact distinction the bit exists for: a cell that reported an
    // inventory without the bit fails the same way as a silent cell.
    await pool.query('update plane_cells set capabilities=$1 where cluster_id=$2', [
      JSON.stringify({ kv: true, secretsStore: true }),
      cell,
    ])
    const deniedAgain = await deploySource([mtlsBinding(certificateId)], false)
    expect(deniedAgain.status).toBe(409)
    expect(deniedAgain.body.error.message).toContain('mtlsCertificates')
  })

  it('rejects bindings to missing or foreign certificates at admission', async () => {
    await pool.query('update plane_cells set capabilities=$1 where cluster_id=$2', [
      JSON.stringify({ mtlsCertificates: true }),
      cell,
    ])
    const missing = await deploySource([mtlsBinding('f'.repeat(26))], false)
    expect(missing.status).toBe(400)
    expect(missing.body.error.message).toContain('mTLS certificate is not declared')

    const { certificateId: foreignId } = await uploadCert('foreign-cert', otherTeam)
    const foreign = await deploySource([mtlsBinding(foreignId)], false)
    expect(foreign.status).toBe(400)
    expect(foreign.body.error.message).toContain('mTLS certificate is not declared')

    const malformed = await deploySource([mtlsBinding('not-a-cert-id')], false)
    expect(malformed.status).toBe(400)
  })

  it('signs the certificate reference and revision, delivers key material only through render inputs', async () => {
    const { certificateId, input } = await uploadCert('binding-serving')
    const deployed = await deploySource([mtlsBinding(certificateId)])
    expect(deployed.status).toBe(201)

    const publication = await latestEnvelope()
    expect(publication).toBeTruthy()
    const tenant = publication!.envelope.payload.tenants.find((row: any) => row.tenantId === team)
    const serving = tenant.workers.find((row: any) => row.workerId === `${team}:${worker}`)
    const binding = serving.bindings.find((row: any) => row.type === 'mtlsCertificate')
    expect(binding).toMatchObject({
      name: 'MTLS',
      certificateId,
      certificateRevision: 1,
      permissions: { read: true, write: true },
    })
    const envelopeText = JSON.stringify(publication!.envelope)
    expect(envelopeText).not.toContain('BEGIN CERTIFICATE')
    expect(envelopeText).not.toContain('BEGIN PRIVATE KEY')
    expect(envelopeText).not.toContain(keyFragment(input.privateKeyPem))

    const inputs = await renderInputs()
    const payload = inputs.tenants[team].mtls[certificateId]
    expect(payload).toMatchObject({ revision: 1 })
    expect(payload.certificatePem).toContain('BEGIN CERTIFICATE')
    expect(payload.privateKeyPem).toBe(input.privateKeyPem.trim())

    // Certificate rotation republishes the serving worker with the new
    // revision fence — no redeploy, no version change.
    const beforeRevision = Number(publication!.revision)
    const rotatedInput = await generateClientCertificate('cn-rotated')
    const rotated = await call('PUT', `/api/v1/teams/${team}/mtls-certificates/${certificateId}`, {
      name: 'binding-serving',
      ...rotatedInput,
    })
    expect(rotated.status).toBe(200)
    expect(rotated.body.data.revision).toBe(2)

    const after = await latestEnvelope()
    expect(Number(after!.revision)).toBeGreaterThan(beforeRevision)
    const afterTenant = after!.envelope.payload.tenants.find((row: any) => row.tenantId === team)
    const afterServing = afterTenant.workers.find(
      (row: any) => row.workerId === `${team}:${worker}`
    )
    expect(afterServing.bindings.find((row: any) => row.type === 'mtlsCertificate')).toMatchObject({
      certificateId,
      certificateRevision: 2,
    })
    expect(JSON.stringify(after!.envelope)).not.toContain('BEGIN PRIVATE KEY')

    const inputsAfter = await renderInputs()
    expect(inputsAfter.tenants[team].mtls[certificateId].revision).toBe(2)
    expect(inputsAfter.tenants[team].mtls[certificateId].privateKeyPem).toBe(
      rotatedInput.privateKeyPem.trim()
    )

    const audit = await pool.query(
      `select details from plane_audit_events where resource_id=$1 and action='mtls_certificate.rotate'`,
      [certificateId]
    )
    expect(JSON.stringify(audit.rows)).not.toContain('BEGIN PRIVATE KEY')
    expect(JSON.stringify(audit.rows)).not.toContain(keyFragment(rotatedInput.privateKeyPem))
  })

  it('refuses deletion while an active version references the certificate', async () => {
    const { certificateId } = await uploadCert('binding-delete')
    expect((await deploySource([mtlsBinding(certificateId)])).status).toBe(201)

    const denied = await call('DELETE', `/api/v1/teams/${team}/mtls-certificates/${certificateId}`)
    expect(denied.status).toBe(409)
    expect(denied.body.error.code).toBe('OF_MTLS_CERTIFICATE_IN_USE')

    // Activating a version without the binding releases the certificate.
    expect((await deploySource([])).status).toBe(201)
    const allowed = await call('DELETE', `/api/v1/teams/${team}/mtls-certificates/${certificateId}`)
    expect(allowed.status).toBe(200)

    const inputs = await renderInputs()
    expect(inputs.tenants[team]?.mtls?.[certificateId]).toBeUndefined()
  })

  it('fails activation closed when the certificate of an inactive version no longer exists', async () => {
    await pool.query('update plane_cells set capabilities=$1 where cluster_id=$2', [
      JSON.stringify({ mtlsCertificates: true }),
      cell,
    ])
    const { certificateId } = await uploadCert('binding-reactivation')
    const withBinding = await deploySource([mtlsBinding(certificateId)])
    expect(withBinding.status).toBe(201)
    const inactiveVersionId = withBinding.body.data.version.versionId as string
    expect(inactiveVersionId).toBeTruthy()

    // Replacing the serving version releases the certificate, so the
    // delete succeeds — the inactive version keeps its reference but is
    // no obstacle by design. (201 mints a fresh version, 200 reuses the
    // content-addressed one an earlier test already deployed.)
    expect([200, 201]).toContain((await deploySource([])).status)
    const allowed = await call('DELETE', `/api/v1/teams/${team}/mtls-certificates/${certificateId}`)
    expect(allowed.status).toBe(200)

    // Rolling back to the version that still references the deleted
    // certificate must fail closed instead of re-signing a stranded
    // reference into the snapshot.
    const rollback = await call(
      'POST',
      `/api/v1/cells/${cell}/teams/${team}/workers/${worker}/versions/${inactiveVersionId}/activate`,
      {}
    )
    expect(rollback.status).toBe(409)
    expect(rollback.text).toContain('no longer exists')

    // The failed activation changed nothing: the replacement version is
    // still the one signed into the cell's publication.
    const publication = await latestEnvelope()
    const tenant = publication!.envelope.payload.tenants.find((row: any) => row.tenantId === team)
    const serving = tenant.workers.find((row: any) => row.workerId === `${team}:${worker}`)
    expect(serving.bindings.some((row: any) => row.type === 'mtlsCertificate')).toBe(false)
  })

  it('keeps certificate material out of every management read on the binding path', async () => {
    const { certificateId, input } = await uploadCert('binding-reads')
    expect((await deploySource([mtlsBinding(certificateId)])).status).toBe(201)

    const versionList = await call(
      'GET',
      `/api/v1/cells/${cell}/teams/${team}/workers/${worker}/versions`
    )
    expect(versionList.status).toBe(200)
    for (const text of [versionList.text]) {
      expect(text).not.toContain('BEGIN PRIVATE KEY')
      expect(text).not.toContain(keyFragment(input.privateKeyPem))
    }
    const catalog = await call('GET', `/api/v1/cells/${cell}/services?teamId=${team}`)
    expect(catalog.status).toBe(200)
    const entry = catalog.body.data.mtlsCertificates.find(
      (row: any) => row.certificateId === certificateId
    )
    expect(entry).toBeTruthy()
    expect(entry.binding).toMatchObject({ type: 'MTLS_CERTIFICATE', resourceId: certificateId })
    expect(catalog.text).not.toContain('BEGIN CERTIFICATE')
    expect(catalog.text).not.toContain('BEGIN PRIVATE KEY')
  })
})
