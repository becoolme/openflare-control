/* eslint-disable @typescript-eslint/no-explicit-any -- JSON assertions in this e2e test */
/**
 * Step-up enforcement against a real Postgres: `grace` actions pass within
 * the window after a second-factor proof and answer `OF_STEP_UP_REQUIRED`
 * after it; `POST /auth/verify` with `purpose: "step_up"` renews the window
 * in place and, for an `always` action, mints a single-use token bound to the
 * session, the action and the resource; member credentials are refused with
 * no methods unless the policy allows them (MCP consent included); sessions
 * without a factor are not asked, and `require_enrollment` confines them to
 * enrollment; `sign_in_required` off skips the sign-in factor but not
 * step-up; and the audit and notification trail.
 */
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import { Pool } from 'pg'
import type { BundleStore } from 'openflare-control'
import { createApp } from './routes.js'
import { createPlaneStore } from './store.js'
import { resolvePlaneSigningKey } from './signing.js'
import { createSecretsCipher } from './secretsCipher.js'
import { testMetricsStore } from './metrics/testing.js'
import { base32Decode, hotp, totpStep } from './mfa/totp.js'
import { clearSecondFactors } from './mfa/store.js'
import { MEMBER_CONSENT_NEEDS_STEP_UP } from './mcp/oauth.js'
import { secretContexts } from './secretContexts.js'

const url = process.env.DATABASE_URL
const maybe = url ? describe : describe.skip
const ADMIN = 'su-admin-token-0123456789abcdef01234'
const PASSWORD = 'su-console-password-0123456789abcdef'
const SECRETS_KEY = 'su-secrets-key-test-000000000000001'
const RESOURCE = 'http://localhost/mcp'
const REDIRECT = 'http://127.0.0.1:39125/callback'

class NoBundles implements BundleStore {
  async put() {
    return { key: 'x', sha256: 'f'.repeat(64) }
  }
  async get() {
    return null
  }
}

type Headers = Record<string, string>
const sha256 = (value: string) => createHash('sha256').update(value).digest('hex')
const s256 = (value: string) => createHash('sha256').update(value).digest('base64url')

maybe('step-up enforcement e2e', () => {
  let app: ReturnType<typeof createApp>
  let pool: Pool
  const suffix = Date.now().toString(36)
  const team = `su-${suffix}`.slice(0, 40)
  const channel = `su-e2e-${suffix}`
  const admin: Headers = { authorization: `Bearer ${ADMIN}`, 'content-type': 'application/json' }
  const session = (token: string, extra: Headers = {}): Headers => ({
    authorization: `Session ${token}`,
    'content-type': 'application/json',
    'x-openflare-console-request': '1',
    ...extra,
  })
  const bearer = (token: string): Headers => ({
    authorization: `Bearer ${token}`,
    'content-type': 'application/json',
  })

  async function call(method: string, path: string, headers: Headers, body?: unknown) {
    const res = await app.request(path, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
    })
    const text = await res.text()
    let json: any
    try {
      json = JSON.parse(text)
    } catch {
      json = null
    }
    return { status: res.status, body: json, text }
  }

  async function ok(method: string, path: string, body?: unknown): Promise<any> {
    const res = await call(method, path, admin, body)
    expect(res.status, `${method} ${path}: ${res.text}`).toBeLessThan(300)
    return res.body
  }

  async function signIn(login: string, password: string) {
    const res = await call(
      'POST',
      '/api/v1/auth/sign-in',
      { 'content-type': 'application/json' },
      { login, password }
    )
    expect(res.status, res.text).toBe(201)
    return res.body.data as {
      token: string
      aal: number
      secondFactorRequired: boolean
      enrollmentRequired: boolean
    }
  }

  async function newMember(name: string) {
    const login = `su-${name}-${suffix}`.slice(0, 60)
    const created = await ok('POST', '/api/v1/members', { login, teamId: team, role: 'viewer' })
    return { login, credential: created.data.credential as string }
  }

  async function freshCode(kind: 'admin' | 'member', login: string, secret: string) {
    await pool.query(
      'update plane_mfa_totp set last_step=null where principal_kind=$1 and login=$2',
      [kind, login]
    )
    return hotp(base32Decode(secret), totpStep(Date.now()))
  }

  /** Enroll TOTP from `token`'s session; confirming rotates the session. */
  async function enroll(token: string, password: string) {
    const started = await call('POST', '/api/v1/auth/mfa/totp', session(token), { password })
    expect(started.status, started.text).toBe(201)
    const secret = started.body.data.secret as string
    const confirmed = await call('POST', '/api/v1/auth/mfa/totp/confirm', session(token), {
      code: hotp(base32Decode(secret), totpStep(Date.now())),
    })
    expect(confirmed.status, confirmed.text).toBe(200)
    return { secret, token: confirmed.body.data.token as string }
  }

  /** A verified (aal 2) session for a principal that holds TOTP. */
  async function verifiedSession(
    kind: 'admin' | 'member',
    login: string,
    password: string,
    secret: string
  ) {
    const pending = await signIn(login, password)
    const res = await call('POST', '/api/v1/auth/verify', session(pending.token), {
      method: 'totp',
      code: await freshCode(kind, login, secret),
    })
    expect(res.status, res.text).toBe(200)
    return res.body.data.token as string
  }

  /** The admin principal with TOTP freshly enrolled (any earlier factor
   * cleared first), from a new session. */
  async function adminWithTotp() {
    await clearSecondFactors(pool, 'admin', 'admin')
    await pool.query("delete from plane_mfa_attempts where principal_kind='admin'")
    return enroll((await signIn('admin', PASSWORD)).token, PASSWORD)
  }

  /** A deployer of `team`, which lets members manage registry credentials:
   * `registry_credentials.create` is a protected action members can reach. */
  async function newDeployer(name: string) {
    const login = `su-${name}-${suffix}`.slice(0, 60)
    const created = await ok('POST', '/api/v1/members', { login, teamId: team, role: 'deployer' })
    return { login, credential: created.data.credential as string }
  }
  const registryPath = () => `/api/v1/teams/${team}/registry-credentials`
  const addRegistry = (headers: Headers) =>
    call('POST', registryPath(), headers, {
      name: `r${randomBytes(4).toString('hex')}`,
      registry: 'ghcr.io',
      username: 'bot',
      password: 'registry-password',
      repositoryPrefix: 'acme/',
    })

  async function setPolicy(update: Record<string, unknown>) {
    const res = await call('PUT', '/api/v1/auth/step-up/policy', admin, update)
    expect(res.status, res.text).toBe(200)
  }

  const expireGrace = (token: string) =>
    pool.query(
      `update plane_console_sessions set step_up_at = now() - interval '1 hour' where id_hash=$1`,
      [sha256(token)]
    )

  const stepUp = async (
    token: string,
    kind: 'admin' | 'member',
    login: string,
    secret: string,
    binding: Record<string, string> = {}
  ) =>
    call('POST', '/api/v1/auth/verify', session(token), {
      purpose: 'step_up',
      method: 'totp',
      code: await freshCode(kind, login, secret),
      ...binding,
    })

  /** Lower bound for `audit()` lookups, from the database clock that stamps
   * `occurred_at`. Suites run serially on one database, so a client-side
   * `Date.now() - 1000` window can reach back into the previous file's events. */
  const dbNow = async (): Promise<Date> => (await pool.query('select now() as t')).rows[0].t

  async function audit(action: string, since: Date, outcome = 'success'): Promise<any[]> {
    const { rows } = await pool.query(
      `select action, outcome, actor_kind, actor_id, resource_kind, resource_id, details
         from plane_audit_events
        where action=$1 and outcome=$3 and occurred_at >= $2 order by id`,
      [action, since, outcome]
    )
    return rows
  }

  const form = (path: string, fields: Record<string, string>) =>
    app.request(path, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams(fields).toString(),
    })

  /** Submit the MCP consent form with `credential`. */
  async function consent(credential: string) {
    const registered = await app.request('/oauth/register', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ client_name: 'Step-up test client', redirect_uris: [REDIRECT] }),
    })
    expect(registered.status).toBe(201)
    const clientId = ((await registered.json()) as any).client_id as string
    const res = await form('/oauth/authorize', {
      response_type: 'code',
      client_id: clientId,
      redirect_uri: REDIRECT,
      scope: 'mcp',
      resource: RESOURCE,
      code_challenge: s256(`v${randomBytes(48).toString('hex')}`),
      code_challenge_method: 'S256',
      credential,
    })
    return { status: res.status, text: await res.text() }
  }

  beforeAll(async () => {
    pool = new Pool({ connectionString: url })
    await pool.query(await readFile(new URL('./schema.sql', import.meta.url), 'utf8'))
    app = createApp({
      store: createPlaneStore(pool),
      pool,
      adminToken: ADMIN,
      consolePassword: PASSWORD,
      signing: resolvePlaneSigningKey('su-signing-secret-test-0000000000001'),
      secrets: createSecretsCipher(SECRETS_KEY),
      bundleStore: new NoBundles(),
      metrics: testMetricsStore(),
      mcp: {
        enabled: true,
        publicUrl: RESOURCE,
        allowedOrigins: [],
        accessTokenTtlS: 3600,
        refreshTokenTtlS: 86400,
        rateLimit: {
          windowMs: 60_000,
          registerPerWindow: 100_000,
          authorizePerWindow: 100_000,
          tokenPerWindow: 100_000,
          revokePerWindow: 100_000,
          mcpPerWindow: 100_000,
        },
      },
    })
    await ok('POST', '/api/v1/teams', { teamId: team, name: team })
    await pool.query('update plane_teams set allow_member_container_deploy=true where team_id=$1', [
      team,
    ])
    await pool.query(
      `insert into plane_notification_channels (channel_id, kind, name, recipients)
       values ($1, 'email', 'step-up e2e', array['ops@example.test'])`,
      [channel]
    )
    await pool.query(
      `insert into plane_notification_subscriptions (channel_id, event_type)
       values ($1, 'auth.second_factor.repeated_failures')`,
      [channel]
    )
    await pool.query('delete from plane_step_up_policy where id = 1')
    await clearSecondFactors(pool, 'admin', 'admin')
    await pool.query("delete from plane_mfa_attempts where principal_kind='admin'")
  })

  afterEach(async () => {
    // Every case starts from Recommended (no stored policy).
    await pool.query('delete from plane_step_up_policy where id = 1')
  })

  afterAll(async () => {
    if (!pool) return
    // Other suites sign the admin in with the password alone.
    await clearSecondFactors(pool, 'admin', 'admin')
    await pool.query("delete from plane_mfa_attempts where principal_kind='admin'")
    await pool.query('delete from plane_notification_channels where channel_id=$1', [channel])
    await pool.end()
  })

  it('Recommended: grace actions pass in the window, then ask; step-up renews it in place', async () => {
    const since = await dbNow()
    const { secret, token } = await adminWithTotp()
    const createKey = () =>
      call('POST', '/api/v1/api-keys', session(token), { label: 'su', scopes: ['workers:read'] })

    // Enrolling proves the new factor only: the grace window is not open yet.
    const first = await createKey()
    expect(first.status, first.text).toBe(403)
    expect(first.body.error.code).toBe('OF_STEP_UP_REQUIRED')
    expect((await stepUp(token, 'admin', 'admin', secret)).status).toBe(200)
    expect((await createKey()).status).toBe(201)

    await expireGrace(token)
    const refused = await createKey()
    expect(refused.status, refused.text).toBe(403)
    expect(refused.body.error).toEqual({
      code: 'OF_STEP_UP_REQUIRED',
      message: "Confirm it's you to create an API key",
      action: 'api_keys.create',
      label: 'Create an API key',
      methods: ['totp', 'recovery'],
      mode: 'grace',
      resource: '/api/v1/api-keys',
    })
    // The acceptance set: CLI login approval and the audit log are protected
    // too; the check runs before the handler reads the body.
    const cli = await call('POST', '/api/v1/cli-auth/approve', session(token), {})
    expect(cli.status).toBe(403)
    expect(cli.body.error).toMatchObject({
      code: 'OF_STEP_UP_REQUIRED',
      action: 'cli_auth.approve',
    })
    // The registered-request approval is the same action and is protected
    // before the id is looked up.
    const registeredCli = await call(
      'POST',
      `/api/v1/cli-auth/requests/${'A'.repeat(22)}/approve`,
      session(token),
      {}
    )
    expect(registeredCli.status).toBe(403)
    expect(registeredCli.body.error).toMatchObject({
      code: 'OF_STEP_UP_REQUIRED',
      action: 'cli_auth.approve',
    })
    const log = await call('GET', '/api/v1/audit-events', session(token))
    expect(log.body.error).toMatchObject({ code: 'OF_STEP_UP_REQUIRED', action: 'audit.read' })
    const exportCell = `su-d1-${randomBytes(5).toString('hex')}`
    const exportDatabase = randomBytes(13).toString('hex')
    const exportOp = randomUUID()
    const exportArtifact = randomBytes(13).toString('hex')
    const exportPath = `/api/v1/cells/${exportCell}/d1/databases/${exportDatabase}/export`
    const downloadPath = `/api/v1/cells/${exportCell}/d1/databases/${exportDatabase}/exports/${exportOp}/download-url`
    await pool.query(
      'insert into plane_cells (cell_id, cluster_id, capabilities) values ($1,$1,$2)',
      [exportCell, JSON.stringify({ d1: true, d1CellOps: true, d1Transfer: true })]
    )
    await pool.query(
      `insert into plane_d1_databases (database_id, team_id, cluster_id, name)
       values ($1,$2,$3,$4)`,
      [exportDatabase, team, exportCell, `su-d1-${randomBytes(4).toString('hex')}`]
    )
    await pool.query(
      `insert into plane_cell_ops (id, cell_id, worker_id, resource_key, kind, payload, status, team_id)
       values ($1,$2,'',$3,'EXPORT','{}'::jsonb,'DONE',$4)`,
      [exportOp, exportCell, exportDatabase, team]
    )
    await pool.query(
      `insert into plane_d1_transfer_artifacts
         (artifact_id, cell_id, team_id, database_id, direction, op_id, sha256, bytes)
       values ($1,$2,$3,$4,'export',$5,$6,1)`,
      [exportArtifact, exportCell, team, exportDatabase, exportOp, 'a'.repeat(64)]
    )
    const exportRes = await call('POST', exportPath, session(token), {})
    expect(exportRes.status, exportRes.text).toBe(403)
    expect(exportRes.body.error).toMatchObject({
      code: 'OF_STEP_UP_REQUIRED',
      action: 'd1.database.export',
      mode: 'grace',
      resource: exportPath,
    })
    const downloadRes = await call('POST', downloadPath, session(token), {})
    expect(downloadRes.status, downloadRes.text).toBe(403)
    expect(downloadRes.body.error).toMatchObject({
      code: 'OF_STEP_UP_REQUIRED',
      action: 'd1.database.export.download',
      mode: 'grace',
      resource: downloadPath,
    })
    const exportOps = () =>
      pool.query(
        `select id from plane_cell_ops
          where cell_id=$1 and resource_key=$2 and kind='EXPORT'`,
        [exportCell, exportDatabase]
      )
    expect((await exportOps()).rowCount).toBe(1)
    // Routine actions are `off` under Recommended.
    expect((await call('GET', '/api/v1/identity', session(token))).status).toBe(200)
    expect(
      (
        await call('POST', '/api/v1/teams', session(token), {
          teamId: `${team}-b`.slice(0, 40),
          name: 'b',
        })
      ).status
    ).toBe(201)

    const stepped = await stepUp(token, 'admin', 'admin', secret)
    expect(stepped.status, stepped.text).toBe(200)
    expect(stepped.body.data).toEqual({
      purpose: 'step_up',
      aal: 2,
      action: null,
      resource: null,
      stepUpAt: expect.any(String),
    })
    // Renewed in place: the same session token, no rotation.
    expect((await createKey()).status).toBe(201)
    const allowedExport = await call('POST', exportPath, session(token), {})
    expect(allowedExport.status, allowedExport.text).toBe(202)
    expect(allowedExport.body.data.opId).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
    )
    expect((await exportOps()).rowCount).toBe(2)
    const allowedDownload = await call('POST', downloadPath, session(token), {})
    expect(allowedDownload.status, allowedDownload.text).toBe(200)
    expect(allowedDownload.body.data.path).toMatch(
      new RegExp(`^/api/d1-transfer-download/${exportArtifact}\\?`)
    )
    await pool.query('delete from plane_d1_transfer_artifacts where artifact_id=$1', [
      exportArtifact,
    ])
    await pool.query('delete from plane_cell_ops where cell_id=$1 and resource_key=$2', [
      exportCell,
      exportDatabase,
    ])
    await pool.query('delete from plane_d1_databases where database_id=$1', [exportDatabase])
    await pool.query('delete from plane_cells where cell_id=$1', [exportCell])

    const denied = (await audit('auth.step_up.denied', since, 'denied')).filter(
      (e) => e.actor_id === 'master'
    )
    expect(denied.map((e) => e.details.stepUpAction)).toEqual(
      expect.arrayContaining([
        'api_keys.create',
        'cli_auth.approve',
        'audit.read',
        'd1.database.export',
        'd1.database.export.download',
      ])
    )
    expect(
      denied
        .filter((e) => e.details.stepUpAction === 'api_keys.create')
        .map((e) => [e.details.mode, e.details.reason])
    ).toEqual([
      ['grace', 'never_verified'],
      ['grace', 'grace_expired'],
    ])
    const [succeeded] = (await audit('auth.step_up.succeeded', since)).filter(
      (e) => e.actor_id === 'master'
    )
    expect(succeeded.details).toMatchObject({ method: 'totp' })
    expect(JSON.stringify([...denied, succeeded])).not.toContain(token)
  })

  it('stale console sessions cannot read certificate private keys or decrypted render inputs', async () => {
    const { secret } = await adminWithTotp()
    const token = await verifiedSession('admin', 'admin', PASSWORD, secret)
    await expireGrace(token)

    const unique = randomBytes(6).toString('hex')
    const cell = `su-sensitive-${unique}`
    const workerId = `su-worker-${unique}`
    const versionId = `su-version-${unique}`
    const fingerprint = randomBytes(32).toString('hex')
    const renderInputSecret = `render-input-secret-${unique}`
    const privateKey = `step-up-private-key-plaintext-${unique}`
    const renderPath = `/api/v1/cells/${cell}/render-inputs`
    const certificatesPath = `/api/v1/cells/${cell}/certificates`

    try {
      await pool.query('insert into plane_cells (cell_id, cluster_id) values ($1,$1)', [cell])
      await pool.query(
        `insert into plane_workers
           (id, team_id, cluster_id, name, runtime, status, active_version_id)
         values ($1,$2,$3,$4,'OF','ACTIVE',$5)`,
        [workerId, team, cell, `sensitive-${unique}`, versionId]
      )
      await pool.query(
        `insert into plane_versions
           (version_id, worker_id, bundle_sha256, bindings_fingerprint, status, row)
         values ($1,$2,$3,$4,'ACTIVE',$5::jsonb)`,
        [versionId, workerId, 'a'.repeat(64), 'b'.repeat(64), JSON.stringify({ bindings: [] })]
      )
      await pool.query('insert into plane_secrets (worker_id, key, value) values ($1,$2,$3)', [
        workerId,
        'TOKEN',
        createSecretsCipher(SECRETS_KEY).encrypt(
          renderInputSecret,
          secretContexts.workerSecret(workerId, 'TOKEN')
        ),
      ])
      const notBefore = new Date(Date.now() - 3_600_000)
      const notAfter = new Date(Date.now() + 180 * 86_400_000)
      await pool.query(
        `insert into plane_certificates
           (fingerprint, hostnames, matched_hostnames, certificate_pem, private_key_enc,
            not_before, not_after)
         values ($1,$2,$2,$3,$4,$5,$6)`,
        [
          fingerprint,
          [`step-up-${unique}.example.test`],
          'step-up test certificate',
          createSecretsCipher(SECRETS_KEY).encrypt(
            privateKey,
            secretContexts.certificatePrivateKey(fingerprint)
          ),
          notBefore,
          notAfter,
        ]
      )

      const render = await call('GET', renderPath, session(token))
      expect(render.status, render.text).toBe(403)
      expect(render.body.error).toMatchObject({
        code: 'OF_STEP_UP_REQUIRED',
        action: 'cells.render_inputs.read',
        mode: 'grace',
        resource: renderPath,
      })
      expect(JSON.stringify(render.body)).not.toContain(renderInputSecret)

      const certificates = await call('GET', certificatesPath, session(token))
      expect(certificates.status, certificates.text).toBe(403)
      expect(certificates.body.error).toMatchObject({
        code: 'OF_STEP_UP_REQUIRED',
        action: 'certificates.private_key.read',
        mode: 'grace',
        resource: certificatesPath,
      })
      expect(JSON.stringify(certificates.body)).not.toContain(privateKey)

      const stored = await pool.query(
        'select value from plane_secrets where worker_id=$1 and key=$2',
        [workerId, 'TOKEN']
      )
      expect(stored.rows[0]?.value).toMatch(/^enc:v2:/)

      expect((await stepUp(token, 'admin', 'admin', secret)).status).toBe(200)
      const allowedRender = await call('GET', renderPath, session(token))
      expect(allowedRender.status, allowedRender.text).toBe(200)
      expect(JSON.stringify(allowedRender.body)).toContain(renderInputSecret)
      const allowedCertificates = await call('GET', certificatesPath, session(token))
      expect(allowedCertificates.status, allowedCertificates.text).toBe(200)
      expect(JSON.stringify(allowedCertificates.body)).toContain(privateKey)
    } finally {
      await pool.query('delete from plane_certificates where fingerprint=$1', [fingerprint])
      await pool.query('delete from plane_workers where id=$1', [workerId])
      await pool.query('delete from plane_cells where cell_id=$1', [cell])
    }
  })

  it('stale console sessions cannot mint preview links that reveal access tokens', async () => {
    const since = await dbNow()
    const { secret } = await adminWithTotp()
    const token = await verifiedSession('admin', 'admin', PASSWORD, secret)
    await expireGrace(token)

    const unique = randomBytes(6).toString('hex')
    const previewId = randomBytes(13).toString('hex')
    const paths = [
      [
        'workers.git.preview.link',
        `/api/v1/cells/su-pv-${unique}/teams/${team}/workers/pv-worker-${unique}/git-deploy/previews/${previewId}/link`,
      ],
      [
        'containers.git.preview.link',
        `/api/v1/cells/su-pv-${unique}/teams/${team}/containers/pv-app-${unique}/git-deploy/previews/${previewId}/link`,
      ],
    ] as const

    for (const [action, path] of paths) {
      const refused = await call('POST', path, session(token), {})
      expect(refused.status, refused.text).toBe(403)
      expect(refused.body.error).toMatchObject({
        code: 'OF_STEP_UP_REQUIRED',
        action,
        mode: 'grace',
        resource: path,
      })
      // The handler never ran, so no share URL carrying a token was minted.
      expect(JSON.stringify(refused.body)).not.toContain('openflare_preview_token')
    }

    // Actor-scoped: suites sharing this database (authz.e2e) also collect
    // preview-link denials for member credentials in parallel.
    const denied = (await audit('auth.step_up.denied', since, 'denied')).filter(
      (e) => e.actor_id === 'master' && paths.some(([action]) => e.details.stepUpAction === action)
    )
    expect(denied.map((e) => e.details.stepUpAction).sort()).toEqual(
      paths.map(([action]) => action).sort()
    )

    // A fresh proof opens the grace window: the same requests now pass
    // step-up and reach the handler (404: no such git binding in this test).
    expect((await stepUp(token, 'admin', 'admin', secret)).status).toBe(200)
    for (const [, path] of paths) {
      const allowed = await call('POST', path, session(token), {})
      expect(allowed.status, allowed.text).toBe(404)
      expect(allowed.body.error.code).toBe('OF_GIT_BINDING_NOT_FOUND')
    }
  })

  it('stale console sessions cannot create, reveal or rotate a team notification secret', async () => {
    const since = await dbNow()
    const { secret } = await adminWithTotp()
    const token = await verifiedSession('admin', 'admin', PASSWORD, secret)
    const unique = randomBytes(6).toString('hex')
    const channelId = randomBytes(13).toString('hex').slice(0, 26)
    const originalSecret = `whsec_step_up_original_${unique}`
    const cipher = createSecretsCipher(SECRETS_KEY)
    const channelsBase = `/api/v1/teams/${team}/notifications/channels`
    const rotatePath = `${channelsBase}/${channelId}/rotate-secret`
    const revealPath = `${channelsBase}/${channelId}/reveal-secret`
    const sealedOf = async () =>
      (
        await pool.query(
          'select secret_sealed from plane_notification_channels where channel_id=$1',
          [channelId]
        )
      ).rows[0].secret_sealed as string
    const teamChannelCount = async () =>
      Number(
        (
          await pool.query(
            'select count(*)::int as n from plane_notification_channels where team_id=$1',
            [team]
          )
        ).rows[0].n
      )
    // An IP-literal https URL passes the SSRF guard with no DNS stub, so
    // the denied create below would succeed (201 + secret) without step-up.
    const hookUrl = `https://1.1.1.1/hook-${unique}`
    const createdIds: string[] = []
    try {
      await pool.query(
        `insert into plane_notification_channels
           (channel_id, team_id, kind, name, url_sealed, secret_sealed)
         values ($1, $2, 'webhook', 'step-up rotate', $3, $4)`,
        [
          channelId,
          team,
          cipher.encrypt(hookUrl, secretContexts.notificationChannelUrl(channelId)),
          cipher.encrypt(originalSecret, secretContexts.notificationChannelSecret(channelId)),
        ]
      )
      const sealedBefore = await sealedOf()
      const countBefore = await teamChannelCount()
      await expireGrace(token)

      // The handler must not run: no new secret is returned, the sealed
      // secret is untouched, and no channel is created.
      const rotate = await call('POST', rotatePath, session(token))
      expect(rotate.status, rotate.text).toBe(403)
      expect(rotate.body.error).toMatchObject({
        code: 'OF_STEP_UP_REQUIRED',
        action: 'teams.notification_channel.rotate_secret',
        mode: 'grace',
        resource: rotatePath,
      })
      expect(JSON.stringify(rotate.body)).not.toContain(originalSecret)

      const reveal = await call('POST', revealPath, session(token))
      expect(reveal.status, reveal.text).toBe(403)
      expect(reveal.body.error).toMatchObject({
        code: 'OF_STEP_UP_REQUIRED',
        action: 'teams.notification_channel.reveal_secret',
        mode: 'grace',
        resource: revealPath,
      })
      expect(JSON.stringify(reveal.body)).not.toContain(originalSecret)

      const create = await call('POST', channelsBase, session(token), {
        kind: 'webhook',
        name: 'stale create',
        url: hookUrl,
        events: ['deploy.succeeded'],
      })
      expect(create.status, create.text).toBe(403)
      expect(create.body.error).toMatchObject({
        code: 'OF_STEP_UP_REQUIRED',
        action: 'teams.notification_channel.create',
        mode: 'grace',
        resource: channelsBase,
      })
      expect(JSON.stringify(create.body)).not.toContain('whsec_')
      expect(await sealedOf()).toBe(sealedBefore)
      expect(await teamChannelCount()).toBe(countBefore)

      // A fresh proof opens the grace window: rotation returns the new
      // secret once and seals it in place of the old one.
      expect((await stepUp(token, 'admin', 'admin', secret)).status).toBe(200)
      const revealed = await call('POST', revealPath, session(token))
      expect(revealed.status, revealed.text).toBe(200)
      expect(revealed.body.data.secret).toBe(originalSecret)
      const rotated = await call('POST', rotatePath, session(token))
      expect(rotated.status, rotated.text).toBe(200)
      expect(rotated.body.data.secret).toMatch(/^whsec_/)
      expect(rotated.body.data.secret).not.toBe(originalSecret)
      expect(
        cipher.decrypt(await sealedOf(), secretContexts.notificationChannelSecret(channelId))
      ).toBe(rotated.body.data.secret)

      // Creation works in the window too, returning its secret exactly once.
      const created = await call('POST', channelsBase, session(token), {
        kind: 'webhook',
        name: 'step-up create',
        url: hookUrl,
        events: ['deploy.succeeded'],
      })
      expect(created.status, created.text).toBe(201)
      const createdId = String(created.body.data.id)
      createdIds.push(createdId)
      expect(created.body.data.secret).toMatch(/^whsec_/)
      const createdSealed = (
        await pool.query(
          'select secret_sealed from plane_notification_channels where channel_id=$1',
          [createdId]
        )
      ).rows[0].secret_sealed as string
      expect(
        cipher.decrypt(createdSealed, secretContexts.notificationChannelSecret(createdId))
      ).toBe(created.body.data.secret)
      expect(await teamChannelCount()).toBe(countBefore + 1)

      const denied = (await audit('auth.step_up.denied', since, 'denied')).filter(
        (e) => e.actor_id === 'master'
      )
      expect(denied.map((e) => e.details.stepUpAction)).toEqual(
        expect.arrayContaining([
          'teams.notification_channel.create',
          'teams.notification_channel.reveal_secret',
          'teams.notification_channel.rotate_secret',
        ])
      )
      expect(JSON.stringify(denied)).not.toContain(originalSecret)
      expect(JSON.stringify(denied)).not.toContain(rotated.body.data.secret)
    } finally {
      await pool.query('delete from plane_notification_channels where channel_id = any($1)', [
        [channelId, ...createdIds],
      ])
    }
  })

  it('enrolling a factor does not open or extend the grace window', async () => {
    const since = await dbNow()
    const { login, credential } = await newDeployer('enroll-grace')
    // A factorless session has never stepped up; enrolling keeps it that way.
    const { secret, token } = await enroll((await signIn(login, credential)).token, credential)
    const never = await addRegistry(session(token))
    expect(never.body.error).toMatchObject({
      code: 'OF_STEP_UP_REQUIRED',
      action: 'registry_credentials.create',
    })

    // A session whose grace window has lapsed: removing the factor and
    // enrolling a new one carries the old step-up time over.
    expect((await stepUp(token, 'member', login, secret)).status).toBe(200)
    expect((await addRegistry(session(token))).status).toBeLessThan(300)
    await expireGrace(token)
    const removed = await call('DELETE', '/api/v1/auth/mfa/totp', session(token), {
      method: 'totp',
      code: await freshCode('member', login, secret),
    })
    expect(removed.status, removed.text).toBe(200)
    const lapsed = await pool.query(
      'select step_up_at from plane_console_sessions where id_hash=$1',
      [sha256(token)]
    )
    const reenrolled = await enroll(token, credential)
    const carried = await pool.query(
      'select step_up_at from plane_console_sessions where id_hash=$1',
      [sha256(reenrolled.token)]
    )
    expect(carried.rows[0].step_up_at).toEqual(lapsed.rows[0].step_up_at)
    const expired = await addRegistry(session(reenrolled.token))
    expect(expired.body.error).toMatchObject({
      code: 'OF_STEP_UP_REQUIRED',
      action: 'registry_credentials.create',
    })
    const denied = (await audit('auth.step_up.denied', since, 'denied')).filter(
      (e) => e.actor_id === login
    )
    expect(denied.map((e) => e.details.reason)).toEqual(['never_verified', 'grace_expired'])

    // A sign-in verify does open it.
    const verified = await verifiedSession('member', login, credential, reenrolled.secret)
    expect((await addRegistry(session(verified))).status).toBeLessThan(300)
  })

  it('the grace window follows grace_minutes', async () => {
    const { secret } = await adminWithTotp()
    const token = await verifiedSession('admin', 'admin', PASSWORD, secret)
    const read = () => call('GET', '/api/v1/audit-events', session(token))
    const age = (seconds: number) =>
      pool.query(
        `update plane_console_sessions
            set step_up_at = now() - make_interval(secs => $2::double precision)
          where id_hash=$1`,
        [sha256(token), seconds]
      )
    await age(90)
    expect((await read()).status).toBe(200)
    await setPolicy({ graceMinutes: 1 })
    expect((await read()).body.error).toMatchObject({
      code: 'OF_STEP_UP_REQUIRED',
      action: 'audit.read',
      mode: 'grace',
    })
    await age(30)
    expect((await read()).status).toBe(200)
  })

  it('always: a single-use token bound to the session, the action and the resource', async () => {
    // The database clock: earlier cases' events stay out of the window.
    const since = await dbNow()
    const { secret, token } = await adminWithTotp()
    expect((await stepUp(token, 'admin', 'admin', secret)).status).toBe(200)
    await setPolicy({
      actions: { 'members.revoke': 'always', 'members.credential.rotate': 'always' },
    })
    const [a, b, c] = [await newMember('a'), await newMember('b'), await newMember('c')]
    const path = (m: { login: string }) => `/api/v1/members/${m.login}`
    const revoke = (m: { login: string }, stepUpToken?: string, as = token) =>
      call(
        'DELETE',
        path(m),
        session(as, stepUpToken ? { 'x-openflare-step-up': stepUpToken } : {})
      )
    const mint = async (m: { login: string }, action = 'members.revoke', resource = path(m)) => {
      const res = await stepUp(token, 'admin', 'admin', secret, { action, resource })
      expect(res.status, res.text).toBe(200)
      expect(res.body.data).toMatchObject({ purpose: 'step_up', action, resource })
      expect(res.body.data.stepUpToken).toMatch(/^ofsu_[0-9a-f]{64}$/)
      // The expiry is minted on the database clock (`now()` in SQL), so the
      // TTL comparison must use that clock too: a containerized Postgres can
      // sit milliseconds ahead of the test host and fail this bound spuriously.
      const ttl = Date.parse(res.body.data.stepUpTokenExpiresAt) - (await dbNow()).getTime()
      expect(ttl).toBeGreaterThan(100_000)
      expect(ttl).toBeLessThanOrEqual(120_000)
      return res.body.data.stepUpToken as string
    }

    // A fresh grace proof is not enough for an `always` action.
    const missing = await revoke(a)
    expect(missing.status).toBe(403)
    expect(missing.body.error).toMatchObject({
      code: 'OF_STEP_UP_REQUIRED',
      action: 'members.revoke',
      mode: 'always',
      resource: path(a),
    })

    const forA = await mint(a)
    // Not for another resource, another action, or another session; and a
    // token spent on the wrong request is not consumed by it.
    expect((await revoke(b, forA)).body.error.code).toBe('OF_STEP_UP_REQUIRED')
    const rotate = await call(
      'POST',
      `${path(a)}/rotate`,
      session(token, { 'x-openflare-step-up': forA })
    )
    expect(rotate.body.error).toMatchObject({
      code: 'OF_STEP_UP_REQUIRED',
      action: 'members.credential.rotate',
    })
    const other = await verifiedSession('admin', 'admin', PASSWORD, secret)
    expect((await revoke(a, forA, other)).body.error.code).toBe('OF_STEP_UP_REQUIRED')
    expect((await revoke(a, 'ofsu_' + '0'.repeat(64))).body.error.code).toBe('OF_STEP_UP_REQUIRED')

    const done = await revoke(a, forA)
    expect(done.status, done.text).toBeLessThan(300)
    // Single use.
    expect((await revoke(a, forA)).body.error.code).toBe('OF_STEP_UP_REQUIRED')
    expect(
      (await pool.query('select 1 from plane_step_up_tokens where token_hash=$1', [sha256(forA)]))
        .rowCount
    ).toBe(0)

    // Expired after two minutes.
    const forB = await mint(b)
    await pool.query(
      `update plane_step_up_tokens set expires_at = now() - interval '1 second' where token_hash=$1`,
      [sha256(forB)]
    )
    expect((await revoke(b, forB)).body.error.code).toBe('OF_STEP_UP_REQUIRED')
    expect((await revoke(b, await mint(b))).status).toBeLessThan(300)

    // A `grace` action gets no token.
    await setPolicy({ actions: { 'members.revoke': 'grace' } })
    const graceStep = await stepUp(token, 'admin', 'admin', secret, {
      action: 'members.revoke',
      resource: path(c),
    })
    expect(graceStep.body.data.stepUpToken).toBeUndefined()
    expect((await revoke(c)).status).toBeLessThan(300)

    const denied = (await audit('auth.step_up.denied', since, 'denied')).filter(
      (e) => e.details.stepUpAction === 'members.revoke'
    )
    expect(denied.map((e) => e.details.reason)).toEqual(
      expect.arrayContaining(['token_missing', 'token_invalid'])
    )
    const succeeded = (await audit('auth.step_up.succeeded', since)).filter(
      (e) => e.details.stepUpAction === 'members.revoke'
    )
    expect(succeeded.map((e) => e.details.mode)).toEqual(['always', 'always', 'always', 'grace'])
    expect(JSON.stringify([...denied, ...succeeded])).not.toMatch(/ofsu_/)
  })

  it('enforces installation.update.start on the console updater proxy hook', async () => {
    const since = await dbNow()
    const { secret, token } = await adminWithTotp()
    await setPolicy({
      actions: { 'installation.update.start': 'always', 'auth.policy.update': 'always' },
    })
    const hook = '/api/v1/system/update/start'
    const start = (stepUpToken?: string, as = token) =>
      call('POST', hook, session(as, stepUpToken ? { 'x-openflare-step-up': stepUpToken } : {}))

    // `always`: a fresh factor proof alone is not enough.
    const missing = await start()
    expect(missing.status, missing.text).toBe(403)
    expect(missing.body.error).toMatchObject({
      code: 'OF_STEP_UP_REQUIRED',
      action: 'installation.update.start',
      label: 'Start an installation upgrade or rollback',
      mode: 'always',
      resource: hook,
    })

    // A token minted for another action is not this request's to spend.
    const elsewhere = await stepUp(token, 'admin', 'admin', secret, {
      action: 'auth.policy.update',
      resource: '/api/v1/auth/step-up/policy',
    })
    expect(elsewhere.status, elsewhere.text).toBe(200)
    expect(elsewhere.body.data.stepUpToken).toMatch(/^ofsu_[0-9a-f]{64}$/)
    expect((await start(elsewhere.body.data.stepUpToken)).status).toBe(403)

    const minted = await stepUp(token, 'admin', 'admin', secret, {
      action: 'installation.update.start',
      resource: hook,
    })
    expect(minted.status, minted.text).toBe(200)
    expect(minted.body.data).toMatchObject({
      purpose: 'step_up',
      action: 'installation.update.start',
    })
    const forStart = minted.body.data.stepUpToken as string
    expect(forStart).toMatch(/^ofsu_[0-9a-f]{64}$/)

    // Not for another session.
    const other = await verifiedSession('admin', 'admin', PASSWORD, secret)
    expect((await start(forStart, other)).status).toBe(403)

    const accepted = await start(forStart)
    expect(accepted.status, accepted.text).toBe(200)
    expect(accepted.body.data).toEqual({ authorized: true })
    // Single use.
    expect((await start(forStart)).status).toBe(403)

    // Recommended (`grace`): an expired window asks, a fresh proof opens it
    // without a token.
    await setPolicy({ actions: { 'installation.update.start': 'grace' } })
    await expireGrace(token)
    const stale = await start()
    expect(stale.status, stale.text).toBe(403)
    expect(stale.body.error).toMatchObject({
      code: 'OF_STEP_UP_REQUIRED',
      action: 'installation.update.start',
      mode: 'grace',
      resource: hook,
    })
    expect((await stepUp(token, 'admin', 'admin', secret)).status).toBe(200)
    expect((await start()).status).toBe(200)

    const denied = (await audit('auth.step_up.denied', since, 'denied')).filter(
      (e) => e.details.stepUpAction === 'installation.update.start'
    )
    expect(denied.map((e) => e.details.reason)).toEqual(
      expect.arrayContaining(['token_missing', 'token_invalid', 'grace_expired'])
    )
  })

  it('enforces installation channel, edge-mode and scale-zero hooks', async () => {
    const { secret, token } = await adminWithTotp()
    const hooks = [
      ['installation.update_channel.set', '/api/v1/system/update/channel'],
      ['installation.edge_mode.set', '/api/v1/system/update/edge-mode'],
      ['installation.scale_zero.set', '/api/v1/system/update/scale-zero'],
      ['installation.extension.install', '/api/v1/system/update/extensions/install'],
      ['installation.extension.upgrade', '/api/v1/system/update/extensions/upgrade'],
      ['installation.extension.remove', '/api/v1/system/update/extensions/remove'],
    ] as const
    await setPolicy({
      actions: {
        ...Object.fromEntries(hooks.map(([action]) => [action, 'always'])),
        'auth.policy.update': 'always',
      },
    })
    for (const [action, hook] of hooks) {
      const mutate = (stepUpToken?: string) =>
        call(
          'POST',
          hook,
          session(token, stepUpToken ? { 'x-openflare-step-up': stepUpToken } : {})
        )

      const missing = await mutate()
      expect(missing.status, missing.text).toBe(403)
      expect(missing.body.error).toMatchObject({
        code: 'OF_STEP_UP_REQUIRED',
        action,
        mode: 'always',
        resource: hook,
      })

      const minted = await stepUp(token, 'admin', 'admin', secret, { action, resource: hook })
      expect(minted.status, minted.text).toBe(200)
      const stepUpToken = minted.body.data.stepUpToken as string
      expect(stepUpToken).toMatch(/^ofsu_[0-9a-f]{64}$/)
      expect((await mutate(stepUpToken)).status).toBe(200)
      // Single use.
      expect((await mutate(stepUpToken)).status).toBe(403)
    }
  })

  it('verify refuses step-up bindings it cannot honour', async () => {
    const since = await dbNow()
    const { login, credential } = await newMember('binding')
    const { secret, token } = await enroll((await signIn(login, credential)).token, credential)
    const target = `/api/v1/members/${login}`
    const verify = (body: Record<string, unknown>) =>
      call('POST', '/api/v1/auth/verify', session(token), {
        method: 'totp',
        code: '000000',
        ...body,
      })
    for (const body of [
      { purpose: 'step_up', action: 'members.revoke' },
      { purpose: 'step_up', resource: target },
      { purpose: 'step_up', action: 'nothing.at_all', resource: target },
      { purpose: 'step_up', action: 'members.revoke', resource: '/api/v1/api-keys' },
      { purpose: 'step_up', action: 'auth.mfa.remove', resource: '/api/v1/auth/mfa/totp' },
      { purpose: 'sign_in', action: 'members.revoke', resource: target },
    ]) {
      const res = await verify(body)
      expect(res.status, JSON.stringify(body)).toBe(400)
      expect(res.body.error.code, JSON.stringify(body)).toBe('OF_STEP_UP_ACTION_INVALID')
    }
    // Malformed shapes are refused by the schema.
    for (const body of [
      { purpose: 'step_up', action: 'Members Revoke', resource: target },
      { purpose: 'step_up', action: 'members.revoke', resource: 'https://evil.test/x' },
      // Request paths are printable ASCII.
      { purpose: 'step_up', action: 'members.revoke', resource: `${target} ` },
      { purpose: 'step_up', action: 'members.revoke', resource: `${target}\t` },
      { purpose: 'step_up', action: 'members.revoke', resource: `${target}\u00e9` },
      { purpose: 'step_up', action: 'members.revoke', resource: `${target}\u0001` },
      { purpose: 'step_up', action: 'members.revoke', resource: `${target}?x=1` },
      { purpose: 'step_up', extra: true },
    ])
      expect((await verify(body)).status, JSON.stringify(body)).toBe(400)
    const options = await call('POST', '/api/v1/auth/verify/options', session(token), {
      purpose: 'step_up',
      action: 'members.revoke',
      resource: '/api/v1/teams',
    })
    expect(options.body.error.code).toBe('OF_STEP_UP_ACTION_INVALID')

    // None of those counted as a failed attempt; a wrong code does.
    const wrong = await call('POST', '/api/v1/auth/verify', session(token), {
      purpose: 'step_up',
      method: 'totp',
      code: (Number(await freshCode('member', login, secret)) + 1)
        .toString()
        .padStart(6, '0')
        .slice(-6),
      action: 'members.revoke',
      resource: target,
    })
    expect(wrong.status).toBe(401)
    const failed = (await audit('auth.step_up.failed', since, 'failed')).filter(
      (e) => e.actor_id === login
    )
    expect(failed).toHaveLength(1)
    expect(failed[0].details).toMatchObject({
      method: 'totp',
      purpose: 'step_up',
      stepUpAction: 'members.revoke',
    })

    // A session without a factor has nothing to step up with.
    const plain = await newMember('binding-plain')
    const bare = await signIn(plain.login, plain.credential)
    const nothing = await call('POST', '/api/v1/auth/verify', session(bare.token), {
      purpose: 'step_up',
      method: 'totp',
      code: '123456',
    })
    expect(nothing.status).toBe(409)
    expect(nothing.body.error.code).toBe('OF_SECOND_FACTOR_NOT_ENROLLED')
  })

  it('member credentials: refused with no methods unless the policy allows them', async () => {
    const since = await dbNow()
    const { login, credential } = await newDeployer('bearer')
    const createKey = () => addRegistry(bearer(credential))

    const refused = await createKey()
    expect(refused.status).toBe(403)
    expect(refused.body.error).toMatchObject({
      code: 'OF_STEP_UP_REQUIRED',
      action: 'registry_credentials.create',
      methods: [],
      mode: 'grace',
      resource: registryPath(),
    })
    // The legacy Basic form of the credential is refused the same way.
    const basic = await addRegistry({
      authorization: `Basic ${Buffer.from(`${login}:${credential}`).toString('base64')}`,
      'content-type': 'application/json',
      'x-openflare-console-request': '1',
    })
    expect(basic.body.error).toMatchObject({ code: 'OF_STEP_UP_REQUIRED', methods: [] })
    expect(refused.body.error.message).toMatch(/member credential cannot provide.*console/)
    const mcp = await consent(credential)
    expect(mcp.status).toBe(403)
    expect(mcp.text).toContain(MEMBER_CONSENT_NEEDS_STEP_UP.slice(0, 40))
    const denied = (await audit('auth.step_up.denied', since, 'denied')).filter(
      (e) => e.actor_id === login
    )
    expect(denied.map((e) => e.details)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          stepUpAction: 'registry_credentials.create',
          reason: 'member_credential',
        }),
        expect.objectContaining({
          stepUpAction: 'mcp.consent.approve',
          reason: 'member_credential',
        }),
      ])
    )
    expect(JSON.stringify(denied)).not.toContain(credential)

    // Routine reads are unaffected.
    expect((await call('GET', '/api/v1/identity', bearer(credential))).status).toBe(200)

    await setPolicy({ memberBearerAllowed: true })
    const allowed = await createKey()
    expect(allowed.status, allowed.text).toBeLessThan(300)
    expect((await consent(credential)).status).toBe(303)

    // The Off preset leaves member credentials alone too.
    await setPolicy({ preset: 'off', memberBearerAllowed: false })
    expect((await createKey()).body?.error?.code).not.toBe('OF_STEP_UP_REQUIRED')
    expect((await consent(credential)).status).toBe(303)
  })

  it('the admin token and API keys are not step-up principals', async () => {
    await setPolicy({ preset: 'strict' })
    const adminRead = await call('GET', '/api/v1/audit-events', admin)
    expect(adminRead.status, adminRead.text).toBe(200)
    const created = await ok('POST', '/api/v1/api-keys', { label: 'star', scopes: ['*'] })
    const key = bearer(created.data.key.token)
    const team2 = `${team}-k`.slice(0, 40)
    expect((await call('POST', '/api/v1/teams', key, { teamId: team2, name: 'k' })).status).toBe(
      201
    )
    // `*` API keys may consent to MCP clients without a factor.
    expect((await consent(created.data.key.token)).status).toBe(303)
  })

  it('a session without a factor is not asked; require_enrollment confines it to enrollment', async () => {
    const { login, credential } = await newDeployer('enroll')
    const first = await signIn(login, credential)
    expect(first.enrollmentRequired).toBe(false)
    const unasked = await addRegistry(session(first.token))
    expect(unasked.status, unasked.text).toBeLessThan(300)

    // Admin only: a member is not confined.
    await setPolicy({ requireEnrollment: 'admin' })
    expect((await call('GET', '/api/v1/identity', session(first.token))).status).toBe(200)
    expect(
      (await call('GET', '/api/v1/auth/session', session(first.token))).body.data.enrollmentRequired
    ).toBe(false)

    await setPolicy({ requireEnrollment: 'everyone' })
    const confined = await call('GET', '/api/v1/identity', session(first.token))
    expect(confined.status).toBe(403)
    expect(confined.body.error.code).toBe('OF_ENROLLMENT_REQUIRED')
    const signedIn = await signIn(login, credential)
    expect(signedIn.enrollmentRequired).toBe(true)
    const current = await call('GET', '/api/v1/auth/session', session(signedIn.token))
    expect(current.status).toBe(200)
    expect(current.body.data.enrollmentRequired).toBe(true)
    expect((await call('GET', '/api/v1/auth/mfa', session(signedIn.token))).status).toBe(200)
    expect((await call('GET', '/api/v1/auth/sessions', session(signedIn.token))).status).toBe(200)
    // Enrolling lifts it.
    const { token } = await enroll(signedIn.token, credential)
    expect((await call('GET', '/api/v1/identity', session(token))).status).toBe(200)
    expect(
      (await call('GET', '/api/v1/auth/session', session(token))).body.data.enrollmentRequired
    ).toBe(false)
  })

  it('legacy Basic stops for a factorless login while require_enrollment covers it', async () => {
    await clearSecondFactors(pool, 'admin', 'admin')
    const legacy = { ...admin, 'x-openflare-legacy-basic': 'admin' }
    expect((await call('GET', '/api/v1/identity', legacy)).status).toBe(200)

    await setPolicy({ requireEnrollment: 'admin' })
    const refused = await call('GET', '/api/v1/identity', legacy)
    expect(refused.status).toBe(401)
    expect(refused.body.error.code).toBe('OF_BASIC_AUTH_DISABLED')
    // The admin token itself is unaffected.
    expect((await call('GET', '/api/v1/identity', admin)).status).toBe(200)

    // Members: Basic stops once the policy covers everyone.
    const { login, credential } = await newMember('legacy-basic')
    const basic: Headers = {
      authorization: `Basic ${Buffer.from(`${login}:${credential}`).toString('base64')}`,
    }
    expect((await call('GET', '/api/v1/identity', basic)).status).toBe(200)
    await setPolicy({ requireEnrollment: 'everyone' })
    const member = await call('GET', '/api/v1/identity', basic)
    expect(member.status).toBe(401)
    expect(member.body.error.code).toBe('OF_BASIC_AUTH_DISABLED')

    await setPolicy({ requireEnrollment: 'off' })
    expect((await call('GET', '/api/v1/identity', legacy)).status).toBe(200)
    expect((await call('GET', '/api/v1/identity', basic)).status).toBe(200)
  })

  it('sign_in_required off: no factor at sign-in, but protected actions still ask', async () => {
    const { login, credential } = await newDeployer('nosignin')
    const { secret } = await enroll((await signIn(login, credential)).token, credential)
    await setPolicy({ signInRequired: false })
    const signedIn = await signIn(login, credential)
    expect(signedIn.secondFactorRequired).toBe(false)
    expect((await call('GET', '/api/v1/identity', session(signedIn.token))).status).toBe(200)
    const since = await dbNow()
    const refused = await addRegistry(session(signedIn.token))
    expect(refused.body.error).toMatchObject({
      code: 'OF_STEP_UP_REQUIRED',
      action: 'registry_credentials.create',
      methods: ['totp', 'recovery'],
    })
    const stepped = await stepUp(signedIn.token, 'member', login, secret)
    expect(stepped.status, stepped.text).toBe(200)
    const added = await addRegistry(session(signedIn.token))
    expect(added.status, added.text).toBeLessThan(300)
    const denied = (await audit('auth.step_up.denied', since, 'denied')).filter(
      (e) => e.actor_id === login
    )
    expect(denied.map((e) => e.details.reason)).toEqual(['never_verified'])
  })

  it('repeated failed step-up attempts lock the address and notify once', async () => {
    const since = await dbNow()
    const { login, credential } = await newMember('failures')
    const { secret, token } = await enroll((await signIn(login, credential)).token, credential)
    const good = await freshCode('member', login, secret)
    const bad = ((Number(good) + 500_000) % 1_000_000).toString().padStart(6, '0')
    const statuses: number[] = []
    for (let i = 0; i < 5; i++)
      statuses.push(
        (
          await call('POST', '/api/v1/auth/verify', session(token), {
            purpose: 'step_up',
            method: 'totp',
            code: bad,
          })
        ).status
      )
    // The fifth failure locks the address bucket.
    expect(statuses).toEqual([401, 401, 401, 401, 429])
    const { rows } = await pool.query(
      `select payload from plane_notification_deliveries
        where channel_id=$1 and event_type='auth.second_factor.repeated_failures' and created_at >= $2`,
      [channel, since]
    )
    const mine = rows.filter((r) => JSON.stringify(r.payload).includes(login))
    expect(mine).toHaveLength(1)
    expect(JSON.stringify(mine)).not.toContain(bad)
    await pool.query("delete from plane_mfa_attempts where principal_kind='member' and login=$1", [
      login,
    ])
  })
})
