/**
 * Step-up enforcement (2FA step-up design, #374).
 *
 * Runs on `/api/v1/*` after the management auth middleware, so the request
 * already has its principal and Hono has already matched its route. It
 * resolves the catalog action of that route (`stepUpActionOf`) and asks the
 * effective policy what the action needs:
 *
 *  - `grace`: the console session proved a second factor (sign-in verify or
 *    step-up verify, `plane_console_sessions.step_up_at`) within the policy's
 *    grace minutes.
 *  - `always`: the request carries `x-openflare-step-up` with a single-use
 *    token minted by `POST /api/v1/auth/verify` (`purpose: "step_up"`) for
 *    this session, this action and this resource path, at most two minutes
 *    ago.
 *
 * Otherwise the answer is 403 `OF_STEP_UP_REQUIRED` with the action, its
 * label, the methods the caller can verify with and the mode, so a client
 * can ask for the factor and retry.
 *
 * Principals:
 *  - console sessions are enforced once the principal holds a factor (a
 *    session without one has nothing to step up with; `require_enrollment`
 *    governs it instead);
 *  - a member `ofm_` credential (Bearer or legacy Basic) cannot step up, so a
 *    protected action is refused with `methods: []` unless the policy sets
 *    `member_bearer_allowed`;
 *  - the master admin token, API keys (`ofk_`/`ofp_`) and worker tokens
 *    (`ofw_`) are not enforced here: issuing each of them is itself a
 *    protected action (docs/security/authorization-inventory.md). MCP calls
 *    delegating the master token, an operator API key or a worker token keep
 *    the same exemption, while an MCP call delegating a member bearer is
 *    enforced exactly like the direct bearer request.
 *
 * Factor removal and recovery-code regeneration are exempt here because the
 * request body must already carry a fresh second-factor proof, checked by the
 * handler itself (admin/mfa.ts), which is stronger than either mode.
 */
import { createHash, randomBytes } from 'node:crypto'
import type { Context, MiddlewareHandler } from 'hono'
import type { Pool, PoolClient } from 'pg'
import { OfControlError } from 'openflare-control'
import { auditHint, viaMcp } from '../audit.js'
import { secondFactorMethods, type SecondFactorMethod } from '../mfa/store.js'
import { type StepUpAction, stepUpAction, stepUpActionOf } from './catalog.js'
import { effectivePolicy, requiredStepUp, type StepUpPolicy } from './policy.js'
import { sqlFragment } from '../sqlFragment.js'

type Db = Pool | PoolClient

export const STEP_UP_HEADER = 'x-openflare-step-up'
export const STEP_UP_TOKEN_TTL_SECONDS = 120
export const STEP_UP_TOKEN = /^ofsu_[0-9a-f]{64}$/
export const STEP_UP_REQUIRED_CODE = 'OF_STEP_UP_REQUIRED'

/** Actions whose handler checks a second-factor proof carried in the body. */
export const INLINE_PROOF_ACTIONS: ReadonlySet<string> = new Set([
  'auth.mfa.remove',
  'auth.recovery_codes.regenerate',
])

export const STEP_UP_POLICY_COLUMNS =
  'require_enrollment, sign_in_required, grace_minutes, member_bearer_allowed, actions, updated_at, updated_by'

declare module 'hono' {
  interface ContextVariableMap {
    /** The effective step-up policy, when the auth middleware loaded it. */
    stepUpPolicy?: StepUpPolicy
  }
}

export interface StepUpRequiredFields {
  action: string
  label: string
  /** What the caller can verify with, in the order a client should offer
   *  them. Empty: this credential cannot step up (use the console). */
  methods: SecondFactorMethod[]
  mode: 'grace' | 'always'
  /** The resource path the step-up must name. */
  resource: string
}

/** 403 `OF_STEP_UP_REQUIRED`; `responseFields` are merged into the error
 * envelope next to `code` and `message`. */
export class StepUpRequiredError extends OfControlError {
  constructor(
    message: string,
    readonly responseFields: StepUpRequiredFields
  ) {
    super(403, message, STEP_UP_REQUIRED_CODE)
    this.name = 'StepUpRequiredError'
  }
}

export async function loadStepUpPolicy(db: Db): Promise<StepUpPolicy> {
  const { rows } = await db.query(
    `select ${sqlFragment(STEP_UP_POLICY_COLUMNS)} from plane_step_up_policy where id = 1`
  )
  return effectivePolicy(rows[0])
}

const escapeRegExp = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

/** The route template of `action` that `resource` (a concrete path)
 * instantiates, or undefined. `:param` segments match one path segment. */
export function stepUpResourceTemplate(action: StepUpAction, resource: string): string | undefined {
  for (const route of action.routes) {
    const template = route.slice(route.indexOf(' ') + 1)
    const pattern = template
      .split('/')
      .map((segment) => (segment.startsWith(':') ? '[^/]+' : escapeRegExp(segment)))
      .join('/')
    if (new RegExp(`^${pattern}$`).test(resource)) return template
  }
  return undefined
}

/** Whether `resource` is a path some route of `actionId` serves. */
export function stepUpResourceMatches(actionId: string, resource: string): boolean {
  const action = stepUpAction(actionId)
  return action !== undefined && stepUpResourceTemplate(action, resource) !== undefined
}

const tokenHash = (token: string) => createHash('sha256').update(token).digest('hex')

/** Mint a single-use token for one (session, action, resource). */
export async function mintStepUpToken(
  db: Db,
  binding: { sessionIdHash: string; action: string; resource: string }
): Promise<{ token: string; expiresAt: string }> {
  await db.query('delete from plane_step_up_tokens where expires_at < now()')
  const token = 'ofsu_' + randomBytes(32).toString('hex')
  const { rows } = await db.query(
    `insert into plane_step_up_tokens (token_hash, session_id_hash, action, resource, expires_at)
     values ($1, $2, $3, $4, now() + make_interval(secs => $5::double precision))
     returning expires_at`,
    [
      tokenHash(token),
      binding.sessionIdHash,
      binding.action,
      binding.resource,
      STEP_UP_TOKEN_TTL_SECONDS,
    ]
  )
  return { token, expiresAt: new Date(rows[0].expires_at).toISOString() }
}

/** Consume a token: true only when it exists, is live and names exactly this
 * session, action and resource. A token presented for anything else is left
 * alone (it was not this request's to spend). */
export async function consumeStepUpToken(
  db: Db,
  token: string,
  binding: { sessionIdHash: string; action: string; resource: string }
): Promise<boolean> {
  if (!STEP_UP_TOKEN.test(token)) return false
  const { rows } = await db.query(
    `delete from plane_step_up_tokens
      where token_hash = $1 and session_id_hash = $2 and action = $3 and resource = $4
        and expires_at > now()
      returning 1`,
    [tokenHash(token), binding.sessionIdHash, binding.action, binding.resource]
  )
  return rows.length === 1
}

function deny(
  c: Context,
  action: StepUpAction,
  mode: 'grace' | 'always',
  resource: string,
  methods: SecondFactorMethod[],
  message: string,
  reason: string
): never {
  auditHint(c, {
    action: 'auth.step_up.denied',
    details: { stepUpAction: action.id, mode, reason },
    budgeted: true,
  })
  throw new StepUpRequiredError(message, {
    action: action.id,
    label: action.label,
    methods,
    mode,
    resource,
  })
}

export function stepUpMiddleware(pool: Pool): MiddlewareHandler {
  return async (c, next) => {
    const action = stepUpActionOf(c)
    if (!action || INLINE_PROOF_ACTIONS.has(action.id)) return next()
    const session = c.get('consoleSession')
    const member = c.get('member') as { login?: string } | undefined
    const memberApiKey = c.get('memberApiKey')
    const memberBearer = !session && !!member?.login && !memberApiKey
    // MCP execute normally skips this middleware for credential classes whose
    // direct paths skip it too. A delegated member bearer is the exception:
    // OAuth consent is not a second factor and a long-lived grant must not
    // bypass the policy applied to the identical direct bearer request.
    if (viaMcp(c) && !memberBearer) return next()
    // Master token, operator/worker API credentials and member API keys are
    // not enforced: minting each is itself a protected action.
    if (!session && (!member?.login || memberApiKey)) return next()
    const policy = c.get('stepUpPolicy') ?? (await loadStepUpPolicy(pool))
    const required = requiredStepUp(action.id, policy)
    if (!required) return next()
    const resource = new URL(c.req.url).pathname

    if (!session) {
      if (policy.memberBearerAllowed) return next()
      deny(
        c,
        action,
        required.mode,
        resource,
        [],
        `${action.label} needs a second-factor confirmation, which a member credential cannot provide; sign in to the console and confirm it there`,
        'member_credential'
      )
    }
    if (!session.hasFactor) return next()
    if (
      required.mode === 'grace' &&
      session.stepUpAgeSeconds !== null &&
      session.stepUpAgeSeconds < required.graceMinutes * 60
    )
      return next()
    const token = c.req.header(STEP_UP_HEADER)
    if (
      required.mode === 'always' &&
      token &&
      (await consumeStepUpToken(pool, token, {
        sessionIdHash: session.idHash,
        action: action.id,
        resource,
      }))
    )
      return next()
    const methods = await secondFactorMethods(pool, session.kind, session.login)
    deny(
      c,
      action,
      required.mode,
      resource,
      methods,
      `Confirm it's you to ${action.label.charAt(0).toLowerCase()}${action.label.slice(1)}`,
      required.mode === 'always'
        ? token
          ? 'token_invalid'
          : 'token_missing'
        : session.stepUpAgeSeconds === null
          ? 'never_verified'
          : 'grace_expired'
    )
  }
}
