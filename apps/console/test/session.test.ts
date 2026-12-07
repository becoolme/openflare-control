// @vitest-environment node
import { describe, expect, it } from 'vitest'
import {
  clearSessionCookies,
  clientIp,
  cookieMode,
  isLoopbackHost,
  memberPage,
  parseCookies,
  publicStatic,
  readSessionToken,
  safeNext,
  sessionCookie,
  signInLocation,
  // @ts-expect-error — plain .mjs module, no types
} from '../server/session.mjs'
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
  it('reads the token from either cookie name, preferring the secure one', () => {
    expect(readSessionToken(`of_session=${TOKEN}`)).toBe(TOKEN)
    expect(readSessionToken(`a=1; __Host-of_session=${TOKEN}`)).toBe(TOKEN)
    expect(readSessionToken(`of_session=${OTHER}; __Host-of_session=${TOKEN}`)).toBe(TOKEN)
    expect(readSessionToken('of_session=ofs_short')).toBeNull()
    expect(readSessionToken('of_session=ofm_' + 'a'.repeat(64))).toBeNull()
    expect(readSessionToken(undefined)).toBeNull()
    expect(parseCookies('=x; a=1; a=2; b').get('a')).toBe('1')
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
})

describe('redirect targets', () => {
  it('keeps same-origin paths and rejects everything else', () => {
    for (const fn of [safeNext, clientSafeNext]) {
      expect(fn('/workers?team=a#x')).toBe('/workers?team=a#x')
      expect(fn('//evil.example/')).toBe('/')
      expect(fn('/\\evil.example')).toBe('/')
      expect(fn('https://evil.example/')).toBe('/')
      expect(fn('/a\nb')).toBe('/')
      expect(fn('/sign-in?next=/x')).toBe('/')
      expect(fn(undefined)).toBe('/')
    }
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
})
