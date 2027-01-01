// @vitest-environment node
import { describe, expect, it } from 'vitest'
import {
  accountLinkBearerPath,
  accountLinkPage,
  canonicalPath,
  clearPasskeyPendingCookies,
  clearSessionCookies,
  clientIp,
  cookieMode,
  isLoopbackHost,
  memberPage,
  parseCookies,
  passkeyPendingCookie,
  publicStatic,
  readPasskeyPendingId,
  readSessionToken,
  safeNext,
  sessionCookie,
  signInLocation,
  // @ts-expect-error — plain .mjs module, no types
} from '../server/session.mjs'
import { safeNext as sharedSafeNext } from '../server/safeNext.mjs'
import { safeNext as clientSafeNext, signInHref } from '~/composables/useConsoleAuth'

const TOKEN = 'ofs_' + 'a'.repeat(64)
const OTHER = 'ofs_' + 'b'.repeat(64)

type FakeReq = {
  headers: Record<string, string>
  socket: { encrypted?: boolean; remoteAddress?: string }
}
const req = (headers: Record<string, string> = {}, socket: FakeReq['socket'] = {}): FakeReq => ({
  headers,
  socket,
})

describe('session cookies', () => {
  it('reads only the cookie the request mode allows', () => {
    // Local (plain-HTTP loopback): of_session; an untossable __Host- one wins.
    expect(readSessionToken(`of_session=${TOKEN}`, 'local')).toBe(TOKEN)
    expect(readSessionToken(`a=1; __Host-of_session=${TOKEN}`, 'local')).toBe(TOKEN)
    expect(readSessionToken(`of_session=${OTHER}; __Host-of_session=${TOKEN}`, 'local')).toBe(TOKEN)
    expect(readSessionToken('of_session=ofs_short', 'local')).toBeNull()
    expect(readSessionToken('of_session=ofm_' + 'a'.repeat(64), 'local')).toBeNull()
    expect(readSessionToken(undefined, 'local')).toBeNull()
    expect(parseCookies('=x; a=1; a=2; b').get('a')).toBe('1')
  })

  it('never falls back to a tossable of_session cookie in secure mode', () => {
    expect(readSessionToken(`__Host-of_session=${TOKEN}`, 'secure')).toBe(TOKEN)
    expect(readSessionToken(`of_session=${OTHER}`, 'secure')).toBeNull()
    expect(readSessionToken(`of_session=${OTHER}; __Host-of_session=bad`, 'secure')).toBeNull()
    expect(readSessionToken(`of_session=${OTHER}`, null)).toBeNull()
    expect(readSessionToken(`of_session=${OTHER}`, undefined)).toBeNull()
  })

  it('issues a __Host- cookie over HTTPS and a non-Secure one only for local HTTP', () => {
    expect(sessionCookie('secure', TOKEN, 3600)).toBe(
      `__Host-of_session=${TOKEN}; Path=/; Max-Age=3600; HttpOnly; SameSite=Strict; Secure`
    )
    expect(sessionCookie('local', TOKEN, 12.7)).toBe(
      `of_session=${TOKEN}; Path=/; Max-Age=12; HttpOnly; SameSite=Strict`
    )
    expect(sessionCookie('secure', TOKEN, -5)).toContain('Max-Age=0')
    expect(clearSessionCookies('secure')).toHaveLength(2)
    expect(clearSessionCookies('secure')[0]).toMatch(/^__Host-of_session=; .*Secure$/)
    expect(clearSessionCookies('local')).toEqual([
      'of_session=; Path=/; Max-Age=0; HttpOnly; SameSite=Strict',
    ])
  })
})

describe('request classification', () => {
  it('only trusts X-Forwarded-Proto behind a trusted proxy', () => {
    const viaProxy = req({ host: 'console.example', 'x-forwarded-proto': 'https' })
    expect(cookieMode(viaProxy, true)).toBe('secure')
    expect(cookieMode(viaProxy, false)).toBeNull()
    expect(cookieMode(req({ host: 'console.example' }, { encrypted: true }), false)).toBe('secure')
    expect(
      cookieMode(req({ host: 'console.example', 'x-forwarded-proto': 'http' }), true)
    ).toBeNull()
  })

  it('falls back to the local cookie for loopback hosts only', () => {
    for (const host of [
      'localhost',
      'localhost:3000',
      'app.localhost',
      '127.0.0.1:8080',
      '[::1]:80',
      '::1',
    ])
      expect(isLoopbackHost(host)).toBe(true)
    for (const host of [
      '',
      'example.com',
      '10.0.0.1',
      '128.0.0.1',
      'localhost.example.com',
      '[::2]',
    ])
      expect(isLoopbackHost(host)).toBe(false)
    expect(cookieMode(req({ host: '127.0.0.1:3000' }), false)).toBe('local')
    expect(cookieMode(req({ host: '192.0.2.10:3000' }), false)).toBeNull()
  })

  it('does not trust a loopback Host alone: the Origin must be loopback http too', () => {
    // Browser dev on loopback keeps the local cookie.
    expect(
      cookieMode(req({ host: 'localhost:8788', origin: 'http://localhost:8788' }), false)
    ).toBe('local')
    expect(
      cookieMode(req({ host: '127.0.0.1:8788', origin: 'http://127.0.0.1:3000' }), false)
    ).toBe('local')
    expect(cookieMode(req({ host: '[::1]:8788', origin: 'http://[::1]:8788' }), false)).toBe(
      'local'
    )
    // A TLS proxy forwarding `Host: localhost` without CONSOLE_TRUST_PROXY:
    // the browser is on https, so the cookie must be Secure.
    expect(
      cookieMode(req({ host: 'localhost:8788', origin: 'https://console.example' }), false)
    ).toBe('secure')
    expect(
      cookieMode(req({ host: 'console.example', origin: 'https://console.example' }), false)
    ).toBe('secure')
    // A plain-HTTP proxy forwarding a loopback Host for a remote browser.
    expect(
      cookieMode(req({ host: 'localhost:8788', origin: 'http://console.example' }), false)
    ).toBeNull()
    expect(cookieMode(req({ host: 'localhost:8788', origin: 'null' }), false)).toBeNull()
    expect(
      cookieMode(req({ host: 'localhost:8788', origin: 'http://192.0.2.10:8788' }), false)
    ).toBeNull()
  })

  it('takes the client address from the socket, or the last proxy hop when trusted', () => {
    const r = req(
      { 'x-forwarded-for': '198.51.100.7, 203.0.113.4' },
      { remoteAddress: '::ffff:10.0.0.2' }
    )
    expect(clientIp(r, false)).toBe('10.0.0.2')
    expect(clientIp(r, true)).toBe('203.0.113.4')
    expect(clientIp(req({ 'x-forwarded-for': 'not-an-ip' }, { remoteAddress: '::1' }), true)).toBe(
      '::1'
    )
  })

  it('trusts CF-Connecting-IP only when the last hop is a Cloudflare edge address', () => {
    // 104.16.0.0/13 is a published Cloudflare range: the edge appends
    // itself as the last hop, and Cloudflare overwrote CF-Connecting-IP
    // with the real visitor address on the way in.
    expect(
      clientIp(
        req(
          { 'x-forwarded-for': '198.51.100.7, 104.16.5.5', 'cf-connecting-ip': '198.51.100.7' },
          { remoteAddress: '10.0.0.2' }
        ),
        true
      )
    ).toBe('198.51.100.7')
    // IPv6 edge (2606:4700::/32) behaves the same way.
    expect(
      clientIp(
        req(
          { 'x-forwarded-for': '2001:db8::1, 2606:4700::1', 'cf-connecting-ip': '2001:db8::1' },
          { remoteAddress: '10.0.0.2' }
        ),
        true
      )
    ).toBe('2001:db8::1')
    // Last hop outside Cloudflare ranges: the header is client-controlled
    // here and must be ignored (the spoofed value must not win).
    expect(
      clientIp(
        req(
          { 'x-forwarded-for': '203.0.113.4', 'cf-connecting-ip': '198.51.100.7' },
          { remoteAddress: '10.0.0.2' }
        ),
        true
      )
    ).toBe('203.0.113.4')
    // No trusted proxy: the header is never consulted.
    expect(
      clientIp(
        req(
          { 'x-forwarded-for': '198.51.100.7, 104.16.5.5', 'cf-connecting-ip': '198.51.100.7' },
          { remoteAddress: '10.0.0.2' }
        ),
        false
      )
    ).toBe('10.0.0.2')
    // Edge hop present but the CF header is not a valid address: fall back.
    expect(
      clientIp(
        req(
          { 'x-forwarded-for': '198.51.100.7, 104.16.5.5', 'cf-connecting-ip': 'not-an-ip' },
          { remoteAddress: '10.0.0.2' }
        ),
        true
      )
    ).toBe('104.16.5.5')
  })
})

describe('auth route recognition', () => {
  it('canonicalizes the path the way the plane routes it', () => {
    expect(canonicalPath('/api/v1/auth/sign-in')).toBe('/api/v1/auth/sign-in')
    expect(canonicalPath('/api/v1/auth/sign%2Din')).toBe('/api/v1/auth/sign-in')
    expect(canonicalPath('/api/v1/auth/sign%2din')).toBe('/api/v1/auth/sign-in')
    expect(canonicalPath('/api/v1/auth/%73ign-in')).toBe('/api/v1/auth/sign-in')
    expect(canonicalPath('/api/v1//auth/sign-in/')).toBe('/api/v1/auth/sign-in')
    expect(canonicalPath('/API/v1/Auth/Sign-In')).toBe('/api/v1/auth/sign-in')
    expect(canonicalPath('/')).toBe('/')
    expect(canonicalPath('/%E0%A4%A')).toBeNull()
  })
})

describe('redirect targets', () => {
  it('keeps same-origin paths and rejects everything else', () => {
    for (const fn of [safeNext, clientSafeNext, sharedSafeNext]) {
      expect(fn('/workers?team=a#x')).toBe('/workers?team=a#x')
      expect(fn('//evil.example/')).toBe('/')
      expect(fn('/\\evil.example')).toBe('/')
      expect(fn('https://evil.example/')).toBe('/')
      expect(fn('/a\nb')).toBe('/')
      expect(fn('/sign-in?next=/x')).toBe('/')
      expect(fn(undefined)).toBe('/')
    }
    // The browser and the server share one implementation.
    expect(clientSafeNext).toBe(sharedSafeNext)
    expect(safeNext).toBe(sharedSafeNext)
  })

  it('rejects paths that normalize to a protocol-relative URL (open redirect)', () => {
    for (const fn of [safeNext, clientSafeNext]) {
      for (const evil of [
        '/.//evil.example',
        '/a/..//evil.example',
        '/%2e//evil.example',
        '/%2E%2E//evil.example',
        '/x/%2e%2e//evil.example/path',
        '/./%2e//evil.example',
      ])
        expect(fn(evil), evil).toBe('/')
      expect(fn('/./workers')).toBe('/workers')
      expect(fn('/a/../workers?x=1')).toBe('/workers?x=1')
    }
    expect(signInLocation('/.//evil.example')).toBe('/sign-in')
    expect(signInHref('/%2e//evil.example')).toBe('/sign-in')
    expect(signInLocation('/workers')).toBe('/sign-in?next=%2Fworkers')
    expect(signInLocation('/')).toBe('/sign-in')
    expect(signInHref('/d1?x=1')).toBe('/sign-in?next=%2Fd1%3Fx%3D1')
  })

  it('lets members load only their workspace, and serves the sign-in page and bundle publicly', () => {
    expect(memberPage('/workspace')).toBe(true)
    expect(memberPage('/settings')).toBe(false)
    expect(publicStatic('/sign-in')).toBe(true)
    expect(publicStatic('/_nuxt/entry.js')).toBe(true)
    expect(publicStatic('/settings')).toBe(false)
    expect(publicStatic('/api/v1/cells')).toBe(false)
  })

  it('recognizes account-link pages and the account-link namespace', () => {
    const invite = 'ofi_' + 'c'.repeat(64)
    const reset = 'ofr_' + 'd'.repeat(64)
    expect(accountLinkPage(`/invite/${invite}`)).toBe(true)
    expect(accountLinkPage(`/invite/${invite}/`)).toBe(true)
    expect(accountLinkPage(`/reset-password/${reset}`)).toBe(true)
    expect(accountLinkPage(`/invite/${invite.toUpperCase()}`)).toBe(true)
    expect(accountLinkPage('/invite/ofi_short')).toBe(true)
    expect(accountLinkPage(`/%69nvite/${invite}`)).toBe(true)
    expect(accountLinkPage(`/invite/${invite.replace('c', '%63')}`)).toBe(true)
    expect(accountLinkPage(`/invite/${invite}%2fextra`)).toBe(false)
    expect(accountLinkPage(`/invite/${invite}/extra`)).toBe(false)
    expect(publicStatic(`/invite/${invite}`)).toBe(true)
    expect(publicStatic(`/reset-password/${reset}`)).toBe(true)

    // Setup and asking for a reset link stay public; other paths do not.
    expect(publicStatic('/setup')).toBe(true)
    expect(publicStatic('/forgot-password')).toBe(true)
    expect(publicStatic('/setup/x')).toBe(false)
    expect(publicStatic(`/invite/${invite}/extra`)).toBe(false)

    expect(accountLinkBearerPath(`/invite/${invite}/extra`)).toBe(true)
    expect(accountLinkBearerPath(`/%69nvite/${invite}`)).toBe(true)
    expect(accountLinkBearerPath(`//reset-password/${reset}`)).toBe(true)
    expect(accountLinkBearerPath('/invites')).toBe(false)
    expect(accountLinkBearerPath('/settings')).toBe(false)
  })

  it('never copies an account-link path into a sign-in next target', () => {
    const invite = 'ofi_' + 'e'.repeat(64)
    expect(signInLocation(`/invite/${invite}/extra`)).toBe('/sign-in')
    expect(signInLocation(`/reset-password/${invite}`)).toBe('/sign-in')
    expect(signInHref(`/invite/${invite}`)).toBe('/sign-in')
    expect(signInHref(`/reset-password/${invite}/extra?x=1`)).toBe('/sign-in')
    expect(signInLocation(`/%69nvite/${invite}`)).toBe('/sign-in')
    expect(signInLocation(`/%2freset-password/${invite}`)).toBe('/sign-in')
    expect(signInHref(`/%69nvite/${invite}`)).toBe('/sign-in')
    expect(signInHref(`/%2freset-password/${invite}/extra?x=1`)).toBe('/sign-in')
    expect(signInLocation(`/a/../invite/${invite}`)).toBe('/sign-in')
    expect(signInLocation(`/a/%2e%2e/reset-password/${invite}`)).toBe('/sign-in')
    expect(signInHref(`/a/../invite/${invite}`)).toBe('/sign-in')
    expect(signInHref(`/a/%2e%2e/reset-password/${invite}?x=1`)).toBe('/sign-in')
    expect(signInLocation('/settings')).toBe('/sign-in?next=%2Fsettings')
  })
})

describe('passwordless sign-in pending cookie', () => {
  const PENDING = 'ofpp_' + 'e'.repeat(64)

  it('reads only a well-formed pending id, with the session cookie tossing rules', () => {
    expect(readPasskeyPendingId(`of_passkey_signin=${PENDING}`, 'local')).toBe(PENDING)
    expect(readPasskeyPendingId(`__Host-of_passkey_signin=${PENDING}`, 'local')).toBe(PENDING)
    // Over HTTPS only the __Host- cookie counts: a plain one may be planted.
    expect(readPasskeyPendingId(`of_passkey_signin=${PENDING}`, 'secure')).toBeNull()
    expect(readPasskeyPendingId(`__Host-of_passkey_signin=${PENDING}`, 'secure')).toBe(PENDING)
    expect(readPasskeyPendingId('of_passkey_signin=ofpp_short', 'local')).toBeNull()
    expect(readPasskeyPendingId(`of_passkey_signin=${TOKEN}`, 'local')).toBeNull()
    expect(readPasskeyPendingId(undefined, 'local')).toBeNull()
  })

  it('sets an HttpOnly, SameSite=Strict cookie that lives as long as the challenge', () => {
    expect(passkeyPendingCookie('secure', PENDING, 119.6)).toBe(
      `__Host-of_passkey_signin=${PENDING}; Path=/; Max-Age=119; HttpOnly; SameSite=Strict; Secure`
    )
    expect(passkeyPendingCookie('local', PENDING, -5)).toBe(
      `of_passkey_signin=${PENDING}; Path=/; Max-Age=0; HttpOnly; SameSite=Strict`
    )
  })

  it('clears both names over HTTPS and the plain one locally', () => {
    expect(clearPasskeyPendingCookies('secure')).toHaveLength(2)
    expect(clearPasskeyPendingCookies('secure')[0]).toMatch(/^__Host-of_passkey_signin=;.*Secure$/)
    expect(clearPasskeyPendingCookies('local')).toEqual([
      'of_passkey_signin=; Path=/; Max-Age=0; HttpOnly; SameSite=Strict',
    ])
  })
})
