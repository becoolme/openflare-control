import { ref } from 'vue'
import { safeNext } from '../../server/safeNext.mjs'
import { clearD1History } from '~/utils/d1History'

/**
 * Console sign-in state. The console server keeps the session token in an
 * HttpOnly cookie; the page only learns who is signed in (`/api/v1/auth/session`)
 * and whether the operator still runs the deprecated Basic-auth mode
 * (`/console-auth/state`). That same payload reports whether the in-panel
 * updater profile is configured, so the shell can skip its update polling
 * on installs that never opted in.
 */
export interface ConsolePrincipal {
  kind: 'admin' | 'member'
  login: string
}

export interface ConsoleSessionInfo {
  id: string
  current: boolean
  aal: number
  createdAt: string | null
  lastSeenAt: string | null
  expiresAt: string | null
  idleExpiresAt: string | null
  ip: string | null
  userAgent: string | null
}

/** Error codes that mean "this browser is not signed in (any more)". */
export const SESSION_ENDED_CODES = new Set(['OF_SESSION_REQUIRED', 'OF_SESSION_INVALID'])

/** The session holds only the password step; the second factor is owed. */
export const SECOND_FACTOR_REQUIRED_CODE = 'OF_SECOND_FACTOR_REQUIRED'

const principal = ref<ConsolePrincipal | null>(null)
const legacyBasicAuth = ref(false)
/** Whether the updater profile is configured (`null` until the auth state
 *  has loaded, or when the response did not say). Consumers skip passive
 *  `/api/update/*` polling only on an explicit `false`, so an older console
 *  server or a failed load keeps the previous poll-and-catch behaviour. */
const updaterConfigured = ref<boolean | null>(null)
/** The step-up policy requires this principal to set up a second factor
 *  first; until then only the security settings work. */
const enrollmentRequired = ref(false)
const loaded = ref(false)
let loading: Promise<void> | null = null

/** A same-origin path to return to after sign-in, or `/`. One implementation
 *  with the console server, so a crafted `next` cannot leave the console. */
export { safeNext }

function accountLinkBearerSpelling(value: string): boolean {
  let path = value.split('?')[0] ?? ''
  try {
    // Match the server's redirect scrubber even when the namespace itself is
    // percent-encoded (`/%69nvite/<token>`). This decoding is only for the
    // bearer-path test; the original `next` is what safeNext evaluates below.
    path = decodeURIComponent(path).replace(/\/+/g, '/')
  } catch {
    // Malformed encoding cannot make the plain-text namespace safer; test
    // the raw path below.
  }
  return /^\/(?:invite|reset-password)(?:\/|$)/i.test(path)
}

export function signInHref(next: string): string {
  // Never copy an account-link bearer token into a second URL, even when an
  // API failure asks for a session while such a page is open.
  const target = safeNext(next)
  // Dot segments can make a non-public spelling collapse into the bearer
  // namespace inside safeNext, so test the normalized target as well.
  if (
    accountLinkBearerSpelling(next.split('?')[0] ?? '') ||
    accountLinkBearerSpelling(target.split('?')[0] ?? '')
  )
    return '/sign-in'
  return target === '/' ? '/sign-in' : `/sign-in?next=${encodeURIComponent(target)}`
}

/** Send the browser to the sign-in page, keeping where it was. */
export function redirectToSignIn() {
  if (typeof window === 'undefined') return
  const { pathname, search, hash } = window.location
  if (pathname === '/sign-in' || pathname === '/sign-in/') return
  window.location.assign(signInHref(pathname + search + hash))
}

async function readJson<T>(response: Response): Promise<T | null> {
  try {
    return (await response.json()) as T
  } catch {
    return null
  }
}

async function load() {
  try {
    const state = await fetch('/console-auth/state', { credentials: 'same-origin' })
    const body = await readJson<{
      data?: { legacyBasicAuth?: boolean; updaterConfigured?: boolean }
    }>(state)
    legacyBasicAuth.value = body?.data?.legacyBasicAuth === true
    updaterConfigured.value =
      typeof body?.data?.updaterConfigured === 'boolean' ? body.data.updaterConfigured : null
    if (!legacyBasicAuth.value) {
      const res = await fetch('/api/v1/auth/session', { credentials: 'same-origin' })
      const session = await readJson<{
        data?: {
          principal?: ConsolePrincipal
          secondFactorRequired?: boolean
          enrollmentRequired?: boolean
        }
      }>(res)
      enrollmentRequired.value = res.ok && session?.data?.enrollmentRequired === true
      principal.value =
        res.ok && !session?.data?.secondFactorRequired ? (session?.data?.principal ?? null) : null
    }
  } catch {
    principal.value = null
  } finally {
    loaded.value = true
  }
}

export function useConsoleAuth() {
  function refresh() {
    loading ??= load().finally(() => {
      loading = null
    })
    return loading
  }

  /**
   * End the session and send the browser to sign-in — but only once the
   * server confirms it. The session cookie is HttpOnly, so the page cannot
   * clear it itself: when the request never reaches the console server
   * (offline, timeout, a blocked or failed response) the cookie survives and
   * the next load() would silently restore the session. Presenting a
   * signed-out state anyway would leave the next person at this browser
   * signed in as the previous user, so a failure keeps the session presented
   * as active and reports `false` for the caller to surface.
   */
  async function signOut(): Promise<boolean> {
    try {
      const res = await fetch('/api/v1/auth/sign-out', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'x-openflare-console-request': '1' },
      })
      const body = await readJson<{ data?: { signedOut?: boolean } }>(res)
      if (!res.ok || body?.data?.signedOut !== true) return false
    } catch {
      return false
    }
    principal.value = null
    clearD1History()
    window.location.assign('/sign-in')
    return true
  }

  return {
    principal,
    legacyBasicAuth,
    updaterConfigured,
    enrollmentRequired,
    loaded,
    refresh,
    signOut,
  }
}
