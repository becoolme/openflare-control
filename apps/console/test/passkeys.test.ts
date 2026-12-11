import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  orderedMethods,
  passkeyErrorMessage,
  passkeyProof,
  passkeySupport,
} from '../app/utils/passkeys'

vi.mock('@simplewebauthn/browser', async (original) => ({
  ...(await original<typeof import('@simplewebauthn/browser')>()),
  startAuthentication: vi.fn(async () => ({ id: 'cred' })),
}))

const secure = { isSecureContext: true, origin: 'https://console.example.com', webauthn: true }
const configured = { available: true, origin: 'https://console.example.com' }

describe('passkeySupport', () => {
  it('is usable on the configured origin in a secure, WebAuthn-capable browser', () => {
    expect(passkeySupport(configured, secure)).toEqual({ ok: true })
  })

  it('passes on the plane’s reason when no relying party is configured', () => {
    const result = passkeySupport(
      { available: false, unavailableMessage: 'Passkeys need CONSOLE_PUBLIC_ORIGIN …' },
      secure
    )
    expect(result).toEqual({ ok: false, message: 'Passkeys need CONSOLE_PUBLIC_ORIGIN …' })
  })

  it('explains an insecure page', () => {
    const result = passkeySupport(configured, { ...secure, isSecureContext: false })
    expect(result.ok).toBe(false)
    expect(!result.ok && result.message).toContain('https://')
  })

  it('explains a browser without WebAuthn', () => {
    const result = passkeySupport(configured, { ...secure, webauthn: false })
    expect(!result.ok && result.message).toBe('This browser does not support passkeys.')
  })

  it('points at CONSOLE_PUBLIC_ORIGIN when the console is opened elsewhere', () => {
    const result = passkeySupport(configured, { ...secure, origin: 'https://10.0.0.5' })
    expect(!result.ok && result.message).toBe(
      'Passkeys work on https://console.example.com (CONSOLE_PUBLIC_ORIGIN). Open the console there to use them.'
    )
  })

  it('without a status, only checks the browser', () => {
    expect(passkeySupport(null, secure)).toEqual({ ok: true })
    expect(passkeySupport(null, { ...secure, isSecureContext: false }).ok).toBe(false)
  })
})

describe('orderedMethods', () => {
  it('offers the passkey first, then the authenticator app, then recovery codes', () => {
    expect(orderedMethods(['totp', 'recovery', 'passkey'], true)).toEqual([
      'passkey',
      'totp',
      'recovery',
    ])
  })

  it('skips a passkey this browser cannot use', () => {
    expect(orderedMethods(['passkey', 'totp', 'recovery'], false)).toEqual(['totp', 'recovery'])
    expect(orderedMethods(['passkey', 'recovery'], false)).toEqual(['recovery'])
  })

  it('offers no authenticator app to a passkey-only principal', () => {
    expect(orderedMethods(['passkey', 'recovery'], true)).toEqual(['passkey', 'recovery'])
  })

  it('falls back to codes when the plane does not report methods', () => {
    expect(orderedMethods(undefined, true)).toEqual(['totp', 'recovery'])
  })
})

describe('passkeyErrorMessage', () => {
  const named = (name: string) => Object.assign(new Error('raw'), { name })

  it('names a dismissed or timed-out prompt', () => {
    expect(passkeyErrorMessage(named('NotAllowedError'))).toBe(
      'The passkey prompt was dismissed or timed out.'
    )
  })

  it('names an authenticator that already holds a passkey', () => {
    expect(passkeyErrorMessage(named('InvalidStateError'))).toContain('already holds')
  })

  it('points a security error at CONSOLE_PUBLIC_ORIGIN', () => {
    expect(passkeyErrorMessage(named('SecurityError'))).toContain('CONSOLE_PUBLIC_ORIGIN')
  })

  it('keeps any other message', () => {
    expect(passkeyErrorMessage(new Error('boom'))).toBe('boom')
    expect(passkeyErrorMessage(null)).toBe('The passkey prompt failed.')
  })
})

describe('passkeyProof', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })
  const options = () =>
    new Response(JSON.stringify({ data: { options: { challenge: 'c' } } }), {
      headers: { 'content-type': 'application/json' },
    })

  it('asks for a sign-in challenge without a binding', async () => {
    const fetchMock = vi.fn(async () => options())
    vi.stubGlobal('fetch', fetchMock)
    await expect(passkeyProof('sign_in')).resolves.toEqual({
      method: 'passkey',
      response: { id: 'cred' },
    })
    expect(
      JSON.parse((fetchMock.mock.calls[0] as unknown as [string, RequestInit])[1].body as string)
    ).toEqual({
      purpose: 'sign_in',
    })
  })

  it('binds a step-up challenge to the action and resource', async () => {
    const fetchMock = vi.fn(async () => options())
    vi.stubGlobal('fetch', fetchMock)
    await passkeyProof('step_up', { action: 'workers.delete', resource: '/api/v1/x' })
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit]
    expect(url).toBe('/api/v1/auth/verify/options')
    expect(JSON.parse(init.body as string)).toEqual({
      purpose: 'step_up',
      action: 'workers.delete',
      resource: '/api/v1/x',
    })
  })
})
