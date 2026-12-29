import { randomBytes } from 'node:crypto'
import type { Context } from 'hono'
import type { AdminDeps } from './context.js'
import { insertAuditEvent, requestIdOf } from '../audit.js'
import { deliverEmail } from '../notifications/email.js'
import { SignInLimiter, limiterAddress, signInClientIp } from './authSessions.js'

/**
 * Shared pieces of the single-use account links: invitations (`ofi_`,
 * admin/invites.ts) and password resets (`ofr_`, admin/passwordResets.ts).
 *
 * The tokens are 256 random bits; only their SHA-256 is stored. Links point
 * at console pages (`/invite/<token>`, `/reset-password/<token>`) and are
 * absolute when CONSOLE_PUBLIC_ORIGIN is set. The routes that redeem them run
 * before any principal exists, so they are listed in {@link PUBLIC_ROUTES}
 * and write their own audit rows.
 */

export const INVITE_TOKEN = /^ofi_[0-9a-f]{64}$/
export const RESET_TOKEN = /^ofr_[0-9a-f]{64}$/

/** Unauthenticated `METHOD path` pairs: the management auth middleware lets
 * them through without a credential. */
export const PUBLIC_ROUTES: ReadonlySet<string> = new Set([
  'POST /api/v1/invites/inspect',
  'POST /api/v1/invites/accept',
  'POST /api/v1/auth/password-reset',
  'POST /api/v1/auth/password-reset/complete',
  // First-run setup (admin/setup.ts): the setup token is the credential.
  'GET /api/v1/setup',
  'POST /api/v1/setup/verify',
  'POST /api/v1/setup/complete',
])

export const isPublicRoute = (method: string, path: string): boolean =>
  PUBLIC_ROUTES.has(`${method} ${path}`)

export function newLinkToken(prefix: 'ofi_' | 'ofr_'): string {
  return prefix + randomBytes(32).toString('hex')
}

/** `path` is the console page; `url` adds CONSOLE_PUBLIC_ORIGIN when set. */
export function consoleLink(
  deps: AdminDeps,
  page: 'invite' | 'reset-password',
  token: string
): { path: string; url: string | null } {
  const path = `/${page}/${token}`
  const origin = deps.consolePublicOrigin?.replace(/\/+$/, '')
  return { path, url: origin ? origin + path : null }
}

/** Email can go out: outgoing mail is configured and links can be absolute. */
export function emailDeliveryAvailable(deps: AdminDeps): boolean {
  return Boolean(deps.notifications?.smtp && deps.consolePublicOrigin)
}

/** Send one plain-text email. Throws on transport failure. */
export async function sendAccountEmail(
  deps: AdminDeps,
  to: string,
  subject: string,
  text: string
): Promise<void> {
  const smtp = deps.notifications?.smtp
  if (!smtp) throw new Error('Outgoing mail is not configured')
  const sender = deps.notifications?.emailSender ?? deliverEmail
  await sender(smtp, { to: [to], subject, text })
}

/**
 * Failure limiter for a public token route: an unknown, used or expired
 * token counts against the client address (IPv6 per /64). The tokens cannot
 * be guessed; this bounds probing and the cost of the password hashing the
 * routes do.
 */
export class LinkLimiter {
  private readonly limiter = new SignInLimiter({ maxFailures: 10, windowMs: 15 * 60_000 })

  keys(c: Context, deps: AdminDeps): string[] {
    const ip = signInClientIp(c, deps)
    return ip ? [`ip:${limiterAddress(ip)}`] : []
  }

  retryAfter(keys: string[]): number {
    return this.limiter.retryAfter(keys)
  }

  fail(keys: string[]): number {
    return this.limiter.fail(keys)
  }
}

export function linkRateLimited(c: Context, retryAfter: number): Response {
  return c.json(
    {
      data: null,
      error: { code: 'OF_RATE_LIMITED', message: 'Too many attempts; try again later' },
    },
    429,
    { 'Retry-After': String(retryAfter) }
  )
}

/** Audit row for a public route, which has no middleware actor. A failed
 * write is logged, never surfaced: the action itself already happened. */
export async function auditPublic(
  c: Context,
  deps: AdminDeps,
  event: {
    action: string
    actorKind: 'admin' | 'member'
    actorId: string
    resourceKind: string
    resourceId: string
    outcome?: 'success' | 'failed'
    details?: Record<string, unknown>
  }
): Promise<void> {
  try {
    await insertAuditEvent(deps.pool, {
      ...event,
      outcome: event.outcome ?? 'success',
      requestId: requestIdOf(c),
      sourceIp: signInClientIp(c, deps),
      details: event.details ?? {},
    })
  } catch (error) {
    // ignore: the audit write is best effort here; the change is committed.
    console.error(
      '[openflare-plane] audit write failed:',
      error instanceof Error ? error.message : error
    )
  }
}
