import { beforeEach, describe, expect, it, vi } from 'vitest'
import {
  AccountLinkError,
  passwordProblemText,
  postConsoleJson,
  presentAccountLink,
} from '~/utils/accountLinks'

const fetchMock = vi.fn()
vi.stubGlobal('fetch', fetchMock)

function json(body: unknown, status = 200, headers: Record<string, string> = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  })
}

describe('account link console client', () => {
  beforeEach(() => fetchMock.mockReset())

  it('posts same-origin JSON with the console CSRF proof and unwraps data', async () => {
    fetchMock.mockResolvedValue(json({ data: { accepted: true } }, 202))
    await expect(
      postConsoleJson('/api/v1/auth/password-reset', { email: 'a@example.com' })
    ).resolves.toEqual({
      accepted: true,
    })
    const [path, init] = fetchMock.mock.calls[0] as [string, RequestInit]
    expect(path).toBe('/api/v1/auth/password-reset')
    expect(init.credentials).toBe('same-origin')
    expect(init.referrerPolicy).toBe('no-referrer')
    expect((init.headers as Record<string, string>)['x-openflare-console-request']).toBe('1')
    expect(JSON.parse(init.body as string)).toEqual({ email: 'a@example.com' })
  })

  it('preserves typed error codes and Retry-After seconds', async () => {
    fetchMock.mockResolvedValue(
      json({ error: { code: 'OF_RATE_LIMITED', message: 'slow down' } }, 429, {
        'retry-after': '42',
      })
    )
    const error = await postConsoleJson('/x', {}).catch((e) => e)
    expect(error).toBeInstanceOf(AccountLinkError)
    expect(error).toMatchObject({ status: 429, code: 'OF_RATE_LIMITED', retryAfter: 42 })
  })

  it('prefers the plane URL and otherwise makes the relative console path absolute for display', () => {
    expect(
      presentAccountLink({ url: 'https://console.example/invite/ofi_x', path: '/invite/ofi_x' })
    ).toBe('https://console.example/invite/ofi_x')
    expect(presentAccountLink({ url: null, path: '/invite/ofi_x' }, 'https://admin.example')).toBe(
      'https://admin.example/invite/ofi_x'
    )
    expect(presentAccountLink({ url: null, path: '/invite/ofi_x' }, '')).toBe('/invite/ofi_x')
  })

  it('maps password-policy details to localized keys and never echoes an unknown detail', () => {
    const t = (key: string) => `translated:${key}`
    expect(passwordProblemText('Use at least 12 characters', t)).toBe(
      'translated:accountLinks.error.passwordLength'
    )
    expect(passwordProblemText('Password is too long', t)).toBe(
      'translated:accountLinks.error.passwordTooLong'
    )
    expect(passwordProblemText('The password must not contain the login', t)).toBe(
      'translated:accountLinks.error.passwordContainsLogin'
    )
    expect(passwordProblemText('Choose a password, not a member credential', t)).toBe(
      'translated:accountLinks.error.passwordMemberCredential'
    )
    expect(passwordProblemText('server-specific detail', t)).toBe(
      'translated:accountLinks.error.passwordWeak'
    )
  })
})
