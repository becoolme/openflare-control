import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

/**
 * Regression tests for the sign-out false-success path: the composable used
 * to clear the principal and redirect to /sign-in in a `finally` block,
 * whatever the sign-out request returned. When the request never reached the
 * console server (offline, timeout, blocked), the HttpOnly session cookie
 * survived and the next session load restored the still-valid session for
 * the next person at the browser. Sign-out may only present a signed-out
 * state after the server confirms it (`res.ok` and `data.signedOut`).
 */

const assign = vi.fn()
const fetchMock = vi.fn()

type SignOutResponse =
  | { kind: 'ok' }
  | { kind: 'http-error'; status: number }
  | { kind: 'unconfirmed' }
  | { kind: 'non-json' }
  | { kind: 'network-error' }

function jsonResponse(ok: boolean, status: number, body: unknown): Response {
  return {
    ok,
    status,
    json: async () => body,
  } as Response
}

/** Route the console-auth reads to a signed-in admin; sign-out per `outcome`. */
function primeFetches(outcome: SignOutResponse) {
  fetchMock.mockImplementation(async (url: string) => {
    if (url === '/console-auth/state') {
      return jsonResponse(true, 200, { data: { legacyBasicAuth: false } })
    }
    if (url === '/api/v1/auth/session') {
      return jsonResponse(true, 200, {
        data: { principal: { kind: 'admin', login: 'admin' } },
      })
    }
    if (url === '/api/v1/auth/sign-out') {
      switch (outcome.kind) {
        case 'ok':
          return jsonResponse(true, 200, { data: { signedOut: true } })
        case 'http-error':
          return jsonResponse(false, outcome.status, {
            data: null,
            error: { code: 'PLANE_UNAVAILABLE', message: 'the control plane is unreachable' },
          })
        case 'unconfirmed':
          return jsonResponse(true, 200, { data: { signedOut: false } })
        case 'non-json':
          return {
            ok: true,
            status: 200,
            json: async () => {
              throw new SyntaxError('not json')
            },
          } as Response
        case 'network-error':
          throw new TypeError('fetch failed')
      }
    }
    throw new Error(`unexpected fetch: ${url}`)
  })
}

/** A fresh composable module (its principal is module state) signed in as admin. */
async function signedInAuth(outcome: SignOutResponse) {
  vi.resetModules()
  primeFetches(outcome)
  const { useConsoleAuth } = await import('~/composables/useConsoleAuth')
  const auth = useConsoleAuth()
  await auth.refresh()
  expect(auth.principal.value).toEqual({ kind: 'admin', login: 'admin' })
  fetchMock.mockClear()
  return auth
}

beforeEach(() => {
  assign.mockReset()
  fetchMock.mockReset()
  vi.stubGlobal('fetch', fetchMock)
  vi.stubGlobal('location', { pathname: '/workers', search: '', hash: '', assign })
})

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('useConsoleAuth signOut', () => {
  it('keeps the session presented as active when the request never reaches the server', async () => {
    const auth = await signedInAuth({ kind: 'network-error' })

    await expect(auth.signOut()).resolves.toBe(false)

    expect(fetchMock).toHaveBeenCalledWith('/api/v1/auth/sign-out', {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'x-openflare-console-request': '1' },
    })
    expect(auth.principal.value).toEqual({ kind: 'admin', login: 'admin' })
    expect(assign).not.toHaveBeenCalled()
  })

  it('keeps the session presented as active on a non-ok response', async () => {
    const auth = await signedInAuth({ kind: 'http-error', status: 502 })

    await expect(auth.signOut()).resolves.toBe(false)

    expect(auth.principal.value).toEqual({ kind: 'admin', login: 'admin' })
    expect(assign).not.toHaveBeenCalled()
  })

  it('keeps the session presented as active when the response does not confirm sign-out', async () => {
    for (const outcome of [{ kind: 'unconfirmed' }, { kind: 'non-json' }] as const) {
      const auth = await signedInAuth(outcome)

      await expect(auth.signOut()).resolves.toBe(false)

      expect(auth.principal.value).toEqual({ kind: 'admin', login: 'admin' })
      expect(assign).not.toHaveBeenCalled()
    }
  })

  it('clears the principal and redirects only after a confirmed sign-out', async () => {
    const auth = await signedInAuth({ kind: 'ok' })

    await expect(auth.signOut()).resolves.toBe(true)

    expect(auth.principal.value).toBeNull()
    expect(assign).toHaveBeenCalledTimes(1)
    expect(assign).toHaveBeenCalledWith('/sign-in')
  })

  it('lets the operator retry after a failed sign-out', async () => {
    const auth = await signedInAuth({ kind: 'network-error' })
    await expect(auth.signOut()).resolves.toBe(false)
    expect(auth.principal.value).not.toBeNull()

    primeFetches({ kind: 'ok' })
    await expect(auth.signOut()).resolves.toBe(true)

    expect(auth.principal.value).toBeNull()
    expect(assign).toHaveBeenCalledWith('/sign-in')
  })
})
