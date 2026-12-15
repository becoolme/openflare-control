import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import type { Hono } from 'hono'
import { z } from 'zod'
import { OfControlError } from 'openflare-control'
import { type AdminDeps, adminTokenValue, parse, readJson, requireMasterToken } from './context.js'
import { ADMIN_USER_COLUMNS, ADMIN_USER_JOIN, adminSessionLive } from './authSessions.js'
import { auditHint, requestIp } from '../audit.js'
import {
  CLI_EXCHANGE_GLOBAL_RATE_LIMIT,
  CLI_EXCHANGE_RATE_LIMIT,
  createIngressLimit,
} from '../ingressRateLimit.js'

/**
 * Browser login for the `of` CLI (loopback + PKCE, like `wrangler login`).
 *
 * 1. The CLI generates a PKCE verifier and opens the console approval page
 *    with the S256 challenge.
 * 2. An admin approves in the console (master credential): `approve` stores
 *    the challenge and returns a one-time code, valid for 2 minutes.
 * 3. The console redirects the browser to the CLI's 127.0.0.1 listener with
 *    the code; the CLI posts code + verifier to `exchange` (unauthenticated —
 *    the verifier is the proof) and receives a revocable `ofk_` key once.
 *
 * A challenge can be approved once: reopening the approval link afterwards
 * is refused (409 `OF_CLI_AUTH_USED`).
 *
 * Only a hash of the code is stored; a stolen code is useless without the
 * verifier that never leaves the CLI process.
 */

export const CLI_AUTH_EXCHANGE_PATH = '/api/v1/cli-auth/exchange'
const CODE_TTL_SECONDS = 120
const KEY_TTL_DAYS = 90
const USED_LINK_RETENTION_DAYS = 7

const sha256hex = (s: string) => createHash('sha256').update(s).digest('hex')
const b64url = (buf: Buffer) => buf.toString('base64url')

/** Fingerprint of the master credential family a token-approved code is
 * scoped to. Keyed by the admin token and mixing in the console password,
 * so rotating either voids every token-approved pending code at exchange.
 * Distinct from the session credential fingerprint: an approver without a
 * console session (master bearer, legacy Basic relay) has no session row
 * whose liveness could be rechecked, so the credential family itself is
 * the revocable state. */
function approverTokenFingerprint(deps: AdminDeps): string {
  return createHmac('sha256', adminTokenValue(deps))
    .update('openflare-cli-auth-approver-v1\0')
    .update(deps.consolePassword ?? '')
    .digest('hex')
}

export const cliAuthApproveInput = z
  .object({
    challenge: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
    label: z.string().min(1).max(80),
  })
  .strict()
export const cliAuthExchangeInput = z
  .object({
    code: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
    verifier: z.string().regex(/^[A-Za-z0-9._~-]{43,128}$/),
  })
  .strict()

export function registerCliAuth(app: Hono, deps: AdminDeps): void {
  // The exchange is unauthenticated and opens a transaction per attempt.
  // Charge it before the body is parsed so a flood cannot reach the database.
  const exchangeLimit =
    deps.cliAuthExchangeLimit ??
    createIngressLimit(CLI_EXCHANGE_RATE_LIMIT, CLI_EXCHANGE_GLOBAL_RATE_LIMIT)
  app.post('/api/v1/cli-auth/approve', async (c) => {
    requireMasterToken(
      c,
      deps,
      'OF_CLI_AUTH_MASTER_ONLY',
      'CLI login approval requires the master admin token'
    )
    const body = parse(cliAuthApproveInput, await readJson(c))
    const code = b64url(randomBytes(32))
    // Rows outlive their code so a reopened approval link stays refused.
    await deps.pool.query(
      `delete from plane_cli_auth_codes
        where expires_at < now() - make_interval(days => $1)`,
      [USED_LINK_RETENTION_DAYS]
    )
    // Each `of login` run has a fresh PKCE challenge, so one challenge is
    // approved at most once: reopening the link after approving is refused.
    // The unique index on `challenge` makes this safe under concurrency: a
    // second approval waits for the first insert and then inserts nothing.
    // Record what vouches for this approval so a later revocation voids the
    // code before it is ever exchanged: the exact admin console session, or
    // — for a direct master-token approval — the master credential family.
    const session = c.get('consoleSession')
    const approverSessionHash = session ? String(session.idHash) : null
    const approverFingerprint = session ? null : approverTokenFingerprint(deps)
    const { rowCount } = await deps.pool.query(
      `insert into plane_cli_auth_codes
         (code_hash,challenge,label,expires_at,approver_session_hash,approver_fingerprint)
       values ($1,$2,$3, now() + make_interval(secs => $4), $5, $6)
       on conflict (challenge) do nothing`,
      [
        sha256hex(code),
        body.challenge,
        body.label,
        CODE_TTL_SECONDS,
        approverSessionHash,
        approverFingerprint,
      ]
    )
    auditHint(c, { resourceKind: 'cli_auth', details: { label: body.label } })
    if (!rowCount) {
      throw new OfControlError(
        409,
        'This login link was already approved. Run `of login` again to sign in.',
        'OF_CLI_AUTH_USED'
      )
    }
    return c.json({ data: { code, expiresInSeconds: CODE_TTL_SECONDS } })
  })

  // Incident response for a tricked approval: drop every still-redeemable
  // login code at once, without waiting for the 120-second windows to
  // close. Master-only, like approval itself.
  app.delete('/api/v1/cli-auth/pending', async (c) => {
    requireMasterToken(
      c,
      deps,
      'OF_CLI_AUTH_MASTER_ONLY',
      'CLI login approval requires the master admin token'
    )
    const { rowCount } = await deps.pool.query(
      'delete from plane_cli_auth_codes where used_at is null'
    )
    auditHint(c, { resourceKind: 'cli_auth', details: { pendingRevoked: rowCount ?? 0 } })
    return c.json({ data: { revoked: rowCount ?? 0 } })
  })

  app.post(CLI_AUTH_EXCHANGE_PATH, async (c) => {
    const wait = exchangeLimit.take(requestIp(c, deps.trustProxy === true))
    if (wait > 0) {
      return c.json(
        {
          data: null,
          error: {
            code: 'OF_CLI_AUTH_RATE_LIMITED',
            message: 'Too many login exchanges; try again later',
          },
        },
        429,
        { 'Retry-After': String(wait) }
      )
    }
    const body = parse(cliAuthExchangeInput, await readJson(c))
    const fail = () =>
      new OfControlError(400, 'Invalid or expired login code', 'OF_CLI_AUTH_INVALID')
    const id = randomBytes(8).toString('hex')
    const key = `ofk_${randomBytes(24).toString('hex')}`
    const expiresAt = new Date(Date.now() + KEY_TTL_DAYS * 86_400_000).toISOString()
    let label = ''
    // Consume the one-time code, revalidate the approval, and mint the key in
    // one transaction. A transient failure before commit rolls the consumption
    // back, so the user can retry within the code's short TTL instead of having
    // to restart the browser approval flow. A rejection driven by the request
    // itself (wrong verifier, revoked approver) commits the consumption first:
    // the anonymous exchange must not let one code be tried with many verifiers.
    const client = await deps.pool.connect()
    let settled = false
    const burn = async () => {
      await client.query('commit')
      settled = true
      return fail()
    }
    try {
      await client.query('begin')
      const {
        rows: [row],
      } = await client.query(
        `update plane_cli_auth_codes set used_at=now()
          where code_hash=$1 and used_at is null and expires_at>now()
          returning challenge,label,approver_session_hash,approver_fingerprint`,
        [sha256hex(body.code)]
      )
      if (!row) throw fail()
      const expected = Buffer.from(String(row.challenge))
      const actual = Buffer.from(b64url(createHash('sha256').update(body.verifier).digest()))
      if (expected.length !== actual.length || !timingSafeEqual(expected, actual))
        throw await burn()
      // The approval is only as live as the principal that granted it: the
      // one-time code must not outlive the revocation that ended the grant.
      // A session-approved code dies with that exact session — revocation,
      // expiry, or a console-password/admin-token rotation that invalidates
      // the session's credential fingerprint — and a token-approved code
      // dies when the master credential family rotates. Rows approved before
      // approver tracking existed carry nulls and fail closed: the code
      // window is 120 seconds, so the operator simply reruns `of login`.
      // The approving console user owns the key: disabling it revokes the key.
      let createdBy: string | null = null
      if (row.approver_session_hash !== null && row.approver_session_hash !== undefined) {
        const {
          rows: [live],
        } = await client.query(
          `select s.credential_fingerprint, s.login, ${ADMIN_USER_COLUMNS}
             from plane_console_sessions s
             ${ADMIN_USER_JOIN}
            where s.id_hash=$1 and s.principal_kind='admin' and s.revoked_at is null
              and s.expires_at>now() and s.idle_expires_at>now()`,
          [String(row.approver_session_hash)]
        )
        if (!live || !adminSessionLive(deps, live)) throw await burn()
        createdBy = String(live.login)
      } else if (row.approver_fingerprint !== null && row.approver_fingerprint !== undefined) {
        const current = Buffer.from(approverTokenFingerprint(deps))
        const granted = Buffer.from(String(row.approver_fingerprint))
        if (current.length !== granted.length || !timingSafeEqual(current, granted))
          throw await burn()
      } else {
        throw await burn()
      }
      label = String(row.label)
      await client.query(
        'insert into plane_api_keys (id,label,token_hash,scopes,expires_at,created_by) values ($1,$2,$3,$4,$5,$6)',
        [id, label, sha256hex(key), JSON.stringify(['*']), expiresAt, createdBy]
      )
      await client.query('commit')
    } catch (error) {
      if (!settled) await client.query('rollback').catch(() => undefined)
      throw error
    } finally {
      client.release()
    }
    // The CLI is anonymous until this point; the minted key is its identity.
    auditHint(c, {
      actor: { kind: 'api_key', id },
      resourceKind: 'api_key',
      resourceId: id,
      details: { label, scopes: ['*'], expiresAt },
    })
    return c.json({ data: { token: key, keyId: id, expiresAt } })
  })
}
