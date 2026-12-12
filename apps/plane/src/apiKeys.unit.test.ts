import { describe, expect, it } from 'vitest'
import {
  API_KEY_RESOURCES,
  API_KEY_TOUCH_INTERVAL_MS,
  apiKeyScopeShape,
  shouldTouchApiKeyLastUsed,
  staticScopeRequirement,
} from './admin/apiKeys.js'

// Route templates as `routeShape` produces them: every parameter/wildcard
// position collapses to a single `:` segment.
const PG = ['api', 'v1', 'cells', ':', 'pg']
const PG_ID = [...PG, ':']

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

describe('PG tenant management scope', () => {
  it('is its own API-key resource, accepted by the scope schema', () => {
    expect(API_KEY_RESOURCES).toContain('pg')
    const parsed = apiKeyScopeShape.safeParse(['pg:read', 'pg:write'])
    expect(parsed.success).toBe(true)
  })

  it('never inherits the broad cells scope', () => {
    const expected: [string, readonly string[]][] = [
      ['GET', PG],
      ['GET', PG_ID],
      ['GET', [...PG_ID, 'binding']],
    ]
    for (const [method, shape] of expected) {
      expect(staticScopeRequirement(method, shape), `${method} ${shape.join('/')}`).toEqual({
        type: 'anyOf',
        scopes: ['pg:read'],
      })
    }

    const writes: [string, readonly string[]][] = [
      ['POST', PG],
      ['PATCH', PG_ID],
      ['DELETE', PG_ID],
      ['PUT', [...PG_ID, 'credential']],
    ]
    for (const [method, shape] of writes) {
      expect(staticScopeRequirement(method, shape), `${method} ${shape.join('/')}`).toEqual({
        type: 'anyOf',
        scopes: ['pg:write'],
      })
    }
  })
})
