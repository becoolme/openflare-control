import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  orderedMethods,
  passkeyErrorMessage,
  passkeyProof,
  passkeySetupLine,
  passkeySupport,
  passkeySupportText,
} from '../app/utils/passkeys'
import { translate } from '../app/composables/useI18n'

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
    expect(result).toEqual({
      ok: false,
      code: 'unavailable',
      message: 'Passkeys need CONSOLE_PUBLIC_ORIGIN …',
    })
  })

  it('explains an insecure page', () => {
    const result = passkeySupport(configured, { ...secure, isSecureContext: false })
    expect(result).toEqual({ ok: false, code: 'insecure' })
    expect(passkeySupportText(result, (key) => translate('en', key))).toContain('https://')
  })

  it('explains a browser without WebAuthn', () => {
    const result = passkeySupport(configured, { ...secure, webauthn: false })
    expect(result).toEqual({ ok: false, code: 'unsupported' })
    expect(passkeySupportText(result, (key) => translate('en', key))).toBe(
      'This browser does not support passkeys.'
    )
    expect(passkeySupportText(result, (key) => translate('zh-CN', key))).not.toBe(
      'This browser does not support passkeys.'
    )
  })

  it('names the configured origin when the console is opened elsewhere', () => {
    const result = passkeySupport(configured, { ...secure, origin: 'https://10.0.0.5' })
    expect(result).toEqual({
      ok: false,
      code: 'wrongOrigin',
      origin: 'https://console.example.com',
    })
    expect(passkeySupportText(result, (key, params) => translate('en', key, params))).toBe(
      'Passkeys work on https://console.example.com. Open the console there to use them.'
    )
  })

  it('renders the plane’s unavailable message verbatim and falls back to the catalog without one', () => {
    const withMessage = passkeySupport(
      { available: false, unavailableMessage: 'plane says no' },
      secure
    )
    expect(passkeySupportText(withMessage, (key, params) => translate('en', key, params))).toBe(
      'plane says no'
    )
    const notConfigured = passkeySupport(
      {
        available: false,
        unavailableReason: 'not_configured',
        unavailableMessage: 'plane says no',
      },
      secure
    )
    expect(passkeySupportText(notConfigured, (key) => translate('zh-CN', key))).toBe(
      translate('zh-CN', 'signIn.passkey.unavailable')
    )
    const withoutMessage = passkeySupport({ available: false }, secure)
    expect(withoutMessage).toEqual({ ok: false, code: 'unavailable' })
    expect(passkeySupportText(withoutMessage, (key) => translate('en', key))).toBe(
      "Passkeys need CONSOLE_PUBLIC_ORIGIN on the control plane: the console's https:// origin (or http://localhost for development)."
    )
    expect(passkeySupportText({ ok: true }, (key) => translate('en', key))).toBe('')
  })

  it('suggests the missing origin only for an address that can hold passkeys', () => {
    const missing = { available: false, unavailableReason: 'not_configured' }
    expect(passkeySetupLine(missing, 'https://console.example.com')).toBe(
      'CONSOLE_PUBLIC_ORIGIN=https://console.example.com'
    )
    expect(passkeySetupLine(missing, 'http://localhost:8788')).toBe(
      'CONSOLE_PUBLIC_ORIGIN=http://localhost:8788'
    )
    for (const origin of [
      'http://console.example.com',
      'https://203.0.113.7',
      'https://[::1]',
      'https://console',
      '',
    ])
      expect(passkeySetupLine(missing, origin)).toBeNull()
    const invalid = { available: false, unavailableReason: 'invalid_origin' }
    expect(passkeySetupLine(invalid, 'https://console.example.com')).toBeNull()
    expect(passkeySetupLine({ available: true }, 'https://console.example.com')).toBeNull()
    expect(passkeySetupLine(null, 'https://console.example.com')).toBeNull()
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

  it('points a security error at the configured passkey address without naming server settings', () => {
    const message = passkeyErrorMessage(named('SecurityError'))
    expect(message).toContain('address configured for passkeys')
    expect(message).not.toContain('CONSOLE_PUBLIC_ORIGIN')
  })

  it('keeps any other message', () => {
    expect(passkeyErrorMessage(new Error('boom'))).toBe('boom')
    expect(passkeyErrorMessage(null)).toBe('The passkey prompt failed.')
  })

  it('localizes named errors when given a translator', () => {
    const zh = (key: string, params?: Record<string, string | number>) =>
      translate('zh-CN', key, params)
    expect(passkeyErrorMessage(named('NotAllowedError'), zh)).toBe(
      '\u901a\u884c\u5bc6\u94a5\u63d0\u793a\u5df2\u88ab\u5173\u95ed\u6216\u8d85\u65f6\u3002'
    )
    expect(passkeyErrorMessage(null, zh)).not.toBe('The passkey prompt failed.')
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
