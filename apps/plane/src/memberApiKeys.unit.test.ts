import { describe, expect, it } from 'vitest'
import { API_KEY_RESOURCES } from './admin/apiKeys.js'
import {
  MEMBER_API_KEY_SCOPES,
  createMemberApiKeyInput,
  memberApiKeyScopeShape,
  unsupportedMemberApiKeyScopes,
} from './admin/memberApiKeys.js'

describe('member API key scope vocabulary', () => {
  it('pins the member-usable scopes to the member route allow-list', () => {
    expect(MEMBER_API_KEY_SCOPES).toEqual([
      'workers:read',
      'workers:write',
      'containers:read',
      'containers:write',
      'teams:read',
      'teams:write',
      'projects:read',
      'projects:write',
      'notifications:read',
      'notifications:write',
      'log-exports:read',
      'log-exports:write',
      'observability:read',
      'events:read',
    ])
    for (const scope of MEMBER_API_KEY_SCOPES) {
      const [resource] = scope.split(':')
      expect(API_KEY_RESOURCES).toContain(resource)
    }
  })

  it('accepts *, usable scopes and rejects every unreachable operator scope', () => {
    expect(memberApiKeyScopeShape.safeParse(['*']).success).toBe(true)
    expect(memberApiKeyScopeShape.safeParse(['containers:write']).success).toBe(true)
    // Team owners govern memberships with the member credential/session only:
    // no member-key scope, not even *, admits that authorization surface.
    expect(memberApiKeyScopeShape.safeParse(['members:read']).success).toBe(false)
    expect(memberApiKeyScopeShape.safeParse(['members:write']).success).toBe(false)
    const allowed = new Set<string>(['*', ...MEMBER_API_KEY_SCOPES])
    for (const resource of API_KEY_RESOURCES) {
      for (const action of ['read', 'write']) {
        const scope = `${resource}:${action}`
        if (allowed.has(scope)) continue
        expect(memberApiKeyScopeShape.safeParse([scope]).success, scope).toBe(false)
        expect(unsupportedMemberApiKeyScopes(['containers:write', scope]), scope).toEqual([scope])
      }
    }
    expect(memberApiKeyScopeShape.safeParse([]).success).toBe(false)
  })

  it('validates the create body against the member scope schema', () => {
    const base = {
      label: 'automation',
      expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
    }
    expect(createMemberApiKeyInput.safeParse({ ...base, scopes: ['*'] }).success).toBe(true)
    expect(
      createMemberApiKeyInput.safeParse({ ...base, scopes: ['containers:write'] }).success
    ).toBe(true)
    expect(createMemberApiKeyInput.safeParse({ ...base, scopes: ['kv:write'] }).success).toBe(false)
  })

  it('names every rejected scope at once', () => {
    expect(unsupportedMemberApiKeyScopes(['kv:write', 'containers:write', 'r2:read'])).toEqual([
      'kv:write',
      'r2:read',
    ])
    expect(unsupportedMemberApiKeyScopes(['*', 'observability:read'])).toEqual([])
  })
})
