/* eslint-disable @typescript-eslint/no-explicit-any -- JSON assertions in this e2e test */
/**
 * A member's `ofm_` credential once the member holds a second factor: the
 * Bearer form and MCP authorization are refused with
 * `OF_MEMBER_CREDENTIAL_REQUIRES_SESSION` (audited, never with the
 * credential), MCP grants made from the bare credential are revoked at
 * enrollment, and console sign-in with the credential still works (it then
 * asks for the factor). Members without a factor are unaffected, and an
 * `ofk_` API key keeps working.
 */
import { createHash, randomBytes } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { Pool } from 'pg'
import type { BundleStore } from 'openflare-control'
import { createApp } from './routes.js'
import { createPlaneStore } from './store.js'
import { resolvePlaneSigningKey } from './signing.js'
import { createSecretsCipher } from './secretsCipher.js'
import { testMetricsStore } from './metrics/testing.js'
import { base32Decode, hotp, totpStep } from './mfa/totp.js'

const url = process.env.DATABASE_URL
const maybe = url ? describe : describe.skip
const ADMIN = 'ofm-mfa-admin-token-0123456789abcdef'
const PASSWORD = 'ofm-mfa-console-password-0123456789'
const RESOURCE = 'http://localhost/mcp'
const REDIRECT = 'http://127.0.0.1:39124/callback'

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

maybe('member credential with a second factor', () => {
  let app: ReturnType<typeof createApp>
  let pool: Pool
  const suffix = Date.now().toString(36)
  const team = `ofm-${suffix}`.slice(0, 40)
  const admin: Headers = { authorization: `Bearer ${ADMIN}`, 'content-type': 'application/json' }
  const session = (token: string): Headers => ({
    authorization: `Session ${token}`,
    'content-type': 'application/json',
    'x-openflare-console-request': '1',
  })

  async function call(method: string, path: string, headers: Headers, body?: unknown) {
    const res = await app.request(path, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
    })
    const text = await res.text()
    let json: any = null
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

  async function newMember(name: string) {
    const login = `ofm-${name}-${suffix}`.slice(0, 60)
    const created = await ok('POST', '/api/v1/members', { login, teamId: team, role: 'viewer' })
    return { login, credential: created.data.credential as string }
  }

  async function signIn(login: string, password: string) {
    const res = await call(
      'POST',
      '/api/v1/auth/sign-in',
      { 'content-type': 'application/json' },
      { login, password }
    )
    expect(res.status, res.text).toBe(201)
    return res.body.data as { token: string; secondFactorRequired: boolean }
  }

  async function enroll(login: string, credential: string) {
    const { token } = await signIn(login, credential)
    const started = await call('POST', '/api/v1/auth/mfa/totp', session(token), {
      password: credential,
    })
    expect(started.status, started.text).toBe(201)
    const confirmed = await call('POST', '/api/v1/auth/mfa/totp/confirm', session(token), {
      code: hotp(base32Decode(started.body.data.secret), totpStep(Date.now())),
    })
    expect(confirmed.status, confirmed.text).toBe(200)
    return confirmed.body.data as { token: string; recoveryCodes: string[] }
  }

  const bearer = (credential: string): Headers => ({ authorization: `Bearer ${credential}` })

  const form = (path: string, fields: Record<string, string>) =>
    app.request(path, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams(fields).toString(),
    })

  /** Register a client and submit the consent form with `credential`. */
  async function authorize(credential: string) {
    const registered = await app.request('/oauth/register', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ client_name: 'Member test client', redirect_uris: [REDIRECT] }),
    })
    expect(registered.status).toBe(201)
    const clientId = ((await registered.json()) as any).client_id as string
    const verifier = `v${randomBytes(48).toString('hex')}`
    const response = await form('/oauth/authorize', {
      response_type: 'code',
      client_id: clientId,
      redirect_uri: REDIRECT,
      scope: 'mcp',
      resource: RESOURCE,
      code_challenge: s256(verifier),
      code_challenge_method: 'S256',
      credential,
    })
    const code =
      response.status === 303
        ? new URL(response.headers.get('location')!).searchParams.get('code')
        : null
    return { response, clientId, verifier, code }
  }

  async function exchange(grant: { clientId: string; verifier: string; code: string | null }) {
    const res = await form('/oauth/token', {
      grant_type: 'authorization_code',
      client_id: grant.clientId,
      code: grant.code ?? '',
      redirect_uri: REDIRECT,
      code_verifier: grant.verifier,
      resource: RESOURCE,
    })
    return { status: res.status, body: (await res.json()) as any }
  }

  const ping = async (accessToken: string) =>
    (
      await app.request('/mcp', {
        method: 'POST',
        headers: {
          accept: 'application/json, text/event-stream',
          'content-type': 'application/json',
          'mcp-protocol-version': '2025-06-18',
          authorization: `Bearer ${accessToken}`,
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }),
      })
    ).status

  async function refused(login: string, since: Date): Promise<any[]> {
    const { rows } = await pool.query(
      `select actor_kind, actor_id, outcome, resource_id, details from plane_audit_events
        where action='auth.member_credential.refused' and actor_id=$1 and occurred_at >= $2
        order by id`,
      [login, since]
    )
    return rows
  }

  beforeAll(async () => {
    pool = new Pool({ connectionString: url })
    await pool.query(await readFile(new URL('./schema.sql', import.meta.url), 'utf8'))
    app = createApp({
      store: createPlaneStore(pool),
      pool,
      adminToken: ADMIN,
      consolePassword: PASSWORD,
      signing: resolvePlaneSigningKey('ofm-mfa-signing-secret-000000000001'),
      secrets: createSecretsCipher('ofm-mfa-secrets-key-00000000000001'),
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
    // These cases exercise the member credential itself; its MCP consent is a
    // step-up-protected action, which a member credential may only perform
    // when the policy allows member credentials (stepUp.e2e covers the refusal).
    await pool.query(
      `insert into plane_step_up_policy (id, member_bearer_allowed) values (1, true)
       on conflict (id) do update set member_bearer_allowed = true`
    )
  })

  afterAll(async () => {
    await pool?.query('delete from plane_step_up_policy where id = 1')
    await pool?.end()
  })

  it('leaves a member without a factor unchanged', async () => {
    const { credential } = await newMember('plain')
    expect((await call('GET', '/api/v1/identity', bearer(credential))).status).toBe(200)
    expect((await call('GET', `/api/v1/teams/${team}/usage`, bearer(credential))).status).toBe(200)
    const grant = await authorize(credential)
    expect(grant.response.status).toBe(303)
    const token = await exchange(grant)
    expect(token.status).toBe(200)
    expect(await ping(token.body.access_token)).toBe(200)
  })

  it('refuses the Bearer credential and MCP authorization once the member enrolls', async () => {
    const since = new Date(Date.now() - 1000)
    const { login, credential } = await newMember('enrolled')
    // Grants made from the bare credential before enrolling: one redeemed,
    // one code not yet exchanged.
    const redeemed = await authorize(credential)
    const token = (await exchange(redeemed)).body
    expect(await ping(token.access_token)).toBe(200)
    const unredeemed = await authorize(credential)
    expect(unredeemed.code).toMatch(/^mcp_code_/)

    await enroll(login, credential)

    for (const path of [
      '/api/v1/identity',
      '/api/v1/auth/session',
      `/api/v1/teams/${team}/usage`,
    ]) {
      const res = await call('GET', path, bearer(credential))
      expect(res.status, path).toBe(403)
      expect(res.body.error.code).toBe('OF_MEMBER_CREDENTIAL_REQUIRES_SESSION')
      expect(res.body.error.message).toContain('ask an administrator for the narrowest credential')
    }
    const write = await call(
      'POST',
      '/api/v1/auth/sign-out',
      { ...bearer(credential), 'content-type': 'application/json' },
      {}
    )
    expect(write.status).toBe(403)

    // Existing MCP grants end with the bare credential.
    expect(await ping(token.access_token)).toBe(401)
    const refresh = await form('/oauth/token', {
      grant_type: 'refresh_token',
      client_id: redeemed.clientId,
      refresh_token: token.refresh_token,
    })
    expect(refresh.status).toBe(400)
    expect((await exchange(unredeemed)).status).toBe(400)
    const { rows: tokens } = await pool.query(
      `select revoked_at, principal_credential from plane_oauth_tokens
        where principal_type='member' and principal_id=$1`,
      [login]
    )
    expect(tokens).toHaveLength(1)
    expect(tokens[0].revoked_at).not.toBeNull()
    expect(tokens[0].principal_credential).toBeNull()
    const { rows: codes } = await pool.query(
      `select used_at, principal_credential from plane_oauth_authorization_codes
        where principal_type='member' and principal_id=$1`,
      [login]
    )
    expect(codes.every((row) => row.used_at && row.principal_credential === null)).toBe(true)
    const { rows: enrolled } = await pool.query(
      `select details from plane_audit_events
        where action='auth.mfa.enrolled' and resource_id=$1 and occurred_at >= $2`,
      [login, since]
    )
    expect(enrolled[0].details.mcpGrantsRevoked).toBe(1)

    // New MCP authorization with the bare credential is refused.
    const denied = await authorize(credential)
    expect(denied.response.status).toBe(403)
    const page = await denied.response.text()
    expect(page).toContain('ask an administrator for the narrowest credential')
    expect(page).not.toContain(credential)

    // Every refusal is audited under the member, never with the credential.
    const events = await refused(login, since)
    expect(events.length).toBe(5)
    expect(events.every((e) => e.actor_kind === 'member' && e.outcome === 'denied')).toBe(true)
    expect(events.every((e) => e.details.reason === 'second_factor_enrolled')).toBe(true)
    expect(events.map((e) => e.details.route)).toContain('/oauth/authorize')
    const dump = JSON.stringify(events)
    expect(dump).not.toContain(credential)
    expect(dump).not.toContain(sha256(credential))

    // Console sign-in with the credential still works and asks for the factor.
    expect((await signIn(login, credential)).secondFactorRequired).toBe(true)

    // An API key keeps working.
    const key = await ok('POST', '/api/v1/api-keys', {
      label: `ofm-${suffix}`,
      scopes: ['cells:read'],
    })
    expect((await call('GET', '/api/v1/cells', bearer(key.data.key.token))).status).toBe(200)

    // The master reset removes the factor; the credential works again, but
    // the revoked grant stays revoked.
    await ok('DELETE', `/api/v1/members/${login}/mfa`)
    expect((await call('GET', '/api/v1/identity', bearer(credential))).status).toBe(200)
    expect(await ping(token.access_token)).toBe(401)
    const again = await authorize(credential)
    expect(again.response.status).toBe(303)
  })
  it('revokes grants that raced enrollment when the factor is removed', async () => {
    const since = new Date(Date.now() - 1000)
    /** Stand-in for a grant issued concurrently with enrollment, which the
     * enroll transaction did not see: put the revoked row back as it was. */
    async function raceGrant(login: string, credential: string) {
      const token = (await exchange(await authorize(credential))).body
      const { rows } = await pool.query(
        `select access_token_hash, principal_credential from plane_oauth_tokens
          where principal_type='member' and principal_id=$1`,
        [login]
      )
      const enrolled = await enroll(login, credential)
      await pool.query(
        'update plane_oauth_tokens set revoked_at=null, principal_credential=$2 where access_token_hash=$1',
        [rows[0].access_token_hash, rows[0].principal_credential]
      )
      // While the factor exists, the liveness check holds it back.
      expect(await ping(token.access_token)).toBe(401)
      return { token, enrolled }
    }
    const removedDetails = async (action: string, login: string) =>
      (
        await pool.query(
          `select details from plane_audit_events
            where action=$1 and resource_id=$2 and occurred_at >= $3`,
          [action, login, since]
        )
      ).rows[0]?.details

    // Removed by the member, with a recovery code.
    const self = await newMember('race-self')
    const selfGrant = await raceGrant(self.login, self.credential)
    const removed = await call(
      'DELETE',
      '/api/v1/auth/mfa/totp',
      session(selfGrant.enrolled.token),
      {
        method: 'recovery',
        code: selfGrant.enrolled.recoveryCodes[0],
      }
    )
    expect(removed.status, removed.text).toBe(200)
    expect((await call('GET', '/api/v1/identity', bearer(self.credential))).status).toBe(200)
    expect(await ping(selfGrant.token.access_token)).toBe(401)
    expect((await removedDetails('auth.mfa.removed', self.login)).mcpGrantsRevoked).toBe(1)

    // Reset by the master.
    const reset = await newMember('race-reset')
    const resetGrant = await raceGrant(reset.login, reset.credential)
    await ok('DELETE', `/api/v1/members/${reset.login}/mfa`)
    expect((await call('GET', '/api/v1/identity', bearer(reset.credential))).status).toBe(200)
    expect(await ping(resetGrant.token.access_token)).toBe(401)
    expect((await removedDetails('auth.mfa.reset', reset.login)).mcpGrantsRevoked).toBe(1)

    const { rows } = await pool.query(
      `select revoked_at, principal_credential from plane_oauth_tokens
        where principal_type='member' and principal_id = any($1)`,
      [[self.login, reset.login]]
    )
    expect(rows).toHaveLength(2)
    expect(rows.every((row) => row.revoked_at && row.principal_credential === null)).toBe(true)
  })
})
