import { describe, expect, it } from 'vitest'
import {
  API_KEY_TOUCH_INTERVAL_MS,
  shouldTouchApiKeyLastUsed,
  staticScopeRequirement,
} from './admin/apiKeys.js'

describe('API key scope matrix', () => {
  // A key scoped only for team management must not inherit the team's secrets
  // store through the `teams` containment segment. The template names
  // `secrets-store` as a literal, so it is denied before the resource lookup.
  const secrets = ['api', 'v1', 'cells', ':cellId', 'teams', ':teamId', 'secrets-store']
  const secret = [...secrets, ':storeId', ':secretName']

  it.each(['GET', 'HEAD', 'PUT', 'POST', 'DELETE'])(
    '%s on the team secrets store is master-only, not teams:*',
    (method) => {
      expect(staticScopeRequirement(method, secrets)).toEqual({ type: 'none' })
      expect(staticScopeRequirement(method, [...secret, 'references'])).toEqual({ type: 'none' })
      expect(staticScopeRequirement(method, secret)).toEqual({ type: 'none' })
    }
  )

  it('still classifies ordinary team routes by the teams resource', () => {
    expect(staticScopeRequirement('GET', ['api', 'v1', 'teams', ':teamId'])).toEqual({
      type: 'anyOf',
      scopes: ['teams:read'],
    })
    expect(staticScopeRequirement('PUT', ['api', 'v1', 'teams', ':teamId'])).toEqual({
      type: 'anyOf',
      scopes: ['teams:write'],
    })
  })
})

describe('API key last-used touch throttle', () => {
  it('touches missing, stale and malformed timestamps but not recent ones', () => {
    const now = 1_700_000_000_000
    expect(shouldTouchApiKeyLastUsed(null, now)).toBe(true)
    expect(shouldTouchApiKeyLastUsed(undefined, now)).toBe(true)
    expect(shouldTouchApiKeyLastUsed('not-a-date', now)).toBe(true)
    expect(shouldTouchApiKeyLastUsed(new Date(now).toISOString(), now)).toBe(false)
    expect(shouldTouchApiKeyLastUsed(new Date(now), now)).toBe(false)
    expect(
      shouldTouchApiKeyLastUsed(new Date(now - API_KEY_TOUCH_INTERVAL_MS + 1).toISOString(), now)
    ).toBe(false)
    expect(
      shouldTouchApiKeyLastUsed(new Date(now - API_KEY_TOUCH_INTERVAL_MS).toISOString(), now)
    ).toBe(true)
  })
})
