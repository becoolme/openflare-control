import { afterEach, describe, expect, it, vi } from 'vitest'
import { ref } from 'vue'
import { OF_FEATURE_DEFINITIONS, type OfFeatureId } from 'openflare-control/features'
import { consoleRouteFeatureIds, consoleRouteTemplateMatches } from '~/utils/features'
import { NAV_FOOTER, NAV_GROUPS, NAV_SETTINGS } from '~/utils/nav'

const consoleApiMock = vi.hoisted(() => vi.fn())
const teamSelectionMock = vi.hoisted(() => ({
  activeTeam: { value: '' },
  loaded: { value: true },
  error: { value: null as string | null },
  refresh: vi.fn(async () => undefined),
}))
vi.mock('~/composables/useConsoleApi', () => ({
  consoleApi: consoleApiMock,
  useTeamSelection: () => teamSelectionMock,
}))

type Middleware = (to: { path: string; meta?: unknown }) => Promise<unknown>

async function importUseFeatures() {
  vi.resetModules()
  const states = new Map<string, unknown>()
  vi.stubGlobal('useState', (key: string, init: () => unknown) => {
    if (!states.has(key)) states.set(key, ref(init()))
    return states.get(key)
  })
  return (await import('~/composables/useFeatures')).useFeatures()
}

async function importMiddleware(): Promise<Middleware> {
  vi.resetModules()
  vi.stubGlobal('defineNuxtRouteMiddleware', (middleware: unknown) => middleware)
  const module = await import('~/middleware/feature-gate.global')
  return module.default as Middleware
}

function featureStub(
  states: Partial<Record<OfFeatureId, string>>,
  error: string | null = null,
  loaded = error === null,
  ready = loaded
) {
  return {
    on: (id: OfFeatureId) => states[id] === 'on',
    status: (id: OfFeatureId) => states[id] ?? null,
    resolving: ref(false),
    error: ref(error),
    loaded: ref(loaded),
    ready: ref(ready),
    resolve: vi.fn(async () => undefined),
    refresh: vi.fn(async () => undefined),
  }
}

async function runMiddleware(options: {
  path: string
  meta?: unknown
  states: Partial<Record<OfFeatureId, string>>
  principalKind?: 'admin' | 'member'
  legacyBasicAuth?: boolean
  featureError?: string | null
  featuresLoaded?: boolean
  featuresReady?: boolean
}) {
  const navigate = vi.fn((target: unknown, navigateOptions: unknown) => ({
    target,
    options: navigateOptions,
  }))
  vi.stubGlobal('navigateTo', navigate)
  const features = featureStub(
    options.states,
    options.featureError ?? null,
    options.featuresLoaded ?? options.featureError == null,
    options.featuresReady ?? options.featuresLoaded ?? options.featureError == null
  )
  vi.stubGlobal('useFeatures', () => features)
  const authRefresh = vi.fn(async () => undefined)
  vi.stubGlobal('useConsoleAuth', () => ({
    principal: ref(
      options.principalKind ? { kind: options.principalKind, login: options.principalKind } : null
    ),
    legacyBasicAuth: ref(options.legacyBasicAuth === true),
    refresh: authRefresh,
  }))
  const middleware = await importMiddleware()
  const result = await middleware({ path: options.path, meta: options.meta })
  return { result, navigate, features, authRefresh }
}

afterEach(() => {
  teamSelectionMock.activeTeam.value = ''
  teamSelectionMock.loaded.value = true
  teamSelectionMock.error.value = null
  teamSelectionMock.refresh.mockClear()
  vi.unstubAllGlobals()
  vi.clearAllMocks()
})

describe('console feature route ownership', () => {
  it('matches static, parameterized and catch-all console route templates', () => {
    expect(consoleRouteTemplateMatches('/apps', '/apps')).toBe(true)
    expect(consoleRouteTemplateMatches('/apps', '/apps/new')).toBe(false)
    expect(consoleRouteTemplateMatches('/apps', '/apps/')).toBe(true)
    expect(consoleRouteTemplateMatches('/apps', '/APPS')).toBe(true)
    expect(consoleRouteTemplateMatches('/apps/:name', '/apps//api')).toBe(false)
    expect(consoleRouteTemplateMatches('/apps', '/apps//')).toBe(false)
    expect(consoleRouteTemplateMatches('/apps/:name/deployments', '/apps/api/deployments')).toBe(
      true
    )
    expect(consoleRouteTemplateMatches('/apps/:name/deployments', '/apps/api')).toBe(false)
    expect(consoleRouteTemplateMatches('/apps/:name', '/apps//')).toBe(false)
    expect(consoleRouteTemplateMatches('/containers/:path*', '/containers')).toBe(true)
    expect(consoleRouteTemplateMatches('/containers/:path*', '/containers/')).toBe(true)
    expect(consoleRouteTemplateMatches('/containers/:path*', '/containers/worker/Class')).toBe(true)
    expect(consoleRouteTemplateMatches('/containers/:path*', '/containers//')).toBe(false)
    expect(consoleRouteTemplateMatches('/containers/:path*', '/containers//worker')).toBe(false)
    expect(consoleRouteTemplateMatches('/containers/:path*', '/containers/worker//Class')).toBe(
      false
    )
  })

  it('resolves the feature owning each optional console surface', () => {
    expect(consoleRouteFeatureIds('/apps')).toEqual(['apps'])
    expect(consoleRouteFeatureIds('/projects/demo')).toEqual(['apps'])
    expect(consoleRouteFeatureIds('/apps/api/deployments')).toEqual(['apps'])
    expect(consoleRouteFeatureIds('/workers/api/containers')).toEqual(['workerContainers'])
    expect(consoleRouteFeatureIds('/containers/api/Worker')).toEqual(['workerContainers'])
    expect(consoleRouteFeatureIds('/browser-run')).toEqual(['browserRun'])
    expect(consoleRouteFeatureIds('/observability/analytics')).toEqual(['analytics'])
    // Worker traffic analytics come from the cell itself, not Analytics Engine.
    expect(consoleRouteFeatureIds('/workers/api/analytics')).toEqual([])
    expect(consoleRouteFeatureIds('/queues/jobs')).toEqual(['queues'])
    expect(consoleRouteFeatureIds('/hyperdrive/db')).toEqual(['hyperdrive'])
    expect(consoleRouteFeatureIds('/workflows/billing')).toEqual(['workflows'])
    expect(consoleRouteFeatureIds('/durable-objects/Counter')).toEqual(['durableObjects'])
    expect(consoleRouteFeatureIds('/workers')).toEqual([])
  })
})

describe('useFeatures', () => {
  it('reads the administrator status shape and exposes status, on and resolving', async () => {
    consoleApiMock.mockResolvedValue({
      features: [
        { id: 'apps', status: 'off' },
        { id: 'browserRun', status: 'on' },
        { id: 'analytics', status: 'unavailable' },
      ],
    })
    const features = await importUseFeatures()
    expect(features.resolving.value).toBe(true)

    await features.refresh()
    expect(consoleApiMock).toHaveBeenCalledWith('/api/v1/features', { timeout: 10000, retry: 0 })
    expect(features.status('apps')).toBe('off')
    expect(features.on('apps')).toBe(false)
    expect(features.status('browserRun')).toBe('on')
    expect(features.on('browserRun')).toBe(true)
    expect(features.status('analytics')).toBe('unavailable')
    expect(features.on('analytics')).toBe(false)
    expect(features.resolving.value).toBe(false)
    expect(features.error.value).toBeNull()
  })

  it('reads the narrower member shape', async () => {
    consoleApiMock.mockResolvedValue({
      features: [
        { id: 'apps', on: true },
        { id: 'browserRun', on: false },
      ],
    })
    const features = await importUseFeatures()
    await features.refresh()
    expect(features.status('apps')).toBe('on')
    expect(features.on('apps')).toBe(true)
    expect(features.status('browserRun')).toBe('off')
    expect(features.on('browserRun')).toBe(false)
  })

  it('deduplicates concurrent first reads', async () => {
    let resolveRead!: (value: unknown) => void
    consoleApiMock.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveRead = resolve
        })
    )
    const features = await importUseFeatures()
    const first = features.refresh()
    const second = features.refresh()
    expect(consoleApiMock).toHaveBeenCalledTimes(1)
    resolveRead({ features: [{ id: 'apps', on: true }] })
    await Promise.all([first, second])
    expect(features.on('apps')).toBe(true)
  })

  it('resolve ensures the first answer without re-reading it on every consumer', async () => {
    consoleApiMock.mockResolvedValue({ features: [{ id: 'apps', on: true }] })
    const features = await importUseFeatures()
    await features.resolve()
    await features.resolve()
    expect(consoleApiMock).toHaveBeenCalledTimes(1)
    await features.refresh()
    expect(consoleApiMock).toHaveBeenCalledTimes(2)
  })

  it('keeps a read failure as an error and lets the next resolve retry it', async () => {
    consoleApiMock.mockRejectedValueOnce(new Error('features down'))
    consoleApiMock.mockResolvedValue({ features: [{ id: 'apps', on: true }] })
    const features = await importUseFeatures()
    await features.refresh()
    expect(features.error.value).toBe('features down')
    expect(features.resolving.value).toBe(false)
    expect(features.loaded.value).toBe(false)

    await features.resolve()
    expect(consoleApiMock).toHaveBeenCalledTimes(2)
    expect(features.error.value).toBeNull()
    expect(features.loaded.value).toBe(true)
    expect(features.on('apps')).toBe(true)
  })

  it('fails resolution once instead of looking empty forever on a malformed answer', async () => {
    consoleApiMock.mockResolvedValue({ features: [{ id: 'apps' }] })
    const features = await importUseFeatures()
    await features.refresh()
    expect(features.error.value).toContain('malformed')
    expect(features.resolving.value).toBe(false)
    expect(features.loaded.value).toBe(false)
  })

  it('overlays team-scoped primitive state for the active team only', async () => {
    teamSelectionMock.activeTeam.value = 'team-a'
    const teamFeatures = [
      'queues',
      'hyperdrive',
      'workflows',
      'durableObjects',
      'r2PublicAccess',
      'd1TimeTravel',
      'tcpIngress',
    ].map((id) => ({ id, status: id === 'queues' ? 'off' : 'on' }))
    consoleApiMock.mockImplementation((path: string) => {
      if (path === '/api/v1/features') {
        return Promise.resolve({
          features: [
            { id: 'apps', status: 'on' },
            { id: 'queues', status: 'on' },
          ],
        })
      }
      if (path === '/api/v1/teams/team-a/features') {
        return Promise.resolve({ features: teamFeatures })
      }
      return Promise.reject(new Error(`unexpected read ${path}`))
    })
    const features = await importUseFeatures()
    await features.refresh()

    expect(features.on('queues')).toBe(false)
    expect(features.status('hyperdrive')).toBe('on')
    expect(features.on('apps')).toBe(true)
    expect(consoleApiMock).toHaveBeenCalledWith('/api/v1/features', {
      timeout: 10000,
      retry: 0,
    })
    expect(consoleApiMock).toHaveBeenCalledWith('/api/v1/teams/team-a/features', {
      timeout: 10000,
      retry: 0,
    })
  })

  it('treats an incomplete team feature answer as malformed instead of silently reopening it', async () => {
    teamSelectionMock.activeTeam.value = 'team-a'
    consoleApiMock.mockImplementation((path: string) => {
      if (path === '/api/v1/features') return Promise.resolve({ features: [] })
      if (path === '/api/v1/teams/team-a/features') {
        return Promise.resolve({ features: [{ id: 'queues', status: 'off' }] })
      }
      return Promise.reject(new Error(`unexpected read ${path}`))
    })
    const features = await importUseFeatures()
    await features.refresh()
    expect(features.error.value).toContain('malformed')
  })
})

describe('feature route middleware', () => {
  it('lets core routes through without reading feature state', async () => {
    const { result, navigate, features } = await runMiddleware({
      path: '/workers',
      states: { apps: 'off' },
      principalKind: 'admin',
    })
    expect(result).toBeUndefined()
    expect(navigate).not.toHaveBeenCalled()
    expect(features.resolve).not.toHaveBeenCalled()
  })

  it('lets an owned route through while its feature is on', async () => {
    const { result, navigate } = await runMiddleware({
      path: '/apps/api/deployments',
      states: { apps: 'on' },
      principalKind: 'admin',
    })
    expect(result).toBeUndefined()
    expect(navigate).not.toHaveBeenCalled()
  })

  it('sends an administrator to the feature-off page for an off or unavailable feature', async () => {
    for (const status of ['off', 'unavailable']) {
      const { result, navigate, authRefresh } = await runMiddleware({
        path: '/apps/api/deployments',
        states: { apps: status },
        principalKind: 'admin',
      })
      expect(authRefresh).toHaveBeenCalled()
      expect(navigate).toHaveBeenCalledWith(
        { path: '/feature-off', query: { feature: 'apps' } },
        { replace: true }
      )
      expect(result).toEqual({
        target: { path: '/feature-off', query: { feature: 'apps' } },
        options: { replace: true },
      })
    }
  })

  it('sends a member to the not-found page instead of revealing feature state', async () => {
    const { result, navigate } = await runMiddleware({
      path: '/browser-run',
      states: { browserRun: 'off' },
      principalKind: 'member',
    })
    expect(navigate).toHaveBeenCalledWith({ path: '/not-found' }, { replace: true })
    expect(result).toEqual({ target: { path: '/not-found' }, options: { replace: true } })
  })

  it('does not let a trailing slash bypass ownership of the same route', async () => {
    const { navigate } = await runMiddleware({
      path: '/apps/',
      states: { apps: 'off' },
      principalKind: 'member',
    })
    expect(navigate).toHaveBeenCalledWith({ path: '/not-found' }, { replace: true })
  })

  it('does not let route case bypass ownership of the same page', async () => {
    const { navigate } = await runMiddleware({
      path: '/APPS',
      states: { apps: 'off' },
      principalKind: 'member',
    })
    expect(navigate).toHaveBeenCalledWith({ path: '/not-found' }, { replace: true })
  })

  it('treats legacy basic auth as an operator who may manage features', async () => {
    const { navigate } = await runMiddleware({
      path: '/observability/analytics',
      states: { analytics: 'off' },
      legacyBasicAuth: true,
    })
    expect(navigate).toHaveBeenCalledWith(
      { path: '/feature-off', query: { feature: 'analytics' } },
      { replace: true }
    )
  })

  it('honours feature ownership declared in page metadata', async () => {
    const { navigate } = await runMiddleware({
      path: '/unregistered-feature-page',
      meta: { feature: 'browserRun' },
      states: { browserRun: 'off' },
      principalKind: 'member',
    })
    expect(navigate).toHaveBeenCalledWith({ path: '/not-found' }, { replace: true })
  })

  it('fails open when the first feature read failed', async () => {
    const { result, navigate } = await runMiddleware({
      path: '/apps',
      states: {},
      featureError: 'features unavailable',
      featuresLoaded: false,
      principalKind: 'admin',
    })
    expect(result).toBeUndefined()
    expect(navigate).not.toHaveBeenCalled()
  })

  it('fails open when the instance answered but the active team state never did', async () => {
    const { result, navigate } = await runMiddleware({
      path: '/queues',
      states: { queues: 'on' },
      featureError: 'team features unavailable',
      featuresLoaded: true,
      featuresReady: false,
      principalKind: 'admin',
    })
    expect(result).toBeUndefined()
    expect(navigate).not.toHaveBeenCalled()
  })

  it('keeps the last known decision when a later feature refresh fails', async () => {
    const { navigate } = await runMiddleware({
      path: '/apps',
      states: { apps: 'off' },
      featureError: 'features unavailable',
      featuresLoaded: true,
      principalKind: 'admin',
    })
    expect(navigate).toHaveBeenCalledWith(
      { path: '/feature-off', query: { feature: 'apps' } },
      { replace: true }
    )
  })
})

describe('navigation feature ownership', () => {
  it('keeps every registry-owned nav key on the feature that owns it', () => {
    const items = [...NAV_GROUPS.flatMap((group) => group.items), ...NAV_FOOTER, ...NAV_SETTINGS]
    for (const definition of OF_FEATURE_DEFINITIONS) {
      for (const key of definition.owns.navItems) {
        // Dynamic namespaces are materialized from authenticated plane data
        // rather than the static navigation table (currently extension
        // manifests under `Extension:*`).
        if (key.endsWith(':*')) continue
        const item = items.find((entry) => entry.key === key)
        expect(item, `${definition.id} owns nav item ${key}`).toBeDefined()
        expect(item?.feature, key).toBe(definition.id)
      }
    }
  })

  it('makes every routed nav item either feature-owned or core, with no capability keys left', () => {
    const items = [...NAV_GROUPS.flatMap((group) => group.items), ...NAV_FOOTER, ...NAV_SETTINGS]
    const owners = new Map<string, string[]>()
    for (const definition of OF_FEATURE_DEFINITIONS) {
      for (const key of definition.owns.navItems) {
        owners.set(key, [...(owners.get(key) ?? []), definition.id])
      }
    }
    for (const item of items.filter((entry) => entry.to)) {
      expect(item).not.toHaveProperty('requires')
      const ownedBy = owners.get(item.key) ?? []
      if (item.feature) expect(ownedBy).toContain(item.feature)
      else expect(ownedBy, `${item.key} is core`).toEqual([])
    }
  })
})
