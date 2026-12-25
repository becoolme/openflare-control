import { enableAutoUnmount, flushPromises, mount } from '@vue/test-utils'
import { computed, defineComponent, h, nextTick, reactive, ref, Suspense, watch } from 'vue'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import BrowserRunPage from '~/pages/browser-run.vue'
import { useI18n } from '~/composables/useI18n'
import { zhCN } from '~/locales/zh-CN'

enableAutoUnmount(afterEach)
afterEach(() => useI18n().setLocale('en'))

const ButtonStub = defineComponent({
  props: { disabled: { type: Boolean, default: false } },
  setup(props, { attrs, slots }) {
    return () => h('button', { ...attrs, disabled: props.disabled }, slots.default?.())
  },
})
const DialogStub = defineComponent({
  props: { open: { type: [Boolean, Object], default: false } },
  setup(props, { slots }) {
    return () => (props.open ? h('div', {}, [slots.title?.(), slots.default?.()]) : null)
  },
})
const SlotStub = defineComponent({
  setup(_, { slots }) {
    return () => h('div', {}, [slots.value?.(), slots.default?.()])
  },
})
const SelectStub = { props: ['modelValue'], template: '<select><slot /></select>' }
const LinkStub = defineComponent({
  props: ['to'],
  setup(_, { slots }) {
    return () => h('a', {}, slots.default?.())
  },
})

const boundWorker = {
  workerId: 'worker-1',
  name: 'browser-worker',
  teamId: 'team-1',
  status: 'ACTIVE',
  activeVersionId: 'version-1234567890',
  hostnames: ['worker.example.com'],
  bindings: [{ name: 'BROWSER', type: 'BROWSER' }],
}
const overview = {
  capability: true,
  capabilitiesKnown: true,
  engine: 'browser-core',
  runnerName: 'browser-runner',
  totals: { workers: 1, bindings: 1 },
  workers: [boundWorker],
  support: {
    browserSessions: { status: 'supported', note: 'supported' },
    quickActions: { status: 'supported', note: 'supported' },
    runs: { status: 'supported', note: 'supported' },
    liveSessions: { status: 'not-yet', note: 'not yet' },
  },
}

describe('Browser Run page zh-CN actions', () => {
  const api = vi.fn()
  const refresh = vi.fn()

  beforeEach(() => {
    api.mockReset()
    refresh.mockReset()
    for (const [name, value] of Object.entries({ computed, ref, reactive, watch }))
      vi.stubGlobal(name, value)
    vi.stubGlobal('definePageMeta', () => undefined)
    vi.stubGlobal('useRoute', () => ({ query: {} }))
    vi.stubGlobal('useCellSelection', () => ({ activeCell: ref('cell-1') }))
    vi.stubGlobal('useTeamSelection', () => ({ activeTeam: ref('team-1') }))
    vi.stubGlobal('useAction', () => ({
      pending: ref(false),
      error: ref<string | null>(null),
      errorDetail: ref(null),
      run: async (fn: () => Promise<unknown>) => fn(),
    }))
    vi.stubGlobal('useLazyAsyncData', () => ({
      data: ref(overview),
      pending: ref(false),
      error: ref(null),
      refresh,
    }))
    vi.stubGlobal('consoleApi', api)
    vi.stubGlobal('apiGetBrowserRun', vi.fn())
    vi.stubGlobal(
      'apiSetBrowserBinding',
      vi.fn(async () => undefined)
    )
    vi.stubGlobal(
      'apiListBrowserRuns',
      vi.fn(async () => ({ runs: [] }))
    )
    api.mockResolvedValue({ workers: [boundWorker] })
  })
  afterEach(() => vi.unstubAllGlobals())

  function mountPage() {
    const SuspendedPage = defineComponent({
      setup() {
        return () => h(Suspense, null, { default: () => h(BrowserRunPage) })
      },
    })
    return mount(SuspendedPage, {
      global: {
        stubs: {
          UiButton: ButtonStub,
          UiIcon: true,
          UiBadge: SlotStub,
          UiDialog: DialogStub,
          UiMetricCard: SlotStub,
          UiMetricFoot: SlotStub,
          UiSelect: SelectStub,
          BrowserRunQuickActions: true,
          NuxtLink: LinkStub,
        },
      },
    })
  }

  const buttonWith = (wrapper: ReturnType<typeof mountPage>, text: string) =>
    wrapper.findAll('button').find((button) => button.text().trim() === text)

  it('preserves the binding input and renders the remove confirmation in zh-CN', async () => {
    const { setLocale } = useI18n()
    const wrapper = mountPage()
    await flushPromises()

    const bindingInput = wrapper.get('#browser-binding-name')
    await bindingInput.setValue('CUSTOM_BROWSER')
    setLocale('zh-CN')
    await nextTick()

    expect((bindingInput.element as HTMLInputElement).value).toBe('CUSTOM_BROWSER')
    expect(buttonWith(wrapper, zhCN['browserRun.attach.submit'])).toBeTruthy()
    expect(wrapper.text()).not.toContain(
      zhCN['browserRun.remove.body'].replace('{bindings}', 'BROWSER')
    )

    await buttonWith(wrapper, zhCN['browserRun.remove'])!.trigger('click')
    await nextTick()

    expect(wrapper.text()).toContain(
      zhCN['browserRun.remove.title'].replace('{worker}', 'browser-worker')
    )
    expect(wrapper.text()).toContain(
      zhCN['browserRun.remove.body'].replace('{bindings}', 'BROWSER')
    )
    expect(buttonWith(wrapper, zhCN['browserRun.remove.confirm'])).toBeTruthy()
    expect(buttonWith(wrapper, zhCN['common.cancel'])).toBeTruthy()
  })
})
