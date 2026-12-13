/* eslint-disable @typescript-eslint/no-explicit-any -- JSON assertions in this e2e test */
/**
 * Member API keys (`ofp_`): verified-console minting, one-time plaintext,
 * dynamic member/team/scope intersection, master-only and credential-minting
 * boundaries, revocation/expiry/policy semantics and audit hygiene.
 */
import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { Pool } from 'pg'
import type { BundleStore } from 'openflare-control'
import { createApp } from './routes.js'
import { tailAuthorizationStillValid } from './admin/observability.js'
import type { AdminDeps } from './admin/context.js'
import { createPlaneStore } from './store.js'
import { resolvePlaneSigningKey } from './signing.js'
import { createSecretsCipher } from './secretsCipher.js'
import { testMetricsStore } from './metrics/testing.js'
import { TailHub, testLogStore, type LogStore } from './logstore/index.js'
import { base32Decode, hotp, totpStep } from './mfa/totp.js'

const url = process.env.DATABASE_URL
const maybe = url ? describe : describe.skip
const ADMIN = 'member-key-admin-token-0123456789abcdef'
const PASSWORD = 'member-key-console-password-0123456789'

class NoBundles implements BundleStore {
  async put() {
    return { key: 'x', sha256: 'f'.repeat(64) }
  }
  async get() {
    return null
  }
}

type Headers = Record<string, string>

maybe('member api keys e2e', () => {
  let app: ReturnType<typeof createApp>
  let pool: Pool
  let logstore: LogStore
  const suffix = Date.now().toString(36)
  const teamA = `mk-a-${suffix}`.slice(0, 40)
  const teamB = `mk-b-${suffix}`.slice(0, 40)
  const cell = `mkc-${suffix}`.slice(0, 40)
  const admin: Headers = { authorization: `Bearer ${ADMIN}`, 'content-type': 'application/json' }
  const session = (token: string): Headers => ({
    authorization: `Session ${token}`,
    'content-type': 'application/json',
    'x-openflare-console-request': '1',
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
    let json: any = null
    try {
      json = JSON.parse(text)
    } catch {
      // ignore: non-JSON responses keep body null; assertions read res.text instead
      json = null
    }
    return { status: res.status, body: json, text }
  }

  async function master(method: string, path: string, body?: unknown): Promise<any> {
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
    return res.body.data as { token: string; aal: number; secondFactorRequired: boolean }
  }

  async function createMember(name: string, role: 'viewer' | 'deployer' = 'deployer') {
    const login = `mk-${name}-${suffix}`.slice(0, 60)
    const created = await master('POST', '/api/v1/members', { login, teamId: teamA, role })
    await master('PUT', `/api/v1/teams/${teamB}/members/${login}`, { role })
    return { login, credential: created.data.credential as string }
  }

  async function createKey(
    token: string,
    input: Record<string, unknown>,
    expected = 201
  ): Promise<any> {
    const created = await call('POST', '/api/v1/auth/member-api-keys', session(token), input)
    expect(created.status, created.text).toBe(expected)
    return created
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

  beforeAll(async () => {
    pool = new Pool({ connectionString: url })
    await pool.query(await readFile(new URL('./schema.sql', import.meta.url), 'utf8'))
    logstore = testLogStore()
    app = createApp({
      store: createPlaneStore(pool),
      pool,
      adminToken: ADMIN,
      consolePassword: PASSWORD,
      signing: resolvePlaneSigningKey('member-key-signing-secret-0000000001'),
      secrets: createSecretsCipher('member-key-secrets-key-00000000000001'),
      bundleStore: new NoBundles(),
      metrics: testMetricsStore(),
      logstore,
      tailHub: new TailHub(),
    })
    await master('POST', '/api/v1/teams', { teamId: teamA, name: teamA })
    await master('POST', '/api/v1/teams', { teamId: teamB, name: teamB })
    await pool.query(
      'insert into plane_cells (cell_id, cluster_id) values ($1,$1) on conflict (cell_id) do nothing',
      [cell]
    )
    for (const [team, name] of [
      [teamA, 'alpha'],
      [teamB, 'beta'],
    ] as const) {
      await pool.query(
        'insert into plane_workers (id,team_id,cluster_id,name) values ($1,$2,$3,$4)',
        [`${team}:${name}`, team, cell, name]
      )
    }
  })

  afterAll(async () => {
    logstore?.close()
    await pool?.end()
  })

  it('mints only from a console session with password re-auth, shows plaintext once, and audits metadata only', async () => {
    const member = await createMember('mint')
    const signed = await signIn(member.login, member.credential)

    // Neither an operator key nor the member credential itself is a console
    // session, and a factorless member must re-prove the password in the body.
    expect(
      (await call('GET', '/api/v1/auth/member-api-keys', bearer(member.credential))).status
    ).toBe(403)
    expect(
      (
        await createKey(
          signed.token,
          {
            label: 'automation',
            expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
          },
          401
        )
      ).body.error.code
    ).toBe('OF_REAUTH_FAILED')
    expect(
      (
        await createKey(
          signed.token,
          {
            label: 'automation',
            expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
            password: 'wrong',
          },
          401
        )
      ).body.error.code
    ).toBe('OF_REAUTH_FAILED')

    const expiresAt = new Date(Date.now() + 3 * 86_400_000).toISOString()
    const created = await createKey(signed.token, {
      label: 'automation',
      expiresAt,
      password: member.credential,
      teamIds: [teamA],
      scopes: ['teams:read'],
    })
    const key = created.body.data.key
    expect(key.token).toMatch(/^ofp_[0-9a-f]{48}$/)
    expect(key.prefix).toBe(key.token.slice(0, 12))
    expect(key.teams).toEqual([teamA])
    expect(key.scopes).toEqual(['teams:read'])

    const listed = await call('GET', '/api/v1/auth/member-api-keys', session(signed.token))
    expect(listed.status).toBe(200)
    expect(JSON.stringify(listed.body)).not.toContain(key.token)
    expect(listed.body.data.keys[0].prefix).toBe(key.prefix)
    expect(listed.body.data.requiresPassword).toBe(true)

    const audit = await pool.query(
      `select actor_kind,actor_id,action,outcome,details from plane_audit_events
        where action='member_api_key.create' and details->>'keyId'=$1`,
      [key.id]
    )
    expect(audit.rows).toHaveLength(1)
    expect(audit.rows[0].actor_kind).toBe('member')
    expect(audit.rows[0].actor_id).toBe(member.login)
    expect(JSON.stringify(audit.rows[0].details)).toContain(key.prefix)
    expect(JSON.stringify(audit.rows[0].details)).not.toContain(key.token)
  })

  it('intersects current membership, key teams and key scopes on every request', async () => {
    const member = await createMember('scope')
    const signed = await signIn(member.login, member.credential)
    const expiresAt = new Date(Date.now() + 86_400_000).toISOString()
    const created = await createKey(signed.token, {
      label: 'team a automation',
      expiresAt,
      password: member.credential,
      teamIds: [teamA],
      scopes: ['teams:read'],
    })
    const token = created.body.data.key.token as string
    const keyId = created.body.data.key.id as string

    expect((await call('GET', `/api/v1/teams/${teamA}/usage`, bearer(token))).status).toBe(200)
    // The member belongs to team B, but the key's team subset does not.
    const outsideTeam = await call('GET', `/api/v1/teams/${teamB}/usage`, bearer(token))
    expect(outsideTeam.status).toBe(403)
    expect(outsideTeam.body.error.code).toBe('OF_MEMBER_API_KEY_SCOPE')
    // Even inside team A, another resource scope is not widened by membership.
    expect((await call('GET', '/api/v1/metrics/alert-rules', bearer(token))).status).toBe(403)

    // identity/workers is filtered to the key subset and never exposes team B.
    const inventory = await call('GET', '/api/v1/identity/workers', bearer(token))
    expect(inventory.status).toBe(200)
    expect(inventory.body.data.teams.map((t: any) => t.teamId)).toEqual([teamA])
    expect(inventory.body.data.workers.map((w: any) => w.teamId)).toEqual([teamA])

    // Removal from the team takes effect on the very next request.
    await master('DELETE', `/api/v1/teams/${teamA}/members/${member.login}`)
    expect([403, 404]).toContain(
      (await call('GET', `/api/v1/teams/${teamA}/usage`, bearer(token))).status
    )
    const denied = await pool.query(
      `select actor_kind,actor_id,action,outcome,details from plane_audit_events
        where action='auth.member_api_key.use_denied' and actor_id=$1 order by id`,
      [keyId]
    )
    expect(denied.rows.length).toBeGreaterThan(0)
    expect(denied.rows[0].actor_kind).toBe('member_key')
    expect(JSON.stringify(denied.rows[0].details)).not.toContain(token)
  })

  it('bounds observability reads to the key team subset', async () => {
    const member = await createMember('obs-scope')
    const signed = await signIn(member.login, member.credential)
    const created = await createKey(signed.token, {
      label: 'team a observability',
      expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
      password: member.credential,
      teamIds: [teamA],
      scopes: ['observability:read'],
    })
    const token = created.body.data.key.token as string

    const write = (team: string, name: string, invocationId: string, field: string) =>
      ({
        workerId: `${team}:${name}`,
        teamId: team,
        bootId: 'boot-obs',
        seq: 1,
        tsMs: Date.now(),
        level: 'info',
        kind: 'outcome',
        message: `obs-${name}-message`,
        outcome: 'ok',
        status: 200,
        code: null,
        truncated: false,
        invocationId,
        meta: null,
        fields: { [field]: 'x' },
      }) as never
    logstore.writeBatch(cell, 'boot-obs', [
      write(teamA, 'alpha', 'inv-obs-a', 'obsFieldA'),
      write(teamB, 'beta', 'inv-obs-b', 'obsFieldB'),
    ])

    // The member belongs to team B, but the key subset does not: naming it
    // is refused, and omitting `team` is bounded to the subset.
    const outside = await call('GET', `/api/v1/observability/logs?team=${teamB}`, bearer(token))
    expect(outside.status).toBe(403)
    expect(outside.body.error.code).toBe('OF_MEMBER_API_KEY_SCOPE')
    expect(outside.text).not.toContain('obs-beta-message')

    const unfiltered = await call('GET', '/api/v1/observability/logs', bearer(token))
    expect(unfiltered.status, unfiltered.text).toBe(200)
    expect(unfiltered.body.data.logs.map((row: any) => row.teamId)).toEqual([teamA])
    expect(unfiltered.text).not.toContain('obs-beta-message')

    expect(
      (await call('GET', `/api/v1/observability/logs?team=${teamA}`, bearer(token))).status
    ).toBe(200)
    expect(
      (await call('GET', `/api/v1/observability/fields?team=${teamB}`, bearer(token))).status
    ).toBe(403)
    const fields = await call('GET', '/api/v1/observability/fields', bearer(token))
    expect(fields.status).toBe(200)
    expect(fields.body.data.fields).toContain('obsFieldA')
    expect(fields.body.data.fields).not.toContain('obsFieldB')
    expect(
      (
        await call(
          'GET',
          `/api/v1/observability/invocations/inv-obs-b?team=${teamB}`,
          bearer(token)
        )
      ).status
    ).toBe(403)

    // The member session itself is not narrowed by the key.
    const sessionRead = await call(
      'GET',
      `/api/v1/observability/logs?team=${teamB}`,
      session(signed.token)
    )
    expect(sessionRead.status).toBe(200)
    expect(sessionRead.text).toContain('obs-beta-message')
  })

  it('purges a deleted team’s logs so a recreated same-named worker cannot reattach them', async () => {
    const team = `mk-purge-${suffix}`.slice(0, 40)
    const workerName = 'echo'
    const workerId = `${team}:${workerName}`
    await master('POST', '/api/v1/teams', { teamId: team, name: team })
    const member = await createMember('purge', 'viewer')
    await master('PUT', `/api/v1/teams/${team}/members/${member.login}`, { role: 'viewer' })
    expect(
      (
        await call('POST', `/api/v1/cells/${cell}/workers`, admin, {
          teamId: team,
          name: workerName,
        })
      ).status
    ).toBe(201)

    // One row in the log store (the primary) and one in the legacy SQL
    // fallback — both keyed by the deterministic worker id.
    logstore.writeBatch(cell, 'boot-purge', [
      {
        workerId,
        teamId: team,
        bootId: 'boot-purge',
        seq: 1,
        tsMs: Date.now(),
        level: 'info',
        kind: 'outcome',
        message: 'purge-me-logstore',
        outcome: 'ok',
        status: 200,
        code: null,
        truncated: false,
        invocationId: null,
        meta: null,
        fields: null,
      } as never,
    ])
    await pool.query(
      `insert into plane_logs (cell_id, worker_id, boot_id, seq, ts_ms, message)
       values ($1,$2,'boot-purge',1,$3,'purge-me-sql')`,
      [cell, workerId, Date.now()]
    )

    // Positive control: the team's member reads both rows before teardown.
    const firstSignIn = await signIn(member.login, member.credential)
    const before = await call(
      'GET',
      `/api/v1/observability/logs?team=${team}`,
      session(firstSignIn.token)
    )
    expect(before.status, before.text).toBe(200)
    expect(before.text).toContain('purge-me-logstore')

    // The original tenant tears everything down.
    expect(
      (await call('DELETE', `/api/v1/cells/${cell}/teams/${team}/workers/${workerName}`, admin))
        .status
    ).toBe(200)
    expect((await call('DELETE', `/api/v1/teams/${team}`, admin)).status).toBe(200)
    expect(
      (await pool.query('select count(*)::int as n from plane_logs where worker_id=$1', [workerId]))
        .rows[0]!.n
    ).toBe(0)
    expect(logstore.query({ teamIds: [team], limit: 10 }).logs).toEqual([])

    // The team id is recycled with a same-named worker: nothing may leak.
    await master('POST', '/api/v1/teams', { teamId: team, name: team })
    await master('PUT', `/api/v1/teams/${team}/members/${member.login}`, { role: 'viewer' })
    expect(
      (
        await call('POST', `/api/v1/cells/${cell}/workers`, admin, {
          teamId: team,
          name: workerName,
        })
      ).status
    ).toBe(201)
    const secondSignIn = await signIn(member.login, member.credential)
    const after = await call(
      'GET',
      `/api/v1/observability/logs?team=${team}`,
      session(secondSignIn.token)
    )
    expect(after.status, after.text).toBe(200)
    expect(after.text).not.toContain('purge-me-logstore')
    expect(after.body.data.logs).toEqual([])

    await call('DELETE', `/api/v1/cells/${cell}/teams/${team}/workers/${workerName}`, admin)
    await call('DELETE', `/api/v1/teams/${team}`, admin)
  })

  it('throttles member key last-used writes within one minute', async () => {
    const member = await createMember('touch')
    const signed = await signIn(member.login, member.credential)
    const created = await createKey(signed.token, {
      label: 'touch automation',
      expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
      password: member.credential,
      scopes: ['*'],
    })
    const token = created.body.data.key.token as string
    const keyId = created.body.data.key.id as string
    const read = async () =>
      (await pool.query('select last_used_at from plane_member_api_keys where id=$1', [keyId]))
        .rows[0]?.last_used_at as Date | null

    expect((await call('GET', '/api/v1/identity', bearer(token))).status).toBe(200)
    await expect
      .poll(async () => (await read()) != null, { interval: 25, timeout: 5000 })
      .toBe(true)
    const firstUsed = await read()
    if (!firstUsed) throw new Error('first member API key use did not land')
    await call('GET', '/api/v1/identity', bearer(token))
    await new Promise((resolve) => setTimeout(resolve, 200))
    expect((await read())?.getTime()).toBe(firstUsed.getTime())

    await pool.query(
      `update plane_member_api_keys set last_used_at=now() - interval '2 minutes' where id=$1`,
      [keyId]
    )
    const stale = (await read())?.getTime()
    await call('GET', '/api/v1/identity', bearer(token))
    await expect
      .poll(
        async () => {
          const current = await read()
          return current != null && current.getTime() !== stale
        },
        { interval: 25, timeout: 5000 }
      )
      .toBe(true)
  })

  it('never reaches master-only, authentication, credential-minting or unknown surfaces', async () => {
    const member = await createMember('boundary')
    const signed = await signIn(member.login, member.credential)
    const created = await createKey(signed.token, {
      label: 'boundary',
      expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
      password: member.credential,
      scopes: ['*'],
    })
    const token = created.body.data.key.token as string

    // An ofp key is an API credential only: it is not a sign-in password.
    expect(
      (
        await call(
          'POST',
          '/api/v1/auth/sign-in',
          { 'content-type': 'application/json' },
          { login: member.login, password: token }
        )
      ).status
    ).toBe(401)

    for (const [method, path, body] of [
      ['GET', '/api/v1/api-keys', undefined],
      ['POST', '/api/v1/api-keys', { label: 'x', scopes: ['*'] }],
      ['GET', '/api/v1/members', undefined],
      [
        'POST',
        '/api/v1/auth/member-api-keys',
        { label: 'x', expiresAt: new Date(Date.now() + 86_400_000).toISOString() },
      ],
      ['GET', '/api/v1/member-api-keys', undefined],
      ['PUT', '/api/v1/member-api-keys/policy', { enabled: false }],
    ] as const) {
      const res = await call(method, path, bearer(token), body)
      expect(res.status, `${method} ${path}`).toBe(403)
    }
    expect((await call('GET', '/api/v1/not-a-route', bearer(token))).status).toBe(403)

    const identity = await call('GET', '/api/v1/identity', bearer(token))
    expect(identity.status).toBe(200)
    expect(identity.body.data.authType).toBe('member-key')
    expect(identity.body.data.login).toBe(`member-key:${member.login}`)
    expect(identity.body.data.key.id).toBe(created.body.data.key.id)
  })

  it('requires an aal-2 session for members with a factor, not a password body', async () => {
    const member = await createMember('factor')
    const verified = await enroll(member.login, member.credential)
    const verifiedToken = verified.token
    // Enrollment proves the first factor but does not itself satisfy the
    // action's fresh-step-up grace; prove the factor once for this action.
    const proof = await call('POST', '/api/v1/auth/verify', session(verifiedToken), {
      method: 'recovery',
      code: verified.recoveryCodes[0],
      purpose: 'step_up',
      action: 'member_api_keys.create',
      resource: '/api/v1/auth/member-api-keys',
    })
    expect(proof.status, proof.text).toBe(200)
    const created = await createKey(verifiedToken, {
      label: 'factor automation',
      expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
    })
    expect(created.body.data.key.token).toMatch(/^ofp_[0-9a-f]{48}$/)

    const listed = await call('GET', '/api/v1/auth/member-api-keys', session(verifiedToken))
    expect(listed.body.data.requiresPassword).toBe(false)

    // A fresh password-only sign-in is pending at aal 1 and cannot mint before
    // its second-factor verification, regardless of any supplied password field.
    const pending = await signIn(member.login, member.credential)
    expect(pending.secondFactorRequired).toBe(true)
    const refused = await call('POST', '/api/v1/auth/member-api-keys', session(pending.token), {
      label: 'pending',
      expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
      password: member.credential,
    })
    expect(refused.status).toBe(403)
    expect(refused.body.error.code).toBe('OF_SECOND_FACTOR_REQUIRED')
  })

  it('supports self and master revocation, member revocation cascade, expiry and policy caps', async () => {
    const member = await createMember('lifecycle')
    const signed = await signIn(member.login, member.credential)
    const expiresAt = new Date(Date.now() + 2 * 86_400_000).toISOString()
    const first = await createKey(signed.token, {
      label: 'first',
      expiresAt,
      password: member.credential,
    })
    const second = await createKey(signed.token, {
      label: 'second',
      expiresAt,
      password: member.credential,
    })

    // Self revocation is scoped to the owner and immediately invalidates use.
    const revoked = await call(
      'DELETE',
      `/api/v1/auth/member-api-keys/${first.body.data.key.id}`,
      session(signed.token)
    )
    expect(revoked.status).toBe(200)
    expect((await call('GET', '/api/v1/identity', bearer(first.body.data.key.token))).status).toBe(
      401
    )

    // The master view lists metadata only and can revoke another member's key.
    const masterList = await call('GET', `/api/v1/member-api-keys?login=${member.login}`, admin)
    expect(masterList.status).toBe(200)
    expect(JSON.stringify(masterList.body)).not.toContain(second.body.data.key.token)
    expect(
      (await call('DELETE', `/api/v1/member-api-keys/${second.body.data.key.id}`, admin)).status
    ).toBe(200)
    expect((await call('GET', '/api/v1/identity', bearer(second.body.data.key.token))).status).toBe(
      401
    )

    // Expiry is enforced even without revocation.
    const expired = await createKey(signed.token, {
      label: 'expired',
      expiresAt,
      password: member.credential,
    })
    await pool.query(
      "update plane_member_api_keys set expires_at=now() - interval '1 second' where id=$1",
      [expired.body.data.key.id]
    )
    expect(
      (await call('GET', '/api/v1/identity', bearer(expired.body.data.key.token))).status
    ).toBe(401)

    // Member revocation cascades to every still-active key.
    const cascade = await createKey(signed.token, {
      label: 'cascade',
      expiresAt,
      password: member.credential,
    })
    await master('DELETE', `/api/v1/members/${member.login}`)
    expect(
      (await call('GET', '/api/v1/identity', bearer(cascade.body.data.key.token))).status
    ).toBe(401)
  })

  it('enforces the operator policy for minting, use, maximum expiry and active-key count', async () => {
    const member = await createMember('policy')
    const signed = await signIn(member.login, member.credential)
    try {
      await master('PUT', '/api/v1/member-api-keys/policy', {
        enabled: true,
        maxExpiryDays: 5,
        maxKeysPerMember: 1,
      })
      const tooLong = await createKey(
        signed.token,
        {
          label: 'too long',
          expiresAt: new Date(Date.now() + 6 * 86_400_000).toISOString(),
          password: member.credential,
        },
        400
      )
      expect(tooLong.body.error.code).toBe('OF_MEMBER_API_KEY_EXPIRY_TOO_LONG')
      const first = await createKey(signed.token, {
        label: 'policy one',
        expiresAt: new Date(Date.now() + 4 * 86_400_000).toISOString(),
        password: member.credential,
      })
      expect(
        (
          await createKey(
            signed.token,
            {
              label: 'policy two',
              expiresAt: new Date(Date.now() + 4 * 86_400_000).toISOString(),
              password: member.credential,
            },
            409
          )
        ).body.error.code
      ).toBe('OF_MEMBER_API_KEY_LIMIT')

      await master('PUT', '/api/v1/member-api-keys/policy', { enabled: false })
      expect(
        (await call('GET', '/api/v1/identity', bearer(first.body.data.key.token))).status
      ).toBe(403)
      expect(
        (
          await createKey(
            signed.token,
            {
              label: 'disabled',
              expiresAt: new Date(Date.now() + 4 * 86_400_000).toISOString(),
              password: member.credential,
            },
            403
          )
        ).body.error.code
      ).toBe('OF_MEMBER_API_KEYS_DISABLED')
    } finally {
      await master('PUT', '/api/v1/member-api-keys/policy', {
        enabled: true,
        maxExpiryDays: 90,
        maxKeysPerMember: 10,
      })
    }
  })

  it('bounds the live tail by the member key subset and revalidates key, session and team grants', async () => {
    const member = await createMember('tail')
    const signed = await signIn(member.login, member.credential)
    const created = await createKey(signed.token, {
      label: 'tail automation',
      expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
      password: member.credential,
      teamIds: [teamA],
      scopes: ['observability:read'],
    })
    const token = created.body.data.key.token as string
    const keyId = created.body.data.key.id as string
    const deps = { pool } as unknown as AdminDeps
    const keySnapshot = {
      scopeTeamIds: [teamA],
      memberLogin: member.login,
      memberCredentialHash: createHash('sha256').update(member.credential).digest('hex'),
      memberKeyId: keyId,
    }
    const sessionSnapshot = {
      scopeTeamIds: [teamA, teamB],
      memberLogin: member.login,
      memberCredentialHash: createHash('sha256').update(member.credential).digest('hex'),
      consoleSession: {
        idHash: createHash('sha256').update(signed.token).digest('hex'),
        kind: 'member' as const,
        login: member.login,
      },
    }

    // The key subset is intersected when the tail scope is computed: team B
    // is refused even though the member belongs to it.
    expect(
      (await app.request(`/api/v1/observability/tail?team=${teamB}`, { headers: bearer(token) }))
        .status
    ).toBe(403)
    const opened = await app.request(`/api/v1/observability/tail?team=${teamA}`, {
      headers: bearer(token),
    })
    expect(opened.status).toBe(200)
    const reader = opened.body!.getReader()
    const first = await reader.read()
    expect(new TextDecoder().decode(first.value)).toContain(': connected')
    await reader.cancel()

    expect(await tailAuthorizationStillValid(deps, keySnapshot)).toBe(true)
    expect(await tailAuthorizationStillValid(deps, sessionSnapshot)).toBe(true)

    // Disabling member keys in policy ends the key tail's authorization.
    try {
      await master('PUT', '/api/v1/member-api-keys/policy', { enabled: false })
      expect(await tailAuthorizationStillValid(deps, keySnapshot)).toBe(false)
      expect(await tailAuthorizationStillValid(deps, sessionSnapshot)).toBe(true)
    } finally {
      await master('PUT', '/api/v1/member-api-keys/policy', {
        enabled: true,
        maxExpiryDays: 90,
        maxKeysPerMember: 10,
      })
    }
    expect(await tailAuthorizationStillValid(deps, keySnapshot)).toBe(true)

    // Removing the team grant ends both snapshots for the captured scope.
    await master('DELETE', `/api/v1/teams/${teamA}/members/${member.login}`)
    expect(await tailAuthorizationStillValid(deps, keySnapshot)).toBe(false)
    expect(await tailAuthorizationStillValid(deps, sessionSnapshot)).toBe(false)
    await master('PUT', `/api/v1/teams/${teamA}/members/${member.login}`, { role: 'deployer' })
    expect(await tailAuthorizationStillValid(deps, keySnapshot)).toBe(true)
    expect(await tailAuthorizationStillValid(deps, sessionSnapshot)).toBe(true)

    // Revoking the member ends every tail authorization it issued.
    await master('DELETE', `/api/v1/members/${member.login}`)
    expect(await tailAuthorizationStillValid(deps, keySnapshot)).toBe(false)
    expect(await tailAuthorizationStillValid(deps, sessionSnapshot)).toBe(false)
  })
})
