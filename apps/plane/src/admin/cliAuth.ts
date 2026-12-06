import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import type { Hono } from 'hono'
import { z } from 'zod'
import { OfControlError } from 'openflare-control'
import { type AdminDeps, parse, readJson } from './context.js'
import { auditHint } from '../audit.js'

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

const approveInput = z
  .object({
    challenge: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
    label: z.string().min(1).max(80),
  })
  .strict()
const exchangeInput = z
  .object({
    code: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
    verifier: z.string().regex(/^[A-Za-z0-9._~-]{43,128}$/),
  })
  .strict()

export function registerCliAuth(app: Hono, deps: AdminDeps): void {
  app.post('/api/v1/cli-auth/approve', async (c) => {
    const header = c.req.header('authorization') ?? ''
    const token = header.startsWith('Bearer ') ? header.slice(7).trim() : ''
    const a = createHash('sha256').update(token).digest()
    const b = createHash('sha256')
      .update(deps.adminToken ?? '')
      .digest()
    if (!deps.adminToken || !timingSafeEqual(a, b)) {
      throw new OfControlError(
        403,
        'CLI login approval requires the master admin token',
        'OF_CLI_AUTH_MASTER_ONLY'
      )
    }
    const body = parse(approveInput, await readJson(c))
    const code = b64url(randomBytes(32))
    // Rows outlive their code so a reopened approval link stays refused.
    await deps.pool.query(
      `delete from plane_cli_auth_codes
        where expires_at < now() - make_interval(days => $1)`,
      [USED_LINK_RETENTION_DAYS]
    )
    // Each `of login` run has a fresh PKCE challenge, so one challenge is
    // approved at most once: reopening the link after approving is refused.
    const { rowCount } = await deps.pool.query(
      `insert into plane_cli_auth_codes (code_hash,challenge,label,expires_at)
       select $1,$2,$3, now() + make_interval(secs => $4)
        where not exists (select 1 from plane_cli_auth_codes where challenge=$2)`,
      [sha256hex(code), body.challenge, body.label, CODE_TTL_SECONDS]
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

  app.post(CLI_AUTH_EXCHANGE_PATH, async (c) => {
    const body = parse(exchangeInput, await readJson(c))
    const fail = () =>
      new OfControlError(400, 'Invalid or expired login code', 'OF_CLI_AUTH_INVALID')
    // Consume atomically: a code can be tried once, success or not.
    const {
      rows: [row],
    } = await deps.pool.query(
      `update plane_cli_auth_codes set used_at=now()
        where code_hash=$1 and used_at is null and expires_at>now()
        returning challenge,label`,
      [sha256hex(body.code)]
    )
    if (!row) throw fail()
    const expected = Buffer.from(String(row.challenge))
    const actual = Buffer.from(b64url(createHash('sha256').update(body.verifier).digest()))
    if (expected.length !== actual.length || !timingSafeEqual(expected, actual)) throw fail()
    const id = randomBytes(8).toString('hex')
    const key = `ofk_${randomBytes(24).toString('hex')}`
    const expiresAt = new Date(Date.now() + KEY_TTL_DAYS * 86_400_000).toISOString()
    await deps.pool.query(
      'insert into plane_api_keys (id,label,token_hash,scopes,expires_at) values ($1,$2,$3,$4,$5)',
      [id, String(row.label), sha256hex(key), JSON.stringify(['*']), expiresAt]
    )
    // The CLI is anonymous until this point; the minted key is its identity.
    auditHint(c, {
      actor: { kind: 'api_key', id },
      resourceKind: 'api_key',
      resourceId: id,
      details: { label: String(row.label), scopes: ['*'], expiresAt },
    })
    return c.json({ data: { token: key, keyId: id, expiresAt } })
  })
}
