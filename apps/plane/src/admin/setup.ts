import type { Context, Hono } from 'hono'
import type { PoolClient } from 'pg'
import { z } from 'zod'
import { OfControlError } from 'openflare-control'
import {
  type AdminDeps,
  isAdminToken,
  mapTeam,
  parse,
  readJson,
  rows,
  teamId,
  withTransaction,
} from './context.js'
import { hashPassword, passwordProblem } from '../auth/password.js'
import { principalActor } from './authSessions.js'
import { auditPublic, emailDeliveryAvailable, linkRateLimited } from './accountLinks.js'
import { displayNameSchema, emailSchema, loadUser, mapUser, passwordSchema } from './users.js'

/**
 * First-run setup (multi-user sign-in, phase 1).
 *
 * A new installation gets a one-time setup token (`OF_SETUP_TOKEN[_FILE]`)
 * instead of a console password. Until the owner has a password, whoever
 * holds the token can finish setup: give the owner an email and password and,
 * optionally, create the first team. Setup then closes for good.
 *
 *  - `GET /api/v1/setup` (public): whether setup is still open. The console
 *    sends every page to `/setup` while it is.
 *  - `POST /api/v1/setup/verify` (public): check a token before showing the
 *    owner form.
 *  - `POST /api/v1/setup/complete` (public): finish setup.
 *
 * Setup is open only while a token is configured, no legacy console password
 * is, setup has never completed, and no owner or admin has a password. The
 * two token routes answer 404 otherwise. Wrong tokens count against one
 * installation-wide budget (5, then a 15-minute lock), not per address, so a
 * console exposed early cannot be claimed by rotating addresses.
 *
 * The owner keeps the `admin` login (renaming it waits for the user id
 * migration). Completing setup also makes owners and admins enroll a second
 * factor when the policy did not already ask for one.
 */

const MAX_FAILURES = 5
const LOCK_MINUTES = 15
export const SETUP_TOKEN_MIN_LENGTH = 32

const tokenSchema = z.string().min(1).max(1024)

export const verifySetupInput = z.object({ token: tokenSchema }).strict()

export const completeSetupInput = z
  .object({
    token: tokenSchema,
    email: emailSchema,
    password: passwordSchema,
    displayName: displayNameSchema.optional(),
    team: z
      .object({ teamId, name: z.string().trim().min(1).max(191) })
      .strict()
      .optional(),
  })
  .strict()

const setupClosed = () => new OfControlError(404, 'Setup is already complete', 'OF_SETUP_CLOSED')

const badToken = () =>
  new OfControlError(401, 'That setup token is not valid', 'OF_SETUP_TOKEN_INVALID')

/** Whether setup is open. Reads only; the token routes re-check under the
 * setup row lock. */
export async function setupOpen(deps: AdminDeps, db?: PoolClient): Promise<boolean> {
  if (!deps.setupToken || deps.consolePassword) return false
  const [row] = await rows(
    db ?? deps,
    `select
       exists (select 1 from plane_setup_state where completed_at is not null) as completed,
       exists (select 1 from plane_users
                where platform_role in ('owner','admin') and password_hash is not null) as claimed`
  )
  return row?.completed !== true && row?.claimed !== true
}

type TokenCheck = { ok: true } | { ok: false; retryAfter: number }

/** Lock the setup row, re-check that setup is open, then check the token
 * against the installation-wide failure budget. A failure is recorded in the
 * caller's transaction, so the caller must commit before reporting it. */
async function checkToken(deps: AdminDeps, db: PoolClient, token: string): Promise<TokenCheck> {
  await db.query('insert into plane_setup_state (id) values (1) on conflict (id) do nothing')
  const [state] = await rows(
    db,
    `select failures,
            greatest(0, ceil(extract(epoch from locked_until - now())))::int as wait
       from plane_setup_state where id=1 for update`
  )
  // Under the lock: a setup that completed while this request waited is
  // closed now.
  if (!(await setupOpen(deps, db))) throw setupClosed()
  const wait = Number(state?.wait ?? 0)
  if (wait > 0) return { ok: false, retryAfter: wait }
  if (isAdminToken(token, deps.setupToken)) {
    await db.query('update plane_setup_state set failures=0, locked_until=null where id=1')
    return { ok: true }
  }
  const failures = Number(state?.failures ?? 0) + 1
  if (failures >= MAX_FAILURES) {
    await db.query(
      `update plane_setup_state set failures=0,
              locked_until=now() + make_interval(mins => $1) where id=1`,
      [LOCK_MINUTES]
    )
    return { ok: false, retryAfter: LOCK_MINUTES * 60 }
  }
  await db.query('update plane_setup_state set failures=$1 where id=1', [failures])
  return { ok: false, retryAfter: 0 }
}

/** Run `work` with a checked token. A wrong token commits its failure and
 * then answers 401 (or 429 once locked). */
async function withSetupToken<T>(
  c: Context,
  deps: AdminDeps,
  token: string,
  work: (db: PoolClient) => Promise<T>
): Promise<{ result: T } | { response: Response }> {
  const outcome = await withTransaction(deps, async (db) => {
    const check = await checkToken(deps, db, token)
    if (!check.ok) return { check }
    return { check, result: await work(db) }
  })
  if (outcome.check.ok) return { result: outcome.result as T }
  await auditPublic(c, deps, {
    action: 'setup.token_rejected',
    actorKind: 'admin',
    actorId: 'setup',
    resourceKind: 'setup',
    resourceId: 'setup',
    outcome: 'failed',
    details: { locked: outcome.check.retryAfter > 0 },
  })
  if (outcome.check.retryAfter > 0)
    return { response: linkRateLimited(c, outcome.check.retryAfter) }
  throw badToken()
}

export function registerSetup(app: Hono, deps: AdminDeps): void {
  app.get('/api/v1/setup', async (c) => {
    c.set('auditHandled', true)
    // emailDelivery: whether self-service password reset can email a link.
    // The public reset request already answers it; the sign-in pages read it
    // here to choose their copy before anyone submits an address.
    return c.json({
      data: { required: await setupOpen(deps), emailDelivery: emailDeliveryAvailable(deps) },
    })
  })

  app.post('/api/v1/setup/verify', async (c) => {
    c.set('auditHandled', true)
    const body = parse(verifySetupInput, await readJson(c, 4 * 1024))
    if (!(await setupOpen(deps))) throw setupClosed()
    const checked = await withSetupToken(c, deps, body.token, async () => true)
    if ('response' in checked) return checked.response
    return c.json({ data: { valid: true } })
  })

  app.post('/api/v1/setup/complete', async (c) => {
    c.set('auditHandled', true)
    const body = parse(completeSetupInput, await readJson(c, 8 * 1024))
    if (!(await setupOpen(deps))) throw setupClosed()
    const checked = await withSetupToken(c, deps, body.token, async (db) => {
      const [owner] = await rows(
        db,
        `select login from plane_users where platform_role='owner' and disabled_at is null
          order by (login = 'admin') desc, login limit 1 for update`
      )
      if (!owner) throw new OfControlError(409, 'No owner to set up', 'OF_SETUP_NO_OWNER')
      const login = String(owner.login)
      const problem = passwordProblem(body.password, login, body.email)
      if (problem) throw new OfControlError(400, problem, 'OF_PASSWORD_WEAK')
      const passwordHash = await hashPassword(body.password)
      await db
        .query(
          `update plane_users set email=$2, display_name=coalesce($3, display_name),
                  password_hash=$4, password_updated_at=now(),
                  session_epoch=replace(gen_random_uuid()::text, '-', '')
            where login=$1`,
          [login, body.email, body.displayName ?? null, passwordHash]
        )
        .catch((error: unknown) => {
          if ((error as { code?: string }).code === '23505')
            throw new OfControlError(
              409,
              'That email belongs to another user',
              'OF_USER_EMAIL_TAKEN'
            )
          throw error
        })
      let team: Record<string, unknown> | undefined
      if (body.team) {
        const [created] = await rows(
          db,
          `insert into plane_teams (team_id, name) values ($1, $2)
           on conflict (team_id) do nothing returning team_id`,
          [body.team.teamId, body.team.name]
        )
        if (!created) throw new OfControlError(409, 'That team already exists', 'OF_TEAM_EXISTS')
        await db.query(
          'insert into plane_team_quotas (team_id) values ($1) on conflict (team_id) do nothing',
          [body.team.teamId]
        )
        ;[team] = await rows(
          db,
          `select t.*, q.requests_month, q.cpu_ms_month, q.workers_max, q.previews_max, q.app_previews_max, q.upload_storage_bytes, q.build_concurrency, q.builds_month, q.build_minutes_month, q.image_storage_bytes
             from plane_teams t left join plane_team_quotas q using (team_id)
            where t.team_id=$1`,
          [body.team.teamId]
        )
      }
      // A new installation asks owners and admins for a second factor; an
      // operator who already chose a policy keeps it.
      const enrollment = await db.query(
        `insert into plane_step_up_policy (id, require_enrollment, updated_by)
         values (1, 'admin', 'setup')
         on conflict (id) do update set require_enrollment='admin', updated_at=now(), updated_by='setup'
          where plane_step_up_policy.require_enrollment='off'`
      )
      await db.query(
        'update plane_setup_state set completed_at=now(), completed_by=$1 where id=1',
        [login]
      )
      return {
        login,
        user: await loadUser(db, login),
        team,
        enrollmentRequired: Boolean(enrollment.rowCount),
      }
    })
    if ('response' in checked) return checked.response
    const { login, user, team, enrollmentRequired } = checked.result
    const actor = principalActor({ kind: 'admin', login })
    await auditPublic(c, deps, {
      action: 'setup.complete',
      actorKind: actor.kind,
      actorId: actor.id,
      resourceKind: 'user',
      resourceId: login,
      details: {
        email: body.email,
        teamId: body.team?.teamId ?? null,
        ...(enrollmentRequired ? { requireEnrollment: 'admin' } : {}),
      },
    })
    return c.json({ data: { user: mapUser(user!), team: team ? mapTeam(team) : null } }, 201)
  })
}
