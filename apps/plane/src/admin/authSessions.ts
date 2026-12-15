import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import { isIP } from 'node:net'
import type { Context, Hono } from 'hono'
import type { PoolClient } from 'pg'
import { z } from 'zod'
import { OfControlError } from 'openflare-control'
import {
  type AdminDeps,
  adminTokenValue,
  isAdminToken,
  isMaster,
  parse,
  readJson,
  rows,
  sha256,
} from './context.js'
import { authorizeMemberRoute } from './members.js'
import { insertAuditEvent, recordAudit, requestIdOf, requestIp } from '../audit.js'
import { hasSecondFactor, secondFactorExistsSql, secondFactorMethods } from '../mfa/store.js'
import { loadStepUpPolicy } from '../stepUp/enforce.js'
import { burnPasswordCheck, verifyPassword } from '../auth/password.js'
import { effectivePolicy, type StepUpPolicy } from '../stepUp/policy.js'

/**
 * Console sign-in sessions (docs/security/authorization-inventory.md).
 *
 * `POST /api/v1/auth/sign-in` exchanges a login + password for an opaque
 * session token (`ofs_` + 32 random bytes). The admin signs in as `admin`
 * with the console password (CONSOLE_AUTH_PASSWORD[_FILE]); a member signs in
 * with their login and `ofm_` credential. Only the token's SHA-256 is stored.
 * The console keeps the token in an HttpOnly cookie and forwards it as
 * `Authorization: Session <token>`; the plane resolves it to the admin
 * (master) or to the member, whose route rules then apply unchanged.
 *
 * A session ends at the first of: its absolute lifetime (default 7 days),
 * its idle timeout (default 12 hours, slid forward at most once a minute),
 * sign-out, revocation, or a change of the credential it was opened with.
 * Each row stores `credential_fingerprint`: for a member the SHA-256 of the
 * `ofm_` credential that signed in (the same value as
 * `plane_members.credential_hash`), for the admin an HMAC of the console
 * password keyed by the admin token. A session is only valid while that
 * fingerprint still matches, so rotating a member credential or changing
 * CONSOLE_AUTH_PASSWORD (or PLANE_ADMIN_TOKEN) ends the affected sessions,
 * including one minted while the rotation raced the sign-in.
 *
 * Second factor (admin/mfa.ts): sign-in always opens an aal=1 session. When
 * the principal holds a confirmed factor, that session is *pending*: it
 * reaches only {@link PENDING_SESSION_ROUTES} until `POST /api/v1/auth/verify`
 * replaces it with a new aal=2 session (new token, the old one revoked).
 * Every other route answers 403 `OF_SECOND_FACTOR_REQUIRED`.
 */

export const SESSION_TOKEN = /^ofs_[0-9a-f]{64}$/
export const DEFAULT_SESSION_IDLE_TTL_MS = 12 * 3600_000
export const DEFAULT_SESSION_ABSOLUTE_TTL_MS = 7 * 24 * 3600_000
const TOUCH_INTERVAL_MS = 60_000
const MAX_SESSIONS_LISTED = 100
/** Header the console sets on sign-in so the limiter and audit see the
 * browser's address. Honored only next to the master admin token. */
export const CONSOLE_CLIENT_IP_HEADER = 'x-openflare-client-ip'
export const CONSOLE_REQUEST_HEADER = 'x-openflare-console-request'
/** Set by the console on requests it forwards with the admin token for a
 * browser that authenticated with legacy HTTP Basic. The plane refuses them
 * once the admin holds a second factor. It can only tighten access, so a
 * client-supplied value needs no trust. */
export const LEGACY_BASIC_HEADER = 'x-openflare-legacy-basic'

/** Routes a pending (password-only, factor held) session may call. */
export const PENDING_SESSION_ROUTES: ReadonlyArray<readonly [method: string, path: string]> = [
  ['GET', '/api/v1/auth/session'],
  ['POST', '/api/v1/auth/verify/options'],
  ['POST', '/api/v1/auth/verify'],
  ['POST', '/api/v1/auth/sign-out'],
]

/** Routes a session may call while the step-up policy requires enrollment
 * and the principal holds no second factor yet: enroll one, look at or end
 * sessions, sign out. `:id` matches one path segment. */
export const ENROLLMENT_SESSION_ROUTES: ReadonlyArray<readonly [method: string, path: string]> = [
  ['GET', '/api/v1/auth/session'],
  ['POST', '/api/v1/auth/sign-out'],
  ['GET', '/api/v1/auth/sessions'],
  ['DELETE', '/api/v1/auth/sessions/:id'],
  ['POST', '/api/v1/auth/sessions/revoke-others'],
  ['GET', '/api/v1/auth/mfa'],
  ['POST', '/api/v1/auth/mfa/totp'],
  ['POST', '/api/v1/auth/mfa/totp/confirm'],
  ['POST', '/api/v1/auth/mfa/passkeys/options'],
  ['POST', '/api/v1/auth/mfa/passkeys'],
]

const routeAllowed = (
  list: ReadonlyArray<readonly [string, string]>,
  method: string,
  path: string
): boolean =>
  list.some(
    ([m, p]) => m === method && new RegExp(`^${p.replace(/:[a-z]+/g, '[^/]+')}$`).test(path)
  )

/** Whether the policy makes this principal enroll a factor before anything
 * else. */
export function enrollmentRequired(policy: StepUpPolicy, kind: SessionPrincipalKind): boolean {
  return (
    policy.requireEnrollment === 'everyone' ||
    (policy.requireEnrollment === 'admin' && kind === 'admin')
  )
}

export type SessionPrincipalKind = 'admin' | 'member'
export interface SessionPrincipal {
  kind: SessionPrincipalKind
  login: string
}

export interface ConsoleSession extends SessionPrincipal {
  idHash: string
  aal: number
  /** aal=1 while the principal holds a second factor and the policy asks
   *  for it at sign-in: verify first. */
  pending: boolean
  /** The principal holds a confirmed second factor. */
  hasFactor: boolean
  /** Seconds since the last second-factor proof (`step_up_at`), by the
   *  database clock; null when the session never proved one. */
  stepUpAgeSeconds: number | null
  /** The policy requires enrollment and no factor is held yet. */
  enrollmentRequired: boolean
  /** Client address recorded when the session was opened (sign-in). */
  ip: string | null
}

declare module 'hono' {
  interface ContextVariableMap {
    consoleSession?: ConsoleSession
  }
}

export const signInInput = z
  .object({
    login: z.string().min(1).max(64),
    password: z.string().min(1).max(1024),
  })
  .strict()

const sessionIdParam = z.string().regex(/^[0-9a-f]{16}$/)

export function sessionTtls(deps: AdminDeps): { idleMs: number; absoluteMs: number } {
  const absoluteMs = deps.consoleSessions?.absoluteTtlMs ?? DEFAULT_SESSION_ABSOLUTE_TTL_MS
  const idleMs = Math.min(
    deps.consoleSessions?.idleTtlMs ?? DEFAULT_SESSION_IDLE_TTL_MS,
    absoluteMs
  )
  return { idleMs, absoluteMs }
}

/** Public, non-secret session id: a prefix of the stored hash. */
export const publicId = (idHash: string) => idHash.slice(0, 16)

const iso = (value: unknown): string | null =>
  value == null ? null : new Date(value as string | Date).toISOString()

export function mapSession(row: Record<string, unknown>, currentHash?: string) {
  const idHash = String(row.id_hash)
  return {
    id: publicId(idHash),
    current: idHash === currentHash,
    aal: Number(row.aal),
    createdAt: iso(row.created_at),
    lastSeenAt: iso(row.last_seen_at),
    expiresAt: iso(row.expires_at),
    idleExpiresAt: iso(row.idle_expires_at),
    ip: row.ip == null ? null : String(row.ip),
    userAgent: row.user_agent == null ? null : String(row.user_agent),
  }
}

/**
 * Legacy HTTP Basic stops working for a principal that holds a second
 * factor: a browser credential prompt cannot carry the factor, so Basic
 * would bypass it. It also stops working for a principal without one while
 * the step-up policy requires it to enroll: enrolling needs a console
 * session, and Basic would skip the enrollment gate that sessions get.
 * Members are checked in `authorizeMember`; the admin's Basic login is
 * checked on requests the console marks with {@link LEGACY_BASIC_HEADER} or,
 * for consoles predating that marker, on console-marked mutations.
 */
export async function legacyBasicPermitted(
  deps: AdminDeps,
  principal: SessionPrincipal
): Promise<boolean> {
  if (await hasSecondFactor(deps.pool, principal.kind, principal.login)) return false
  return !enrollmentRequired(await loadStepUpPolicy(deps.pool), principal.kind)
}

/** The admin sessions' credential fingerprint: an HMAC of the console
 * password keyed by the admin token (a database read alone cannot test
 * password guesses against it). Null when admin sign-in is disabled. */
export function adminCredentialFingerprint(deps: AdminDeps): string | null {
  if (!deps.consolePassword) return null
  return createHmac('sha256', adminTokenValue(deps))
    .update('openflare-console-admin-password-v1\0')
    .update(deps.consolePassword)
    .digest('hex')
}

export function sameFingerprint(a: unknown, b: string | null): boolean {
  if (typeof a !== 'string' || !b || a.length !== b.length) return false
  return timingSafeEqual(Buffer.from(a), Buffer.from(b))
}

/** Session fingerprint of an admin-kind user that signed in with its own
 * password: an HMAC of the user's session epoch keyed by the admin token.
 * Rotating the epoch (password change, disable) ends every such session,
 * and so does rotating the admin token. */
export function userSessionFingerprint(deps: AdminDeps, login: string, epoch: string): string {
  return createHmac('sha256', adminTokenValue(deps))
    .update('openflare-console-user-session-v1\0')
    .update(login)
    .update('\0')
    .update(epoch)
    .digest('hex')
}

/**
 * Columns an admin-session liveness check selects next to
 * `plane_console_sessions s`. Join with {@link ADMIN_USER_JOIN}.
 */
export const ADMIN_USER_COLUMNS = `u.login as user_login, u.session_epoch as user_epoch,
  (u.password_hash is not null) as user_has_password`
/** Only an enabled owner or admin user keeps an admin session alive. */
export const ADMIN_USER_JOIN = `left join plane_users u
  on s.principal_kind = 'admin' and u.login = s.login and u.disabled_at is null
 and u.platform_role in ('owner','admin')`

/**
 * Whether an admin session row (with {@link ADMIN_USER_COLUMNS}) is still
 * backed by the credential that opened it: the user's own password (session
 * epoch), or — for the `admin` owner only while it has no password yet — the
 * legacy console password. Setting a password retires the legacy sessions.
 */
export function adminSessionLive(deps: AdminDeps, row: Record<string, unknown>): boolean {
  if (row.user_login == null) return false
  const login = String(row.user_login)
  if (
    sameFingerprint(
      row.credential_fingerprint,
      userSessionFingerprint(deps, login, String(row.user_epoch))
    )
  )
    return true
  return (
    login === 'admin' &&
    row.user_has_password !== true &&
    sameFingerprint(row.credential_fingerprint, adminCredentialFingerprint(deps))
  )
}

/** Audit actor of a console principal. The installation owner `admin` keeps
 * the historical `master` id; other admin users are named by login. */
export function principalActor(principal: SessionPrincipal): {
  kind: SessionPrincipalKind
  id: string
} {
  if (principal.kind === 'admin')
    return { kind: 'admin', id: principal.login === 'admin' ? 'master' : principal.login }
  return { kind: 'member', id: principal.login }
}

/** Revoke every live session of one principal; returns how many ended.
 * Accepts a transaction client so callers that must end the sessions
 * atomically with sibling writes (the admin member-MFA reset) commit or
 * roll back as one. */
export async function revokePrincipalSessions(
  deps: AdminDeps | PoolClient,
  kind: SessionPrincipalKind,
  login: string,
  exceptHash?: string
): Promise<number> {
  const revoked = await rows(
    deps,
    `update plane_console_sessions set revoked_at=now()
      where principal_kind=$1 and login=$2 and revoked_at is null
        and expires_at > now() and idle_expires_at > now()
        and ($3::text is null or id_hash <> $3)
      returning id_hash`,
    [kind, login, exceptHash ?? null]
  )
  if (revoked.length > 0) {
    // A pending CLI login approval is only as live as the session that
    // granted it: revoke the codes minted under the sessions that just
    // ended, so incident response does not depend on the 120-second
    // exchange window closing first. (The exchange re-checks session
    // liveness as well; this hook ends the pending rows immediately and
    // covers revocation paths that update the rows directly.)
    await rows(
      deps,
      `delete from plane_cli_auth_codes
        where used_at is null and approver_session_hash = any($1::text[])`,
      [revoked.map((row) => String(row.id_hash))]
    )
  }
  return revoked.length
}

/**
 * `Authorization: Session <token>` branch of the management middleware.
 * Expired, idle-expired and revoked sessions (and member sessions whose
 * member was revoked) are a 401. Mutations also need the console request
 * header — the cookie is ambient in the browser, so the plane re-checks the
 * console's CSRF defense.
 */
export async function authorizeSession(c: Context, deps: AdminDeps, token: string): Promise<void> {
  if (!SESSION_TOKEN.test(token))
    throw new OfControlError(401, 'Session expired or revoked', 'OF_SESSION_INVALID')
  const idHash = sha256(token)
  const [session] = await rows(
    deps,
    `select s.id_hash, s.principal_kind, s.login, s.aal, s.last_seen_at, s.ip,
            s.credential_fingerprint, m.credential_hash, ${ADMIN_USER_COLUMNS},
            ${secondFactorExistsSql('s.principal_kind', 's.login')} as has_factor,
            extract(epoch from now() - s.step_up_at)::double precision as step_up_age,
            p.require_enrollment, p.sign_in_required, p.grace_minutes,
            p.member_bearer_allowed, p.actions
       from plane_console_sessions s
       left join plane_members m
         on s.principal_kind = 'member' and m.login = s.login and m.revoked_at is null
        and m.credential_hash = s.credential_fingerprint
       ${ADMIN_USER_JOIN}
       left join plane_step_up_policy p on p.id = 1
      where s.id_hash=$1 and s.revoked_at is null
        and s.expires_at > now() and s.idle_expires_at > now()`,
    [idHash]
  )
  // A member session lives only while the member still holds the very
  // credential that opened it; an admin session only while its user is an
  // enabled owner/admin and the password (session epoch) or legacy console
  // password it was opened under is unchanged.
  const valid =
    session &&
    (session.principal_kind === 'member'
      ? Boolean(session.credential_hash)
      : session.principal_kind === 'admin' && adminSessionLive(deps, session))
  if (!session || !valid)
    throw new OfControlError(401, 'Session expired or revoked', 'OF_SESSION_INVALID')
  if (!['GET', 'HEAD'].includes(c.req.method) && c.req.header(CONSOLE_REQUEST_HEADER) !== '1')
    throw new OfControlError(403, 'Missing console request header')
  if (Date.now() - new Date(session.last_seen_at as string).getTime() >= TOUCH_INTERVAL_MS) {
    const { idleMs } = sessionTtls(deps)
    await deps.pool.query(
      `update plane_console_sessions
          set last_seen_at=now(),
              idle_expires_at=least(expires_at, now() + make_interval(secs => $2::double precision))
        where id_hash=$1`,
      [idHash, idleMs / 1000]
    )
  }
  const kind = session.principal_kind as SessionPrincipalKind
  const login = String(session.login)
  const aal = Number(session.aal)
  // A left join without a policy row yields nulls, which effectivePolicy
  // reads as the Recommended defaults.
  const policy = effectivePolicy(session.require_enrollment == null ? undefined : session)
  c.set('stepUpPolicy', policy)
  const hasFactor = session.has_factor === true
  // Password-only session of a principal that holds a second factor: only
  // the verify step (and sign-out / session introspection) until it is
  // raised, unless the policy does not ask for the factor at sign-in.
  // Checked before any principal permissions are attached.
  const pending = aal < 2 && hasFactor && policy.signInRequired
  const mustEnroll = !hasFactor && enrollmentRequired(policy, kind)
  const ip = session.ip == null ? null : String(session.ip)
  const stepUpAgeSeconds = session.step_up_age == null ? null : Number(session.step_up_age)
  c.set('consoleSession', {
    idHash,
    kind,
    login,
    aal,
    pending,
    hasFactor,
    stepUpAgeSeconds,
    enrollmentRequired: mustEnroll,
    ip,
  })
  const path = new URL(c.req.url).pathname
  if (pending) {
    c.set('auditActor', principalActor({ kind, login }))
    if (routeAllowed(PENDING_SESSION_ROUTES, c.req.method, path)) return
    throw new OfControlError(
      403,
      'Verify the second factor to continue',
      'OF_SECOND_FACTOR_REQUIRED'
    )
  }
  // The policy requires a second factor and this principal has none: only
  // enrollment (and session housekeeping) until one is confirmed.
  if (mustEnroll && !routeAllowed(ENROLLMENT_SESSION_ROUTES, c.req.method, path)) {
    c.set('auditActor', principalActor({ kind, login }))
    throw new OfControlError(
      403,
      'Set up a second factor (Settings → Security) to continue',
      'OF_ENROLLMENT_REQUIRED'
    )
  }
  if (kind === 'admin') {
    c.set('masterPrincipal', true)
    c.set('auditActor', principalActor({ kind, login }))
    return
  }
  await authorizeMemberRoute(c, deps, { login, credentialHash: String(session.credential_hash) })
}

/** The principal a `/api/v1/auth/*` request acts for. API keys and worker
 * tokens hold no console session and are refused. */
export function callerPrincipal(c: Context): SessionPrincipal {
  const session = c.get('consoleSession')
  if (session) return { kind: session.kind, login: session.login }
  if (isMaster(c)) return { kind: 'admin', login: 'admin' }
  const member = c.get('member') as { login?: string } | undefined
  if (member?.login) return { kind: 'member', login: member.login }
  throw new OfControlError(
    403,
    'Console sessions belong to the admin or a member',
    'OF_SESSION_PRINCIPAL_REQUIRED'
  )
}

// ------------------------------------------------------------ rate limiting

interface LimiterEntry {
  recent: number[]
  strikes: number
  lockedUntil: number
  lastFailure: number
}

/**
 * Sign-in failure limiter. Each key counts failures in a sliding window; a
 * full window locks the key (base lock, doubling per strike up to a cap).
 * The strike count resets after a quiet period. The routes use two:
 *
 *  - fast: per (login, client address) and per client address. Five
 *    failures within five minutes lock the key for 1 minute, doubling up to
 *    an hour. Keying the login together with the address means a stranger
 *    cannot lock the real user out from elsewhere.
 *  - global, per login: 50 failures within an hour lock the login for every
 *    address (15 minutes, doubling up to an hour), so guessing spread over
 *    many addresses stays bounded.
 *
 * A successful sign-in clears its (login, address) key. In-memory and per
 * process: a restart forgets it, which only ever errs toward the caller and
 * is bounded by the next window of failures.
 *
 * Over `maxEntries` the oldest idle keys are dropped first, preferring keys
 * that are neither locked nor carrying strikes: otherwise a flood of
 * throwaway keys could evict an attacker's own lockout. When even held keys
 * exceed the cap, the keys whose hold expires earliest are evicted too. The
 * cap is a hard memory bound; failing open on the oldest lockouts is safer
 * than letting a distributed attack grow the process heap without bound.
 */
export class SignInLimiter {
  private readonly entries = new Map<string, LimiterEntry>()
  constructor(
    private readonly options: {
      maxFailures?: number
      windowMs?: number
      baseLockMs?: number
      maxLockMs?: number
      strikeResetMs?: number
      maxEntries?: number
      now?: () => number
    } = {}
  ) {}

  private get now(): number {
    return (this.options.now ?? Date.now)()
  }

  /** Seconds the caller must wait, or 0 when every key is open. */
  retryAfter(keys: readonly string[]): number {
    const now = this.now
    let wait = 0
    for (const key of keys) {
      const entry = this.entries.get(key)
      if (entry && entry.lockedUntil > now) wait = Math.max(wait, entry.lockedUntil - now)
    }
    return wait > 0 ? Math.ceil(wait / 1000) : 0
  }

  /** Count a failure on every key. Returns the lockout (seconds) it started,
   * or 0 when no key locked. */
  fail(keys: readonly string[]): number {
    const now = this.now
    const windowMs = this.options.windowMs ?? 5 * 60_000
    const maxFailures = this.options.maxFailures ?? 5
    let started = 0
    for (const key of keys) {
      const entry = this.entries.get(key) ?? {
        recent: [],
        strikes: 0,
        lockedUntil: 0,
        lastFailure: 0,
      }
      if (now - entry.lastFailure > (this.options.strikeResetMs ?? 3600_000)) entry.strikes = 0
      entry.lastFailure = now
      entry.recent = entry.recent.filter((at) => now - at < windowMs)
      entry.recent.push(now)
      if (entry.recent.length >= maxFailures) {
        entry.strikes += 1
        const lockMs = Math.min(
          this.options.maxLockMs ?? 3600_000,
          (this.options.baseLockMs ?? 60_000) * 2 ** (entry.strikes - 1)
        )
        entry.lockedUntil = now + lockMs
        entry.recent = []
        started = Math.max(started, Math.ceil(lockMs / 1000))
      }
      this.entries.delete(key)
      this.entries.set(key, entry)
    }
    this.prune(now, keys)
    return started
  }

  succeed(key: string): void {
    this.entries.delete(key)
  }

  /** Locked, or holding strikes that have not reset yet. */
  private holds(entry: LimiterEntry, now: number): boolean {
    if (entry.lockedUntil > now) return true
    return entry.strikes > 0 && now - entry.lastFailure <= (this.options.strikeResetMs ?? 3600_000)
  }

  /** When a held key stops counting against the soft eviction policy: the
   * later of its lock release and its strike reset. */
  private heldUntil(entry: LimiterEntry): number {
    const strikeReset = this.options.strikeResetMs ?? 3600_000
    return Math.max(entry.lockedUntil, entry.lastFailure + strikeReset)
  }

  /** Bring the map back under `maxEntries`. Idle keys go first; when only
   * held keys remain, fail open on the holds that expire earliest instead of
   * letting a distributed attack grow the map without bound. Keys in
   * `current` are the last resort so the just-recorded failure is not
   * immediately lost when the cap is large enough to hold it. */
  private prune(now: number, current: readonly string[]): void {
    const max = this.options.maxEntries ?? 10_000
    if (this.entries.size <= max) return
    const windowMs = this.options.windowMs ?? 5 * 60_000
    for (const [key, entry] of this.entries) {
      if (!this.holds(entry, now) && now - entry.lastFailure > windowMs && !current.includes(key))
        this.entries.delete(key)
    }
    // Still over: drop the least recently failed keys that hold no lock or
    // strikes (Map keeps insertion order).
    for (const [key, entry] of this.entries) {
      if (this.entries.size <= max) break
      if (!this.holds(entry, now) && !current.includes(key)) this.entries.delete(key)
    }
    const evictHeld = (includeCurrent: boolean): void => {
      const held = [...this.entries]
        .filter(
          ([key, entry]) => this.holds(entry, now) && (includeCurrent || !current.includes(key))
        )
        .sort((a, b) => this.heldUntil(a[1]) - this.heldUntil(b[1]))
      for (const [key] of held) {
        if (this.entries.size <= max) break
        this.entries.delete(key)
      }
    }
    evictHeld(false)
    if (this.entries.size > max) evictHeld(true)
    // A tiny configured bound can be smaller than the keys of one attempt.
    // Even then the memory bound wins over remembering the attempt.
    for (const [key] of this.entries) {
      if (this.entries.size <= max) break
      this.entries.delete(key)
    }
  }
}

/** Expand an IPv6 address to its eight 16-bit groups, or null. */
function ipv6Groups(ip: string): number[] | null {
  let text = ip.toLowerCase()
  const v4 = text.match(/(\d+)\.(\d+)\.(\d+)\.(\d+)$/)
  if (v4) {
    const [a, b, c, d] = v4.slice(1).map(Number) as [number, number, number, number]
    text = `${text.slice(0, v4.index)}${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`
  }
  const halves = text.split('::')
  if (halves.length > 2) return null
  const groups = (part: string | undefined) =>
    part ? part.split(':').map((group) => parseInt(group, 16)) : []
  const head = groups(halves[0])
  const tail = groups(halves[1])
  const fill = 8 - head.length - tail.length
  if (halves.length === 1 ? fill !== 0 : fill < 0) return null
  const all = [...head, ...new Array<number>(fill).fill(0), ...tail]
  return all.some((group) => !Number.isInteger(group) || group < 0 || group > 0xffff) ? null : all
}

/**
 * The limiter's name for a client address. IPv6 clients are grouped by
 * their /64 (one end site usually holds a whole /64, so per-address keys
 * would be free to rotate); IPv4-mapped IPv6 is the IPv4 address.
 */
export function limiterAddress(ip: string): string {
  const bare = ip.split('%')[0]!
  if (isIP(bare) !== 6) return ip
  const groups = ipv6Groups(bare)
  if (!groups) return ip
  if (groups.slice(0, 5).every((g) => g === 0) && groups[5] === 0xffff) {
    return [groups[6]! >> 8, groups[6]! & 0xff, groups[7]! >> 8, groups[7]! & 0xff].join('.')
  }
  return `${groups
    .slice(0, 4)
    .map((g) => g.toString(16))
    .join(':')}::/64`
}

/** Limiter keys for one sign-in attempt. The address goes first in the
 * pair key: it never contains a space, so no login can collide with it. */
export function signInLimiterKeys(
  login: string,
  ip: string | null
): { pair: string; address: string | null; login: string } {
  const address = ip ? limiterAddress(ip) : ''
  return {
    pair: `login-at:${address} ${login}`,
    address: address ? `ip:${address}` : null,
    login: `login:${login}`,
  }
}

/** Process-wide cap on sign-in failure events, like the middleware's. */
class EventBudget {
  private windowStart = 0
  private used = 0
  take(now = Date.now()): boolean {
    if (now - this.windowStart >= 60_000) {
      this.windowStart = now
      this.used = 0
    }
    this.used += 1
    return this.used <= 300
  }
}

// ------------------------------------------------------------------ routes

function passwordMatches(given: string, expected: string): boolean {
  const a = createHash('sha256').update(given).digest()
  const b = createHash('sha256').update(expected).digest()
  return timingSafeEqual(a, b)
}

export interface VerifiedCredentials {
  principal: SessionPrincipal
  /** Stored on the session row; see {@link authorizeSession}. */
  fingerprint: string
  /** Proved by a legacy credential (the console password or an `ofm_`
   *  credential): the user has no password of its own yet. */
  legacy: boolean
}

/** Principal kind of a platform role. */
export const platformKind = (role: string): SessionPrincipalKind =>
  role === 'member' ? 'member' : 'admin'

/**
 * The principal a login + password names, with the fingerprint of the
 * credential that proved it (stored on the session row). In order:
 *
 *  1. the user's own password, once it has one — the legacy credentials
 *     below then stop working for that user;
 *  2. a member's `ofm_` credential (legacy; a member user without a password);
 *  3. the console password, for the `admin` owner while it has no password.
 */
export async function verifyCredentials(
  deps: AdminDeps,
  login: string,
  password: string
): Promise<VerifiedCredentials | null> {
  const [user] = await rows(
    deps,
    `select u.login, u.platform_role, u.password_hash, u.session_epoch, m.credential_hash
       from plane_users u
       left join plane_members m on m.login = u.login and m.revoked_at is null
      where u.login=$1 and u.disabled_at is null`,
    [login]
  )
  const kind = user ? platformKind(String(user.platform_role)) : null
  if (user?.password_hash) {
    if (!(await verifyPassword(password, String(user.password_hash)))) return null
    if (kind === 'member') {
      if (!user.credential_hash) return null
      return {
        principal: { kind, login },
        fingerprint: String(user.credential_hash),
        legacy: false,
      }
    }
    return {
      principal: { kind: 'admin', login },
      fingerprint: userSessionFingerprint(deps, login, String(user.session_epoch)),
      legacy: false,
    }
  }
  if (/^ofm_[0-9a-f]{64}$/.test(password)) {
    const credentialHash = sha256(password)
    if (kind === 'member' && user!.credential_hash === credentialHash)
      return { principal: { kind: 'member', login }, fingerprint: credentialHash, legacy: true }
    if (!user) {
      // A member an older replica created during a rolling upgrade has no
      // user row until the next schema apply backfills it.
      const [member] = await rows(
        deps,
        'select login from plane_members where credential_hash=$1 and revoked_at is null',
        [credentialHash]
      )
      if (member && member.login === login)
        return { principal: { kind: 'member', login }, fingerprint: credentialHash, legacy: true }
    }
    // Same KDF time as a wrong password for a user that holds one, so an
    // `ofm_`-shaped guess does not tell which logins have a password.
    await burnPasswordCheck(password)
    return null
  }
  if (
    login === 'admin' &&
    kind === 'admin' &&
    deps.consolePassword &&
    passwordMatches(password, deps.consolePassword)
  )
    return {
      principal: { kind: 'admin', login: 'admin' },
      fingerprint: adminCredentialFingerprint(deps)!,
      legacy: true,
    }
  // No password to test: spend the KDF time anyway so the response time does
  // not tell which logins hold a password.
  await burnPasswordCheck(password)
  return null
}

/** Sign-in carries its own credential. The only Authorization it accepts is
 * the admin bearer the console uses to relay the client address; a session
 * or member credential here would let a page that holds one mint a fresh
 * token into a JS-readable body. */
function assertSignInAuthorization(c: Context, deps: AdminDeps): void {
  const header = c.req.header('authorization')
  if (header === undefined || header === '') return
  const bearer = header.startsWith('Bearer ') ? header.slice(7).trim() : ''
  if (bearer && deps.adminToken && isAdminToken(bearer, deps.adminToken)) return
  throw new OfControlError(
    403,
    'Sign-in takes no credential header',
    'OF_SIGN_IN_AUTHORIZATION_REFUSED'
  )
}

/** Browser address for the limiter and the audit row. The console relays it
 * in a header that only counts when the master admin token comes with it. */
export function signInClientIp(c: Context, deps: AdminDeps): string | null {
  const header = c.req.header('authorization') ?? ''
  const bearer = header.startsWith('Bearer ') ? header.slice(7).trim() : ''
  const relayed = c.req.header(CONSOLE_CLIENT_IP_HEADER)?.trim()
  if (relayed && isIP(relayed) && bearer && isAdminToken(bearer, deps.adminToken)) return relayed
  return requestIp(c, deps.trustProxy === true)
}

function rateLimited(c: Context, retryAfter: number): Response {
  return c.json(
    {
      data: null,
      error: {
        code: 'OF_SIGN_IN_RATE_LIMITED',
        message: 'Too many failed sign-in attempts; try again later',
      },
    },
    429,
    { 'Retry-After': String(retryAfter) }
  )
}

export function registerAuthSessions(app: Hono, deps: AdminDeps): void {
  const limiter = new SignInLimiter()
  const loginLimiter = new SignInLimiter({
    maxFailures: 50,
    windowMs: 3600_000,
    baseLockMs: 15 * 60_000,
    maxLockMs: 3600_000,
  })
  const failureEvents = new EventBudget()

  app.post('/api/v1/auth/sign-in', async (c) => {
    // This handler writes its own audit rows (with the relayed client
    // address); the middleware must not add an `auth.failed` row per 401.
    c.set('auditHandled', true)
    assertSignInAuthorization(c, deps)
    const body = parse(signInInput, await readJson(c, 8 * 1024))
    const login = body.login
    const ip = signInClientIp(c, deps)
    const limiterKeys = signInLimiterKeys(login, ip)
    const keys = [limiterKeys.pair, ...(limiterKeys.address ? [limiterKeys.address] : [])]
    const wait = Math.max(limiter.retryAfter(keys), loginLimiter.retryAfter([limiterKeys.login]))
    if (wait > 0) return rateLimited(c, wait)

    const verified = await verifyCredentials(deps, login, body.password)
    const principal = verified?.principal ?? null
    const audit = async (event: {
      action: string
      outcome: 'success' | 'failed'
      actor: SessionPrincipal | null
      details: Record<string, unknown>
    }) => {
      try {
        await insertAuditEvent(deps.pool, {
          actorKind: event.actor?.kind ?? 'member',
          actorId: event.actor ? principalActor(event.actor).id : '',
          action: event.action,
          resourceKind: 'auth.session',
          resourceId: '',
          outcome: event.outcome,
          requestId: requestIdOf(c),
          sourceIp: ip,
          details: event.details,
        })
      } catch (error) {
        console.error(
          '[openflare-plane] audit write failed:',
          error instanceof Error ? error.message : error
        )
      }
    }

    if (!verified || !principal) {
      const locked = Math.max(limiter.fail(keys), loginLimiter.fail([limiterKeys.login]))
      if (failureEvents.take() || locked) {
        // Name a real principal only; an unknown login is attacker-chosen text.
        let actor: SessionPrincipal | null = null
        if (/^[a-z][a-z0-9_-]{0,62}$/.test(login)) {
          const [user] = await rows(deps, 'select platform_role from plane_users where login=$1', [
            login,
          ])
          if (user) actor = { kind: platformKind(String(user.platform_role)), login }
        }
        await audit({
          action: 'auth.sign_in_failed',
          outcome: 'failed',
          actor,
          details: {
            reason:
              login === 'admin' && !deps.consolePassword
                ? 'admin_sign_in_disabled'
                : 'invalid_credentials',
            ...(locked ? { lockedForSeconds: locked } : {}),
          },
        })
      }
      if (locked) return rateLimited(c, locked)
      throw new OfControlError(401, 'Invalid login or password', 'OF_SIGN_IN_FAILED')
    }

    limiter.succeed(limiterKeys.pair)
    const token = 'ofs_' + randomBytes(32).toString('hex')
    const idHash = sha256(token)
    const { idleMs, absoluteMs } = sessionTtls(deps)
    const userAgent = c.req.header('user-agent')?.slice(0, 256) ?? null
    const [row] = await rows(
      deps,
      `insert into plane_console_sessions
         (id_hash, principal_kind, login, aal, expires_at, idle_expires_at, ip, user_agent,
          credential_fingerprint)
       values ($1, $2, $3, 1,
               now() + make_interval(secs => $4::double precision),
               now() + make_interval(secs => $5::double precision), $6, $7, $8)
       returning *`,
      [
        idHash,
        principal.kind,
        principal.login,
        absoluteMs / 1000,
        idleMs / 1000,
        ip,
        userAgent,
        verified.fingerprint,
      ]
    )
    await rows(deps, 'update plane_users set last_sign_in_at=now() where login=$1', [
      principal.login,
    ])
    const methods = await secondFactorMethods(deps.pool, principal.kind, principal.login)
    const policy = await loadStepUpPolicy(deps.pool)
    const secondFactorRequired = methods.length > 0 && policy.signInRequired
    await audit({
      action: 'auth.sign_in',
      outcome: 'success',
      actor: principal,
      details: {
        session: publicId(idHash),
        aal: 1,
        secondFactorRequired,
        method: verified.legacy ? 'legacy_credential' : 'password',
      },
    })
    return c.json(
      {
        data: {
          token,
          principal,
          session: mapSession(row!, idHash),
          secondFactorRequired,
          secondFactorMethods: secondFactorRequired ? methods : [],
          enrollmentRequired: methods.length === 0 && enrollmentRequired(policy, principal.kind),
          passwordSetupRequired: verified.legacy,
        },
      },
      201
    )
  })

  app.post('/api/v1/auth/sign-out', async (c) => {
    const session = c.get('consoleSession')
    if (!session)
      throw new OfControlError(400, 'Sign-out needs a console session', 'OF_SESSION_REQUIRED')
    await rows(
      deps,
      'update plane_console_sessions set revoked_at=now() where id_hash=$1 and revoked_at is null',
      [session.idHash]
    )
    await recordAudit(c, {
      action: 'auth.sign_out',
      resourceKind: 'auth.session',
      resourceId: publicId(session.idHash),
    })
    return c.json({ data: { signedOut: true } })
  })

  app.get('/api/v1/auth/session', async (c) => {
    const principal = callerPrincipal(c)
    const current = c.get('consoleSession')
    let session = null
    if (current) {
      const [row] = await rows(deps, 'select * from plane_console_sessions where id_hash=$1', [
        current.idHash,
      ])
      if (row) session = mapSession(row, current.idHash)
    }
    const pending = current?.pending ?? false
    const [user] = await rows(
      deps,
      'select password_hash is null as legacy from plane_users where login=$1',
      [principal.login]
    )
    return c.json({
      data: {
        principal,
        passwordSetupRequired: current ? user?.legacy === true : false,
        aal: current?.aal ?? 1,
        secondFactorRequired: pending,
        secondFactorMethods: pending
          ? await secondFactorMethods(deps.pool, principal.kind, principal.login)
          : [],
        enrollmentRequired: current?.enrollmentRequired ?? false,
        session,
      },
    })
  })

  app.get('/api/v1/auth/sessions', async (c) => {
    const principal = callerPrincipal(c)
    const list = await rows(
      deps,
      `select * from plane_console_sessions
        where principal_kind=$1 and login=$2 and revoked_at is null
          and expires_at > now() and idle_expires_at > now()
        order by last_seen_at desc limit ${MAX_SESSIONS_LISTED}`,
      [principal.kind, principal.login]
    )
    const currentHash = c.get('consoleSession')?.idHash
    return c.json({ data: list.map((row) => mapSession(row, currentHash)) })
  })

  app.delete('/api/v1/auth/sessions/:id', async (c) => {
    const principal = callerPrincipal(c)
    const id = parse(sessionIdParam, c.req.param('id'))
    const [revoked] = await rows(
      deps,
      `update plane_console_sessions set revoked_at=now()
        where principal_kind=$1 and login=$2 and left(id_hash, 16)=$3
          and revoked_at is null and expires_at > now() and idle_expires_at > now()
        returning id_hash`,
      [principal.kind, principal.login, id]
    )
    if (!revoked) throw new OfControlError(404, 'Session not found', 'OF_SESSION_NOT_FOUND')
    await recordAudit(c, {
      action: 'auth.session.revoked',
      resourceKind: 'auth.session',
      resourceId: id,
      details: { current: revoked.id_hash === c.get('consoleSession')?.idHash },
    })
    return c.json({ data: { id, revoked: true } })
  })

  app.post('/api/v1/auth/sessions/revoke-others', async (c) => {
    const principal = callerPrincipal(c)
    const count = await revokePrincipalSessions(
      deps,
      principal.kind,
      principal.login,
      c.get('consoleSession')?.idHash
    )
    await recordAudit(c, {
      action: 'auth.session.revoked',
      resourceKind: 'auth.session',
      resourceId: '',
      details: { scope: 'others', count },
    })
    return c.json({ data: { revoked: count } })
  })
}
