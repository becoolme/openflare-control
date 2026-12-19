import { beforeEach, describe, expect, it, vi } from 'vitest'

const fetchMock = vi.fn()
vi.stubGlobal('fetch', fetchMock)
const assign = vi.fn()
vi.stubGlobal('window', { location: { assign, pathname: '/', search: '', hash: '' } })

const jsonResponse = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  })

/** Load the composable with an active signed-in principal. */
async function signedInAuth(updaterConfigured?: boolean) {
  vi.resetModules()
  fetchMock.mockImplementation(async (url: string) => {
    if (url.includes('/console-auth/state')) {
      return jsonResponse({
        data:
          updaterConfigured === undefined
            ? { legacyBasicAuth: false }
            : { legacyBasicAuth: false, updaterConfigured },
      })
    }
    if (url.includes('/api/v1/auth/session')) {
      return jsonResponse({
        data: { principal: { kind: 'admin', login: 'root' }, secondFactorRequired: false },
      })
    }
    throw new Error(`unexpected fetch: ${url}`)
  })
  const mod = await import('~/composables/useConsoleAuth')
  await mod.useConsoleAuth().refresh()
  return mod.useConsoleAuth()
}

describe('useConsoleAuth signOut', () => {
  beforeEach(() => {
    fetchMock.mockReset()
    assign.mockReset()
    localStorage.clear()
  })

  it('clears the principal and redirects only after a confirmed sign-out', async () => {
    const auth = await signedInAuth()
    expect(auth.principal.value).not.toBeNull()
    fetchMock.mockImplementation(async () => jsonResponse({ data: { signedOut: true } }))

    await expect(auth.signOut()).resolves.toBe(true)
    expect(auth.principal.value).toBeNull()
    expect(assign).toHaveBeenCalledWith('/sign-in')
  })

  it('removes every persisted D1 query history entry on a confirmed sign-out', async () => {
    localStorage.setItem(
      'openflare:d1-history:admin%3Aroot:db-1',
      JSON.stringify(['SELECT secret FROM users'])
    )
    localStorage.setItem('openflare:d1-history:db-2', JSON.stringify(['SELECT 1']))
    localStorage.setItem('openflare-theme', 'dark')
    const auth = await signedInAuth()
    fetchMock.mockImplementation(async () => jsonResponse({ data: { signedOut: true } }))

    await expect(auth.signOut()).resolves.toBe(true)
    expect(Object.keys(localStorage).filter((k) => k.startsWith('openflare:d1-history:'))).toEqual(
      []
    )
    expect(localStorage.getItem('openflare-theme')).toBe('dark')
  })

  it('keeps persisted query history when sign-out is not confirmed', async () => {
    const key = 'openflare:d1-history:admin%3Aroot:db-1'
    localStorage.setItem(key, JSON.stringify(['SELECT secret FROM users']))
    const auth = await signedInAuth()
    fetchMock.mockRejectedValue(new TypeError('network unreachable'))

    await expect(auth.signOut()).resolves.toBe(false)
    expect(localStorage.getItem(key)).toEqual(JSON.stringify(['SELECT secret FROM users']))
  })

  it('keeps the session presented as active when the request never succeeds', async () => {
    const auth = await signedInAuth()
    fetchMock.mockRejectedValue(new TypeError('network unreachable'))

    await expect(auth.signOut()).resolves.toBe(false)
    // The HttpOnly cookie survives an undelivered request, so the UI must
    // not pretend the user is signed out.
    expect(auth.principal.value).not.toBeNull()
    expect(assign).not.toHaveBeenCalled()
  })

  it('exposes updaterConfigured false from the auth state', async () => {
    const auth = await signedInAuth(false)
    expect(auth.updaterConfigured.value).toBe(false)
  })

  it('exposes updaterConfigured true from the auth state', async () => {
    const auth = await signedInAuth(true)
    expect(auth.updaterConfigured.value).toBe(true)
  })

  it('leaves updaterConfigured unknown when the payload omits it', async () => {
    const auth = await signedInAuth()
    expect(auth.updaterConfigured.value).toBeNull()
  })

  it('keeps the session presented as active on an error response', async () => {
    const auth = await signedInAuth()
    fetchMock.mockImplementation(async () => jsonResponse({ error: { code: 'INTERNAL' } }, 500))

    await expect(auth.signOut()).resolves.toBe(false)
    expect(auth.principal.value).not.toBeNull()
    expect(assign).not.toHaveBeenCalled()
  })

  it('keeps the session presented as active when signedOut is not confirmed', async () => {
    const auth = await signedInAuth()
    fetchMock.mockImplementation(async () => jsonResponse({ data: {} }))

    await expect(auth.signOut()).resolves.toBe(false)
    expect(auth.principal.value).not.toBeNull()
    expect(assign).not.toHaveBeenCalled()
  })
})
