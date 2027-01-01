import { afterEach, describe, expect, it, vi } from 'vitest'
import { ref } from 'vue'
import type { OfFeatureId } from 'openflare-control/features'

const consoleApiMock = vi.hoisted(() => vi.fn())
vi.mock('~/composables/useConsoleApi', () => ({ consoleApi: consoleApiMock }))

function features(states: Partial<Record<OfFeatureId, boolean>>, ready = true) {
  return {
    on: (id: OfFeatureId) => states[id] === true,
    ready: ref(ready),
    resolve: vi.fn(async () => undefined),
    refresh: vi.fn(async () => undefined),
  }
}

async function importUseExtensions(states: Partial<Record<OfFeatureId, boolean>>, ready = true) {
  vi.resetModules()
  const state = new Map<string, unknown>()
  vi.stubGlobal('useState', (key: string, init: () => unknown) => {
    if (!state.has(key)) state.set(key, ref(init()))
    return state.get(key)
  })
  vi.stubGlobal('useFeatures', () => features(states, ready))
  return (await import('~/composables/useExtensions')).useExtensions()
}

const payload = {
  truncated: false,
  extensions: [
    {
      id: 'hello',
      displayName: 'Hello',
      navItems: [
        { id: 'home', label: 'Hello home', path: '/ext/hello' },
        { id: 'settings', label: 'Hello settings', path: '/ext/hello/settings', icon: 'gear' },
      ],
    },
  ],
}

afterEach(() => {
  consoleApiMock.mockReset()
  vi.unstubAllGlobals()
})

describe('useExtensions', () => {
  it('turns the nav endpoint into hard-navigating extension entries', async () => {
    consoleApiMock.mockResolvedValue(payload)
    const extensions = await importUseExtensions({ extensions: true })
    await extensions.resolve()
    expect(consoleApiMock).toHaveBeenCalledWith('/api/v1/extensions/nav', {
      timeout: 10000,
      retry: 0,
    })
    expect(extensions.items.value).toEqual([
      {
        key: 'Extension:hello:home',
        icon: 'Extension',
        literalLabel: true,
        label: 'Hello home',
        to: '/ext/hello/',
        hardNav: true,
        feature: 'extensions',
      },
      {
        key: 'Extension:hello:settings',
        icon: 'Extension',
        literalLabel: true,
        label: 'Hello settings',
        to: '/ext/hello/settings',
        hardNav: true,
        feature: 'extensions',
      },
    ])
  })

  it('renders nothing while the extensions feature is off or not yet known', async () => {
    consoleApiMock.mockResolvedValue(payload)
    const off = await importUseExtensions({ extensions: false })
    await off.resolve()
    expect(off.items.value).toEqual([])
    const unknown = await importUseExtensions({ extensions: true }, false)
    await unknown.resolve()
    expect(unknown.items.value).toEqual([])
  })

  it('drops entries whose path leaves the extension slot or whose id is malformed', async () => {
    consoleApiMock.mockResolvedValue({
      extensions: [
        {
          id: 'hello',
          displayName: 'Hello',
          navItems: [
            { id: 'other', label: 'Other slot', path: '/ext/other/' },
            { id: 'prefix', label: 'Prefix trick', path: '/ext/hello-evil/' },
            { id: 'script', label: 'Script', path: 'javascript:alert(1)' },
            { id: 'core', label: 'Core page', path: '/settings' },
            { id: 'ok', label: 'Fine', path: '/ext/hello/ok' },
          ],
        },
        {
          id: 'Bad_Id',
          displayName: 'Bad',
          navItems: [{ id: 'x', label: 'x', path: '/ext/Bad_Id/' }],
        },
      ],
    })
    const extensions = await importUseExtensions({ extensions: true })
    await extensions.resolve()
    expect(extensions.items.value.map((item) => item.key)).toEqual(['Extension:hello:ok'])
  })

  it('shows no entries when the nav request fails, and loads once', async () => {
    consoleApiMock.mockRejectedValue(new Error('offline'))
    const extensions = await importUseExtensions({ extensions: true })
    await extensions.resolve()
    expect(extensions.items.value).toEqual([])
    expect(extensions.error.value).toBe('offline')
    consoleApiMock.mockResolvedValue(payload)
    await extensions.refresh()
    expect(extensions.items.value).toHaveLength(2)
    await extensions.resolve()
    expect(consoleApiMock).toHaveBeenCalledTimes(2)
  })
})
