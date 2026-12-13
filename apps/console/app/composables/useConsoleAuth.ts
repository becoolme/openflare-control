import { ref } from 'vue'
import { safeNext } from '../../server/safeNext.mjs'

/**
 * Console sign-in state. The console server keeps the session token in an
 * HttpOnly cookie; the page only learns who is signed in (`/api/v1/auth/session`)
 * and whether the operator still runs the deprecated Basic-auth mode
 * (`/console-auth/state`).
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
/** The step-up policy requires this principal to set up a second factor
 *  first; until then only the security settings work. */
const enrollmentRequired = ref(false)
const loaded = ref(false)
let loading: Promise<void> | null = null

/** A same-origin path to return to after sign-in, or `/`. One implementation
 *  with the console server, so a crafted `next` cannot leave the console. */
export { safeNext }

export function signInHref(next: string): string {
  const target = safeNext(next)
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
    const body = await readJson<{ data?: { legacyBasicAuth?: boolean } }>(state)
    legacyBasicAuth.value = body?.data?.legacyBasicAuth === true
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
   * End the session on the console server, which is the only place that can
   * clear the HttpOnly cookie. Returns `true` only when the server confirmed
   * the sign-out (`res.ok` and `data.signedOut`): only then is the principal
   * cleared and the browser sent to the sign-in page. On any failure — the
   * request never arrived (offline, timeout, blocked), a non-ok response, or
   * a body that does not confirm the sign-out — the principal is kept, no
   * redirect happens, and the caller must surface that the session is still
   * active and let the operator retry. Presenting a signed-out state here
   * would be a lie: the cookie survives and the next `load()` would restore
   * the still-valid session for whoever uses the browser next.
   */
  async function signOut(): Promise<boolean> {
    let res: Response
    try {
      res = await fetch('/api/v1/auth/sign-out', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'x-openflare-console-request': '1' },
      })
    } catch {
      return false
    }
    const body = await readJson<{ data?: { signedOut?: boolean } }>(res)
    if (!res.ok || body?.data?.signedOut !== true) return false
    principal.value = null
    if (typeof window !== 'undefined') window.location.assign('/sign-in')
    return true
  }

  return { principal, legacyBasicAuth, enrollmentRequired, loaded, refresh, signOut }
}
