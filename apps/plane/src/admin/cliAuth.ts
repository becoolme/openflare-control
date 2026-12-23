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
  CLI_REGISTER_GLOBAL_RATE_LIMIT,
  CLI_REGISTER_RATE_LIMIT,
  createIngressLimit,
} from '../ingressRateLimit.js'
import { sqlFragment } from '../sqlFragment.js'

/**
 * Browser login for the `of` CLI (loopback + PKCE, like `wrangler login`).
 *
 * 1. The CLI generates a PKCE verifier, registers a pending request
 *    (`POST /api/v1/cli-auth/requests`: S256 challenge, loopback port and
 *    key label) and opens the console approval page with the returned id.
 * 2. An admin approves that registration by id in the console (master
 *    credential): `approve` reads the challenge and label from the stored
 *    row and returns a one-time code, valid for 2 minutes.
 * 3. The console redirects the browser to the CLI's 127.0.0.1 listener with
 *    the code; the CLI posts code + verifier to `exchange` (unauthenticated —
 *    the verifier is the proof) and receives a revocable `ofk_` key once.
 *
 * A request can be approved once: reopening the approval link afterwards is
 * refused (409 `OF_CLI_AUTH_USED`), and an unknown or expired id is refused
 * too. The approval page never takes the port, label or challenge from its
 * URL, so it approves exactly the request the plane recorded.
 *
 * `POST /api/v1/cli-auth/approve` is the deprecated URL-only form. CLI
 * releases that predate request registration still open
 * `/cli-auth?challenge=…&port=…&label=…`, and it stays available until
 * those clients register. It is not bound to a stored request and is being
 * retired.
 *
 * Only a hash of the code is stored; a stolen code is useless without the
 * verifier that never leaves the CLI process.
 */

export const CLI_AUTH_REGISTER_PATH = '/api/v1/cli-auth/requests'
export const CLI_AUTH_EXCHANGE_PATH = '/api/v1/cli-auth/exchange'
const CODE_TTL_SECONDS = 120
/** The CLI waits five minutes for the browser approval. */
const REQUEST_TTL_SECONDS = 300
const KEY_TTL_DAYS = 90
const USED_LINK_RETENTION_DAYS = 7
const REQUEST_ID = /^[A-Za-z0-9_-]{22}$/

const sha256hex = (s: string) => createHash('sha256').update(s).digest('hex')
const b64url = (buf: Buffer) => buf.toString('base64url')

interface PendingRequestRow {
  id: string
  challenge: string
  port: number
  label: string
  expires_at: Date
  used_at: Date | null
}

const requestUnknown = () =>
  new OfControlError(
    404,
    'This login request is unknown. Run `of login` again to sign in.',
    'OF_CLI_AUTH_UNKNOWN'
  )
const requestExpired = () =>
  new OfControlError(
    410,
    'This login request has expired. Run `of login` again to sign in.',
    'OF_CLI_AUTH_EXPIRED'
  )
const requestUsed = () =>
  new OfControlError(
    409,
    'This login request was already approved. Run `of login` again to sign in.',
    'OF_CLI_AUTH_USED'
  )

/** Load one pending registration. `lock` serializes two approvals of the
 * same row inside a transaction, so the second sees `used_at` and is refused
 * instead of racing the unique challenge index. */
async function loadPendingRequest(
  db: { query: (text: string, values?: unknown[]) => Promise<{ rows: unknown[] }> },
  id: string,
  lock = false
): Promise<PendingRequestRow> {
  if (!REQUEST_ID.test(id)) throw requestUnknown()
  const {
    rows: [row],
  } = (await db.query(
    `select id,challenge,port,label,expires_at,used_at
       from plane_cli_auth_requests where id=$1${sqlFragment(lock ? ' for update' : '')}`,
    [id]
  )) as { rows: PendingRequestRow[] }
  if (!row) throw requestUnknown()
  if (row.used_at) throw requestUsed()
  if (new Date(row.expires_at).getTime() <= Date.now()) throw requestExpired()
  return row
}

/** Drop login codes whose window closed long enough ago that nothing can
 * reference them. Approvals are authenticated, so this never runs on an
 * anonymous flood. */
async function pruneCliAuthCodes(deps: AdminDeps): Promise<void> {
  await deps.pool.query(
    `delete from plane_cli_auth_codes
      where expires_at < now() - make_interval(days => $1)`,
    [USED_LINK_RETENTION_DAYS]
  )
}

/** Bound the registration table, which anyone may write to: an unused row is
 * dropped shortly after it expires, while an approved row is kept for the
 * "already used" answer. */
async function pruneCliAuthRequests(deps: AdminDeps): Promise<void> {
  await deps.pool.query(
    `delete from plane_cli_auth_requests
      where (used_at is null and expires_at < now() - interval '10 minutes')
         or expires_at < now() - make_interval(days => $1)`,
    [USED_LINK_RETENTION_DAYS]
  )
}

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

/** Deprecated URL-only approval (CLI releases without request registration). */
export const cliAuthApproveInput = z
  .object({
    challenge: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
    label: z.string().min(1).max(80),
  })
  .strict()
export const cliAuthRegisterInput = z
  .object({
    challenge: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
    port: z.number().int().min(1024).max(65535),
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
  // Registration and exchange are unauthenticated and write to the database.
  // Charge them before the body is parsed so a flood cannot reach it.
  const registerLimit =
    deps.cliAuthRegisterLimit ??
    createIngressLimit(CLI_REGISTER_RATE_LIMIT, CLI_REGISTER_GLOBAL_RATE_LIMIT)
  const exchangeLimit =
    deps.cliAuthExchangeLimit ??
    createIngressLimit(CLI_EXCHANGE_RATE_LIMIT, CLI_EXCHANGE_GLOBAL_RATE_LIMIT)

  // Step 1 of the browser flow: the CLI records what it is about to ask the
  // admin to approve, and gets back the id the approval page names. Anyone
  // may register — it grants nothing — but approval only accepts a stored
  // row, so the page shows server state rather than URL parameters.
  app.post(CLI_AUTH_REGISTER_PATH, async (c) => {
    const wait = registerLimit.take(requestIp(c, deps.trustProxy === true))
    if (wait > 0) {
      return c.json(
        {
          data: null,
          error: {
            code: 'OF_CLI_AUTH_RATE_LIMITED',
            message: 'Too many login requests; try again later',
          },
        },
        429,
        { 'Retry-After': String(wait) }
      )
    }
    const body = parse(cliAuthRegisterInput, await readJson(c))
    await pruneCliAuthRequests(deps)
    const id = randomBytes(16).toString('base64url')
    // A challenge belongs to one pending request; a second registration for
    // it must not shadow the first. The CLI starts over on 409.
    const { rowCount } = await deps.pool.query(
      `insert into plane_cli_auth_requests (id,challenge,port,label,expires_at)
       values ($1,$2,$3,$4, now() + make_interval(secs => $5))
       on conflict (challenge) do nothing`,
      [id, body.challenge, body.port, body.label, REQUEST_TTL_SECONDS]
    )
    if (!rowCount) {
      throw new OfControlError(
        409,
        'This login request was already registered. Run `of login` again to sign in.',
        'OF_CLI_AUTH_REQUEST_EXISTS'
      )
    }
    return c.json({ data: { id, expiresInSeconds: REQUEST_TTL_SECONDS } })
  })

  // The approval page reads the registration it is about to approve. Every
  // value it shows comes from here, not from its URL.
  app.get('/api/v1/cli-auth/requests/:id', async (c) => {
    requireMasterToken(
      c,
      deps,
      'OF_CLI_AUTH_MASTER_ONLY',
      'CLI login approval requires the master admin token'
    )
    const request = await loadPendingRequest(deps.pool, c.req.param('id'))
    return c.json({
      data: {
        id: request.id,
        port: request.port,
        label: request.label,
        expiresAt: new Date(request.expires_at).toISOString(),
      },
    })
  })

  // Approve exactly one registered request. The one-time code carries the
  // challenge and label read from the row, and the row is marked used in the
  // same transaction, so a second approval of the same id is refused.
  app.post('/api/v1/cli-auth/requests/:id/approve', async (c) => {
    requireMasterToken(
      c,
      deps,
      'OF_CLI_AUTH_MASTER_ONLY',
      'CLI login approval requires the master admin token'
    )
    const id = c.req.param('id')
    const code = b64url(randomBytes(32))
    await pruneCliAuthCodes(deps)
    const session = c.get('consoleSession')
    const approverSessionHash = session ? String(session.idHash) : null
    const approverFingerprint = session ? null : approverTokenFingerprint(deps)
    let approved: PendingRequestRow
    const client = await deps.pool.connect()
    let settled = false
    try {
      await client.query('begin')
      approved = await loadPendingRequest(client, id, true)
      const { rowCount } = await client.query(
        `insert into plane_cli_auth_codes
           (code_hash,challenge,label,expires_at,approver_session_hash,approver_fingerprint,request_id)
         values ($1,$2,$3, now() + make_interval(secs => $4), $5, $6, $7)
         on conflict (challenge) do nothing`,
        [
          sha256hex(code),
          approved.challenge,
          approved.label,
          CODE_TTL_SECONDS,
          approverSessionHash,
          approverFingerprint,
          approved.id,
        ]
      )
      // A challenge already approved through the deprecated URL-only form
      // still wins: there is one code per challenge, ever.
      if (!rowCount) throw requestUsed()
      await client.query('update plane_cli_auth_requests set used_at=now() where id=$1', [
        approved.id,
      ])
      await client.query('commit')
      settled = true
      auditHint(c, {
        resourceKind: 'cli_auth',
        resourceId: id,
        details: { label: approved.label, port: approved.port },
      })
    } catch (error) {
      if (!settled) await client.query('rollback').catch(() => undefined)
      throw error
    } finally {
      client.release()
    }
    return c.json({ data: { code, expiresInSeconds: CODE_TTL_SECONDS } })
  })

  // Deprecated: approve a challenge supplied by the approval URL. CLI
  // releases that predate request registration still use it. It is not bound
  // to a stored request, so it is being retired once those clients register;
  // new clients must use `POST /api/v1/cli-auth/requests/:id/approve`.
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
    await pruneCliAuthCodes(deps)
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
  // login code at once, without waiting for the 120-second windows to close,
  // together with any registered request that has not been approved yet.
  // Master-only, like approval itself.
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
    await deps.pool.query('delete from plane_cli_auth_requests where used_at is null')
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
    let label: string
    let requestId: string | null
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
          returning challenge,label,approver_session_hash,approver_fingerprint,request_id`,
        [sha256hex(body.code)]
      )
      if (!row) throw fail()
      requestId = row.request_id ? String(row.request_id) : null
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
          `select s.credential_fingerprint, s.login, ${sqlFragment(ADMIN_USER_COLUMNS)}
             from plane_console_sessions s
             ${sqlFragment(ADMIN_USER_JOIN)}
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
      details: { label, scopes: ['*'], expiresAt, ...(requestId ? { requestId } : {}) },
    })
    return c.json({ data: { token: key, keyId: id, expiresAt } })
  })
}
