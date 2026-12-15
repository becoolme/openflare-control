import { describe, expect, it } from 'vitest'
import {
  API_KEY_RESOURCES,
  API_KEY_TOUCH_INTERVAL_MS,
  apiKeyScopeShape,
  opScope,
  shouldTouchApiKeyLastUsed,
  staticScopeRequirement,
} from './admin/apiKeys.js'

// Route templates as `routeShape` produces them: every parameter/wildcard
// position collapses to a single `:` segment.
const PG = ['api', 'v1', 'cells', ':', 'pg']
const PG_ID = [...PG, ':']
const K2 = ['api', 'v1', 'cells', ':', 'k2', 'streams']
const K2_ID = [...K2, ':']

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

describe('K2 stream scope', () => {
  it('is its own API-key resource, accepted by the scope schema', () => {
    expect(API_KEY_RESOURCES).toContain('k2')
    const parsed = apiKeyScopeShape.safeParse(['k2:read', 'k2:write'])
    expect(parsed.success).toBe(true)
  })

  it('never inherits the broad cells scope', () => {
    const expected: [string, readonly string[]][] = [
      ['GET', K2],
      ['GET', K2_ID],
      ['GET', [...K2_ID, 'binding']],
    ]
    for (const [method, shape] of expected) {
      expect(staticScopeRequirement(method, shape), `${method} ${shape.join('/')}`).toEqual({
        type: 'anyOf',
        scopes: ['k2:read'],
      })
    }

    const writes: [string, readonly string[]][] = [
      ['POST', K2],
      ['DELETE', K2_ID],
    ]
    for (const [method, shape] of writes) {
      expect(staticScopeRequirement(method, shape), `${method} ${shape.join('/')}`).toEqual({
        type: 'anyOf',
        scopes: ['k2:write'],
      })
    }
  })

  it('scopes the async DROP purge op to k2:write, not cells:write', () => {
    expect(opScope({ channel: 'cell', kind: 'DROP', payload: { kind: 'k2' } })).toBe('k2:write')
    // The neighbouring DROP kinds keep their own scopes.
    expect(opScope({ channel: 'cell', kind: 'DROP', payload: { kind: 'd1' } })).toBe('d1:write')
    expect(opScope({ channel: 'cell', kind: 'DROP', payload: { kind: 'queue' } })).toBe(
      'queues:write'
    )
  })

  it('admits k2:write to the generic cell-op ledger', () => {
    const requirement = staticScopeRequirement('GET', ['api', 'v1', 'cells', ':', 'cell-ops'])
    expect(requirement.type).toBe('anyOf')
    if (requirement.type === 'anyOf') expect(requirement.scopes).toContain('k2:write')
  })
})

describe('vectorize scope', () => {
  const VX = ['api', 'v1', 'cells', ':', 'vectorize', 'indexes']
  const VX_ID = [...VX, ':']

  it('is its own API-key resource, accepted by the scope schema', () => {
    expect(API_KEY_RESOURCES).toContain('vectorize')
    const parsed = apiKeyScopeShape.safeParse(['vectorize:read', 'vectorize:write'])
    expect(parsed.success).toBe(true)
  })

  it('never inherits the broad cells scope', () => {
    for (const shape of [VX, [...VX_ID, 'binding']]) {
      for (const method of ['GET', 'HEAD']) {
        expect(staticScopeRequirement(method, shape), `${method} ${shape.join('/')}`).toEqual({
          type: 'anyOf',
          scopes: ['vectorize:read'],
        })
      }
    }
    expect(staticScopeRequirement('POST', VX)).toEqual({
      type: 'anyOf',
      scopes: ['vectorize:write'],
    })
    expect(staticScopeRequirement('DELETE', VX_ID)).toEqual({
      type: 'anyOf',
      scopes: ['vectorize:write'],
    })
  })

  it('scopes the vectorize storage-purge op to vectorize:write, not cells:write', () => {
    expect(
      opScope({ channel: 'cell', kind: 'STORAGE_PURGE', payload: { storage: 'vectorize' } })
    ).toBe('vectorize:write')
    // Unknown/other storage discriminators stay unclassifiable (fail closed).
    expect(opScope({ channel: 'cell', kind: 'STORAGE_PURGE', payload: { storage: 'other' } })).toBe(
      null
    )
    expect(opScope({ channel: 'cell', kind: 'STORAGE_PURGE' })).toBe(null)
  })
})

describe('flagship scope', () => {
  // Team flagship apps hang under the cells/teams containment segments, so
  // without their own resource `pathScope` fell back to `teams`, letting a
  // teams-scoped key read, overwrite or delete feature-flag configuration
  // consumed by that team's Workers.
  const FLAGSHIP = ['api', 'v1', 'cells', ':', 'teams', ':', 'flagship', 'apps']
  const FLAGSHIP_APP = [...FLAGSHIP, ':']

  it('is its own API-key resource, accepted by the scope schema', () => {
    expect(API_KEY_RESOURCES).toContain('flagship')
    expect(apiKeyScopeShape.safeParse(['flagship:read', 'flagship:write']).success).toBe(true)
  })

  it('never inherits the containing teams scope', () => {
    for (const method of ['GET', 'HEAD']) {
      expect(staticScopeRequirement(method, FLAGSHIP)).toEqual({
        type: 'anyOf',
        scopes: ['flagship:read'],
      })
    }
    for (const method of ['PUT', 'POST', 'DELETE', 'PATCH']) {
      expect(staticScopeRequirement(method, FLAGSHIP_APP)).toEqual({
        type: 'anyOf',
        scopes: ['flagship:write'],
      })
      expect(staticScopeRequirement(method, FLAGSHIP), method).toEqual({
        type: 'anyOf',
        scopes: ['flagship:write'],
      })
    }
  })
})

describe('observability scope', () => {
  it('is its own API-key resource, accepted by the scope schema', () => {
    expect(API_KEY_RESOURCES).toContain('observability')
    expect(apiKeyScopeShape.safeParse(['observability:read']).success).toBe(true)
  })

  it('classifies observability reads without inheriting another resource scope', () => {
    for (const leaf of ['logs', 'operations', 'tail']) {
      expect(staticScopeRequirement('GET', ['api', 'v1', 'observability', leaf])).toEqual({
        type: 'anyOf',
        scopes: ['observability:read'],
      })
    }
  })

  it('classifies the legacy cell logs route as observability, not cell containment', () => {
    const shape = ['api', 'v1', 'cells', ':', 'logs']
    for (const method of ['GET', 'HEAD']) {
      expect(staticScopeRequirement(method, shape)).toEqual({
        type: 'anyOf',
        scopes: ['observability:read'],
      })
    }
    expect(staticScopeRequirement('GET', ['api', 'v1', 'cells', ':', 'metrics'])).toEqual({
      type: 'anyOf',
      scopes: ['cells:read'],
    })
  })
})
