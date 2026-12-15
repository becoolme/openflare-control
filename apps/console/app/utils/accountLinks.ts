/** Client helpers for the single-use invitation and password-reset links.
 *  The token itself is only ever sent in the JSON body of the redemption
 *  request that needs it; helpers neither log nor store it. */

export const INVITE_TOKEN = /^ofi_[0-9a-f]{64}$/
export const RESET_TOKEN = /^ofr_[0-9a-f]{64}$/
export const USERNAME_PATTERN = /^[a-z][a-z0-9_-]{0,62}$/

export interface InviteInspection {
  email: string
  platformRole: 'admin' | 'member'
  teamId: string | null
  teamName: string | null
  teamRole: 'deployer' | 'viewer' | null
  invitedBy: string
  expiresAt: string | null
  existingUser: boolean
}

export interface ConsoleUser {
  login: string
  email: string | null
  displayName: string | null
  role: 'owner' | 'admin' | 'member'
  disabled: boolean
  disabledAt: string | null
  hasPassword: boolean
  hasSecondFactor: boolean
  createdAt: string | null
  createdBy: string | null
  lastSignInAt: string | null
  passwordUpdatedAt: string | null
}

export interface InviteInfo {
  id: string
  email: string
  platformRole: 'admin' | 'member'
  teamId: string | null
  teamRole: 'deployer' | 'viewer' | null
  status: 'pending' | 'accepted' | 'revoked' | 'expired' | string
  createdBy: string
  createdAt: string | null
  expiresAt: string | null
  acceptedBy: string | null
  acceptedAt: string | null
  revokedAt: string | null
}

export interface IssuedAccountLink {
  token?: string
  url: string | null
  path: string
  expiresAt?: string | null
  emailSent?: boolean
}

/** Error envelope for the public account endpoints. `message` is plane copy
 *  and is only shown for cases the pages explicitly classify. */
export class AccountLinkError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly code?: string,
    readonly retryAfter?: number
  ) {
    super(message)
  }
}

function retrySeconds(header: string | null): number | undefined {
  const value = Number(header)
  return Number.isFinite(value) && value > 0 ? Math.ceil(value) : undefined
}

/** POST one JSON body through the console server and unwrap `{data}`.
 *  Unlike consoleApi this never redirects the browser: the account-link
 *  pages are public and own every error state themselves. */
export async function postConsoleJson<T>(path: string, body: unknown): Promise<T> {
  let response: Response
  try {
    response = await fetch(path, {
      method: 'POST',
      credentials: 'same-origin',
      // Belt and braces: the page response already sets no-referrer, but a
      // bearer token must never depend on a future caller using this helper
      // from a page with the console's ordinary referrer policy.
      referrerPolicy: 'no-referrer',
      headers: { 'content-type': 'application/json', 'x-openflare-console-request': '1' },
      body: JSON.stringify(body),
    })
  } catch {
    throw new AccountLinkError(0, 'console unreachable')
  }
  const envelope = (await response.json().catch(() => null)) as {
    data?: T
    error?: { message?: string; code?: string }
  } | null
  if (!response.ok) {
    throw new AccountLinkError(
      response.status,
      envelope?.error?.message ?? `request failed: HTTP ${response.status}`,
      envelope?.error?.code,
      retrySeconds(response.headers.get('retry-after'))
    )
  }
  return (envelope?.data ?? ({} as T)) as T
}

/** Fetch the session state without treating a 401 as a failure: an invite
 *  link can be opened either signed out or as the existing user it belongs to. */
export async function currentConsoleSession(): Promise<{
  principal?: { kind: 'admin' | 'member'; login: string }
  secondFactorRequired?: boolean
} | null> {
  try {
    const response = await fetch('/api/v1/auth/session', {
      credentials: 'same-origin',
      referrerPolicy: 'no-referrer',
    })
    if (!response.ok) return null
    const envelope = (await response.json().catch(() => null)) as {
      data?: {
        principal?: { kind: 'admin' | 'member'; login: string }
        secondFactorRequired?: boolean
      }
    } | null
    return envelope?.data ?? null
  } catch {
    return null
  }
}

/** The link handed to an operator. Prefer the plane's configured public URL;
 *  when the installation has none, the console origin the admin is using is
 *  the useful hand-over form of the relative path. The value is returned for
 *  one-time display only and is not persisted. */
export function presentAccountLink(link: IssuedAccountLink, origin?: string): string {
  if (link.url) return link.url
  if (!link.path.startsWith('/')) return link.path
  const base = origin ?? (typeof window !== 'undefined' ? window.location.origin : '')
  return base ? new URL(link.path, base).toString() : link.path
}

/** Localize the plane's small, stable set of password-policy rejections.
 *  The API has only the shared OF_PASSWORD_WEAK code, so an unfamiliar detail
 *  falls back to one generic localized policy error rather than being echoed
 *  into the page. */
export function passwordProblemText(message: string, t: (key: string) => string): string {
  // The detail is API data rather than page copy. Compare case-insensitively
  // so a capitalization-only upstream copy edit does not lose the specific
  // reason; any real wording change falls back to the generic localized one.
  const detail = message.trim().toLowerCase()
  if (detail === 'use at least 12 characters') return t('accountLinks.error.passwordLength')
  if (detail === 'password is too long') return t('accountLinks.error.passwordTooLong')
  if (detail === 'the password must not contain the login')
    return t('accountLinks.error.passwordContainsLogin')
  if (detail === 'choose a password, not a member credential')
    return t('accountLinks.error.passwordMemberCredential')
  return t('accountLinks.error.passwordWeak')
}
