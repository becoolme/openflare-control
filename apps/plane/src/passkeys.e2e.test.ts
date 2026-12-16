/* eslint-disable @typescript-eslint/no-explicit-any -- JSON assertions in this e2e test */
/**
 * Passkeys (WebAuthn) as a second factor against a real Postgres, driven by
 * a software authenticator (P-256, `none` attestation): registration behind
 * password re-auth, several passkeys per principal, rename and removal, the
 * sign-in challenge and `POST /auth/verify` with a passkey, challenges that
 * are single-use, expiring and bound to the session and purpose, the user
 * verification / origin / RP ID checks, signature-counter regressions, the
 * shared attempt buckets, and a member whose only factor is a passkey:
 * `ofm_` refused and MCP grants revoked at registration and when the last
 * factor goes, but not when one of several goes.
 */
import { createHash, generateKeyPairSync, randomBytes, sign, type KeyObject } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { Pool } from 'pg'
import type { BundleStore } from 'openflare-control'
import { isoCBOR } from '@simplewebauthn/server/helpers'
import { createApp } from './routes.js'
import { createPlaneStore } from './store.js'
import { resolvePlaneSigningKey } from './signing.js'
import { createSecretsCipher } from './secretsCipher.js'
import { testMetricsStore } from './metrics/testing.js'
import { base32Decode, hotp, totpStep } from './mfa/totp.js'

const url = process.env.DATABASE_URL
const maybe = url ? describe : describe.skip
const ADMIN = 'pk-admin-token-0123456789abcdef01234'
const PASSWORD = 'pk-console-password-0123456789abcdef'
const ORIGIN = 'https://console.example.test'
const RP_ID = 'console.example.test'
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
const sha256 = (value: Buffer | string) => createHash('sha256').update(value).digest()
const s256 = (value: string) => createHash('sha256').update(value).digest('base64url')
const b64url = (value: Buffer | Uint8Array) => Buffer.from(value).toString('base64url')

const FLAG_UP = 0x01
const FLAG_UV = 0x04
const FLAG_AT = 0x40

interface Ceremony {
  origin?: string
  rpId?: string
  uv?: boolean
  counter?: number
  type?: string
}

/**
 * A minimal platform authenticator: one P-256 credential, `none`
 * attestation, user verification unless told otherwise. `counter` is what
 * the next assertion reports (by default it rises by one each time; a
 * `zeroCounter` authenticator always reports 0, like synced passkeys).
 */
class SoftAuthenticator {
  readonly credentialId = randomBytes(16)
  private readonly keys: { publicKey: KeyObject; privateKey: KeyObject }
  private userId = ''
  counter = 0

  constructor(private readonly zeroCounter = false) {
    this.keys = generateKeyPairSync('ec', { namedCurve: 'P-256' })
  }

  get id() {
    return b64url(this.credentialId)
  }

  private authData(flags: number, counter: number, attested?: Buffer, rpId = RP_ID) {
    const head = Buffer.alloc(37)
    sha256(rpId).copy(head, 0)
    head[32] = flags
    head.writeUInt32BE(counter, 33)
    return attested ? Buffer.concat([head, attested]) : head
  }

  private clientData(type: string, challenge: string, origin: string) {
    return Buffer.from(JSON.stringify({ type, challenge, origin, crossOrigin: false }))
  }

  register(options: any, ceremony: Ceremony = {}) {
    this.userId = options.user.id
    const jwk = this.keys.publicKey.export({ format: 'jwk' })
    const cose = isoCBOR.encode(
      new Map<number, number | Uint8Array>([
        [1, 2],
        [3, -7],
        [-1, 1],
        [-2, Buffer.from(jwk.x!, 'base64url')],
        [-3, Buffer.from(jwk.y!, 'base64url')],
      ])
    )
    const idLength = Buffer.alloc(2)
    idLength.writeUInt16BE(this.credentialId.length)
    const attested = Buffer.concat([Buffer.alloc(16), idLength, this.credentialId, cose])
    const flags = FLAG_UP | FLAG_AT | (ceremony.uv === false ? 0 : FLAG_UV)
    const authData = this.authData(flags, this.counter, attested, ceremony.rpId)
    const attestationObject = isoCBOR.encode(
      new Map<string, string | Uint8Array | Map<string, string>>([
        ['fmt', 'none'],
        ['attStmt', new Map<string, string>()],
        ['authData', authData],
      ])
    )
    return {
      id: this.id,
      rawId: this.id,
      type: 'public-key',
      response: {
        clientDataJSON: b64url(
          this.clientData(
            ceremony.type ?? 'webauthn.create',
            options.challenge,
            ceremony.origin ?? ORIGIN
          )
        ),
        attestationObject: b64url(attestationObject),
        transports: ['internal'],
      },
      authenticatorAttachment: 'platform',
      clientExtensionResults: {},
    }
  }

  assert(options: any, ceremony: Ceremony = {}) {
    const counter = ceremony.counter ?? (this.zeroCounter ? 0 : ++this.counter)
    const flags = FLAG_UP | (ceremony.uv === false ? 0 : FLAG_UV)
    const authData = this.authData(flags, counter, undefined, ceremony.rpId)
    const clientData = this.clientData(
      ceremony.type ?? 'webauthn.get',
      options.challenge,
      ceremony.origin ?? ORIGIN
    )
    const signature = sign('sha256', Buffer.concat([authData, sha256(clientData)]), {
      key: this.keys.privateKey,
      dsaEncoding: 'der',
    })
    return {
      id: this.id,
      rawId: this.id,
      type: 'public-key',
      response: {
        clientDataJSON: b64url(clientData),
        authenticatorData: b64url(authData),
        signature: b64url(signature),
        userHandle: this.userId,
      },
      authenticatorAttachment: 'platform',
      clientExtensionResults: {},
    }
  }
}

maybe('passkeys as a second factor e2e', () => {
  let app: ReturnType<typeof createApp>
  let unconfigured: ReturnType<typeof createApp>
  let pool: Pool
  const suffix = Date.now().toString(36)
  const team = `pk-${suffix}`.slice(0, 40)
  const channel = `pk-e2e-${suffix}`
  const admin: Headers = { authorization: `Bearer ${ADMIN}`, 'content-type': 'application/json' }
  const session = (token: string): Headers => ({
    authorization: `Session ${token}`,
    'content-type': 'application/json',
    'x-openflare-console-request': '1',
  })
  const bearer = (credential: string): Headers => ({ authorization: `Bearer ${credential}` })

  async function call(
    method: string,
    path: string,
    headers: Headers,
    body?: unknown,
    target = app
  ) {
    const res = await target.request(path, {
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
    return { status: res.status, headers: res.headers, body: json, text }
  }

  async function ok(method: string, path: string, body?: unknown): Promise<any> {
    const res = await call(method, path, admin, body)
    expect(res.status, `${method} ${path}: ${res.text}`).toBeLessThan(300)
    return res.body
  }

  async function newMember(name: string) {
    const login = `pk-${name}-${suffix}`.slice(0, 60)
    const created = await ok('POST', '/api/v1/members', { login, teamId: team, role: 'viewer' })
    return { login, credential: created.data.credential as string }
  }

  async function signIn(login: string, password: string, target = app) {
    const res = await call(
      'POST',
      '/api/v1/auth/sign-in',
      { 'content-type': 'application/json' },
      { login, password },
      target
    )
    expect(res.status, res.text).toBe(201)
    return res.body.data as {
      token: string
      secondFactorRequired: boolean
      secondFactorMethods: string[]
    }
  }

  async function registrationOptions(token: string, password: string) {
    const res = await call('POST', '/api/v1/auth/mfa/passkeys/options', session(token), {
      password,
    })
    expect(res.status, res.text).toBe(201)
    return res.body.data.options
  }

  /** Register `authenticator` from `token`'s session; registration rotates
   * the session, so use the returned token afterwards. */
  async function register(
    token: string,
    password: string,
    authenticator: SoftAuthenticator,
    nickname: string
  ) {
    const options = await registrationOptions(token, password)
    const res = await call('POST', '/api/v1/auth/mfa/passkeys', session(token), {
      nickname,
      response: authenticator.register(options),
    })
    expect(res.status, res.text).toBe(200)
    return res.body.data as {
      token: string
      recoveryCodes: string[]
      passkey: { id: string; nickname: string }
    }
  }

  async function verifyOptions(token: string, purpose: 'sign_in' | 'step_up') {
    const res = await call('POST', '/api/v1/auth/verify/options', session(token), { purpose })
    expect(res.status, res.text).toBe(200)
    return res.body.data.options
  }

  /** A pending sign-in raised with a passkey assertion. */
  async function signInWithPasskey(
    login: string,
    password: string,
    authenticator: SoftAuthenticator
  ) {
    const pending = await signIn(login, password)
    const options = await verifyOptions(pending.token, 'sign_in')
    const res = await call('POST', '/api/v1/auth/verify', session(pending.token), {
      method: 'passkey',
      response: authenticator.assert(options),
    })
    expect(res.status, res.text).toBe(200)
    return res.body.data.token as string
  }

  /** A step-up proof for removal or regeneration, made with `authenticator`. */
  async function stepUpProof(token: string, authenticator: SoftAuthenticator) {
    return {
      method: 'passkey',
      response: authenticator.assert(await verifyOptions(token, 'step_up')),
    }
  }

  /** Confirm the factor again on `token`'s session (an unbound step-up),
   * which opens the grace window: enrolling a factor does not. */
  async function confirmFactor(token: string, authenticator: SoftAuthenticator) {
    const res = await call('POST', '/api/v1/auth/verify', session(token), {
      purpose: 'step_up',
      ...(await stepUpProof(token, authenticator)),
    })
    expect(res.status, res.text).toBe(200)
  }

  async function audit(action: string, since: Date, outcome = 'success'): Promise<any[]> {
    const { rows } = await pool.query(
      `select action, outcome, actor_kind, actor_id, resource_id, details
         from plane_audit_events
        where action=$1 and outcome=$3 and occurred_at >= $2 order by id`,
      [action, since, outcome]
    )
    return rows
  }

  async function deliveries(type: string, since: Date): Promise<any[]> {
    const { rows } = await pool.query(
      `select payload from plane_notification_deliveries
        where channel_id=$1 and event_type=$2 and created_at >= $3 order by id`,
      [channel, type, since]
    )
    return rows.map((row) => row.payload)
  }

  const form = (path: string, fields: Record<string, string>) =>
    app.request(path, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams(fields).toString(),
    })

  async function mcpGrant(credential: string) {
    const registered = await app.request('/oauth/register', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ client_name: 'Passkey test client', redirect_uris: [REDIRECT] }),
    })
    expect(registered.status).toBe(201)
    const clientId = ((await registered.json()) as any).client_id as string
    const verifier = `v${randomBytes(48).toString('hex')}`
    const authorized = await form('/oauth/authorize', {
      response_type: 'code',
      client_id: clientId,
      redirect_uri: REDIRECT,
      scope: 'mcp',
      resource: RESOURCE,
      code_challenge: s256(verifier),
      code_challenge_method: 'S256',
      credential,
    })
    expect(authorized.status).toBe(303)
    const code = new URL(authorized.headers.get('location')!).searchParams.get('code')!
    const token = await form('/oauth/token', {
      grant_type: 'authorization_code',
      client_id: clientId,
      code,
      redirect_uri: REDIRECT,
      code_verifier: verifier,
      resource: RESOURCE,
    })
    expect(token.status).toBe(200)
    return ((await token.json()) as any).access_token as string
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

  const sessionWorks = async (token: string) =>
    (await call('GET', '/api/v1/auth/session', session(token))).status === 200

  beforeAll(async () => {
    pool = new Pool({ connectionString: url })
    await pool.query(await readFile(new URL('./schema.sql', import.meta.url), 'utf8'))
    const base = {
      store: createPlaneStore(pool),
      pool,
      adminToken: ADMIN,
      consolePassword: PASSWORD,
      signing: resolvePlaneSigningKey('pk-signing-secret-test-0000000000001'),
      secrets: createSecretsCipher('pk-secrets-key-test-000000000000001'),
      bundleStore: new NoBundles(),
      metrics: testMetricsStore(),
    }
    app = createApp({
      ...base,
      consolePublicOrigin: ORIGIN,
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
    unconfigured = createApp(base)
    await ok('POST', '/api/v1/teams', { teamId: team, name: team })
    await pool.query(
      `insert into plane_notification_channels (channel_id, kind, name, recipients)
       values ($1, 'email', 'passkey e2e', array['ops@example.test'])`,
      [channel]
    )
    await pool.query(
      `insert into plane_notification_subscriptions (channel_id, event_type)
       select $1, unnest(array['auth.mfa.enrolled','auth.mfa.removed'])`,
      [channel]
    )
    // These cases exercise the member credential itself; its MCP consent is a
    // step-up-protected action, which a member credential may only perform
    // when the policy allows member credentials (stepUp.e2e covers the refusal).
    await pool.query(
      `insert into plane_step_up_policy (id, member_bearer_allowed) values (1, true)
       on conflict (id) do update set member_bearer_allowed = true`
    )
  })

  afterAll(async () => {
    if (!pool) return
    await pool.query('delete from plane_notification_channels where channel_id=$1', [channel])
    await pool.query('delete from plane_step_up_policy where id = 1')
    await pool.end()
  })

  it('registers several passkeys behind the password; lists, renames them', async () => {
    const since = new Date(Date.now() - 1000)
    const { login, credential } = await newMember('register')
    const { token } = await signIn(login, credential)
    const before = await call('GET', '/api/v1/auth/mfa', session(token))
    expect(before.body.data.passkeys).toEqual({
      available: true,
      rpId: RP_ID,
      origin: ORIGIN,
      max: 20,
      items: [],
    })

    // The sign-in credential is required again.
    expect(
      (await call('POST', '/api/v1/auth/mfa/passkeys/options', session(token), {})).status
    ).toBe(400)
    const wrong = await call('POST', '/api/v1/auth/mfa/passkeys/options', session(token), {
      password: 'wrong-password',
    })
    expect(wrong.status).toBe(401)
    expect(wrong.body.error.code).toBe('OF_REAUTH_FAILED')

    const options = await registrationOptions(token, credential)
    expect(options.rp).toEqual({ name: 'OpenFlare', id: RP_ID })
    expect(options.attestation).toBe('none')
    expect(options.authenticatorSelection).toMatchObject({
      residentKey: 'preferred',
      userVerification: 'required',
    })
    expect(options.pubKeyCredParams.map((p: any) => p.alg)).toEqual([-8, -7, -257])
    expect(options.timeout).toBe(300_000)
    // The user handle is opaque: not the login.
    expect(Buffer.from(options.user.id, 'base64url').toString()).not.toContain(login)
    const { rows: challenges } = await pool.query(
      `select purpose, expires_at - created_at as ttl from plane_mfa_challenges
        where principal_kind='member' and login=$1`,
      [login]
    )
    expect(challenges).toHaveLength(1)
    expect(challenges[0].purpose).toBe('register')
    expect(challenges[0].ttl.minutes * 60 + (challenges[0].ttl.seconds ?? 0)).toBe(300)

    const first = new SoftAuthenticator()
    const registered = await call('POST', '/api/v1/auth/mfa/passkeys', session(token), {
      nickname: '  Work laptop  ',
      response: first.register(options),
    })
    expect(registered.status, registered.text).toBe(200)
    const data = registered.body.data
    expect(data).toMatchObject({
      enrolled: true,
      aal: 2,
      passkey: { nickname: 'Work laptop', transports: ['internal'], lastUsedAt: null },
    })
    expect(data.passkey.id).toMatch(/^[0-9a-f]{16}$/)
    expect(data.recoveryCodes).toHaveLength(10)
    // Registration rotates the session to a verified one.
    expect(await sessionWorks(token)).toBe(false)
    expect(await sessionWorks(data.token)).toBe(true)
    const verified = await call('GET', '/api/v1/auth/session', session(data.token))
    expect(verified.body.data.session.aal).toBe(2)

    // A second passkey: the first is excluded, no new recovery codes.
    // Adding a second passkey is protected; registering the first one did
    // not open the grace window.
    await confirmFactor(data.token, first)
    const secondOptions = await registrationOptions(data.token, credential)
    expect(secondOptions.excludeCredentials).toEqual([
      { id: first.id, type: 'public-key', transports: ['internal'] },
    ])
    const second = new SoftAuthenticator()
    const again = await call('POST', '/api/v1/auth/mfa/passkeys', session(data.token), {
      nickname: 'Phone',
      response: second.register(secondOptions),
    })
    expect(again.status, again.text).toBe(200)
    expect(again.body.data.recoveryCodes).toEqual([])
    let current = again.body.data.token as string

    // Names are unique per principal, ignoring case; a credential registers once.
    const duplicateName = await call('POST', '/api/v1/auth/mfa/passkeys', session(current), {
      nickname: 'work LAPTOP',
      response: new SoftAuthenticator().register(await registrationOptions(current, credential)),
    })
    expect(duplicateName.status).toBe(409)
    expect(duplicateName.body.error.code).toBe('OF_PASSKEY_NICKNAME_TAKEN')
    const duplicateKey = await call('POST', '/api/v1/auth/mfa/passkeys', session(current), {
      nickname: 'Same key',
      response: first.register(await registrationOptions(current, credential)),
    })
    expect(duplicateKey.status).toBe(409)
    expect(duplicateKey.body.error.code).toBe('OF_PASSKEY_ALREADY_REGISTERED')
    const badName = await call('POST', '/api/v1/auth/mfa/passkeys', session(current), {
      nickname: 'tab\there',
      response: new SoftAuthenticator().register(await registrationOptions(current, credential)),
    })
    expect(badName.status).toBe(400)

    const listed = await call('GET', '/api/v1/auth/mfa', session(current))
    expect(listed.body.data.passkeys.items.map((p: any) => p.nickname)).toEqual([
      'Work laptop',
      'Phone',
    ])
    expect(listed.body.data.recoveryCodes.remaining).toBe(10)

    const renamed = await call(
      'PATCH',
      `/api/v1/auth/mfa/passkeys/${data.passkey.id}`,
      session(current),
      { nickname: 'Desk laptop' }
    )
    expect(renamed.status, renamed.text).toBe(200)
    expect(renamed.body.data.nickname).toBe('Desk laptop')
    const clash = await call(
      'PATCH',
      `/api/v1/auth/mfa/passkeys/${data.passkey.id}`,
      session(current),
      { nickname: 'PHONE' }
    )
    expect(clash.status).toBe(409)
    const missing = await call(
      'PATCH',
      '/api/v1/auth/mfa/passkeys/0123456789abcdef',
      session(current),
      { nickname: 'Nope' }
    )
    expect(missing.status).toBe(404)
    // Another member cannot see or rename it.
    const other = await newMember('register-other')
    const otherToken = (await signIn(other.login, other.credential)).token
    expect(
      (
        await call('PATCH', `/api/v1/auth/mfa/passkeys/${data.passkey.id}`, session(otherToken), {
          nickname: 'Mine',
        })
      ).status
    ).toBe(404)

    // The trail names the passkey; it never carries key material or challenges.
    const enrolled = (await audit('auth.mfa.enrolled', since)).filter((e) => e.actor_id === login)
    expect(enrolled.map((e) => e.details)).toEqual([
      expect.objectContaining({
        method: 'passkey',
        passkeyId: data.passkey.id,
        nickname: 'Work laptop',
        recoveryCodes: 10,
        mcpGrantsRevoked: 0,
      }),
      expect.objectContaining({ method: 'passkey', nickname: 'Phone', recoveryCodes: 0 }),
    ])
    const started = (await audit('auth.mfa.enrollment_started', since)).filter(
      (e) => e.actor_id === login
    )
    expect(started.length).toBeGreaterThanOrEqual(2)
    expect(started.every((e) => e.details.method === 'passkey')).toBe(true)
    const [renameEvent] = (await audit('auth.mfa.renamed', since)).filter(
      (e) => e.actor_id === login
    )
    expect(renameEvent.details).toEqual({
      method: 'passkey',
      passkeyId: data.passkey.id,
      nickname: 'Desk laptop',
      previousNickname: 'Work laptop',
    })
    const { rows: stored } = await pool.query(
      'select public_key from plane_mfa_passkeys where login=$1',
      [login]
    )
    const { rows: trail } = await pool.query(
      'select details from plane_audit_events where actor_id=$1 and occurred_at >= $2',
      [login, since]
    )
    const dump = JSON.stringify(trail)
    for (const row of stored) {
      expect(dump).not.toContain(Buffer.from(row.public_key).toString('base64url'))
      expect(dump).not.toContain(Buffer.from(row.public_key).toString('base64'))
    }
    for (const challenge of [options.challenge, secondOptions.challenge])
      expect(dump).not.toContain(challenge)
    expect(dump).not.toContain(first.id)
    const notified = (await deliveries('auth.mfa.enrolled', since)).filter((p) =>
      JSON.stringify(p).includes(login)
    )
    expect(notified).toHaveLength(2)
    expect(JSON.stringify(notified)).not.toContain(options.challenge)

    current = await signInWithPasskey(login, credential, second)
    expect(await sessionWorks(current)).toBe(true)
  })

  it('a password sign-in offers the passkey first; verify raises it to aal 2', async () => {
    const since = new Date(Date.now() - 1000)
    const { login, credential } = await newMember('signin')
    const key = new SoftAuthenticator()
    const enrolled = await register(
      (await signIn(login, credential)).token,
      credential,
      key,
      'Laptop'
    )

    const pending = await signIn(login, credential)
    expect(pending.secondFactorRequired).toBe(true)
    expect(pending.secondFactorMethods).toEqual(['passkey', 'recovery'])
    const state = await call('GET', '/api/v1/auth/session', session(pending.token))
    expect(state.body.data.secondFactorMethods).toEqual(['passkey', 'recovery'])
    // A pending session can ask for a sign-in challenge, and nothing else.
    const stepUp = await call('POST', '/api/v1/auth/verify/options', session(pending.token), {
      purpose: 'step_up',
    })
    expect(stepUp.status).toBe(403)
    expect((await call('GET', '/api/v1/auth/mfa', session(pending.token))).status).toBe(403)
    const options = await verifyOptions(pending.token, 'sign_in')
    expect(options.rpId).toBe(RP_ID)
    expect(options.userVerification).toBe('required')
    expect(options.allowCredentials).toEqual([
      { id: key.id, type: 'public-key', transports: ['internal'] },
    ])

    const response = key.assert(options)
    const verified = await call('POST', '/api/v1/auth/verify', session(pending.token), {
      method: 'passkey',
      response,
    })
    expect(verified.status, verified.text).toBe(200)
    expect(verified.body.data).toMatchObject({ aal: 2, principal: { kind: 'member', login } })
    expect(await sessionWorks(pending.token)).toBe(false)
    expect(await sessionWorks(verified.body.data.token)).toBe(true)
    // A verified session needs no sign-in challenge.
    const notPending = await call(
      'POST',
      '/api/v1/auth/verify/options',
      session(verified.body.data.token),
      { purpose: 'sign_in' }
    )
    expect(notPending.status).toBe(409)

    // The same assertion does not verify another pending session.
    const another = await signIn(login, credential)
    await verifyOptions(another.token, 'sign_in')
    const replay = await call('POST', '/api/v1/auth/verify', session(another.token), {
      method: 'passkey',
      response,
    })
    expect(replay.status).toBe(401)
    expect(replay.body.error.code).toBe('OF_SECOND_FACTOR_INVALID')

    const [succeeded] = (await audit('auth.second_factor.succeeded', since)).filter(
      (e) => e.actor_id === login
    )
    expect(succeeded.details).toMatchObject({
      method: 'passkey',
      passkeyId: enrolled.passkey.id,
      nickname: 'Laptop',
      aal: 2,
    })
    const failed = (await audit('auth.second_factor.failed', since, 'failed')).filter(
      (e) => e.actor_id === login
    )
    expect(failed.map((e) => e.details)).toEqual([
      { method: 'passkey', purpose: 'sign_in', reason: 'unknown_challenge' },
    ])
    const { rows } = await pool.query(
      'select sign_count, last_used_at from plane_mfa_passkeys where login=$1',
      [login]
    )
    expect(Number(rows[0].sign_count)).toBe(1)
    expect(rows[0].last_used_at).not.toBeNull()
  })

  it('challenges are single-use, expire, and are bound to the session and purpose', async () => {
    const { login, credential } = await newMember('challenge')
    const key = new SoftAuthenticator()
    await register((await signIn(login, credential)).token, credential, key, 'Key')
    const verify = (token: string, response: unknown) =>
      call('POST', '/api/v1/auth/verify', session(token), { method: 'passkey', response })

    // Expired.
    const a = await signIn(login, credential)
    const expiring = await verifyOptions(a.token, 'sign_in')
    await pool.query(
      `update plane_mfa_challenges set expires_at=now() - interval '1 second'
        where principal_kind='member' and login=$1`,
      [login]
    )
    expect((await verify(a.token, key.assert(expiring))).status).toBe(401)
    // Used: the failed attempt consumed it.
    expect(
      (
        await pool.query('select 1 from plane_mfa_challenges where challenge=$1', [
          expiring.challenge,
        ])
      ).rowCount
    ).toBe(0)

    // Another session's challenge is not this session's, and stays live.
    const b = await signIn(login, credential)
    const c = await signIn(login, credential)
    const forB = await verifyOptions(b.token, 'sign_in')
    expect((await verify(c.token, key.assert(forB))).status).toBe(401)
    expect((await verify(b.token, key.assert(forB))).status).toBe(200)

    // A newer challenge replaces the earlier one for the same purpose.
    const d = await signIn(login, credential)
    const older = await verifyOptions(d.token, 'sign_in')
    const newer = await verifyOptions(d.token, 'sign_in')
    expect(newer.challenge).not.toBe(older.challenge)
    expect((await verify(d.token, key.assert(older))).status).toBe(401)
    expect(
      (await verify(d.token, key.assert(await verifyOptions(d.token, 'sign_in')))).status
    ).toBe(200)

    // A step-up challenge does not sign in, and a sign-in one does not step
    // up, even when moved over to the session that presents it.
    const idHash = (token: string) => createHash('sha256').update(token).digest('hex')
    const rebind = (challenge: string, token: string) =>
      pool.query('update plane_mfa_challenges set session_id_hash=$2 where challenge=$1', [
        challenge,
        idHash(token),
      ])
    const e = await signIn(login, credential)
    const verified = await signInWithPasskey(login, credential, key)
    const stepUp = await verifyOptions(verified, 'step_up')
    await rebind(stepUp.challenge, e.token)
    expect((await verify(e.token, key.assert(stepUp))).status).toBe(401)
    const signInChallenge = await verifyOptions(e.token, 'sign_in')
    await rebind(signInChallenge.challenge, verified)
    const regenerate = await call('POST', '/api/v1/auth/mfa/recovery-codes', session(verified), {
      method: 'passkey',
      response: key.assert(signInChallenge),
    })
    expect(regenerate.status).toBe(401)
    // Sanity: the rebinding itself works for the matching purpose.
    const stepUpAgain = await verifyOptions(verified, 'step_up')
    expect(
      (
        await call('POST', '/api/v1/auth/mfa/recovery-codes', session(verified), {
          method: 'passkey',
          response: key.assert(stepUpAgain),
        })
      ).status
    ).toBe(200)

    // A registration challenge is used once.
    const options = await registrationOptions(verified, credential)
    const fresh = new SoftAuthenticator()
    const response = fresh.register(options)
    const once = await call('POST', '/api/v1/auth/mfa/passkeys', session(verified), {
      nickname: 'Fresh',
      response,
    })
    expect(once.status, once.text).toBe(200)
    const twice = await call('POST', '/api/v1/auth/mfa/passkeys', session(once.body.data.token), {
      nickname: 'Fresh again',
      response,
    })
    expect(twice.status).toBe(409)
    expect(twice.body.error.code).toBe('OF_PASSKEY_CHALLENGE_INVALID')
    // Expired registration challenge.
    const late = await registrationOptions(once.body.data.token, credential)
    await pool.query(
      `update plane_mfa_challenges set expires_at=now() - interval '1 second'
        where challenge=$1`,
      [late.challenge]
    )
    const expired = await call('POST', '/api/v1/auth/mfa/passkeys', session(once.body.data.token), {
      nickname: 'Late',
      response: new SoftAuthenticator().register(late),
    })
    expect(expired.status).toBe(409)
  })

  it('requires user verification, the configured origin and RP ID', async () => {
    const since = new Date(Date.now() - 1000)
    const { login, credential } = await newMember('policy')
    let token = (await signIn(login, credential)).token
    for (const ceremony of [
      { uv: false },
      { origin: 'https://evil.example.test' },
      { origin: 'http://console.example.test' },
      { rpId: 'example.test' },
      { type: 'webauthn.get' },
    ]) {
      const options = await registrationOptions(token, credential)
      const res = await call('POST', '/api/v1/auth/mfa/passkeys', session(token), {
        nickname: 'Refused',
        response: new SoftAuthenticator().register(options, ceremony),
      })
      expect(res.status, JSON.stringify(ceremony)).toBe(400)
      expect(res.body.error.code).toBe('OF_PASSKEY_REGISTRATION_FAILED')
    }
    expect(
      (await pool.query('select 1 from plane_mfa_passkeys where login=$1', [login])).rowCount
    ).toBe(0)

    const key = new SoftAuthenticator()
    token = (await register(token, credential, key, 'Key')).token
    for (const ceremony of [
      { uv: false },
      { origin: 'https://evil.example.test' },
      { rpId: 'example.test' },
      { type: 'webauthn.create' },
    ]) {
      const pending = await signIn(login, credential)
      const options = await verifyOptions(pending.token, 'sign_in')
      const res = await call('POST', '/api/v1/auth/verify', session(pending.token), {
        method: 'passkey',
        response: key.assert(options, ceremony),
      })
      expect(res.status, JSON.stringify(ceremony)).toBe(401)
    }
    // A passkey of another principal does not verify this one.
    const other = await newMember('policy-other')
    const otherKey = new SoftAuthenticator()
    await register(
      (await signIn(other.login, other.credential)).token,
      other.credential,
      otherKey,
      'Theirs'
    )
    const pending = await signIn(login, credential)
    const options = await verifyOptions(pending.token, 'sign_in')
    const foreign = await call('POST', '/api/v1/auth/verify', session(pending.token), {
      method: 'passkey',
      response: otherKey.assert(options),
    })
    expect(foreign.status).toBe(401)

    const reasons = (await audit('auth.second_factor.failed', since, 'failed'))
      .filter((e) => e.actor_id === login)
      .map((e) => e.details.reason)
    expect(reasons).toEqual([
      'verification_failed',
      'verification_failed',
      'verification_failed',
      'verification_failed',
      'unknown_credential',
    ])
  })

  it('refuses a signature counter that does not rise, unless it stays zero', async () => {
    const since = new Date(Date.now() - 1000)
    const { login, credential } = await newMember('counter')
    const key = new SoftAuthenticator()
    await register((await signIn(login, credential)).token, credential, key, 'Counting')
    const attempt = async (counter: number) => {
      const pending = await signIn(login, credential)
      const options = await verifyOptions(pending.token, 'sign_in')
      return (
        await call('POST', '/api/v1/auth/verify', session(pending.token), {
          method: 'passkey',
          response: key.assert(options, { counter }),
        })
      ).status
    }
    expect(await attempt(5)).toBe(200)
    expect(await attempt(5)).toBe(401)
    expect(await attempt(3)).toBe(401)
    expect(await attempt(0)).toBe(401)
    expect(await attempt(6)).toBe(200)
    const reasons = (await audit('auth.second_factor.failed', since, 'failed'))
      .filter((e) => e.actor_id === login)
      .map((e) => e.details)
    expect(reasons).toEqual([
      expect.objectContaining({ reason: 'sign_count_regression', nickname: 'Counting' }),
      expect.objectContaining({ reason: 'sign_count_regression' }),
      expect.objectContaining({ reason: 'sign_count_regression' }),
    ])

    const synced = await newMember('counter-zero')
    const zero = new SoftAuthenticator(true)
    await register(
      (await signIn(synced.login, synced.credential)).token,
      synced.credential,
      zero,
      'Synced'
    )
    await signInWithPasskey(synced.login, synced.credential, zero)
    await signInWithPasskey(synced.login, synced.credential, zero)
  })

  it('passkey failures share the attempt buckets with codes', async () => {
    const { login, credential } = await newMember('limit')
    const key = new SoftAuthenticator()
    await register((await signIn(login, credential)).token, credential, key, 'Key')
    const pending = await signIn(login, credential)
    const statuses: number[] = []
    for (let i = 0; i < 4; i++) {
      const options = await verifyOptions(pending.token, 'sign_in')
      statuses.push(
        (
          await call('POST', '/api/v1/auth/verify', session(pending.token), {
            method: 'passkey',
            response: key.assert(options, { uv: false }),
          })
        ).status
      )
    }
    statuses.push(
      (
        await call('POST', '/api/v1/auth/verify', session(pending.token), {
          method: 'recovery',
          code: 'aaaaa-aaaaa',
        })
      ).status
    )
    expect(statuses).toEqual([401, 401, 401, 401, 429])
    const options = await verifyOptions(pending.token, 'sign_in')
    const right = await call('POST', '/api/v1/auth/verify', session(pending.token), {
      method: 'passkey',
      response: key.assert(options),
    })
    expect(right.status).toBe(429)
    expect(right.body.error.code).toBe('OF_SECOND_FACTOR_RATE_LIMITED')
  })

  it('a passkey-only member: ofm_ refused, grants revoked on enroll and on the last removal', async () => {
    const since = new Date(Date.now() - 1000)
    const { login, credential } = await newMember('only')
    const before = await mcpGrant(credential)
    expect(await ping(before)).toBe(200)

    const laptop = new SoftAuthenticator()
    const enrolled = await register(
      (await signIn(login, credential)).token,
      credential,
      laptop,
      'Laptop'
    )
    expect(await ping(before)).toBe(401)
    const refused = await call('GET', '/api/v1/identity', bearer(credential))
    expect(refused.status).toBe(403)
    expect(refused.body.error.code).toBe('OF_MEMBER_CREDENTIAL_REQUIRES_SESSION')
    const [enrolledEvent] = (await audit('auth.mfa.enrolled', since)).filter(
      (e) => e.actor_id === login
    )
    expect(enrolledEvent.details.mcpGrantsRevoked).toBe(1)
    // A password-only session is pending until the passkey verifies it.
    const pending = await signIn(login, credential)
    expect((await call('GET', '/api/v1/cells', session(pending.token))).status).toBe(403)

    // Removing one of two passkeys changes nothing else.
    const phone = new SoftAuthenticator()
    await confirmFactor(enrolled.token, laptop)
    const second = await register(enrolled.token, credential, phone, 'Phone')
    const elsewhere = await signInWithPasskey(login, credential, laptop)
    const current = second.token
    const removedPhone = await call(
      'DELETE',
      `/api/v1/auth/mfa/passkeys/${second.passkey.id}`,
      session(current),
      await stepUpProof(current, laptop)
    )
    expect(removedPhone.status, removedPhone.text).toBe(200)
    expect(removedPhone.body.data).toEqual({
      removed: true,
      lastFactor: false,
      recoveryCodesDeleted: 0,
      sessionsRevoked: 0,
    })
    expect(await sessionWorks(elsewhere)).toBe(true)
    expect(await sessionWorks(pending.token)).toBe(true)
    expect((await call('GET', '/api/v1/identity', bearer(credential))).status).toBe(403)
    const remaining = await call('GET', '/api/v1/auth/mfa', session(current))
    expect(remaining.body.data.recoveryCodes.remaining).toBe(10)

    // A removal needs a proof, and a passkey that was removed is no proof.
    const noProof = await call(
      'DELETE',
      `/api/v1/auth/mfa/passkeys/${enrolled.passkey.id}`,
      session(current),
      {}
    )
    expect(noProof.status).toBe(400)
    const stale = await call(
      'DELETE',
      `/api/v1/auth/mfa/passkeys/${enrolled.passkey.id}`,
      session(current),
      await stepUpProof(current, phone)
    )
    expect(stale.status).toBe(401)

    // A grant that raced the factor: put one back as if issued concurrently.
    const raced = await (async () => {
      const { rows } = await pool.query(
        `select access_token_hash, principal_credential from plane_oauth_tokens
          where principal_type='member' and principal_id=$1`,
        [login]
      )
      await pool.query(
        'update plane_oauth_tokens set revoked_at=null, principal_credential=$2 where access_token_hash=$1',
        [rows[0].access_token_hash, rows[0].principal_credential]
      )
      return rows[0].access_token_hash
    })()
    expect(raced).toBeTruthy()

    // Removing the last passkey ends the other sessions, the recovery codes
    // and the raced grant, in one go.
    const removedLast = await call(
      'DELETE',
      `/api/v1/auth/mfa/passkeys/${enrolled.passkey.id}`,
      session(current),
      await stepUpProof(current, laptop)
    )
    expect(removedLast.status, removedLast.text).toBe(200)
    expect(removedLast.body.data).toMatchObject({
      removed: true,
      lastFactor: true,
      recoveryCodesDeleted: 10,
    })
    expect(removedLast.body.data.sessionsRevoked).toBeGreaterThanOrEqual(2)
    expect(await sessionWorks(elsewhere)).toBe(false)
    expect(await sessionWorks(pending.token)).toBe(false)
    expect(await sessionWorks(current)).toBe(true)
    expect(await ping(before)).toBe(401)
    expect((await call('GET', '/api/v1/identity', bearer(credential))).status).toBe(200)
    const removedEvents = (await audit('auth.mfa.removed', since)).filter(
      (e) => e.actor_id === login
    )
    expect(removedEvents.map((e) => e.details)).toEqual([
      expect.objectContaining({
        method: 'passkey',
        passkeyId: second.passkey.id,
        nickname: 'Phone',
        verifiedWith: 'passkey',
        lastFactor: false,
        sessionsRevoked: 0,
      }),
      expect.objectContaining({
        method: 'passkey',
        passkeyId: enrolled.passkey.id,
        nickname: 'Laptop',
        lastFactor: true,
        mcpGrantsRevoked: 1,
      }),
    ])
    expect(removedEvents[0].details).not.toHaveProperty('mcpGrantsRevoked')
    const notified = (await deliveries('auth.mfa.removed', since)).filter((p) =>
      JSON.stringify(p).includes(login)
    )
    expect(notified).toHaveLength(2)
    const after = await signIn(login, credential)
    expect(after.secondFactorRequired).toBe(false)
    expect(after.secondFactorMethods).toEqual([])
  })

  it('with TOTP and a passkey, removing TOTP keeps the passkey and the codes', async () => {
    const { login, credential } = await newMember('both')
    const key = new SoftAuthenticator()
    const { token } = await register(
      (await signIn(login, credential)).token,
      credential,
      key,
      'Key'
    )
    await confirmFactor(token, key)
    const started = await call('POST', '/api/v1/auth/mfa/totp', session(token), {
      password: credential,
    })
    expect(started.status, started.text).toBe(201)
    const confirmed = await call('POST', '/api/v1/auth/mfa/totp/confirm', session(token), {
      code: hotp(base32Decode(started.body.data.secret), totpStep(Date.now())),
    })
    expect(confirmed.status, confirmed.text).toBe(200)
    // The codes issued with the passkey stay valid.
    expect(confirmed.body.data.recoveryCodes).toEqual([])
    const current = confirmed.body.data.token as string
    expect((await signIn(login, credential)).secondFactorMethods).toEqual([
      'passkey',
      'totp',
      'recovery',
    ])
    const elsewhere = await signInWithPasskey(login, credential, key)

    const removed = await call(
      'DELETE',
      '/api/v1/auth/mfa/totp',
      session(current),
      await stepUpProof(current, key)
    )
    expect(removed.status, removed.text).toBe(200)
    expect(removed.body.data).toEqual({
      removed: true,
      lastFactor: false,
      recoveryCodesDeleted: 0,
      sessionsRevoked: 0,
    })
    expect(await sessionWorks(elsewhere)).toBe(true)
    expect((await signIn(login, credential)).secondFactorMethods).toEqual(['passkey', 'recovery'])

    // Regenerating recovery codes with a passkey proof.
    const regenerated = await call(
      'POST',
      '/api/v1/auth/mfa/recovery-codes',
      session(current),
      await stepUpProof(current, key)
    )
    expect(regenerated.status, regenerated.text).toBe(200)
    expect(regenerated.body.data.recoveryCodes).toHaveLength(10)

    // The master reset removes passkeys too.
    const reset = await ok('DELETE', `/api/v1/members/${login}/mfa`)
    expect(reset.data).toMatchObject({ totpRemoved: false, passkeysRemoved: 1 })
    expect(await sessionWorks(current)).toBe(false)
    expect((await signIn(login, credential)).secondFactorRequired).toBe(false)
  })

  it('a step-up assertion is bound to the action and resource its challenge named', async () => {
    const since = new Date(Date.now() - 1000)
    const { login, credential } = await newMember('bound')
    const key = new SoftAuthenticator()
    const { token } = await register(
      (await signIn(login, credential)).token,
      credential,
      key,
      'Key'
    )
    const target = await newMember('bound-target')
    const other = await newMember('bound-other')
    const resource = `/api/v1/members/${target.login}`
    const options = async (binding: Record<string, string>) => {
      const res = await call('POST', '/api/v1/auth/verify/options', session(token), {
        purpose: 'step_up',
        ...binding,
      })
      expect(res.status, res.text).toBe(200)
      return res.body.data.options
    }
    const verify = (binding: Record<string, string>, response: unknown) =>
      call('POST', '/api/v1/auth/verify', session(token), {
        purpose: 'step_up',
        method: 'passkey',
        response,
        ...binding,
      })
    const bound = { action: 'members.revoke', resource }

    // An assertion for one action or resource does not confirm another.
    expect(
      (
        await verify(
          { action: 'members.revoke', resource: `/api/v1/members/${other.login}` },
          key.assert(await options(bound))
        )
      ).status
    ).toBe(401)
    expect(
      (
        await verify(
          { action: 'members.credential.rotate', resource: `${resource}/rotate` },
          key.assert(await options(bound))
        )
      ).status
    ).toBe(401)
    // The attempt buckets would lock the principal after a few of these.
    const resetAttempts = () =>
      pool.query("delete from plane_mfa_attempts where principal_kind='member' and login=$1", [
        login,
      ])
    await resetAttempts()
    // Nor does an unbound challenge confirm a bound step-up, or the reverse.
    expect((await verify(bound, key.assert(await options({})))).status).toBe(401)
    expect((await verify({}, key.assert(await options(bound)))).status).toBe(401)
    await resetAttempts()
    // A bound challenge is no inline proof (here: regenerating codes) either.
    const regenerate = await call('POST', '/api/v1/auth/mfa/recovery-codes', session(token), {
      method: 'passkey',
      response: key.assert(await options(bound)),
    })
    expect(regenerate.status).toBe(401)

    await resetAttempts()
    const confirmed = await verify(bound, key.assert(await options(bound)))
    expect(confirmed.status, confirmed.text).toBe(200)
    expect(confirmed.body.data).toMatchObject({
      purpose: 'step_up',
      action: 'members.revoke',
      resource,
      stepUpAt: expect.any(String),
    })
    // `members.revoke` is in `grace` under Recommended: no token is minted.
    expect(confirmed.body.data.stepUpToken).toBeUndefined()

    const failed = (await audit('auth.step_up.failed', since, 'failed')).filter(
      (e) => e.actor_id === login
    )
    expect(failed.length).toBeGreaterThanOrEqual(2)
    expect(failed.map((e) => e.details.stepUpAction)).toContain('members.revoke')
    const [succeeded] = (await audit('auth.step_up.succeeded', since)).filter(
      (e) => e.actor_id === login
    )
    expect(succeeded.details).toMatchObject({
      method: 'passkey',
      stepUpAction: 'members.revoke',
      resource,
      mode: 'grace',
    })
    expect(JSON.stringify(failed) + JSON.stringify(succeeded)).not.toContain(credential)
  })

  it('adding a passkey next to an existing factor needs a recent step-up', async () => {
    const { login, credential } = await newMember('l1')
    const first = new SoftAuthenticator()
    const { token } = await register(
      (await signIn(login, credential)).token,
      credential,
      first,
      'First'
    )
    await pool.query(
      `update plane_console_sessions set step_up_at = now() - interval '1 hour'
        where principal_kind='member' and login=$1`,
      [login]
    )
    const refused = await call('POST', '/api/v1/auth/mfa/passkeys/options', session(token), {
      password: credential,
    })
    expect(refused.status, refused.text).toBe(403)
    expect(refused.body.error).toMatchObject({
      code: 'OF_STEP_UP_REQUIRED',
      action: 'auth.mfa.enroll',
      methods: ['passkey', 'recovery'],
      mode: 'grace',
      resource: '/api/v1/auth/mfa/passkeys/options',
    })
    const stepped = await call('POST', '/api/v1/auth/verify', session(token), {
      purpose: 'step_up',
      ...(await stepUpProof(token, first)),
    })
    expect(stepped.status, stepped.text).toBe(200)
    expect(stepped.body.data.token).toBeUndefined()
    // The step-up renewed this session in place: the same token works.
    await register(token, credential, new SoftAuthenticator(), 'Second')
  })

  it('passkeys and recovery codes survive a rename and a move to owner/admin', async () => {
    const since = new Date(Date.now() - 1000)
    const { login, credential } = await newMember('rk')
    const key = new SoftAuthenticator()
    const registered = await register(
      (await signIn(login, credential)).token,
      credential,
      key,
      'Key'
    )
    const originalHandle = (
      await pool.query(
        'select user_handle from plane_mfa_passkeys where principal_kind=$1 and login=$2',
        ['member', login]
      )
    ).rows[0].user_handle as string
    expect(originalHandle).toMatch(/^[A-Za-z0-9_-]+$/)

    // Rename (as an operator): factors move, the old login is retired.
    const renamed = `${login}-n`.slice(0, 60)
    const res = await call('POST', `/api/v1/users/${login}/rename`, admin, { login: renamed })
    expect(res.status, res.text).toBe(200)
    expect(res.body.data).toMatchObject({ user: { login: renamed, role: 'member' } })
    expect((await audit('user.rename', since))[0]).toMatchObject({
      resource_id: login,
      details: expect.objectContaining({ from: login, to: renamed }),
    })
    expect(
      (await call('POST', '/api/v1/members', admin, { login, teamId: team, role: 'viewer' })).status
    ).toBe(409)
    // The team grant follows the user (the credential is checked below).
    const { rows: grants } = await pool.query(
      'select login from plane_team_members where team_id=$1 and login in ($2, $3)',
      [team, login, renamed]
    )
    expect(grants).toEqual([{ login: renamed }])

    let token = await signInWithPasskey(renamed, credential, key)
    const pending = await signIn(renamed, credential)
    const recovered = await call('POST', '/api/v1/auth/verify', session(pending.token), {
      method: 'recovery',
      code: registered.recoveryCodes[0],
    })
    expect(recovered.status, recovered.text).toBe(200)
    // A new passkey of the renamed user gets the handle its first one has.
    await confirmFactor(token, key)
    const options = await registrationOptions(token, credential)
    expect(options.user.id).toBe(originalHandle)
    expect(options.user.name).toBe(renamed)

    // Set a password, then move the user to admin: same factors still work.
    await confirmFactor(token, key)
    const password = 'renamed member passphrase ok'
    const changed = await call('POST', '/api/v1/auth/password', session(token), {
      currentPassword: credential,
      newPassword: password,
    })
    expect(changed.status, changed.text).toBe(200)
    const promoted = await call('PATCH', `/api/v1/users/${renamed}`, admin, { role: 'admin' })
    expect(promoted.status, promoted.text).toBe(200)
    expect(promoted.body.data).toMatchObject({ role: 'admin', hasSecondFactor: true })
    expect(
      (await pool.query('select 1 from plane_team_members where login=$1', [renamed])).rowCount
    ).toBe(0)
    token = await signInWithPasskey(renamed, password, key)
    const described = await call('GET', '/api/v1/auth/session', session(token))
    expect(described.body.data.principal).toEqual({ kind: 'admin', login: renamed })
    const adminPending = await signIn(renamed, password)
    const adminRecovered = await call('POST', '/api/v1/auth/verify', session(adminPending.token), {
      method: 'recovery',
      code: registered.recoveryCodes[1],
    })
    expect(adminRecovered.status, adminRecovered.text).toBe(200)
    // The handle stays put across both moves.
    const { rows } = await pool.query(
      'select principal_kind, user_handle from plane_mfa_passkeys where login=$1',
      [renamed]
    )
    expect(rows).toEqual([{ principal_kind: 'admin', user_handle: originalHandle }])
  })

  it('is unavailable, with the reason, when CONSOLE_PUBLIC_ORIGIN is unset', async () => {
    const { login, credential } = await newMember('unset')
    const { token } = await signIn(login, credential, unconfigured)
    const state = await call('GET', '/api/v1/auth/mfa', session(token), undefined, unconfigured)
    expect(state.body.data.passkeys).toMatchObject({
      available: false,
      unavailableReason: 'not_configured',
      items: [],
    })
    expect(state.body.data.passkeys.unavailableMessage).toContain('CONSOLE_PUBLIC_ORIGIN')
    const options = await call(
      'POST',
      '/api/v1/auth/mfa/passkeys/options',
      session(token),
      { password: credential },
      unconfigured
    )
    expect(options.status).toBe(409)
    expect(options.body.error.code).toBe('OF_PASSKEYS_UNAVAILABLE')

    // A passkey registered while it was configured is not offered or accepted.
    const key = new SoftAuthenticator()
    await register((await signIn(login, credential)).token, credential, key, 'Key')
    const pending = await signIn(login, credential, unconfigured)
    expect(pending.secondFactorRequired).toBe(true)
    const challenge = await call(
      'POST',
      '/api/v1/auth/verify/options',
      session(pending.token),
      { purpose: 'sign_in' },
      unconfigured
    )
    expect(challenge.status).toBe(409)
    expect(challenge.body.error.code).toBe('OF_PASSKEYS_UNAVAILABLE')
  })
})
