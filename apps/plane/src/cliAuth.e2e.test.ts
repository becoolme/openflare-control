/* eslint-disable @typescript-eslint/no-explicit-any -- JSON assertions in this e2e test */
/** Browser login for `of`: PKCE approve/exchange, one-time codes, master-only approval. */
import { createHash, randomBytes } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { beforeAll, describe, expect, it } from 'vitest'
import { Pool } from 'pg'
import { createApp } from './routes.js'
import { createPlaneStore } from './store.js'
import { resolvePlaneSigningKey } from './signing.js'
import { createSecretsCipher } from './secretsCipher.js'
import { createIngressLimit } from './ingressRateLimit.js'
import type { BundleStore } from 'openflare-control'
import { testMetricsStore } from './metrics/testing.js'

const url = process.env.DATABASE_URL
const maybe = url ? describe : describe.skip
const ADMIN = 'cliauth-admin-token-0123456789abcdef'
const PASSWORD = 'cliauth-console-password-0123456789'

class NoBundles implements BundleStore {
  async put() {
    return { key: 'x', sha256: 'f'.repeat(64) }
  }
  async get() {
    return null
  }
}

maybe('cli browser login e2e', () => {
  let pool: Pool
  let app: ReturnType<typeof createApp>
  const json = { authorization: `Bearer ${ADMIN}`, 'content-type': 'application/json' }

  async function call(
    method: string,
    path: string,
    body?: unknown,
    headers: Record<string, string> = json
  ): Promise<any> {
    const res = await app.request(path, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
    })
    return { status: res.status, body: await res.json().catch(() => null) }
  }

  beforeAll(async () => {
    pool = new Pool({ connectionString: url })
    await pool.query(await readFile(new URL('./schema.sql', import.meta.url), 'utf8'))
    app = createApp({
      metrics: testMetricsStore(),
      store: createPlaneStore(pool),
      pool,
      adminToken: ADMIN,
      consolePassword: PASSWORD,
      signing: resolvePlaneSigningKey('cliauth-signing-secret-test-000000001'),
      secrets: createSecretsCipher('cliauth-secrets-key-test-000000000001'),
      bundleStore: new NoBundles(),
    })
  })

  const verifier = randomBytes(32).toString('base64url')
  const challenge = createHash('sha256').update(verifier).digest('base64url')
  const verifier2 = randomBytes(32).toString('base64url')
  const challenge2 = createHash('sha256').update(verifier2).digest('base64url')
  const anon = { 'content-type': 'application/json' }

  it('approve is master-only, exchange issues a revocable key once', async () => {
    const denied = await call('POST', '/api/v1/cli-auth/approve', { challenge, label: 'x' }, anon)
    expect(denied.status).toBe(401)
    const ok = await call('POST', '/api/v1/cli-auth/approve', { challenge, label: 'of on laptop' })
    expect(ok.status).toBe(200)
    const code = ok.body.data.code as string
    const wrong = await call(
      'POST',
      '/api/v1/cli-auth/exchange',
      { code, verifier: 'w'.repeat(50) },
      anon
    )
    expect(wrong.status).toBe(400)
    // a failed attempt burns the code
    const again = await call('POST', '/api/v1/cli-auth/exchange', { code, verifier }, anon)
    expect(again.status).toBe(400)

    // the approval link is single-use: approving the same challenge again
    // (e.g. reopening the link) is refused
    const reopened = await call('POST', '/api/v1/cli-auth/approve', {
      challenge,
      label: 'of on laptop',
    })
    expect(reopened.status).toBe(409)
    expect(reopened.body.error.code).toBe('OF_CLI_AUTH_USED')

    // a fresh `of login` run brings a fresh challenge
    const ok2 = await call('POST', '/api/v1/cli-auth/approve', {
      challenge: challenge2,
      label: 'of on laptop',
    })
    expect(ok2.status).toBe(200)
    const done = await call(
      'POST',
      '/api/v1/cli-auth/exchange',
      { code: ok2.body.data.code, verifier: verifier2 },
      anon
    )
    expect(done.status).toBe(200)
    const token = done.body.data.token as string
    expect(token).toMatch(/^ofk_[0-9a-f]{48}$/)
    const list = await call('GET', '/api/v1/cells', undefined, { authorization: `Bearer ${token}` })
    expect(list.status).toBe(200)
    const reuse = await call(
      'POST',
      '/api/v1/cli-auth/exchange',
      { code: ok2.body.data.code, verifier: verifier2 },
      anon
    )
    expect(reuse.status).toBe(400)
    // and that challenge is spent too, even after a successful login
    const again2 = await call('POST', '/api/v1/cli-auth/approve', {
      challenge: challenge2,
      label: 'of on laptop',
    })
    expect(again2.status).toBe(409)
  })

  it('concurrent approvals for one challenge return one code and one key', async () => {
    // A random challenge keeps this case repeatable on a database that still
    // holds approvals from an earlier run.
    const verifier3 = randomBytes(32).toString('base64url')
    const challenge3 = createHash('sha256').update(verifier3).digest('base64url')
    const suffix = Math.random().toString(16).slice(2, 10)
    const label = `of concurrent ${suffix}`
    const results = await Promise.all(
      Array.from({ length: 8 }, () =>
        call('POST', '/api/v1/cli-auth/approve', { challenge: challenge3, label })
      )
    )
    const approved = results.filter((result) => result.status === 200)
    const refused = results.filter((result) => result.status === 409)
    expect(approved).toHaveLength(1)
    expect(refused).toHaveLength(results.length - 1)
    for (const result of refused) expect(result.body.error.code).toBe('OF_CLI_AUTH_USED')

    const stored = await pool.query(
      'select count(*)::int as n from plane_cli_auth_codes where challenge=$1',
      [challenge3]
    )
    expect(stored.rows[0].n).toBe(1)

    // The single surviving code still completes the normal login and mints
    // exactly one key for the challenge.
    const keysBefore = await pool.query(
      'select count(*)::int as n from plane_api_keys where label=$1',
      [label]
    )
    const done = await call(
      'POST',
      '/api/v1/cli-auth/exchange',
      { code: approved[0].body.data.code, verifier: verifier3 },
      anon
    )
    expect(done.status).toBe(200)
    const keysAfter = await pool.query(
      'select count(*)::int as n from plane_api_keys where label=$1',
      [label]
    )
    expect(keysAfter.rows[0].n).toBe(keysBefore.rows[0].n + 1)
  })

  it('a session-approved code dies when the approver session ends', async () => {
    const freshLogin = () => {
      const verifier = randomBytes(32).toString('base64url')
      return { verifier, challenge: createHash('sha256').update(verifier).digest('base64url') }
    }
    const signInAdmin = async (): Promise<string> => {
      const res = await call(
        'POST',
        '/api/v1/auth/sign-in',
        { login: 'admin', password: PASSWORD },
        { 'content-type': 'application/json' }
      )
      expect(res.status, JSON.stringify(res.body)).toBe(201)
      return res.body.data.token as string
    }
    const sessionHeaders = (token: string) => ({
      authorization: `Session ${token}`,
      'content-type': 'application/json',
      'x-openflare-console-request': '1',
    })

    // Positive control: a code whose approver session is still live
    // exchanges normally.
    const keepToken = await signInAdmin()
    const positive = freshLogin()
    const positiveApproval = await call(
      'POST',
      '/api/v1/cli-auth/approve',
      { challenge: positive.challenge, label: `live ${randomBytes(4).toString('hex')}` },
      sessionHeaders(keepToken)
    )
    expect(positiveApproval.status, JSON.stringify(positiveApproval.body)).toBe(200)
    const positiveExchange = await call(
      'POST',
      '/api/v1/cli-auth/exchange',
      { code: positiveApproval.body.data.code, verifier: positive.verifier },
      anon
    )
    expect(positiveExchange.status, JSON.stringify(positiveExchange.body)).toBe(200)

    // Incident response: the approver signs out (or is revoked) inside the
    // 120-second window — the pending code must die with the session.
    const token = await signInAdmin()
    const login = freshLogin()
    const approved = await call(
      'POST',
      '/api/v1/cli-auth/approve',
      { challenge: login.challenge, label: `dying ${randomBytes(4).toString('hex')}` },
      sessionHeaders(token)
    )
    expect(approved.status, JSON.stringify(approved.body)).toBe(200)
    const out = await call('POST', '/api/v1/auth/sign-out', {}, sessionHeaders(token))
    expect(out.status, JSON.stringify(out.body)).toBe(200)
    const exchange = await call(
      'POST',
      '/api/v1/cli-auth/exchange',
      { code: approved.body.data.code, verifier: login.verifier },
      anon
    )
    expect(exchange.status).toBe(400)
    expect(exchange.body.error.code).toBe('OF_CLI_AUTH_INVALID')
  })

  it('revoking the approver principal sessions deletes pending codes', async () => {
    const signInAdmin = async (): Promise<string> => {
      const res = await call(
        'POST',
        '/api/v1/auth/sign-in',
        { login: 'admin', password: PASSWORD },
        { 'content-type': 'application/json' }
      )
      expect(res.status, JSON.stringify(res.body)).toBe(201)
      return res.body.data.token as string
    }
    const sessionHeaders = (token: string) => ({
      authorization: `Session ${token}`,
      'content-type': 'application/json',
      'x-openflare-console-request': '1',
    })
    const verifier = randomBytes(32).toString('base64url')
    const challenge = createHash('sha256').update(verifier).digest('base64url')

    const approver = await signInAdmin()
    const approved = await call(
      'POST',
      '/api/v1/cli-auth/approve',
      { challenge, label: `revoke ${randomBytes(4).toString('hex')}` },
      sessionHeaders(approver)
    )
    expect(approved.status, JSON.stringify(approved.body)).toBe(200)

    // A second session of the same principal revokes every other session —
    // the incident-response path — which must end the pending row itself,
    // not just the exchange that would use it.
    const witness = await signInAdmin()
    const revoked = await call(
      'POST',
      '/api/v1/auth/sessions/revoke-others',
      {},
      sessionHeaders(witness)
    )
    expect(revoked.status, JSON.stringify(revoked.body)).toBe(200)
    const stored = await pool.query(
      'select count(*)::int as n from plane_cli_auth_codes where challenge=$1',
      [challenge]
    )
    expect(stored.rows[0].n).toBe(0)
    const exchange = await call(
      'POST',
      '/api/v1/cli-auth/exchange',
      { code: approved.body.data.code, verifier },
      anon
    )
    expect(exchange.status).toBe(400)
  })

  it('the master can revoke every pending login code at once', async () => {
    const verifier = randomBytes(32).toString('base64url')
    const challenge = createHash('sha256').update(verifier).digest('base64url')
    const approved = await call('POST', '/api/v1/cli-auth/approve', {
      challenge,
      label: `bulk ${randomBytes(4).toString('hex')}`,
    })
    expect(approved.status, JSON.stringify(approved.body)).toBe(200)

    const denied = await call('DELETE', '/api/v1/cli-auth/pending', undefined, anon)
    expect(denied.status).toBe(401)
    const revoked = await call('DELETE', '/api/v1/cli-auth/pending')
    expect(revoked.status, JSON.stringify(revoked.body)).toBe(200)
    expect(revoked.body.data.revoked).toBeGreaterThanOrEqual(1)
    const exchange = await call(
      'POST',
      '/api/v1/cli-auth/exchange',
      { code: approved.body.data.code, verifier },
      anon
    )
    expect(exchange.status).toBe(400)
  })

  it('fingerprint mismatches and legacy rows without approver identity fail closed', async () => {
    // A token-approved code whose recorded fingerprint no longer matches the
    // live master credential family (token or console password rotation)
    // must not mint a key.
    const rotated = randomBytes(32).toString('base64url')
    const rotatedChallenge = createHash('sha256').update(rotated).digest('base64url')
    const approved = await call('POST', '/api/v1/cli-auth/approve', {
      challenge: rotatedChallenge,
      label: `rotate ${randomBytes(4).toString('hex')}`,
    })
    expect(approved.status, JSON.stringify(approved.body)).toBe(200)
    const {
      rows: [storedGrant],
    } = await pool.query(
      'select approver_fingerprint from plane_cli_auth_codes where challenge=$1',
      [rotatedChallenge]
    )
    await pool.query('update plane_cli_auth_codes set approver_fingerprint=$1 where challenge=$2', [
      '0'.repeat(64),
      rotatedChallenge,
    ])
    const mismatch = await call(
      'POST',
      '/api/v1/cli-auth/exchange',
      { code: approved.body.data.code, verifier: rotated },
      anon
    )
    expect(mismatch.status).toBe(400)
    // A revoked approval burns the code: restoring the grant afterwards does
    // not make the same code redeemable again.
    await pool.query('update plane_cli_auth_codes set approver_fingerprint=$1 where challenge=$2', [
      storedGrant.approver_fingerprint,
      rotatedChallenge,
    ])
    const retry = await call(
      'POST',
      '/api/v1/cli-auth/exchange',
      { code: approved.body.data.code, verifier: rotated },
      anon
    )
    expect(retry.status, JSON.stringify(retry.body)).toBe(400)

    // Rows approved before approver tracking existed carry nulls: the
    // operator reruns `of login` instead of inheriting untracked approvals.
    const legacyVerifier = randomBytes(32).toString('base64url')
    const legacyChallenge = createHash('sha256').update(legacyVerifier).digest('base64url')
    const legacyCode = randomBytes(32).toString('base64url')
    await pool.query(
      `insert into plane_cli_auth_codes (code_hash,challenge,label,expires_at)
       values ($1,$2,$3, now() + interval '120 seconds')`,
      [createHash('sha256').update(legacyCode).digest('hex'), legacyChallenge, 'legacy']
    )
    const legacy = await call(
      'POST',
      '/api/v1/cli-auth/exchange',
      { code: legacyCode, verifier: legacyVerifier },
      anon
    )
    expect(legacy.status).toBe(400)
  })

  it('rolls back code consumption when minting the API key fails', async () => {
    const verifier = randomBytes(32).toString('base64url')
    const challenge = createHash('sha256').update(verifier).digest('base64url')
    const label = `tx-failure ${randomBytes(4).toString('hex')}`
    const approved = await call('POST', '/api/v1/cli-auth/approve', { challenge, label })
    expect(approved.status, JSON.stringify(approved.body)).toBe(200)

    // Force the key INSERT itself to fail once. The regression being pinned is
    // not merely wrong-input handling: the code has already been consumed when
    // this transient database error occurs, and the surrounding transaction
    // must roll that consumption back.
    await pool.query(`
      create or replace function plane_cli_auth_test_fail_key_insert()
      returns trigger language plpgsql as $$
      begin
        raise exception 'forced cli auth key insert failure';
      end
      $$`)
    await pool.query('drop trigger if exists plane_cli_auth_test_fail_key_insert on plane_api_keys')
    await pool.query(`
      create trigger plane_cli_auth_test_fail_key_insert
      before insert on plane_api_keys
      for each row when (new.label = '${label}')
      execute function plane_cli_auth_test_fail_key_insert()`)
    try {
      const failed = await call(
        'POST',
        '/api/v1/cli-auth/exchange',
        { code: approved.body.data.code, verifier },
        anon
      )
      expect(failed.status).toBe(500)
    } finally {
      await pool.query(
        'drop trigger if exists plane_cli_auth_test_fail_key_insert on plane_api_keys'
      )
      await pool.query('drop function if exists plane_cli_auth_test_fail_key_insert()')
    }

    const stored = await pool.query('select used_at from plane_cli_auth_codes where challenge=$1', [
      challenge,
    ])
    expect(stored.rows[0].used_at).toBeNull()
    const retry = await call(
      'POST',
      '/api/v1/cli-auth/exchange',
      { code: approved.body.data.code, verifier },
      anon
    )
    expect(retry.status, JSON.stringify(retry.body)).toBe(200)
  })

  it('refuses excess exchanges with 429 before consuming the code', async () => {
    const limited = createApp({
      metrics: testMetricsStore(),
      store: createPlaneStore(pool),
      pool,
      adminToken: ADMIN,
      consolePassword: PASSWORD,
      signing: resolvePlaneSigningKey('cliauth-signing-secret-test-000000001'),
      secrets: createSecretsCipher('cliauth-secrets-key-test-000000000001'),
      bundleStore: new NoBundles(),
      trustProxy: true,
      cliAuthExchangeLimit: createIngressLimit(
        { limit: 2, windowMs: 60_000 },
        { limit: 1000, windowMs: 60_000 }
      ),
    })
    const rateVerifier = randomBytes(32).toString('base64url')
    const rateChallenge = createHash('sha256').update(rateVerifier).digest('base64url')
    const approved = await call('POST', '/api/v1/cli-auth/approve', {
      challenge: rateChallenge,
      label: `rate ${randomBytes(4).toString('hex')}`,
    })
    expect(approved.status, JSON.stringify(approved.body)).toBe(200)

    const headers = { 'content-type': 'application/json', 'x-forwarded-for': '203.0.113.5' }
    const exchange = (body: unknown) =>
      limited.request('/api/v1/cli-auth/exchange', {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
      })
    for (let attempt = 0; attempt < 2; attempt++) {
      expect((await exchange({ code: 'x'.repeat(43), verifier: 'y'.repeat(43) })).status).toBe(400)
    }
    const refused = await exchange({ code: approved.body.data.code, verifier: rateVerifier })
    expect(refused.status).toBe(429)
    expect(refused.headers.get('retry-after')).toMatch(/^\d+$/)
    expect(((await refused.json()) as { error: { code: string } }).error.code).toBe(
      'OF_CLI_AUTH_RATE_LIMITED'
    )
    // The refused request never reached the handler: the code is still
    // redeemable, so no transaction consumed it.
    const stillValid = await call(
      'POST',
      '/api/v1/cli-auth/exchange',
      { code: approved.body.data.code, verifier: rateVerifier },
      anon
    )
    expect(stillValid.status, JSON.stringify(stillValid.body)).toBe(200)
  })

  it('a scoped key cannot approve logins', async () => {
    const created = await call('POST', '/api/v1/api-keys', { label: 'k', scopes: ['*'] })
    const res = await call(
      'POST',
      '/api/v1/cli-auth/approve',
      { challenge: createHash('sha256').update('s'.repeat(50)).digest('base64url'), label: 'x' },
      { authorization: `Bearer ${created.body.data.key.token}`, 'content-type': 'application/json' }
    )
    expect(res.status).toBe(403)
  })
})
