/**
 * Calls behind the signed-out account pages: first-run setup, invitations
 * and password resets. The console server relays these routes to the plane
 * without a session (server/session.mjs PUBLIC_ACCOUNT_ROUTES); the one-time
 * token travels in the request body, never in a query string.
 */

import { PASSWORD_MIN_LENGTH, passwordWeakness, type PasswordWeakness } from './passwordStrength'

export { PASSWORD_MIN_LENGTH }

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

/** Whether this installation still waits for its first-run setup. */
export async function setupRequired(fetcher: typeof fetch = fetch): Promise<boolean> {
  const result = await accountCall<{ required?: boolean }>('/api/v1/setup', undefined, fetcher)
  return result.ok && result.data?.required === true
}

const WEAKNESS_MESSAGES: Record<Exclude<PasswordWeakness, 'short'>, string> = {
  long: 'account.error.passwordLong',
  fewCharacters: 'account.error.passwordFewCharacters',
  common: 'account.error.passwordCommon',
  containsLogin: 'account.error.passwordContainsLogin',
  containsEmail: 'account.error.passwordContainsEmail',
}

/** A password the plane would refuse, before asking it: too short, too
 *  common or predictable, or built on the account's login or email. */
export function passwordIssue(
  password: string,
  confirm: string,
  t: Translate,
  context: { login?: string; email?: string } = {}
): string | null {
  const weakness = passwordWeakness(password, context)
  if (weakness === 'short') return t('account.error.passwordShort', { min: PASSWORD_MIN_LENGTH })
  if (weakness) return t(WEAKNESS_MESSAGES[weakness])
  if (password !== confirm) return t('account.error.passwordMismatch')
  return null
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
      return result.message
        ? t('account.error.passwordWeakDetail', { detail: result.message })
        : t('account.error.passwordWeak')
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
