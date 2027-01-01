/**
 * Calls behind the signed-out account pages: first-run setup, invitations
 * and password resets. The console server relays these routes to the plane
 * without a session (server/session.mjs PUBLIC_ACCOUNT_ROUTES); the one-time
 * token travels in the request body, never in a query string.
 */

import { PASSWORD_MIN_LENGTH, passwordWeakness, type PasswordWeakness } from './passwordStrength'

export interface AccountResult<T> {
  ok: boolean
  status: number
  data?: T
  code?: string
  message?: string
  retryAfter?: string | null
}

type Translate = (key: string, params?: Record<string, string | number>) => string

/** One relayed account call. Network failures come back as status 0. */
export async function accountCall<T>(
  path: string,
  body?: unknown,
  fetcher: typeof fetch = fetch
): Promise<AccountResult<T>> {
  try {
    const res = await fetcher(path, {
      method: body === undefined ? 'GET' : 'POST',
      credentials: 'same-origin',
      headers:
        body === undefined
          ? { accept: 'application/json' }
          : { 'content-type': 'application/json', 'x-openflare-console-request': '1' },
      body: body === undefined ? undefined : JSON.stringify(body),
    })
    const parsed = (await res.json().catch(() => null)) as {
      data?: T
      error?: { code?: string; message?: string }
    } | null
    return {
      ok: res.ok,
      status: res.status,
      data: parsed?.data ?? undefined,
      code: parsed?.error?.code,
      message: parsed?.error?.message,
      retryAfter: res.headers.get('retry-after'),
    }
  } catch {
    return { ok: false, status: 0 }
  }
}

export interface SetupRequiredCheck {
  state: 'required' | 'closed' | 'error'
  status: number
  message?: string
  retryAfterSeconds?: number
}

/** Check first-run setup without collapsing a relay failure into “closed”. */
export async function checkSetupRequired(
  fetcher: typeof fetch = fetch
): Promise<SetupRequiredCheck> {
  const result = await accountCall<{ required?: boolean }>('/api/v1/setup', undefined, fetcher)
  if (result.ok)
    return { state: result.data?.required === true ? 'required' : 'closed', status: result.status }
  const retryAfter = Number(result.retryAfter)
  return {
    state: 'error',
    status: result.status,
    message: result.message,
    retryAfterSeconds: Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter : undefined,
  }
}

/** Whether this installation still waits for its first-run setup. */
export async function setupRequired(fetcher: typeof fetch = fetch): Promise<boolean> {
  return (await checkSetupRequired(fetcher)).state === 'required'
}

const WEAKNESS_MESSAGES: Record<Exclude<PasswordWeakness, 'short'>, string> = {
  long: 'account.error.passwordLong',
  fewCharacters: 'account.error.passwordFewCharacters',
  common: 'account.error.passwordCommon',
  containsLogin: 'account.error.passwordContainsLogin',
  containsEmail: 'account.error.passwordContainsEmail',
}

export interface PasswordFieldIssue {
  message: string
  fields: ('password' | 'confirm')[]
}

/** A password the plane would refuse, before asking it: too short, too
 *  common or predictable, or built on the account's login or email. Password
 *  policy belongs to the password control; a confirmation mismatch belongs
 *  to both controls so focus and screen readers can find either one. */
export function passwordFieldIssue(
  password: string,
  confirm: string,
  t: Translate,
  context: { login?: string; email?: string } = {}
): PasswordFieldIssue | null {
  const weakness = passwordWeakness(password, context)
  if (weakness === 'short') {
    return {
      message: t('account.error.passwordShort', { min: PASSWORD_MIN_LENGTH }),
      fields: ['password'],
    }
  }
  if (weakness) return { message: t(WEAKNESS_MESSAGES[weakness]), fields: ['password'] }
  if (password !== confirm) {
    return { message: t('account.error.passwordMismatch'), fields: ['password', 'confirm'] }
  }
  return null
}

/** The message-only form used by older callers and tests. */
export function passwordIssue(
  password: string,
  confirm: string,
  t: Translate,
  context: { login?: string; email?: string } = {}
): string | null {
  return passwordFieldIssue(password, confirm, t, context)?.message ?? null
}

/** The plane's password-policy details (apps/plane/src/auth/passwordStrength.ts
 *  MESSAGES), lowercased. The API only has the shared OF_PASSWORD_WEAK code. */
const PLANE_PASSWORD_DETAILS: Record<string, PasswordWeakness> = {
  [`use at least ${PASSWORD_MIN_LENGTH} characters`]: 'short',
  'password is too long': 'long',
  'use more different characters': 'fewCharacters',
  'this password is too common or predictable; use a longer phrase that is hard to guess': 'common',
  'the password must not contain the login': 'containsLogin',
  'the password must not contain the email address': 'containsEmail',
}

/** Localize a plane password-policy rejection. An unfamiliar detail falls
 *  back to one generic localized message instead of echoing plane copy into
 *  the page. Case-insensitive, so a capitalization-only upstream edit keeps
 *  the specific reason. */
export function passwordProblemText(message: string, t: Translate): string {
  const weakness = PLANE_PASSWORD_DETAILS[message.trim().toLowerCase()]
  if (weakness === 'short') return t('account.error.passwordShort', { min: PASSWORD_MIN_LENGTH })
  if (weakness) return t(WEAKNESS_MESSAGES[weakness])
  return t('account.error.passwordWeak')
}

/** The message for a failed account call. */
export function accountError(result: AccountResult<unknown>, t: Translate): string {
  if (result.status === 0) return t('signIn.error.consoleUnreachable')
  if (result.status === 429) {
    const seconds = Number(result.retryAfter)
    return Number.isFinite(seconds) && seconds > 0
      ? t('signIn.error.tooManySeconds', { seconds })
      : t('signIn.error.tooMany')
  }
  switch (result.code) {
    case 'OF_SETUP_TOKEN_INVALID':
      return t('account.error.setupTokenInvalid')
    case 'OF_SETUP_CLOSED':
      return t('account.error.setupClosed')
    case 'OF_INVITE_INVALID':
      return t('account.error.inviteInvalid')
    case 'OF_INVITE_EMAIL_MISMATCH':
      return t('account.error.inviteEmailMismatch')
    case 'OF_INVITE_NOTHING_TO_ADD':
      return t('account.error.inviteNothingToAdd')
    case 'OF_PASSWORD_RESET_INVALID':
      return t('account.error.resetInvalid')
    case 'OF_USER_EXISTS':
      return t('account.error.loginTaken')
    case 'OF_USER_EMAIL_TAKEN':
      return t('account.error.emailTaken')
    case 'OF_TEAM_EXISTS':
      return t('account.error.teamTaken')
    case 'OF_PASSWORD_WEAK':
      return passwordProblemText(result.message ?? '', t)
    case 'OF_CONSOLE_INSECURE_ORIGIN':
      return t('account.error.insecureOrigin')
  }
  if (result.status === 400) return t('account.error.invalid')
  if (result.status === 502 || result.status === 503) return t('signIn.error.unreachablePlane')
  return t('account.error.generic')
}

/** Sign in after an account was created, so the page can go straight in.
 *  Returns false when it did not work; the page then links to sign-in. */
export async function signInAfter(
  login: string,
  password: string,
  fetcher: typeof fetch = fetch
): Promise<{ ok: boolean; secondFactorRequired?: boolean; kind?: string }> {
  try {
    const res = await fetcher('/api/v1/auth/sign-in', {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'content-type': 'application/json', 'x-openflare-console-request': '1' },
      body: JSON.stringify({ login, password }),
    })
    if (res.status !== 201) return { ok: false }
    const body = (await res.json().catch(() => null)) as {
      data?: { secondFactorRequired?: boolean; principal?: { kind?: string } }
    } | null
    return {
      ok: true,
      secondFactorRequired: body?.data?.secondFactorRequired === true,
      kind: body?.data?.principal?.kind,
    }
  } catch {
    return { ok: false }
  }
}

/** A console user as `GET /api/v1/users` lists it (apps/plane/src/admin/users.ts mapUser). */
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

/** An invitation as `GET /api/v1/invites` lists it (apps/plane/src/admin/invites.ts mapInvite). */
export interface InviteInfo {
  id: string
  email: string
  platformRole: 'admin' | 'member'
  teamId: string | null
  teamRole: 'deployer' | 'owner' | 'viewer' | null
  status: 'pending' | 'accepted' | 'revoked' | 'expired' | string
  createdBy: string
  createdAt: string | null
  expiresAt: string | null
  acceptedBy: string | null
  acceptedAt: string | null
  revokedAt: string | null
}

/** A freshly minted invitation or admin reset link. `url` is null when the
 *  plane has no public console origin configured; `path` is always set. */
export interface IssuedAccountLink {
  token?: string
  url: string | null
  path: string
  expiresAt?: string | null
  emailSent?: boolean
}

/** The link handed to an operator. Prefer the plane's configured public URL;
 *  without one, the console origin the admin is using turns the relative
 *  path into something that can be handed over. For one-time display only:
 *  never persisted. */
export function presentAccountLink(link: IssuedAccountLink, origin?: string): string {
  if (link.url) return link.url
  if (!link.path.startsWith('/')) return link.path
  const base = origin ?? (typeof window !== 'undefined' ? window.location.origin : '')
  return base ? new URL(link.path, base).toString() : link.path
}
