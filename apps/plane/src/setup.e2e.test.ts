/* eslint-disable @typescript-eslint/no-explicit-any -- JSON assertions in this e2e test */
/**
 * First-run setup against a real Postgres. Setup changes installation-wide
 * state (the owner's password, the step-up policy, the setup row), so every
 * case runs in its own database rather than the shared one.
 *
 * Covers: setup only opens with a token and without a console password; the
 * installation-wide wrong-token lock; completing setup gives the owner its
 * email and password, creates the first team and makes owners and admins
 * enroll a second factor; setup then closes for good; concurrent completions
 * cannot both win.
 */
import { randomBytes } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { afterAll, describe, expect, it } from 'vitest'
import { Pool } from 'pg'
import { createApp } from './routes.js'
import { createPlaneStore } from './store.js'
import { resolvePlaneSigningKey } from './signing.js'
import { createSecretsCipher } from './secretsCipher.js'
import type { BundleStore } from 'openflare-control'
import { testMetricsStore } from './metrics/testing.js'

const url = process.env.DATABASE_URL
const maybe = url ? describe : describe.skip
const ADMIN = 'setup-admin-token-0123456789abcdef0000'
const SETUP_TOKEN = 'ofs_' + 'a1'.repeat(32)
const PASSWORD = 'violet-harbor-lamp-0472'
const anon = { 'content-type': 'application/json' }

class NoBundles implements BundleStore {
  async put() {
    return { key: 'x', sha256: 'f'.repeat(64) }
  }
  async get() {
    return null
  }
}

function connectionFor(database: string) {
  const parsed = new URL(url ?? 'postgresql://skipped/')
  parsed.pathname = `/${database}`
  return parsed.toString()
}

maybe('first-run setup e2e', () => {
  const admin = new Pool({ connectionString: connectionFor('postgres') })
  const databases: string[] = []
  const pools: Pool[] = []

  afterAll(async () => {
    for (const pool of pools) await pool.end()
    for (const database of databases) await admin.query(`drop database if exists ${database}`)
    await admin.end()
  })

  async function install(options: { setupToken?: string; consolePassword?: string }) {
    const database = `ofsetup${randomBytes(6).toString('hex')}`
    await admin.query(`create database ${database}`)
    databases.push(database)
    const pool = new Pool({ connectionString: connectionFor(database) })
    pools.push(pool)
    await pool.query(await readFile(new URL('./schema.sql', import.meta.url), 'utf8'))
    const app = createApp({
      store: createPlaneStore(pool),
      pool,
      adminToken: ADMIN,
      ...options,
      signing: resolvePlaneSigningKey('setup-signing-secret-test-00000001'),
      secrets: createSecretsCipher('setup-secrets-key-test-0000000001'),
      bundleStore: new NoBundles(),
      metrics: testMetricsStore(),
    })
    async function call(
      method: string,
      path: string,
      body?: unknown,
      headers: Record<string, string> = anon
    ) {
      const res = await app.request(path, {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
      })
      return {
        status: res.status,
        headers: res.headers,
        body: (await res.json().catch(() => null)) as any,
      }
    }
    return { pool, call }
  }

  const complete = (extra: Record<string, unknown> = {}) => ({
    token: SETUP_TOKEN,
    email: 'Owner@Setup.Test',
    password: PASSWORD,
    displayName: 'Ada Owner',
    team: { teamId: 'acme', name: 'Acme' },
    ...extra,
  })

  it('stays closed without a token or while a console password is configured', async () => {
    for (const options of [
      {},
      { setupToken: SETUP_TOKEN, consolePassword: 'setup-console-password-0123456789' },
    ]) {
      const { call } = await install(options)
      const status = await call('GET', '/api/v1/setup')
      expect(status.status).toBe(200)
      expect(status.body.data).toEqual({ required: false, emailDelivery: false })
      const verify = await call('POST', '/api/v1/setup/verify', { token: SETUP_TOKEN })
      expect(verify.status).toBe(404)
      expect(verify.body.error.code).toBe('OF_SETUP_CLOSED')
      const done = await call('POST', '/api/v1/setup/complete', complete())
      expect(done.status).toBe(404)
    }
  })

  it('locks setup installation-wide after five wrong tokens', async () => {
    const { pool, call } = await install({ setupToken: SETUP_TOKEN })
    for (let i = 0; i < 4; i++) {
      const wrong = await call('POST', '/api/v1/setup/verify', { token: `wrong-${i}` })
      expect(wrong.status).toBe(401)
      expect(wrong.body.error.code).toBe('OF_SETUP_TOKEN_INVALID')
    }
    const fifth = await call('POST', '/api/v1/setup/verify', { token: 'wrong-4' })
    expect(fifth.status).toBe(429)
    expect(Number(fifth.headers.get('retry-after'))).toBe(15 * 60)
    // Locked: even the right token waits, and so does completing.
    const right = await call('POST', '/api/v1/setup/verify', { token: SETUP_TOKEN })
    expect(right.status).toBe(429)
    expect((await call('POST', '/api/v1/setup/complete', complete())).status).toBe(429)
    const { rows: audit } = await pool.query(
      `select details from plane_audit_events where action='setup.token_rejected'`
    )
    expect(audit).toHaveLength(7)
    // After the lock the budget starts over.
    await pool.query(`update plane_setup_state set locked_until=now() - interval '1 second'`)
    const after = await call('POST', '/api/v1/setup/verify', { token: SETUP_TOKEN })
    expect(after.status, JSON.stringify(after.body)).toBe(200)
    expect(after.body.data).toEqual({ valid: true })
  })

  it('sets up the owner and the first team, then closes for good', async () => {
    const { pool, call } = await install({ setupToken: SETUP_TOKEN })
    expect((await call('GET', '/api/v1/setup')).body.data).toEqual({
      required: true,
      emailDelivery: false,
    })
    // The owner cannot sign in before setup: it has no password.
    expect(
      (await call('POST', '/api/v1/auth/sign-in', { login: 'admin', password: PASSWORD })).status
    ).toBe(401)

    const weak = await call('POST', '/api/v1/setup/complete', complete({ password: 'short' }))
    expect(weak.status).toBe(400)
    expect(weak.body.error.code).toBe('OF_PASSWORD_WEAK')

    const done = await call('POST', '/api/v1/setup/complete', complete())
    expect(done.status, JSON.stringify(done.body)).toBe(201)
    expect(done.body.data.user).toMatchObject({
      login: 'admin',
      email: 'owner@setup.test',
      displayName: 'Ada Owner',
      role: 'owner',
    })
    expect(done.body.data.team).toMatchObject({ teamId: 'acme', name: 'Acme' })

    expect((await call('GET', '/api/v1/setup')).body.data).toEqual({
      required: false,
      emailDelivery: false,
    })
    for (const [path, body] of [
      ['/api/v1/setup/verify', { token: SETUP_TOKEN }],
      ['/api/v1/setup/complete', complete()],
    ] as const) {
      const again = await call('POST', path, body)
      expect(again.status).toBe(404)
      expect(again.body.error.code).toBe('OF_SETUP_CLOSED')
    }

    // The owner signs in with the new password and must enroll a factor.
    const signIn = await call('POST', '/api/v1/auth/sign-in', {
      login: 'admin',
      password: PASSWORD,
    })
    expect(signIn.status, JSON.stringify(signIn.body)).toBe(201)
    expect(signIn.body.data.enrollmentRequired).toBe(true)

    const { rows: policy } = await pool.query(
      'select require_enrollment, updated_by from plane_step_up_policy'
    )
    expect(policy).toEqual([{ require_enrollment: 'admin', updated_by: 'setup' }])
    const { rows: quotas } = await pool.query(
      `select 1 from plane_team_quotas where team_id='acme'`
    )
    expect(quotas).toHaveLength(1)
    const { rows: audit } = await pool.query(
      `select actor_kind, actor_id, resource_id, details from plane_audit_events
        where action='setup.complete'`
    )
    expect(audit).toHaveLength(1)
    expect(audit[0]).toMatchObject({
      actor_kind: 'admin',
      actor_id: 'master',
      resource_id: 'admin',
    })
    expect(audit[0].details).toMatchObject({ teamId: 'acme', requireEnrollment: 'admin' })
    expect(JSON.stringify(audit[0].details)).not.toContain(PASSWORD)
  })

  it('keeps a stricter enrollment policy and works without a team', async () => {
    const { pool, call } = await install({ setupToken: SETUP_TOKEN })
    await pool.query(
      `insert into plane_step_up_policy (id, require_enrollment) values (1, 'everyone')`
    )
    const done = await call('POST', '/api/v1/setup/complete', complete({ team: undefined }))
    expect(done.status, JSON.stringify(done.body)).toBe(201)
    expect(done.body.data.team).toBeNull()
    const { rows } = await pool.query('select require_enrollment from plane_step_up_policy')
    expect(rows).toEqual([{ require_enrollment: 'everyone' }])
  })

  it('never lets the enrollment policy drop below owners and admins after setup', async () => {
    const { call } = await install({ setupToken: SETUP_TOKEN })
    const master = { ...anon, authorization: `Bearer ${ADMIN}` }
    const before = await call('GET', '/api/v1/auth/step-up/policy', undefined, master)
    expect(before.body.data).toMatchObject({
      requireEnrollment: 'off',
      requireEnrollmentMin: 'off',
    })
    expect(
      (await call('POST', '/api/v1/setup/complete', complete({ team: undefined }))).status
    ).toBe(201)

    const policy = await call('GET', '/api/v1/auth/step-up/policy', undefined, master)
    expect(policy.body.data).toMatchObject({
      requireEnrollment: 'admin',
      requireEnrollmentMin: 'admin',
    })
    const off = await call(
      'PUT',
      '/api/v1/auth/step-up/policy',
      { requireEnrollment: 'off' },
      master
    )
    expect(off.status).toBe(400)
    expect(off.body.error.code).toBe('OF_STEP_UP_ENROLLMENT_FLOOR')
    const everyone = await call(
      'PUT',
      '/api/v1/auth/step-up/policy',
      { requireEnrollment: 'everyone' },
      master
    )
    expect(everyone.status, JSON.stringify(everyone.body)).toBe(200)
    expect(everyone.body.data.requireEnrollment).toBe('everyone')
    const back = await call(
      'PUT',
      '/api/v1/auth/step-up/policy',
      { requireEnrollment: 'admin' },
      master
    )
    expect(back.status).toBe(200)
  })

  it('lets only one of two concurrent completions win', async () => {
    const { pool, call } = await install({ setupToken: SETUP_TOKEN })
    const results = await Promise.all([
      call('POST', '/api/v1/setup/complete', complete({ email: 'first@setup.test' })),
      call(
        'POST',
        '/api/v1/setup/complete',
        complete({ email: 'second@setup.test', team: { teamId: 'other', name: 'Other' } })
      ),
    ])
    expect(results.map((r) => r.status).sort()).toEqual([201, 404])
    const { rows } = await pool.query(`select email from plane_users where login='admin'`)
    const winner = results.find((r) => r.status === 201)!
    expect(rows[0].email).toBe(winner.body.data.user.email)
  })

  it('does not open setup once an owner or admin has a password', async () => {
    const { pool, call } = await install({ setupToken: SETUP_TOKEN })
    await pool.query(`update plane_users set password_hash='x' where login='admin'`)
    expect((await call('GET', '/api/v1/setup')).body.data).toEqual({
      required: false,
      emailDelivery: false,
    })
    expect((await call('POST', '/api/v1/setup/verify', { token: SETUP_TOKEN })).status).toBe(404)
  })
})
