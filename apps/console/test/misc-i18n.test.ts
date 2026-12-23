import { flushPromises, mount } from '@vue/test-utils'
import { computed, onMounted, reactive, ref, watch } from 'vue'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import I18nText from '~/components/I18nText.vue'
import CellsPage from '~/pages/cells.vue'
import KitApiPage from '~/pages/kit/api.vue'
import MetricsPage from '~/pages/observability/metrics.vue'
import UiButton from '~/components/ui/Button.vue'
import { useAction } from '~/composables/useAction'
import { useI18n } from '~/composables/useI18n'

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

    expect(wrapper.text()).toContain('基础设施')
    expect(wrapper.text()).toContain('边缘端点')
    expect(wrapper.text()).toContain('未注册')
    expect(wrapper.text()).toContain('scripts/enroll-node.sh')
    expect(wrapper.text()).not.toContain('Edge endpoints')
    const drain = wrapper.findAll('button').find((b) => b.text() === '排空')
    expect(drain).toBeTruthy()
    await drain!.trigger('click')
    await flushPromises()
    expect(wrapper.text()).toContain('排空 cell-1？')
    expect(wrapper.text()).toContain('新的')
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

    expect(wrapper.text()).toContain('用量')
    expect(wrapper.text()).toContain('24 小時')
    expect(wrapper.text()).toContain('請求數')
    expect(wrapper.text()).toContain('此時間範圍內尚無計量流量')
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

    expect(wrapper.text()).toContain('诊断')
    expect(wrapper.text()).toContain('控制台 ↔ API 覆盖情况')
    expect(wrapper.text()).toContain('请选择一个单元以探测其 API 覆盖情况')
    expect(wrapper.text()).toContain('上次探测于')
    expect(api).not.toHaveBeenCalled()
  })
})
