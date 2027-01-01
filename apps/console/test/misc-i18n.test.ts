import { flushPromises, mount } from '@vue/test-utils'
import { computed, onMounted, reactive, ref, watch } from 'vue'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import I18nText from '~/components/I18nText.vue'
import CellsPage from '~/pages/cells.vue'
import KitApiPage from '~/pages/kit/api.vue'
import MetricsPage from '~/pages/observability/metrics.vue'
import UiButton from '~/components/ui/Button.vue'
import { useAction } from '~/composables/useAction'
import { translate, useI18n } from '~/composables/useI18n'

const api = vi.fn()
const passthrough = { template: '<div><slot /></div>' }

beforeEach(() => {
  api.mockReset()
  for (const [name, value] of Object.entries({
    computed,
    reactive,
    ref,
    watch,
    onMounted,
    definePageMeta: () => undefined,
    consoleApi: api,
    useAction,
    useToasts: () => ({ ok: vi.fn(), err: vi.fn() }),
  }))
    vi.stubGlobal(name, value)
})

afterEach(() => {
  useI18n().setLocale('en')
  vi.unstubAllGlobals()
})

describe('misc console pages localization', () => {
  it('renders the cells page and its drain dialog in Simplified Chinese', async () => {
    vi.stubGlobal('useConsoleAuth', () => ({
      principal: ref({ kind: 'admin', login: 'admin' }),
      legacyBasicAuth: ref(false),
    }))
    vi.stubGlobal('useCellSelection', () => ({ refresh: vi.fn() }))
    vi.stubGlobal('useLazyAsyncData', () => ({
      data: ref({
        cells: [
          {
            cellId: 'cell-1',
            clusterId: 'cluster',
            revision: 3,
            status: 'ACTIVE',
            endpoints: [],
            endpointsUpdatedAt: null,
            workerCount: 2,
          },
        ],
      }),
      pending: ref(false),
      error: ref(null),
      refresh: vi.fn(),
    }))
    useI18n().setLocale('zh-CN')
    const wrapper = mount(CellsPage, {
      global: { components: { I18nText, UiButton }, stubs: { teleport: true } },
    })
    await flushPromises()

    expect(wrapper.text()).toContain(translate('zh-CN', 'cellsPage.eyebrow'))
    expect(wrapper.text()).toContain(translate('zh-CN', 'cellsPage.edgeEndpoints'))
    expect(wrapper.text()).toContain(translate('zh-CN', 'cellsPage.notRegistered'))
    expect(wrapper.text()).toContain(translate('zh-CN', 'cellsPage.addGuide'))
    expect(wrapper.text()).toContain(translate('zh-CN', 'cellsPage.removeGuide'))
    expect(wrapper.html()).toContain('docs/cells.md#add-a-cell')
    expect(wrapper.html()).toContain('docs/cells.md#remove-a-cell')
    expect(wrapper.text()).not.toContain('Edge endpoints')
    const drain = wrapper
      .findAll('button')
      .find((b) => b.text() === translate('zh-CN', 'cellsPage.drain'))
    expect(drain).toBeTruthy()
    await drain!.trigger('click')
    await flushPromises()
    expect(wrapper.text()).toContain(translate('zh-CN', 'cellsPage.drainTitle', { cell: 'cell-1' }))
    expect(wrapper.text()).toContain(translate('zh-CN', 'cellsPage.drainBodyNew'))
  })

  it('renders the usage page in Traditional Chinese with localized windows', async () => {
    vi.stubGlobal('useCellSelection', () => ({ activeCell: ref('cell-1'), resolving: ref(false) }))
    vi.stubGlobal('useTeamSelection', () => ({ activeTeam: ref('team-1') }))
    vi.stubGlobal('useLazyAsyncData', () => ({
      data: ref({
        windowMs: 86_400_000,
        workers: [],
        batches: 0,
        entries: 0,
        oldestWindow: null,
        newestWindow: null,
      }),
      pending: ref(false),
      error: ref(null),
      refresh: vi.fn(),
    }))
    useI18n().setLocale('zh-TW')
    const wrapper = mount(MetricsPage, {
      global: {
        components: { UiButton },
        stubs: {
          UiSegmented: passthrough,
          UiSegment: passthrough,
          UiMetricCard: { props: ['label'], template: '<div>{{ label }}<slot /></div>' },
          UiNum: { props: ['value'], template: '<span>{{ value }}</span>' },
          UiBytes: { props: ['value'], template: '<span>{{ value }}</span>' },
          NuxtLink: passthrough,
        },
      },
    })
    await flushPromises()

    expect(wrapper.text()).toContain(translate('zh-TW', 'usagePage.title'))
    expect(wrapper.text()).toContain(translate('zh-TW', 'usagePage.window.24h'))
    expect(wrapper.text()).toContain(translate('zh-TW', 'usagePage.requests'))
    expect(wrapper.text()).toContain(translate('zh-TW', 'usagePage.empty'))
    expect(wrapper.text()).not.toContain('No metered traffic')
  })

  it('renders the API coverage diagnostics chrome in Simplified Chinese', async () => {
    vi.stubGlobal('useCellSelection', () => ({
      activeCell: ref(''),
      refresh: vi.fn(async () => {}),
      resolving: ref(false),
    }))
    useI18n().setLocale('zh-CN')
    const wrapper = mount(KitApiPage, {
      global: { components: { I18nText, UiButton }, stubs: { UiSkeletonRows: true } },
    })
    await flushPromises()

    expect(wrapper.text()).toContain(translate('zh-CN', 'kitApi.eyebrow'))
    expect(wrapper.text()).toContain(translate('zh-CN', 'kitApi.title'))
    expect(wrapper.text()).toContain(translate('zh-CN', 'kitApi.selectCell'))
    expect(wrapper.text()).toContain(translate('zh-CN', 'kitApi.lastProbed', { time: '' }).trim())
    expect(api).not.toHaveBeenCalled()
  })
})
