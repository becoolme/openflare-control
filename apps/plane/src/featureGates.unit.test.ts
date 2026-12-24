import { readFileSync } from 'node:fs'
import { Hono } from 'hono'
import { describe, expect, it } from 'vitest'
import { OF_FEATURE_DEFINITIONS } from 'openflare-control'
import { createAdminApp } from './admin/index.js'
import { FEATURE_CORE_API_ROUTES } from './featureCoreRoutes.js'
import {
  FEATURE_CORE_BACKGROUND_JOBS,
  featureApiCoverageGaps,
  featureForRoute,
  featureJobGate,
  featureMiddleware,
  featureRouteVisible,
  featureVisibilityKey,
  filterManagementCatalogForFeatures,
  filterRowsForTeamFeature,
  imageBuildsFeatureEnabled,
  isCoreBackgroundJob,
  mcpToolVisible,
  planeJobMayRun,
  teamIdFromWorkerId,
  type FeatureGateState,
} from './featureGates.js'
import { buildManagementCatalog } from './mcp/catalog.js'
import { buildOpenApiDocument, managementRoutes } from './openapi/document.js'
import { errorResponse } from './routes.js'

const adminApp = createAdminApp({
  pool: {} as never,
  adminToken: 'x'.repeat(40),
  secrets: { encrypt: (v: string) => v, decrypt: (v: string) => v },
} as never)
const routes = managementRoutes(adminApp)
const routeKeys = new Set(routes.map((route) => `${route.method} ${route.path}`))

function flags(overrides: Record<string, boolean | undefined> = {}): FeatureGateState {
  return {
    isOn: (feature) => overrides[feature] !== false,
    isOff: (feature) => overrides[feature] === false,
  }
}

const previewRoute = '/api/v1/cells/:cellId/teams/:teamId/workers/:name/version-previews'
const previewOpenApiPath = '/api/v1/cells/{cellId}/teams/{teamId}/workers/{name}/version-previews'

describe('feature API route coverage', () => {
  it('classifies every /api/v1 route as feature-owned or core', () => {
    expect(routes.length).toBeGreaterThan(400)
    expect(featureApiCoverageGaps(routes)).toEqual([])
  })

  it('fails for an unowned synthetic route', () => {
    expect(
      featureApiCoverageGaps([...routes, { method: 'POST', path: '/api/v1/unowned-feature-route' }])
    ).toEqual(['POST /api/v1/unowned-feature-route'])
  })

  it('keeps core entries and feature-owned entries bound to registered routes', () => {
    for (const route of FEATURE_CORE_API_ROUTES) {
      expect(routeKeys.has(route), route).toBe(true)
      const [method, path] = route.split(' ') as [string, string]
      expect(featureForRoute(method, path), route).toBeUndefined()
    }
    for (const feature of OF_FEATURE_DEFINITIONS) {
      for (const route of feature.owns.apiRoutes) {
        if (!/^[A-Z]+ \/api\/v1\//.test(route)) continue
        expect(routeKeys.has(route), `${feature.id}: ${route}`).toBe(true)
        const [method, path] = route.split(' ') as [string, string]
        expect(featureForRoute(method, path), route).toBe(feature.id)
      }
    }
    for (const route of [
      'GET /api/v1/features',
      'GET /api/v1/system/features/:id/impact',
      'PUT /api/v1/system/features/:id',
      'GET /api/v1/cells',
      'POST /api/v1/cells/:cellId/publish',
    ]) {
      expect(routeKeys.has(route), route).toBe(true)
      const [method, path] = route.split(' ') as [string, string]
      expect(featureForRoute(method, path), route).toBeUndefined()
    }
  })
})

describe('featureMiddleware', () => {
  const appWithRoutes = (featureFlags: FeatureGateState) => {
    const app = new Hono()
    app.onError((error, c) => errorResponse(c, error))
    app.use('/api/v1/*', featureMiddleware(featureFlags))
    app.get(previewRoute, (c) => c.json({ data: { previews: [] } }))
    app.get('/api/v1/cells', (c) => c.json({ data: { cells: [] } }))
    app.get('/api/v1/features', (c) => c.json({ data: { features: [] } }))
    app.get('/api/v1/system/features/:id/impact', (c) => c.json({ data: { impact: {} } }))
    return app
  }

  it('answers 404 OF_FEATURE_DISABLED with the feature while off and recovers with state', async () => {
    const state = { previews: false }
    const featureFlags: FeatureGateState = {
      isOn: (feature) => state[feature as keyof typeof state] !== false,
      isOff: (feature) => state[feature as keyof typeof state] === false,
    }
    const app = appWithRoutes(featureFlags)
    const path = '/api/v1/cells/cell-a/teams/team-a/workers/worker-a/version-previews'

    const disabled = await app.request(path)
    expect(disabled.status).toBe(404)
    await expect(disabled.json()).resolves.toMatchObject({
      error: { code: 'OF_FEATURE_DISABLED', feature: 'previews' },
    })

    state.previews = true
    const enabled = await app.request(path)
    expect(enabled.status).toBe(200)
    await expect(enabled.json()).resolves.toEqual({ data: { previews: [] } })
  })

  it('keeps core routes and the features API reachable when every feature is off', async () => {
    const app = appWithRoutes(flags({ previews: false, apps: false, mcp: false }))
    expect((await app.request('/api/v1/cells')).status).toBe(200)
    expect((await app.request('/api/v1/features')).status).toBe(200)
    expect((await app.request('/api/v1/system/features/apps/impact')).status).toBe(200)
  })
})

describe('team-scoped feature middleware', () => {
  const teamFlags = (off: Readonly<Record<string, boolean>>): FeatureGateState => ({
    isOn: () => true,
    isOff: () => false,
    isTeamOff: (feature, team) => off[`${feature}:${team}`] === true,
  })

  it('hides a team-owned route only for the team whose override is off', async () => {
    const app = new Hono()
    app.onError((error, c) => errorResponse(c, error))
    app.use('/api/v1/*', featureMiddleware(teamFlags({ 'workflows:team-a': true }), {} as never))
    app.get('/api/v1/cells/:cellId/teams/:teamId/workers/:name/workflows', (c) =>
      c.json({ data: { workflows: [] } })
    )

    const off = await app.request('/api/v1/cells/cell-a/teams/team-a/workers/worker-a/workflows')
    expect(off.status).toBe(404)
    await expect(off.json()).resolves.toMatchObject({
      error: { code: 'OF_FEATURE_DISABLED', feature: 'workflows' },
    })
    const on = await app.request('/api/v1/cells/cell-a/teams/team-b/workers/worker-a/workflows')
    expect(on.status).toBe(200)
  })

  it('reads the create-body team without consuming the handler body', async () => {
    const app = new Hono()
    app.onError((error, c) => errorResponse(c, error))
    app.use('/api/v1/*', featureMiddleware(teamFlags({ 'queues:team-a': true }), {} as never))
    app.post('/api/v1/cells/:cellId/queues', async (c) =>
      c.json({ data: { body: await c.req.json() } }, 201)
    )

    const off = await app.request('/api/v1/cells/cell-a/queues', {
      method: 'POST',
      body: JSON.stringify({ teamId: 'team-a', name: 'jobs' }),
    })
    expect(off.status).toBe(404)
    const on = await app.request('/api/v1/cells/cell-a/queues', {
      method: 'POST',
      body: JSON.stringify({ teamId: 'team-b', name: 'jobs' }),
    })
    expect(on.status).toBe(201)
    await expect(on.json()).resolves.toEqual({
      data: { body: { teamId: 'team-b', name: 'jobs' } },
    })
  })

  it('resolves a cell-level resource id back to its owning team', async () => {
    const pool = {
      query: async (sql: string, params: unknown[]) => {
        expect(sql).toContain('plane_queues')
        expect(params).toEqual(['queue-a', 'cell-a'])
        return { rows: [{ team_id: 'team-a' }] }
      },
    }
    const app = new Hono()
    app.onError((error, c) => errorResponse(c, error))
    app.use('/api/v1/*', featureMiddleware(teamFlags({ 'queues:team-a': true }), pool as never))
    app.patch('/api/v1/cells/:cellId/queues/:queueId', (c) => c.json({ data: { ok: true } }))

    const res = await app.request('/api/v1/cells/cell-a/queues/queue-a', { method: 'PATCH' })
    expect(res.status).toBe(404)
    await expect(res.json()).resolves.toMatchObject({
      error: { code: 'OF_FEATURE_DISABLED', feature: 'queues' },
    })
  })

  it('does not let a decoy body team override the path resource owner', async () => {
    const pool = {
      query: async (sql: string, params: unknown[]) => {
        expect(sql).toContain('plane_queues')
        expect(params).toEqual(['queue-a', 'cell-a'])
        return { rows: [{ team_id: 'team-a' }] }
      },
    }
    const app = new Hono()
    app.onError((error, c) => errorResponse(c, error))
    app.use('/api/v1/*', featureMiddleware(teamFlags({ 'queues:team-a': true }), pool as never))
    app.patch('/api/v1/cells/:cellId/queues/:queueId', (c) => c.json({ data: { ok: true } }))

    const res = await app.request('/api/v1/cells/cell-a/queues/queue-a?teamId=team-b', {
      method: 'PATCH',
      body: JSON.stringify({ teamId: 'team-b', deliveryDelaySeconds: 0 }),
    })
    expect(res.status).toBe(404)
    await expect(res.json()).resolves.toMatchObject({
      error: { code: 'OF_FEATURE_DISABLED', feature: 'queues' },
    })
  })

  it('does not let a decoy query team override the create-body team', async () => {
    const app = new Hono()
    app.onError((error, c) => errorResponse(c, error))
    app.use('/api/v1/*', featureMiddleware(teamFlags({ 'queues:team-a': true }), {} as never))
    app.post('/api/v1/cells/:cellId/queues', (c) => c.json({ data: { ok: true } }, 201))

    const res = await app.request('/api/v1/cells/cell-a/queues?teamId=team-b', {
      method: 'POST',
      body: JSON.stringify({ teamId: 'team-a', name: 'jobs' }),
    })
    expect(res.status).toBe(404)
    await expect(res.json()).resolves.toMatchObject({
      error: { code: 'OF_FEATURE_DISABLED', feature: 'queues' },
    })
  })

  it('keeps Worker deploys that bind hidden primitives reachable for the team', async () => {
    const teamScoped = OF_FEATURE_DEFINITIONS.filter((feature) =>
      (feature.scopes as readonly string[]).includes('team')
    ).map((feature) => feature.id)
    expect(teamScoped).toEqual(
      expect.arrayContaining(['queues', 'hyperdrive', 'workflows', 'durableObjects'])
    )
    const off = Object.fromEntries(teamScoped.map((feature) => [`${feature}:team-a`, true]))
    const workerRoutes = [
      ['POST', '/api/v1/cells/:cellId/teams/:teamId/workers/:name/deploy'],
      ['POST', '/api/v1/cells/:cellId/teams/:teamId/workers/:name/deploy-source'],
      ['PATCH', '/api/v1/cells/:cellId/teams/:teamId/workers/:name'],
      ['GET', '/api/v1/cells/:cellId/teams/:teamId/workers/:name'],
    ] as const
    const app = new Hono()
    app.onError((error, c) => errorResponse(c, error))
    app.use('/api/v1/*', featureMiddleware(teamFlags(off), {} as never))
    for (const [method, template] of workerRoutes) {
      // A hidden primitive owns only its own management surface; the Worker
      // deploy and runtime-config path is core, so existing bindings keep
      // deploying and serving for the team that hid the primitive.
      expect(featureForRoute(method, template)).toBeUndefined()
      app.on(method, template, (c) => c.json({ data: { ok: true } }))
    }
    const bindings = {
      teamId: 'team-a',
      bindings: [
        { type: 'queue', name: 'JOBS', queue_name: 'jobs' },
        { type: 'durable_object_namespace', name: 'ROOM', class_name: 'Room' },
        { type: 'hyperdrive', name: 'DB', id: 'hd-1' },
        { type: 'workflow', name: 'FLOW', workflow_name: 'flow' },
      ],
    }
    for (const [method, template] of workerRoutes) {
      const path = template
        .replace(':cellId', 'cell-a')
        .replace(':teamId', 'team-a')
        .replace(':name', 'worker-a')
      const res = await app.request(path, {
        method,
        ...(method === 'GET' ? {} : { body: JSON.stringify(bindings) }),
      })
      expect(res.status, `${method} ${template}`).toBe(200)
    }
  })
})

describe('team-scoped aggregate row filtering', () => {
  it('drops only rows owned by off teams and memoizes team verdicts', () => {
    let lookups = 0
    const featureFlags: FeatureGateState = {
      isOn: () => true,
      isOff: () => false,
      isTeamOff: (_feature, team) => {
        lookups += 1
        return team === 'team-a'
      },
    }
    const rows = [
      { id: 'a1', team: 'team-a' },
      { id: 'b1', team: 'team-b' },
      { id: 'a2', team: 'team-a' },
      { id: 'system' },
    ]
    expect(filterRowsForTeamFeature(featureFlags, 'queues', rows, (row) => row.team)).toEqual([
      { id: 'b1', team: 'team-b' },
      { id: 'system' },
    ])
    expect(lookups).toBe(2)
  })

  it('returns every row when the state service predates team overrides', () => {
    const rows = [{ team: 'team-a' }]
    expect(filterRowsForTeamFeature(flags(), 'queues', rows, (row) => row.team)).toEqual(rows)
  })

  it('does not filter by a partial worker id prefix', () => {
    expect(teamIdFromWorkerId('team-a:worker')).toBe('team-a')
    expect(teamIdFromWorkerId('team-a')).toBeNull()
    expect(teamIdFromWorkerId(':worker')).toBeNull()
  })
})

describe('feature visibility in OpenAPI and MCP', () => {
  it('removes off-feature operations from OpenAPI and restores them by key', () => {
    const off = flags({ previews: false })
    const offDocument = buildOpenApiDocument(adminApp, {
      visibleRoute: (method, path) => featureRouteVisible(off, method, path),
    })
    expect(offDocument.paths[previewOpenApiPath]?.get).toBeUndefined()
    expect(offDocument.paths['/api/v1/cells']?.get).toBeDefined()

    const onDocument = buildOpenApiDocument(adminApp, {
      visibleRoute: (method, path) => featureRouteVisible(flags(), method, path),
    })
    expect(onDocument.paths[previewOpenApiPath]?.get).toBeDefined()
    expect(featureVisibilityKey(off)).not.toBe(featureVisibilityKey(flags()))
  })

  it('removes off-feature operations from the MCP catalog and off-feature tools from the tool list input', () => {
    const catalog = buildManagementCatalog(adminApp)
    expect(catalog.operations.some((operation) => operation.path === previewRoute)).toBe(true)
    const filtered = filterManagementCatalogForFeatures(catalog, flags({ previews: false }))
    expect(filtered.operations.some((operation) => operation.path === previewRoute)).toBe(false)
    expect(filtered.paths[previewRoute]?.get).toBeUndefined()
    expect(filtered.operations.some((operation) => operation.path === '/api/v1/cells')).toBe(true)

    expect(mcpToolVisible(flags({ mcp: false }), 'search')).toBe(false)
    expect(mcpToolVisible(flags({ mcp: false }), 'execute')).toBe(false)
    expect(mcpToolVisible(flags({ mcp: false }), 'access-request')).toBe(false)
    expect(mcpToolVisible(flags(), 'search')).toBe(true)
  })
})

describe('background job feature gates', () => {
  it('pauses only pause jobs while their feature is off and always runs continue jobs', () => {
    const off = flags({ imageBuilds: false, previews: false, apps: false, r2PublicAccess: false })
    expect(planeJobMayRun(off, 'image-build-queue-metrics')).toBe(false)
    expect(planeJobMayRun(flags({ imageBuilds: true }), 'image-build-queue-metrics')).toBe(true)
    expect(planeJobMayRun(off, 'r2-public-domain-verification-sweep')).toBe(false)
    expect(planeJobMayRun(flags(), 'r2-public-domain-verification-sweep')).toBe(true)

    // Cleanup/reconciliation is deliberately not paused: previews, migration,
    // certificate rotation, retention, backups and publication renewal keep
    // finishing work created while the feature was on.
    for (const job of [
      'preview-sweep',
      'container-migration-reconcile',
      'postgres-tls-rotation',
      'retention-sweep',
      'job-sweeper',
      'tls-verification-sweep',
      'publication-renewal',
    ]) {
      expect(planeJobMayRun(off, job), job).toBe(true)
    }
  })

  it('classifies every job name wired through the plane job runner', () => {
    const main = readFileSync(new URL('./main.ts', import.meta.url), 'utf8')
    const sweeper = readFileSync(new URL('./jobSweeper.ts', import.meta.url), 'utf8')
    const names = new Set<string>()
    for (const match of main.matchAll(/runPlaneJob\(\s*['"]([^'"]+)['"]/g)) names.add(match[1]!)
    for (const match of sweeper.matchAll(/runGuard\(\s*['"]([^'"]+)['"]/g)) names.add(match[1]!)
    expect(names.size).toBeGreaterThan(8)
    for (const name of names) {
      expect(
        isCoreBackgroundJob(name) || featureJobGate(name) !== undefined,
        `${name} is neither feature-owned nor core`
      ).toBe(true)
    }
    for (const name of FEATURE_CORE_BACKGROUND_JOBS) expect(names.has(name), name).toBe(true)
  })

  it('fails closed for an undeclared job instead of silently running it', () => {
    expect(() => planeJobMayRun(flags(), 'undeclared-job')).toThrow(
      'neither feature-owned nor listed as core'
    )
  })
})

describe('image build feature admission', () => {
  it('uses dynamic feature state when available and preserves the legacy embedded fallback', () => {
    expect(
      imageBuildsFeatureEnabled({
        featureFlags: flags({ imageBuilds: false }),
        imageBuilds: { enabled: true },
      })
    ).toBe(false)
    // Production FeatureFlags additionally resolves the provisioning check;
    // the helper deliberately has no second opinion once feature state exists.
    const state: Record<string, boolean> = { imageBuilds: false }
    const dynamic: FeatureGateState = {
      isOn: (feature) => state[feature] === true,
      isOff: (feature) => state[feature] === false,
    }
    expect(
      imageBuildsFeatureEnabled({ featureFlags: dynamic, imageBuilds: { enabled: true } })
    ).toBe(false)
    state.imageBuilds = true
    expect(
      imageBuildsFeatureEnabled({ featureFlags: dynamic, imageBuilds: { enabled: true } })
    ).toBe(true)
    expect(imageBuildsFeatureEnabled({ imageBuilds: { enabled: true } })).toBe(true)
    expect(imageBuildsFeatureEnabled({ imageBuilds: { enabled: false } })).toBe(false)
  })
})
