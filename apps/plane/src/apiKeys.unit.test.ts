import { describe, expect, it } from 'vitest'
import { API_KEY_TOUCH_INTERVAL_MS, shouldTouchApiKeyLastUsed } from './admin/apiKeys.js'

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
