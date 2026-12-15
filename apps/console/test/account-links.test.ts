import { describe, expect, it } from 'vitest'
import { passwordProblemText, presentAccountLink } from '~/utils/accountLinks'

describe('account link helpers for the users page', () => {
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
    const t = (key: string, params?: Record<string, string | number>) =>
      `translated:${key}${params ? JSON.stringify(params) : ''}`
    expect(passwordProblemText('Use at least 12 characters', t)).toBe(
      'translated:account.error.passwordShort{"min":12}'
    )
    expect(passwordProblemText('Password is too long', t)).toBe(
      'translated:account.error.passwordLong'
    )
    expect(
      passwordProblemText(
        'This password is too common or predictable; use a longer phrase that is hard to guess',
        t
      )
    ).toBe('translated:account.error.passwordCommon')
    expect(passwordProblemText('The password must not contain the email address', t)).toBe(
      'translated:account.error.passwordContainsEmail'
    )
    expect(passwordProblemText('The password must not contain the login', t)).toBe(
      'translated:account.error.passwordContainsLogin'
    )
    expect(passwordProblemText('server-specific detail', t)).toBe(
      'translated:account.error.passwordWeak'
    )
  })
})
