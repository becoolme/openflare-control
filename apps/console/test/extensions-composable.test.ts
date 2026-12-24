import { afterEach, describe, expect, it, vi } from 'vitest'
import { ref } from 'vue'
import type { OfFeatureId } from 'openflare-control/features'

const consoleApiMock = vi.hoisted(() => vi.fn())
vi.mock('~/composables/useConsoleApi', () => ({ consoleApi: consoleApiMock }))

function features(states: Partial<Record<OfFeatureId, boolean>>) {
  return {
    on: (id: OfFeatureId) => states[id] === true,
    ready: ref(true),
    resolve: vi.fn(async () => undefined),
    refresh: vi.fn(async () => undefined),
  }
}

async function importUseExtensions(states: Partial<Record<OfFeatureId, boolean>>) {
  vi.resetModules()
  const state = new Map<string, unknown>()
  vi.stubGlobal('useState', (key: string, init: () => unknown) => {
    if (!state.has(key)) state.set(key, ref(init()))
    return state.get(key)
  })
  vi.stubGlobal('useFeatures', () => features(states))
  return (await import('~/composables/useExtensions')).useExtensions()
}

afterEach(() => {
  consoleApiMock.mockReset()
  vi.unstubAllGlobals()
})

describe('useExtensions', () => {
  it('turns public manifest entries into extension navigation items', async () => {
    consoleApiMock.mockResolvedValue({
      extensions: [
        {
          id: 'example',
          name: 'Example',
          feature: 'extensions',
          navItems: [
            { key: 'home', label: 'Example home', path: '/' },
            { key: 'settings', label: 'Extension settings', path: '/settings' },
          ],
        },
      ],
    })
    const extensions = await importUseExtensions({ extensions: true })
    await extensions.resolve()
    expect(consoleApiMock).toHaveBeenCalledWith('/api/v1/extensions', {
      timeout: 10000,
      retry: 0,
    })
    expect(extensions.items.value).toEqual([
      {
        key: 'Extension:example:home',
        icon: 'Extension',
        literalLabel: true,
        label: 'Example home',
        to: '/ext/example/',
        hardNav: true,
        feature: 'extensions',
      },
      {
        key: 'Extension:example:settings',
        icon: 'Extension',
        literalLabel: true,
        label: 'Extension settings',
        to: '/ext/example/settings',
        hardNav: true,
        feature: 'extensions',
      },
    ])
  })

  it('hides the whole namespace while extensions are off', async () => {
    consoleApiMock.mockResolvedValue({
      extensions: [
        {
          id: 'example',
          name: 'Example',
          feature: 'extensions',
          navItems: [{ key: 'home', label: 'Example home', path: '/' }],
        },
      ],
    })
    const extensions = await importUseExtensions({ extensions: false })
    await extensions.resolve()
    expect(extensions.items.value).toEqual([])
  })

  it('hides every item while the extension-level feature is off', async () => {
    consoleApiMock.mockResolvedValue({
      extensions: [
        {
          id: 'example',
          name: 'Example',
          feature: 'queues',
          navItems: [{ key: 'home', label: 'Example home', path: '/', feature: 'extensions' }],
        },
      ],
    })
    // The item's own feature is on; only the extension-level gate can hide it.
    const extensions = await importUseExtensions({ extensions: true, queues: false })
    await extensions.resolve()
    expect(extensions.items.value).toEqual([])
  })

  it('applies an item feature independently of the manifest default', async () => {
    consoleApiMock.mockResolvedValue({
      extensions: [
        {
          id: 'example',
          name: 'Example',
          feature: 'extensions',
          navItems: [
            { key: 'home', label: 'Home', path: '/' },
            { key: 'queues', label: 'Queues', path: '/queues', feature: 'queues' },
          ],
        },
      ],
    })
    const extensions = await importUseExtensions({ extensions: true, queues: false })
    await extensions.resolve()
    expect(extensions.items.value.map((item) => item.key)).toEqual(['Extension:example:home'])
  })
})
