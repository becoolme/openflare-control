/* eslint-disable @typescript-eslint/no-explicit-any -- JSON assertions in this e2e test */
/**
 * `GET /api/v1/system/installation` e2e: the stable installation identity is
 * served to the master token and owner/admin console sessions, refused to
 * scoped API keys and member credentials, and — as a sensitive read — asks an
 * admin session that holds a second factor to step up first.
 */
import { readFile } from 'node:fs/promises'
import { describe, expect, it } from 'vitest'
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
const ADMIN = 'installation-admin-token-0123456789abcdef'
const PASSWORD = 'installation-console-password-0123456789'
const VERSION = 'v0.0.0-installation-e2e'

class NoBundles implements BundleStore {
  async put() {
    return { key: 'x', sha256: 'f'.repeat(64) }
  }
  async get() {
    return null
  }
}

maybe('installation identity endpoint', () => {
  type Headers = Record<string, string>

  async function call(
    app: ReturnType<typeof createApp>,
    method: string,
    path: string,
    headers: Headers,
    body?: unknown
  ) {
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
      // ignore: a non-JSON error body still carries its status and raw text
      json = null
    }
    return { status: res.status, body: json, text }
  }

  /** A TOTP code for the current step with replay protection reset first:
   * enrollment, sign-in verification and step-up can fall into the same
   * 30-second window, and the plane refuses a step it has already seen. */
  async function freshCode(pool: Pool, secret: string) {
    await pool.query(
      "update plane_mfa_totp set last_step=null where principal_kind='admin' and login='admin'"
    )
    return hotp(base32Decode(secret), totpStep(Date.now()))
  }

  it('serves the identity to owner/admin principals and refuses lesser credentials', async () => {
    const schema = `installation_${Date.now().toString(36)}`
    const pool = new Pool({
      connectionString: url,
      options: '-c search_path=' + schema + ',public',
    })
    await pool.query('create schema ' + schema)
    try {
      await pool.query(await readFile(new URL('./schema.sql', import.meta.url), 'utf8'))
      const app = createApp({
        store: createPlaneStore(pool),
        pool,
        adminToken: ADMIN,
        consolePassword: PASSWORD,
        signing: resolvePlaneSigningKey('installation-signing-secret-test-0001'),
        secrets: createSecretsCipher('installation-secrets-key-test-0000001'),
        bundleStore: new NoBundles(),
        metrics: testMetricsStore(),
        installationVersion: VERSION,
      })
      const path = '/api/v1/system/installation'
      const admin: Headers = {
        authorization: `Bearer ${ADMIN}`,
        'content-type': 'application/json',
      }
      const session = (token: string): Headers => ({
        authorization: `Session ${token}`,
        'content-type': 'application/json',
        'x-openflare-console-request': '1',
      })
      const bearer = (token: string): Headers => ({
        authorization: `Bearer ${token}`,
        'content-type': 'application/json',
      })

      const {
        rows: [identity],
      } = await pool.query('select id, created_at from plane_installation')
      expect(identity.id).toMatch(/^inst_[0-9a-f-]{36}$/)

      // Unauthenticated and unknown credentials are refused before the gate.
      expect((await call(app, 'GET', path, { 'content-type': 'application/json' })).status).toBe(
        401
      )

      // The master token reads the row minted by the schema apply, and the
      // version is the deployment-injected release string.
      const master = await call(app, 'GET', path, admin)
      expect(master.status, master.text).toBe(200)
      expect(master.body.data.id).toBe(identity.id)
      expect(master.body.data.createdAt).toBe(new Date(identity.created_at).toISOString())
      expect(master.body.data.version).toBe(VERSION)

      // The id is stable across reads.
      const again = await call(app, 'GET', path, admin)
      expect(again.body.data.id).toBe(identity.id)

      // An admin console session is the same principal.
      const signIn = await call(
        app,
        'POST',
        '/api/v1/auth/sign-in',
        { 'content-type': 'application/json' },
        { login: 'admin', password: PASSWORD }
      )
      expect(signIn.status, signIn.text).toBe(201)
      const sessionToken = signIn.body.data.token as string
      const viaSession = await call(app, 'GET', path, session(sessionToken))
      expect(viaSession.status, viaSession.text).toBe(200)
      expect(viaSession.body.data.id).toBe(identity.id)

      // Scoped API keys never qualify, even system:read or wildcard keys.
      for (const scopes of [['system:read'], ['*']]) {
        const created = await call(app, 'POST', '/api/v1/api-keys', admin, {
          label: `installation-key-${scopes.join('-')}`,
          scopes,
        })
        expect(created.status, created.text).toBe(201)
        const key = created.body.data.key.token as string
        const refused = await call(app, 'GET', path, bearer(key))
        expect(refused.status, refused.text).toBe(403)
        // Scoped keys never reach the handler: the scope matrix keeps the
        // master-only system families closed to them.
        expect(refused.body.error.code).toBe('OF_API_KEY_SCOPE')
      }

      // A member credential is not an owner/admin principal either.
      const team = `inst-${Date.now().toString(36)}`
      const createdTeam = await call(app, 'POST', '/api/v1/teams', admin, {
        teamId: team,
        name: team,
      })
      expect(createdTeam.status, createdTeam.text).toBeLessThan(300)
      const member = await call(app, 'POST', '/api/v1/members', admin, {
        login: `inst-member-${Date.now().toString(36)}`,
        teamId: team,
        role: 'owner',
      })
      expect(member.status, member.text).toBe(201)
      // Members never reach the handler: the member route allowlist does not
      // include the installation identity, so the refusal is the generic one.
      const memberRefused = await call(app, 'GET', path, bearer(member.body.data.credential))
      expect(memberRefused.status, memberRefused.text).toBe(403)
      expect(memberRefused.text).not.toContain(identity.id)

      // Step-up: once the admin principal holds a second factor, a
      // password-only session must prove it before this sensitive read.
      const started = await call(app, 'POST', '/api/v1/auth/mfa/totp', session(sessionToken), {
        password: PASSWORD,
      })
      expect(started.status, started.text).toBe(201)
      const secret = started.body.data.secret as string
      const confirmed = await call(
        app,
        'POST',
        '/api/v1/auth/mfa/totp/confirm',
        session(sessionToken),
        {
          code: hotp(base32Decode(secret), totpStep(Date.now())),
        }
      )
      expect(confirmed.status, confirmed.text).toBe(200)

      const freshSignIn = await call(
        app,
        'POST',
        '/api/v1/auth/sign-in',
        { 'content-type': 'application/json' },
        { login: 'admin', password: PASSWORD }
      )
      expect(freshSignIn.status, freshSignIn.text).toBe(201)
      const aal1 = freshSignIn.body.data.token as string
      // A pending (password-only) session is confined to the verification
      // routes before step-up is even consulted.
      const pending = await call(app, 'GET', path, session(aal1))
      expect(pending.status, pending.text).toBe(403)
      expect(pending.body.error.code).toBe('OF_SECOND_FACTOR_REQUIRED')

      const signInVerify = await call(app, 'POST', '/api/v1/auth/verify', session(aal1), {
        method: 'totp',
        code: await freshCode(pool, secret),
      })
      expect(signInVerify.status, signInVerify.text).toBe(200)
      const verifiedToken = (signInVerify.body.data.token as string | undefined) ?? aal1

      // A fresh proof is inside the grace window, so the read passes…
      const inGrace = await call(app, 'GET', path, session(verifiedToken))
      expect(inGrace.status, inGrace.text).toBe(200)
      // …but once it ages out, this sensitive read demands step-up again.
      const { createHash } = await import('node:crypto')
      await pool.query(
        `update plane_console_sessions set step_up_at = now() - interval '1 hour'
          where id_hash=$1`,
        [createHash('sha256').update(verifiedToken).digest('hex')]
      )
      const stepUpNeeded = await call(app, 'GET', path, session(verifiedToken))
      expect(stepUpNeeded.status, stepUpNeeded.text).toBe(403)
      expect(stepUpNeeded.body.error.code).toBe('OF_STEP_UP_REQUIRED')
      expect(stepUpNeeded.body.error.action ?? stepUpNeeded.body.action).toBe(
        'installation.identity.read'
      )

      const stepUp = await call(app, 'POST', '/api/v1/auth/verify', session(verifiedToken), {
        purpose: 'step_up',
        method: 'totp',
        code: await freshCode(pool, secret),
      })
      expect(stepUp.status, stepUp.text).toBe(200)
      const afterVerify = await call(app, 'GET', path, session(verifiedToken))
      expect(afterVerify.status, afterVerify.text).toBe(200)
      expect(afterVerify.body.data.id).toBe(identity.id)

      // Without the injected release the version is null, not absent.
      const unversioned = createApp({
        store: createPlaneStore(pool),
        pool,
        adminToken: ADMIN,
        signing: resolvePlaneSigningKey('installation-signing-secret-test-0001'),
        secrets: createSecretsCipher('installation-secrets-key-test-0000001'),
        bundleStore: new NoBundles(),
        metrics: testMetricsStore(),
      })
      const plain = await call(unversioned, 'GET', path, admin)
      expect(plain.status, plain.text).toBe(200)
      expect(plain.body.data.version).toBeNull()
    } finally {
      await pool.query('drop schema ' + schema + ' cascade').catch(() => undefined)
      await pool.end()
    }
  }, 60_000)
})
