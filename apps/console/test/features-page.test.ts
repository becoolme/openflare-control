import { flushPromises, mount } from '@vue/test-utils'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { OF_FEATURE_DEFINITIONS } from 'openflare-control/features'
import FeaturesPage from '~/pages/features.vue'
import UiBadge from '~/components/ui/Badge.vue'
import UiButton from '~/components/ui/Button.vue'
import UiSkeleton from '~/components/ui/Skeleton.vue'
import UiSwitch from '~/components/ui/Switch.vue'
import { useConsoleAuth } from '~/composables/useConsoleAuth'
import { en } from '~/locales/en'
import { zhCN } from '~/locales/zh-CN'
import { zhTW } from '~/locales/zh-TW'
import { useI18n } from '~/composables/useI18n'

const { apiMock, sharedRefresh } = vi.hoisted(() => ({
  apiMock: vi.fn(),
  sharedRefresh: vi.fn(),
}))

vi.mock('~/composables/useConsoleApi', async (importOriginal) => {
  const actual = await importOriginal<typeof import('~/composables/useConsoleApi')>()
  return { ...actual, consoleApi: apiMock }
})

vi.mock('~/composables/useConsoleAuth', async () => {
  const { ref } = await import('vue')
  const state = {
    principal: ref<{ kind: 'admin' | 'member'; login: string } | null>({
      kind: 'admin',
      login: 'admin',
    }),
    legacyBasicAuth: ref(false),
    loaded: ref(true),
    refresh: vi.fn(async () => undefined),
  }
  return { useConsoleAuth: () => state }
})

vi.mock('~/composables/useFeatures', () => ({
  useFeatures: () => ({ refresh: sharedRefresh }),
}))

vi.mock('~/composables/useAction', async () => {
  const { ref } = await import('vue')
  return {
    useAction: () => {
      const pending = ref(false)
      const error = ref<string | null>(null)
      const errorDetail = ref<{ message: string; code?: string; status?: number } | null>(null)
      return {
        pending,
        error,
        errorDetail,
        async run(fn: () => Promise<unknown>) {
          pending.value = true
          error.value = null
          errorDetail.value = null
          try {
            return await fn()
          } catch (failure) {
            const e = failure as Error & { code?: string; status?: number }
            error.value = e.message
            errorDetail.value = { message: e.message, code: e.code, status: e.status }
            return undefined
          } finally {
            pending.value = false
          }
        },
      }
    },
  }
})

vi.stubGlobal('definePageMeta', () => undefined)

interface FeatureRow {
  id: string
  status: 'on' | 'off' | 'unavailable'
  reason?: {
    code: 'dependency_off' | 'not_installed' | 'capability_missing' | 'capability_unknown'
    featureIds?: string[]
    check?: string
    missingKeys?: string[]
    cells?: string[]
  }
  overridden: boolean
  default: boolean
  stage: 'stable' | 'beta' | 'labs'
  revision: number
}

const feature = (id: string, overrides: Partial<FeatureRow> = {}): FeatureRow => ({
  id,
  status: 'on',
  overridden: false,
  default: true,
  stage: 'stable',
  revision: 0,
  ...overrides,
})

const mcpOn = () => feature('mcp', { revision: 3 })
const browserUnavailable = () =>
  feature('browserRun', {
    status: 'unavailable',
    reason: { code: 'capability_missing', missingKeys: ['browser'], cells: ['cell-a'] },
  })

function installApi(rows: FeatureRow[] = [mcpOn(), browserUnavailable()]) {
  apiMock.mockImplementation(async (path: string, options: Record<string, unknown> = {}) => {
    if (path === '/api/v1/features' && !options.method) return { features: rows }
    throw new Error(`unexpected consoleApi: ${options.method ?? 'GET'} ${path}`)
  })
}

async function mountPage() {
  const wrapper = mount(FeaturesPage, {
    global: {
      components: { UiBadge, UiButton, UiSkeleton, UiSwitch },
      stubs: { teleport: true },
    },
  })
  await flushPromises()
  return wrapper
}

function apiError(message: string, code: string, status = 409) {
  return Object.assign(new Error(message), { code, status })
}

beforeEach(() => {
  apiMock.mockReset()
  sharedRefresh.mockReset()
  sharedRefresh.mockResolvedValue(undefined)
  installApi()
  const auth = useConsoleAuth()
  auth.principal.value = { kind: 'admin', login: 'admin' }
  auth.legacyBasicAuth.value = false
  auth.loaded.value = true
  useI18n().setLocale('en')
})

describe('features settings page', () => {
  it('has a localized name and description for every registry feature', () => {
    for (const catalog of [en, zhCN, zhTW]) {
      const messages = catalog as Record<string, string>
      for (const definition of OF_FEATURE_DEFINITIONS) {
        expect(messages[`feature.${definition.id}.name`], definition.id).toBeTruthy()
        expect(messages[`feature.${definition.id}.description`], definition.id).toBeTruthy()
      }
    }
  })

  it('groups stable rows, explains empty beta and labs sections and shows unavailable reasons', async () => {
    const wrapper = await mountPage()
    expect(wrapper.get('[data-test="feature-row-mcp"]').text()).toContain('MCP access')
    expect(wrapper.get('[data-test="feature-row-browserRun"]').text()).toContain(
      'Unavailable because no cell reports the required capability: browser'
    )
    expect(wrapper.get('[data-test="feature-row-browserRun"] a').attributes('href')).toContain(
      'runtime-settings.md#feature-overrides'
    )
    expect(wrapper.get('[data-test="feature-section-beta"]').text()).toContain(
      'No beta features are currently registered.'
    )
    expect(wrapper.get('[data-test="feature-section-labs"]').text()).toContain(
      'No labs features are currently registered.'
    )
    expect(
      (wrapper.get('[data-test="switch-feature-browserRun"]').element as HTMLButtonElement).disabled
    ).toBe(true)
  })

  it('does not present empty sections as known state when the first read fails', async () => {
    apiMock.mockImplementation(async () => {
      throw new Error('plane unavailable')
    })
    const wrapper = await mountPage()
    expect(wrapper.get('[data-test="features-load-error"]').text()).toContain('plane unavailable')
    expect(wrapper.find('[data-test="feature-section-stable"]').exists()).toBe(false)
    expect(wrapper.find('[data-test="feature-section-beta"]').exists()).toBe(false)
    expect(wrapper.find('[data-test="feature-section-labs"]').exists()).toBe(false)
  })

  it('hides the administrator controls and data read from a member', async () => {
    const auth = useConsoleAuth()
    auth.principal.value = { kind: 'member', login: 'member' }
    const wrapper = await mountPage()
    expect(wrapper.get('[data-test="features-admin-only"]').text()).toContain(
      'Administrator access required'
    )
    expect(apiMock).not.toHaveBeenCalled()
    expect(wrapper.find('[data-test="feature-row-mcp"]').exists()).toBe(false)
  })

  it('previews impact, disables with the preview revision and refreshes shared feature state', async () => {
    const rows = [mcpOn()]
    installApi(rows)
    apiMock.mockImplementation(async (path: string, options: Record<string, unknown> = {}) => {
      if (path === '/api/v1/features' && !options.method) return { features: rows }
      if (path === '/api/v1/system/features/mcp/impact' && !options.method) {
        return {
          feature: { ...mcpOn(), revision: 5 },
          impact: {
            message: 'Existing resources are not stopped by this override.',
            counts: { registeredClients: 2 },
          },
        }
      }
      if (path === '/api/v1/system/features/mcp' && options.method === 'PUT') {
        expect(options.body).toEqual({ enabled: false, revision: 5 })
        return { feature: feature('mcp', { status: 'off', overridden: true, revision: 6 }) }
      }
      throw new Error(`unexpected consoleApi: ${options.method ?? 'GET'} ${path}`)
    })

    const wrapper = await mountPage()
    await wrapper.get('[data-test="switch-feature-mcp"]').trigger('click')
    await flushPromises()
    const dialog = wrapper.get('[data-test="feature-disable-dialog"]')
    expect(dialog.text()).toContain('Existing resources keep running and stay metered')
    expect(dialog.text()).toContain('Registered clients')
    expect(dialog.text()).toContain('2')

    await dialog.get('[data-test="confirm-disable-feature"]').trigger('click')
    await flushPromises()
    expect(sharedRefresh).toHaveBeenCalled()
    expect(wrapper.find('[data-test="feature-disable-dialog"]').exists()).toBe(false)
    const row = wrapper.get('[data-test="feature-row-mcp"]')
    expect(row.text()).toContain('Off by administrator')
    expect(row.find('[data-test="reset-feature-mcp"]').exists()).toBe(true)
  })

  it('enables an off feature and resets an override to default', async () => {
    const rows = [feature('previews', { status: 'off', overridden: true, revision: 4 })]
    installApi(rows)
    apiMock.mockImplementation(async (path: string, options: Record<string, unknown> = {}) => {
      if (path === '/api/v1/features' && !options.method) return { features: rows }
      if (path === '/api/v1/system/features/previews' && options.method === 'PUT') {
        const body = options.body as { enabled: boolean | null }
        return {
          feature:
            body.enabled === null
              ? feature('previews', { revision: 0 })
              : feature('previews', { overridden: true, revision: 5 }),
        }
      }
      throw new Error(`unexpected consoleApi: ${options.method ?? 'GET'} ${path}`)
    })
    const wrapper = await mountPage()

    await wrapper.get('[data-test="switch-feature-previews"]').trigger('click')
    await flushPromises()
    expect(apiMock).toHaveBeenLastCalledWith('/api/v1/system/features/previews', {
      method: 'PUT',
      body: { enabled: true, revision: 4 },
    })

    await wrapper.get('[data-test="reset-feature-previews"]').trigger('click')
    await flushPromises()
    expect(apiMock).toHaveBeenLastCalledWith('/api/v1/system/features/previews', {
      method: 'PUT',
      body: { enabled: null, revision: 5 },
    })
  })

  it('reloads the row instead of retrying silently after a revision conflict', async () => {
    installApi([feature('mcp', { status: 'off', overridden: true, revision: 3 })])
    let reads = 0
    apiMock.mockImplementation(async (path: string, options: Record<string, unknown> = {}) => {
      if (path === '/api/v1/features' && !options.method) {
        reads += 1
        return {
          features: [
            reads === 1
              ? feature('mcp', { status: 'off', overridden: true, revision: 3 })
              : feature('mcp', { revision: 4 }),
          ],
        }
      }
      if (path === '/api/v1/system/features/mcp' && options.method === 'PUT') {
        throw apiError('Feature mcp changed since revision was read', 'OF_FEATURE_CONFLICT')
      }
      throw new Error(`unexpected consoleApi: ${options.method ?? 'GET'} ${path}`)
    })
    const wrapper = await mountPage()
    await wrapper.get('[data-test="switch-feature-mcp"]').trigger('click')
    await flushPromises()

    expect(reads).toBe(2)
    expect(wrapper.get('[data-test="feature-error-mcp"]').text()).toContain(
      'changed in another session'
    )
    expect(wrapper.get('[data-test="feature-row-mcp"]').text()).toContain('On')
  })

  it('reloads the reason when enabling is rejected as unavailable', async () => {
    installApi([feature('apps', { status: 'off', overridden: true, revision: 2 })])
    let reads = 0
    apiMock.mockImplementation(async (path: string, options: Record<string, unknown> = {}) => {
      if (path === '/api/v1/features' && !options.method) {
        reads += 1
        return {
          features: [
            reads === 1
              ? feature('apps', { status: 'off', overridden: true, revision: 2 })
              : feature('apps', {
                  status: 'unavailable',
                  overridden: true,
                  revision: 2,
                  reason: {
                    code: 'capability_missing',
                    missingKeys: ['standaloneContainers'],
                    cells: ['cell-a'],
                  },
                }),
          ],
        }
      }
      if (path === '/api/v1/system/features/apps' && options.method === 'PUT') {
        throw apiError('Feature apps is unavailable', 'OF_FEATURE_UNAVAILABLE')
      }
      throw new Error(`unexpected consoleApi: ${options.method ?? 'GET'} ${path}`)
    })
    const wrapper = await mountPage()
    await wrapper.get('[data-test="switch-feature-apps"]').trigger('click')
    await flushPromises()

    expect(reads).toBe(2)
    expect(wrapper.get('[data-test="feature-error-apps"]').text()).toContain(
      'cannot be enabled on this installation'
    )
    expect(wrapper.get('[data-test="feature-row-apps"]').text()).toContain('standaloneContainers')
    expect(
      (wrapper.get('[data-test="switch-feature-apps"]').element as HTMLButtonElement).disabled
    ).toBe(true)
  })
})
