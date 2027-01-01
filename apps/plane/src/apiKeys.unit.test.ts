import { Hono } from 'hono'
import { OfControlError } from 'openflare-control'
import { describe, expect, it } from 'vitest'
import type { AdminDeps } from './admin/context.js'
import {
  API_KEY_RESOURCES,
  API_KEY_TOUCH_INTERVAL_MS,
  apiKeyScopeShape,
  opScope,
  registerApiKeys,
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

  it.each(['GET', 'HEAD', 'PUT', 'POST', 'DELETE'])(
    '%s on team mTLS certificates is master-only, not teams:*',
    (method) => {
      const certificates = ['api', 'v1', 'teams', ':teamId', 'mtls-certificates']
      expect(staticScopeRequirement(method, certificates)).toEqual({ type: 'none' })
      expect(staticScopeRequirement(method, [...certificates, ':certificateId'])).toEqual({
        type: 'none',
      })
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

  it('classifies container stack rotation as a containers write', () => {
    expect(
      staticScopeRequirement('POST', [
        'api',
        'v1',
        'cells',
        ':',
        'teams',
        ':',
        'container-stacks',
        ':',
        'shared-values',
        ':',
        'rotate',
      ])
    ).toEqual({ type: 'anyOf', scopes: ['containers:write'] })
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

describe('operator API key creation expiry', () => {
  const ADMIN = 'api-keys-unit-admin-token'

  function harness() {
    const inserts: unknown[][] = []
    const pool = {
      query: async (sql: string, values: unknown[] = []) => {
        if (sql.startsWith('insert into plane_api_keys')) {
          inserts.push(values)
          return { rows: [], rowCount: 1 }
        }
        return {
          rows: [
            {
              id: 'key1',
              label: 'k',
              scopes: [],
              created_at: null,
              expires_at: null,
              revoked_at: null,
              last_used_at: null,
            },
          ],
          rowCount: 1,
        }
      },
    }
    const app = new Hono()
    app.onError((error, c) => {
      if (!(error instanceof OfControlError)) throw error
      return c.json(
        { error: { code: error.errorCode, message: error.message } },
        error.status as 400
      )
    })
    registerApiKeys(app, { pool, adminToken: ADMIN } as unknown as AdminDeps)
    return { app, inserts }
  }

  const create = (app: Hono, expiresAt?: string) =>
    app.request('/api/v1/api-keys', {
      method: 'POST',
      headers: { authorization: `Bearer ${ADMIN}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        label: 'k',
        scopes: ['kv:read'],
        ...(expiresAt ? { expiresAt } : {}),
      }),
    })

  it('rejects a past expiresAt instead of minting a dead-on-arrival key', async () => {
    const { app, inserts } = harness()
    const res = await create(app, new Date(Date.now() - 1000).toISOString())
    expect(res.status).toBe(400)
    expect(inserts).toEqual([])
  })

  it('accepts a future expiry and no expiry', async () => {
    const { app, inserts } = harness()
    expect((await create(app, new Date(Date.now() + 86_400_000).toISOString())).status).toBe(201)
    expect((await create(app)).status).toBe(201)
    expect(inserts).toHaveLength(2)
  })

  it('still accepts a PATCH to a past expiresAt (expiry as revoke)', async () => {
    const { app } = harness()
    const res = await app.request('/api/v1/api-keys/key1', {
      method: 'PATCH',
      headers: { authorization: `Bearer ${ADMIN}`, 'content-type': 'application/json' },
      body: JSON.stringify({ expiresAt: new Date(Date.now() - 1000).toISOString() }),
    })
    expect(res.status).toBe(200)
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

describe('Durable Object pre-deploy snapshot scope', () => {
  const shape = (leaf: string) => [
    'api',
    'v1',
    'cells',
    ':',
    'teams',
    ':',
    'workers',
    ':',
    'durable-object-classes',
    ':',
    leaf,
  ]

  it('scopes listing as a read and restore as a write despite both being POSTs', () => {
    expect(staticScopeRequirement('POST', shape('pre-deploy-snapshots'))).toEqual({
      type: 'anyOf',
      scopes: ['durable-objects:read'],
    })
    expect(staticScopeRequirement('POST', shape('pre-deploy-restore'))).toEqual({
      type: 'anyOf',
      scopes: ['durable-objects:write'],
    })
  })

  it('scopes their stored cell ops for unified polling', () => {
    expect(opScope({ channel: 'cell', kind: 'DO_PRE_DEPLOY_SNAPSHOT_LIST' })).toBe(
      'durable-objects:read'
    )
    expect(opScope({ channel: 'cell', kind: 'DO_PRE_DEPLOY_RESTORE' })).toBe(
      'durable-objects:write'
    )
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
    expect(opScope({ channel: 'cell', kind: 'STORAGE_PURGE', payload: { storage: 'kv' } })).toBe(
      'kv:write'
    )
    expect(opScope({ channel: 'cell', kind: 'STORAGE_PURGE', payload: { storage: 'r2' } })).toBe(
      'r2:write'
    )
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

describe('master-only fallout scope mappings', () => {
  it('keeps backup destinations on the backups resource', () => {
    const list = ['api', 'v1', 'backup-destinations']
    const item = [...list, ':']
    for (const method of ['GET', 'HEAD']) {
      expect(staticScopeRequirement(method, list)).toEqual({
        type: 'anyOf',
        scopes: ['backups:read'],
      })
    }
    for (const method of ['POST', 'PATCH', 'DELETE']) {
      expect(staticScopeRequirement(method, method === 'POST' ? list : item)).toEqual({
        type: 'anyOf',
        scopes: ['backups:write'],
      })
    }
    // The sibling backup routes keep their existing classification.
    expect(staticScopeRequirement('GET', ['api', 'v1', 'backups', 'settings'])).toEqual({
      type: 'anyOf',
      scopes: ['backups:read'],
    })
  })

  it('maps read-only worker helpers to workers:read', () => {
    for (const shape of [
      ['api', 'v1', 'cron', 'preview'],
      ['api', 'v1', 'worker-compatibility'],
    ]) {
      for (const method of ['GET', 'HEAD']) {
        expect(staticScopeRequirement(method, shape), `${method} ${shape.join('/')}`).toEqual({
          type: 'anyOf',
          scopes: ['workers:read'],
        })
      }
    }
  })

  it('maps host metrics to observability:read', () => {
    for (const method of ['GET', 'HEAD']) {
      expect(staticScopeRequirement(method, ['api', 'v1', 'metrics', 'host'])).toEqual({
        type: 'anyOf',
        scopes: ['observability:read'],
      })
    }
  })

  it('is its own system resource for runtime settings, prune and enrollment info', () => {
    expect(API_KEY_RESOURCES).toContain('system')
    expect(apiKeyScopeShape.safeParse(['system:read', 'system:write']).success).toBe(true)
    for (const method of ['GET', 'HEAD']) {
      expect(staticScopeRequirement(method, ['api', 'v1', 'system', 'settings'])).toEqual({
        type: 'anyOf',
        scopes: ['system:read'],
      })
      expect(staticScopeRequirement(method, ['api', 'v1', 'enrollment-info'])).toEqual({
        type: 'anyOf',
        scopes: ['system:read'],
      })
    }
    expect(staticScopeRequirement('PUT', ['api', 'v1', 'system', 'settings'])).toEqual({
      type: 'anyOf',
      scopes: ['system:write'],
    })
    expect(staticScopeRequirement('POST', ['api', 'v1', 'maintenance', 'prune'])).toEqual({
      type: 'anyOf',
      scopes: ['system:write'],
    })
  })

  it('keeps the deliberate system families master-only despite the system resource', () => {
    const paths: [string, readonly string[]][] = [
      ['GET', ['api', 'v1', 'system', 'advisories']],
      ['POST', ['api', 'v1', 'system', 'advisories', ':', 'dismiss']],
      ['DELETE', ['api', 'v1', 'system', 'advisories', ':', 'dismiss']],
      ['POST', ['api', 'v1', 'system', 'update', 'start']],
      ['POST', ['api', 'v1', 'system', 'update', 'channel']],
      ['POST', ['api', 'v1', 'system', 'update', 'edge-mode']],
      ['POST', ['api', 'v1', 'system', 'update', 'scale-zero']],
    ]
    for (const [method, shape] of paths) {
      expect(staticScopeRequirement(method, shape), `${method} ${shape.join('/')}`).toEqual({
        type: 'none',
      })
    }
  })
})

describe('D1 takeover scope', () => {
  it('classifies submission as d1:write and the top-level status read as d1:read', () => {
    expect(
      staticScopeRequirement('POST', [
        'api',
        'v1',
        'cells',
        ':',
        'd1',
        'databases',
        ':',
        'takeover',
      ])
    ).toEqual({ type: 'anyOf', scopes: ['d1:write'] })
    expect(staticScopeRequirement('GET', ['api', 'v1', 'd1-takeovers', ':'])).toEqual({
      type: 'anyOf',
      scopes: ['d1:read'],
    })
    for (const method of ['POST', 'PUT', 'DELETE']) {
      expect(staticScopeRequirement(method, ['api', 'v1', 'd1-takeovers', ':'])).toEqual({
        type: 'none',
      })
    }
  })
})

describe('events scope', () => {
  it('is its own API-key resource and classifies the watch route as events:read', () => {
    expect(API_KEY_RESOURCES).toContain('events')
    expect(apiKeyScopeShape.safeParse(['events:read']).success).toBe(true)
    expect(staticScopeRequirement('GET', ['api', 'v1', 'watch'])).toEqual({
      type: 'anyOf',
      scopes: ['events:read'],
    })
    expect(staticScopeRequirement('HEAD', ['api', 'v1', 'watch'])).toEqual({
      type: 'anyOf',
      scopes: ['events:read'],
    })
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

  it('classifies the per-worker logs route as observability, not workers containment', () => {
    const shape = ['api', 'v1', 'cells', ':', 'teams', ':', 'workers', ':', 'logs']
    for (const method of ['GET', 'HEAD']) {
      expect(staticScopeRequirement(method, shape)).toEqual({
        type: 'anyOf',
        scopes: ['observability:read'],
      })
    }
  })
})
