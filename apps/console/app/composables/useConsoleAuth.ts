import { ref } from 'vue'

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

const principal = ref<ConsolePrincipal | null>(null)
const legacyBasicAuth = ref(false)
const loaded = ref(false)
let loading: Promise<void> | null = null

/** A same-origin path to return to after sign-in, or `/`. Mirrors the
 *  console server's check so a crafted `next` cannot leave the console. */
export function safeNext(next: unknown): string {
  if (typeof next !== 'string' || !next.startsWith('/')) return '/'
  if (next.startsWith('//') || next.startsWith('/\\')) return '/'
  // eslint-disable-next-line no-control-regex -- reject control characters
  if (/[\\\u0000-\u001f\u007f]/.test(next)) return '/'
  try {
    const parsed = new URL(next, 'http://console.local')
    if (parsed.origin !== 'http://console.local') return '/'
    if (parsed.pathname === '/sign-in') return '/'
    return parsed.pathname + parsed.search + parsed.hash
  } catch {
    return '/'
  }
}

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
      const session = await readJson<{ data?: { principal?: ConsolePrincipal } }>(res)
      principal.value = res.ok ? (session?.data?.principal ?? null) : null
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

  async function signOut() {
    try {
      await fetch('/api/v1/auth/sign-out', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'x-openflare-console-request': '1' },
      })
    } finally {
      principal.value = null
      window.location.assign('/sign-in')
    }
  }

  return { principal, legacyBasicAuth, loaded, refresh, signOut }
}
