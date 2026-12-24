import { enableAutoUnmount, flushPromises, mount } from '@vue/test-utils'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  computed,
  defineComponent,
  h,
  nextTick,
  onBeforeUnmount,
  onMounted,
  reactive,
  ref,
  useTemplateRef,
  watch,
} from 'vue'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import KitApiPage from '~/pages/kit/api.vue'
import KvListPage from '~/pages/kv/index.vue'
import KvDetailPage from '~/pages/kv/[namespace].vue'
import NotificationsPage from '~/pages/notifications.vue'
import MetricsPage from '~/pages/observability/metrics.vue'
import TailPage from '~/pages/observability/tail.vue'
import StoragePage from '~/pages/storage.vue'
import ProjectPage from '~/pages/projects/[project].vue'
import CronPage from '~/pages/workers/[name]/cron.vue'
import WorkerDetailPage from '~/pages/workers/[name].vue'
import DirtyGuardDialog from '~/components/DirtyGuardDialog.vue'
import UiButton from '~/components/ui/Button.vue'
import WorkflowDetailPage from '~/pages/workflows/[name].vue'
import WorkflowsPage from '~/pages/workflows/index.vue'
import { workerPath } from '~/utils/workerPath'
import { useI18n } from '~/composables/useI18n'
import I18nText from '~/components/I18nText.vue'
import { dirtyGuardActive } from '~/composables/useDirtyGuard'
import { zhCN } from '~/locales/zh-CN'

enableAutoUnmount(afterEach)
afterEach(() => useI18n().setLocale('en'))
/* Shared stubs ------------------------------------------------------------ */

const ButtonStub = defineComponent({
  props: {
    disabled: { type: Boolean, default: false },
    loading: { type: Boolean, default: false },
  },
  setup(props, { attrs, slots }) {
    return () =>
      h('button', { ...attrs, disabled: props.disabled || props.loading }, slots.default?.())
  },
})
const IconButtonStub = defineComponent({
  props: { icon: { type: String, default: '' }, label: { type: String, default: '' } },
  setup(props, { attrs }) {
    return () => h('button', { ...attrs, 'aria-label': props.label })
  },
})
const BadgeStub = defineComponent({
  setup(_, { attrs, slots }) {
    return () => h('span', { ...attrs }, slots.default?.())
  },
})
const LinkStub = defineComponent({
  props: ['to'],
  setup(_, { slots }) {
    return () => h('a', {}, slots.default?.())
  },
})
const NumStub = defineComponent({
  props: { value: { type: Number, default: undefined }, kind: { type: String, default: '' } },
  setup(props) {
    return () => h('span', {}, String(props.value ?? '—'))
  },
})
const MetricCardStub = defineComponent({
  setup(_, { slots }) {
    return () => h('div', {}, [slots.value?.(), slots.default?.()])
  },
})
const ChipStub = defineComponent({
  props: { kind: { type: String, default: '' }, label: { type: String, default: '' } },
  setup(props, { slots }) {
    return () => h('span', {}, [props.label, slots.default?.()])
  },
})
const ConditionalDialogStub = defineComponent({
  props: { open: { type: [Boolean, Object], default: false } },
  setup(props, { slots }) {
    return () => (props.open ? h('div', {}, [slots.title?.(), slots.default?.()]) : null)
  },
})
const DivSlot = { template: '<div><slot /></div>' }
const ButtonSlot = { template: '<button><slot /></button>' }
const SelectStub = { props: ['modelValue'], template: '<select><slot /></select>' }

function stubVueGlobals() {
  for (const [name, value] of Object.entries({
    computed,
    ref,
    reactive,
    useTemplateRef,
    watch,
    onMounted,
    onBeforeUnmount,
    definePageMeta: () => undefined,
  })) {
    vi.stubGlobal(name, value)
  }
}

/** useAction stand-in: distinct object per call (pages create several),
 *  run() just executes the function. */
function stubAction() {
  vi.stubGlobal('useAction', () => ({
    pending: ref(false),
    error: ref<string | null>(null),
    errorDetail: ref(null),
    run: async (fn: () => Promise<unknown>) => fn(),
  }))
}

/** useLazyAsyncData stand-in that actually runs the fetcher, tracks
 *  error/pending, and re-runs on watched sources and on refresh(). */
function asyncDataStub(_key: unknown, fetcher: () => Promise<unknown>, opts?: { watch?: unknown }) {
  const data = ref<unknown>(null)
  const pending = ref(true)
  const error = ref<Error | null>(null)
  const refresh = vi.fn(async () => {
    pending.value = true
    try {
      data.value = await fetcher()
      error.value = null
    } catch (e) {
      error.value = e instanceof Error ? e : new Error(String(e))
    } finally {
      pending.value = false
    }
  })
  if (opts?.watch) watch(opts.watch as never, () => void refresh())
  void refresh()
  return { data, pending, error, refresh }
}

function buttonWith(wrapper: ReturnType<typeof mount>, text: string) {
  return wrapper.findAll('button').find((b) => b.text().includes(text))
}

/* Live tail ---------------------------------------------------------------- */

describe('live tail stale error', () => {
  class FakeEventSource {
    static instances: FakeEventSource[] = []
    static CLOSED = 2
    onopen: (() => void) | null = null
    onerror: (() => void) | null = null
    readyState = 0
    handlers = new Map<string, ((event: { data: string }) => void)[]>()
    constructor(public url: string) {
      FakeEventSource.instances.push(this)
    }
    addEventListener(type: string, handler: (event: { data: string }) => void) {
      const list = this.handlers.get(type) ?? []
      list.push(handler)
      this.handlers.set(type, list)
    }
    emit(type: string, data: unknown) {
      for (const handler of this.handlers.get(type) ?? []) handler({ data: JSON.stringify(data) })
    }
    close() {
      this.readyState = 2
    }
  }

  beforeEach(() => {
    FakeEventSource.instances = []
    stubVueGlobals()
    vi.stubGlobal('EventSource', FakeEventSource)
    vi.stubGlobal('useRoute', () => ({ query: {} }))
    vi.stubGlobal('useRouter', () => ({ push: vi.fn() }))
    vi.stubGlobal('useTeamSelection', () => ({ activeTeam: ref<string | null>(null) }))
  })
  afterEach(() => vi.unstubAllGlobals())

  it('clears the interrupted message when a transient interruption reopens', async () => {
    const wrapper = mount(TailPage, {
      global: { stubs: { UiBadge: BadgeStub, UiButton: ButtonStub, UiSelect: SelectStub } },
    })
    const status = wrapper.get('[data-testid="tail-connection-status"]')
    expect(status.attributes('role')).toBe('status')
    const es = FakeEventSource.instances.at(-1)!
    es.readyState = 0
    es.onerror!()
    await nextTick()
    expect(wrapper.text()).toContain(
      'Connection interrupted; the browser will retry automatically.'
    )
    expect(wrapper.get('[data-testid="tail-connection-badge"]').text()).toBe('retrying')
    expect(wrapper.text()).not.toContain('Waiting for matching log records…')
    expect(wrapper.get('[data-testid="tail-empty"]').text()).toBe(
      'Connection interrupted; waiting for the browser to reconnect…'
    )
    expect(status.text()).toBe(
      'Live tail connection interrupted; the browser is retrying automatically.'
    )
    es.onopen!()
    await nextTick()
    expect(wrapper.text()).not.toContain('Connection interrupted')
    expect(wrapper.text()).not.toContain('retrying')
    expect(wrapper.get('[data-testid="tail-connection-badge"]').text()).toBe('connected')
    expect(wrapper.get('[data-testid="tail-empty"]').text()).toBe(
      'Waiting for matching log records…'
    )
    expect(status.text()).toBe('Live tail connected.')
  })

  it('shows a persistent stopped state for a closed source and reconnects once manually', async () => {
    const wrapper = mount(TailPage, {
      global: { stubs: { UiBadge: BadgeStub, UiButton: ButtonStub, UiSelect: SelectStub } },
    })
    const first = FakeEventSource.instances.at(-1)!
    first.readyState = 2
    first.onerror!()
    await nextTick()

    expect(wrapper.get('[data-testid="tail-connection-badge"]').text()).toBe('stopped')
    expect(wrapper.text()).toContain('Live tail stopped. Select Reconnect to start a new stream.')
    expect(wrapper.text()).toContain(
      'Live tail is stopped. Select Reconnect to start a new stream.'
    )
    expect(wrapper.text()).not.toContain('the browser will retry automatically')
    expect(wrapper.text()).not.toContain('Waiting for matching log records…')
    expect(wrapper.get('[data-testid="tail-connection-status"]').text()).toBe(
      'Live tail stopped. Select Reconnect to start a new stream.'
    )

    const before = FakeEventSource.instances.length
    await buttonWith(wrapper, 'Reconnect')!.trigger('click')
    await nextTick()
    expect(FakeEventSource.instances.length).toBe(before + 1)
    const second = FakeEventSource.instances.at(-1)!
    expect(second).not.toBe(first)
    expect(wrapper.text()).toContain('connecting')

    second.onopen!()
    await nextTick()
    expect(wrapper.get('[data-testid="tail-connection-badge"]').text()).toBe('connected')
    expect(wrapper.text()).not.toContain(
      'Live tail stopped. Select Reconnect to start a new stream.'
    )
  })

  it('shows connecting before the first open and reconnects manually', async () => {
    const wrapper = mount(TailPage, {
      global: { stubs: { UiBadge: BadgeStub, UiButton: ButtonStub, UiSelect: SelectStub } },
    })
    const badge = wrapper.get('[data-testid="tail-connection-badge"]')
    expect(badge.text()).toBe('connecting')

    const first = FakeEventSource.instances.at(-1)!
    first.onopen!()
    await nextTick()
    expect(badge.text()).toBe('connected')
    first.emit('log', {
      id: '1',
      workerId: 'team-1:api',
      tsMs: 1000,
      level: 'info',
      message: 'before reconnect',
      status: null,
      country: null,
      clientIp: null,
    })
    await nextTick()
    expect(wrapper.text()).toContain('before reconnect')

    await buttonWith(wrapper, 'Reconnect')!.trigger('click')
    await nextTick()
    const second = FakeEventSource.instances.at(-1)!
    expect(second).not.toBe(first)
    expect(badge.text()).toBe('connecting')
    expect(wrapper.text()).not.toContain('before reconnect')

    second.onopen!()
    await nextTick()
    expect(badge.text()).toBe('connected')
  })

  it('clears rows on a filter change and ignores the stale source', async () => {
    const query = reactive<Record<string, string>>({})
    vi.stubGlobal('useRoute', () => ({ path: '/observability/tail', query }))
    const wrapper = mount(TailPage, {
      global: { stubs: { UiBadge: BadgeStub, UiButton: ButtonStub, UiSelect: SelectStub } },
    })
    const row = (id: string, message: string) => ({
      id,
      workerId: 'team-1:api',
      tsMs: 1000,
      level: 'info',
      message,
      status: null,
      country: null,
      clientIp: null,
    })
    const first = FakeEventSource.instances.at(-1)!
    first.emit('log', row('1', 'pre-filter row'))
    await nextTick()
    expect(wrapper.text()).toContain('pre-filter row')

    query.q = 'needle'
    await nextTick()
    await nextTick()
    const second = FakeEventSource.instances.at(-1)!
    expect(second).not.toBe(first)
    expect(wrapper.text()).not.toContain('pre-filter row')
    expect(wrapper.text()).toContain('connecting')

    first.emit('log', row('2', 'stale source row'))
    await nextTick()
    expect(wrapper.text()).not.toContain('stale source row')

    second.emit('log', row('3', 'post-filter row'))
    await nextTick()
    expect(wrapper.text()).toContain('post-filter row')
    expect(wrapper.text()).not.toContain('pre-filter row')
    const cell = wrapper.findAll('td').find((td) => td.text() === 'post-filter row')
    expect(cell?.attributes('title')).toBe('post-filter row')
  })

  it('buffers records while paused, shows a count and resumes from the buffer', async () => {
    const wrapper = mount(TailPage, {
      global: { stubs: { UiBadge: BadgeStub, UiButton: ButtonStub, UiSelect: SelectStub } },
    })
    const es = FakeEventSource.instances.at(-1)!
    const row = (id: string, message: string) => ({
      id,
      workerId: 'team-1:api',
      tsMs: 1000,
      level: 'info',
      message,
      status: null,
      country: null,
      clientIp: null,
    })
    es.emit('log', row('1', 'first visible'))
    await nextTick()
    expect(wrapper.text()).toContain('first visible')

    await buttonWith(wrapper, 'Pause display')!.trigger('click')
    es.emit('log', row('2', 'buffered one'))
    es.emit('log', row('3', 'buffered two'))
    await nextTick()
    expect(wrapper.text()).not.toContain('buffered one')
    expect(wrapper.text()).not.toContain('buffered two')
    expect(wrapper.get('[data-testid="tail-paused-buffered"]').text()).toBe(
      '2 new records buffered — select Resume display to show them'
    )

    await buttonWith(wrapper, 'Resume display')!.trigger('click')
    await nextTick()
    expect(wrapper.text()).toContain('buffered one')
    expect(wrapper.text()).toContain('buffered two')
    expect(wrapper.find('[data-testid="tail-paused-buffered"]').exists()).toBe(false)
    // Buffered rows are inserted newest first, ahead of rows shown before the pause.
    const visible = wrapper.findAll('tbody tr td:last-child').map((cell) => cell.text())
    expect(visible).toEqual(['buffered two', 'buffered one', 'first visible'])

    es.emit('log', row('4', 'after resume'))
    await nextTick()
    expect(wrapper.text()).toContain('after resume')
  })

  it('renders zh-CN controls while preserving an in-progress filter', async () => {
    const { setLocale } = useI18n()
    const wrapper = mount(TailPage, {
      global: { stubs: { UiBadge: BadgeStub, UiButton: ButtonStub, UiSelect: SelectStub } },
    })
    const input = wrapper.get('input[aria-label="Worker ids"]')
    await input.setValue('api,web')

    setLocale('zh-CN')
    await nextTick()

    expect((input.element as HTMLInputElement).value).toBe('api,web')
    expect(wrapper.text()).toContain(zhCN['tail.reconnect'])
    expect(wrapper.text()).toContain(zhCN['tail.pauseDisplay'])
    expect(wrapper.text()).toContain(zhCN['common.apply'])
    expect(input.attributes('aria-label')).toBe(zhCN['tail.workerIdsAria'])
    expect(wrapper.findAll('option').map((option) => option.text())).toContain(
      zhCN['common.logLevel.error']
    )
  })
})

/* Storage hub -------------------------------------------------------------- */

describe('storage hub unavailable counts', () => {
  const api = vi.fn()
  let failKv = true
  let activeCell: ReturnType<typeof ref<string>>

  beforeEach(() => {
    failKv = true
    activeCell = ref('cell-1')
    api.mockReset()
    stubVueGlobals()
    vi.stubGlobal('useCellSelection', () => ({ activeCell }))
    vi.stubGlobal('useLazyAsyncData', asyncDataStub)
    vi.stubGlobal('consoleApi', api)
    api.mockImplementation(async (url: string) => {
      if (url.includes('/kv/namespaces')) {
        if (failKv) throw new Error('kv list down')
        return { namespaces: [{}, {}, {}] }
      }
      if (url.includes('/d1/databases')) return { databases: [{}, {}] }
      if (url.includes('/r2/buckets')) return { buckets: [] }
      if (url.includes('/queues')) return { queues: [{}] }
      if (url.includes('/hyperdrive')) return { hyperdrives: [] }
      return {}
    })
  })
  afterEach(() => vi.unstubAllGlobals())

  it('shows unavailable (not 0) for a failed list and retries all counts', async () => {
    const wrapper = mount(StoragePage, {
      global: { stubs: { UiButton: ButtonStub, UiSkeleton: true, ResourceBindingChip: ChipStub } },
    })
    await flushPromises()
    expect(wrapper.text()).toContain('— unavailable')
    expect(wrapper.text()).toContain('Some counts could not be loaded')
    const kvCalls = () =>
      api.mock.calls.filter(([url]) => String(url).includes('/kv/namespaces')).length
    expect(kvCalls()).toBe(1)
    failKv = false
    await buttonWith(wrapper, 'Retry')!.trigger('click')
    await flushPromises()
    expect(kvCalls()).toBeGreaterThan(1)
    expect(wrapper.text()).not.toContain('— unavailable')
    expect(wrapper.text()).not.toContain('Some counts could not be loaded')
  })

  it('explains that no selected cell is why counts are unavailable', async () => {
    activeCell.value = ''
    const wrapper = mount(StoragePage, {
      global: { stubs: { UiButton: ButtonStub, UiSkeleton: true, ResourceBindingChip: ChipStub } },
    })
    await flushPromises()
    expect(wrapper.text()).toContain('Select a cell to load storage counts')
    expect(wrapper.text()).toContain('do not mean the resources are missing')
    expect(api).not.toHaveBeenCalled()
  })
})

/* KV list ------------------------------------------------------------------ */

describe('kv namespace list error retry', () => {
  const api = vi.fn()
  let failList = true

  beforeEach(() => {
    failList = true
    api.mockReset()
    stubVueGlobals()
    stubAction()
    vi.stubGlobal('useCellSelection', () => ({ activeCell: ref('cell-1') }))
    vi.stubGlobal('useTeamSelection', () => ({
      activeTeam: ref('team-1'),
      teams: ref([{ teamId: 'team-1', name: 'Team' }]),
      refresh: vi.fn(async () => {}),
    }))
    vi.stubGlobal('useRouter', () => ({ push: vi.fn() }))
    vi.stubGlobal('useLazyAsyncData', asyncDataStub)
    vi.stubGlobal('consoleApi', api)
    api.mockImplementation(async () => {
      if (failList) throw new Error('namespaces down')
      return { namespaces: [] }
    })
  })
  afterEach(() => vi.unstubAllGlobals())

  it('renders the load error with a Retry that refetches', async () => {
    const wrapper = mount(KvListPage, {
      global: {
        stubs: {
          UiButton: ButtonStub,
          UiIcon: true,
          UiSkeletonRows: true,
          UiDialog: true,
          UiLinkRow: true,
          RowMenu: true,
        },
      },
    })
    await flushPromises()
    expect(wrapper.text()).toContain('namespaces down')
    failList = false
    await buttonWith(wrapper, 'Retry')!.trigger('click')
    await flushPromises()
    expect(wrapper.text()).not.toContain('namespaces down')
    expect(wrapper.text()).toContain('No KV namespaces')
  })
})

/* Kit API coverage --------------------------------------------------------- */

describe('kit api coverage probe error', () => {
  const api = vi.fn()
  let failInitial = true
  let activeCell: ReturnType<typeof ref<string>>

  beforeEach(() => {
    failInitial = true
    activeCell = ref('cell-1')
    api.mockReset()
    stubVueGlobals()
    vi.stubGlobal('useCellSelection', () => ({
      activeCell,
      refresh: vi.fn(async () => {}),
    }))
    vi.stubGlobal('consoleApi', api)
    api.mockImplementation(async (url: string) => {
      const initial = /\/d1\/databases$|\/r2\/buckets$|\/queues$|\/services$/.test(url)
      if (initial && failInitial) throw new Error('catalog down')
      if (url.includes('/d1/databases')) return { databases: [] }
      if (url.includes('/r2/buckets')) return { buckets: [] }
      if (url.endsWith('/queues')) return { queues: [] }
      if (url.endsWith('/services')) return { workflows: [] }
      return {}
    })
  })
  afterEach(() => vi.unstubAllGlobals())

  it('shows the failure instead of Probing forever, and Retry re-runs', async () => {
    const wrapper = mount(KitApiPage, {
      global: { components: { I18nText }, stubs: { UiBadge: BadgeStub, UiButton: ButtonStub } },
    })
    await flushPromises()
    expect(wrapper.text()).toContain('catalog down')
    expect(wrapper.text()).not.toContain('Probing…')
    failInitial = false
    await buttonWith(wrapper, 'Retry')!.trigger('click')
    await flushPromises()
    expect(wrapper.text()).not.toContain('catalog down')
    expect(wrapper.text()).toContain('Cells')
    expect(wrapper.text()).toContain('Last probed')
    expect(wrapper.text()).toContain('cell-1')

    const callsBeforeRefresh = api.mock.calls.length
    await buttonWith(wrapper, 'Refresh')!.trigger('click')
    await flushPromises()
    expect(api.mock.calls.length).toBeGreaterThan(callsBeforeRefresh)

    activeCell.value = 'cell-2'
    await flushPromises()
    expect(wrapper.text()).toContain('/api/v1/cells/cell-2/d1/databases')
    expect(wrapper.text()).not.toContain('/api/v1/cells/cell-1/d1/databases')
    expect(wrapper.text()).toContain('cell-2')
  })

  it('explains the no-cell state instead of rendering a blank table', async () => {
    failInitial = false
    activeCell.value = ''
    const wrapper = mount(KitApiPage, {
      global: { components: { I18nText }, stubs: { UiBadge: BadgeStub, UiButton: ButtonStub } },
    })
    await flushPromises()
    expect(wrapper.text()).toContain('Select a cell to probe its API coverage')
    expect(wrapper.text()).toContain('no endpoints were checked')
    expect(api).not.toHaveBeenCalled()
  })
})

/* Usage metrics ------------------------------------------------------------ */

describe('usage metrics load failure', () => {
  const api = vi.fn()
  let failUsage = true
  let usageWorkers: Record<string, unknown>[] = []

  beforeEach(() => {
    failUsage = true
    usageWorkers = []
    api.mockReset()
    stubVueGlobals()
    vi.stubGlobal('useCellSelection', () => ({ activeCell: ref('cell-1') }))
    vi.stubGlobal('useTeamSelection', () => ({ activeTeam: ref<string | null>(null) }))
    vi.stubGlobal('useLazyAsyncData', asyncDataStub)
    vi.stubGlobal('consoleApi', api)
    vi.stubGlobal('workerPath', workerPath)
    api.mockImplementation(async (url: string) => {
      if (url.includes('/usage')) {
        if (failUsage) throw new Error('usage down')
        return {
          windowMs: 86_400_000,
          workers: usageWorkers,
          batches: 0,
          entries: 0,
          oldestWindow: null,
          newestWindow: null,
        }
      }
      return {}
    })
  })
  afterEach(() => vi.unstubAllGlobals())

  it('reports the failure instead of zero totals and no-traffic, then recovers on Retry', async () => {
    const wrapper = mount(MetricsPage, {
      global: {
        stubs: {
          UiButton: ButtonStub,
          UiMetricCard: MetricCardStub,
          UiNum: NumStub,
          UiSkeleton: true,
          UiSkeletonRows: true,
          UiSegmented: DivSlot,
          UiSegment: ButtonSlot,
          TeamMonthlyUsage: true,
        },
      },
    })
    await flushPromises()
    expect(wrapper.text()).toContain('Could not load usage: usage down')
    expect(wrapper.text()).not.toContain('No metered traffic')
    failUsage = false
    await buttonWith(wrapper, 'Retry')!.trigger('click')
    await flushPromises()
    expect(wrapper.text()).not.toContain('usage down')
    expect(wrapper.text()).toContain('No metered traffic in this window yet')

    // A later failed refresh must not keep presenting the stale rows as
    // current data underneath the error.
    usageWorkers = [
      {
        workerId: 'team-1:zeta-app',
        requests: 5,
        errors: 0,
        requestBytes: 10,
        responseBytes: 20,
        cronInvocations: 0,
        subrequests: {},
      },
    ]
    await buttonWith(wrapper, 'Refresh')!.trigger('click')
    await flushPromises()
    expect(wrapper.text()).toContain('zeta-app')
    failUsage = true
    await buttonWith(wrapper, 'Refresh')!.trigger('click')
    await flushPromises()
    expect(wrapper.text()).toContain('Could not load usage: usage down')
    expect(wrapper.text()).not.toContain('zeta-app')
  })
})

/* Project detail ----------------------------------------------------------- */

describe('project detail error retry', () => {
  const api = vi.fn()
  let failGraph = true
  let failProject = false
  let graphNodes: Record<string, unknown>[] = []

  beforeEach(() => {
    failGraph = true
    failProject = false
    graphNodes = []
    api.mockReset()
    stubVueGlobals()
    stubAction()
    vi.stubGlobal('useRoute', () => ({ params: { project: 'demo' }, query: {} }))
    vi.stubGlobal('useRouter', () => ({ replace: vi.fn() }))
    vi.stubGlobal('useTeamSelection', () => ({ activeTeam: ref('team-1') }))
    vi.stubGlobal('useLazyAsyncData', asyncDataStub)
    vi.stubGlobal('consoleApi', api)
    api.mockImplementation(async (url: string) => {
      if (url.includes('/graph')) {
        if (failGraph) throw new Error('graph down')
        return { nodes: graphNodes }
      }
      if (failProject) throw new Error('project down')
      return {
        name: 'demo',
        description: '',
        environments: [{ name: 'staging', egressMode: 'internet' }],
      }
    })
  })
  afterEach(() => vi.unstubAllGlobals())

  const stubs = {
    UiButton: ButtonStub,
    UiIcon: true,
    UiSegmented: DivSlot,
    UiSegment: ButtonSlot,
    UiDialog: true,
    UiSelect: SelectStub,
    UiBadge: BadgeStub,
    NuxtLink: LinkStub,
  }

  it('retries the environment graph without losing the selected environment', async () => {
    const wrapper = mount(ProjectPage, { global: { stubs } })
    await flushPromises()
    await nextTick()
    await flushPromises()
    expect(wrapper.text()).toContain('graph down')
    expect(wrapper.text()).not.toContain('No Workers in staging.')
    failGraph = false
    await buttonWith(wrapper, 'Retry')!.trigger('click')
    await flushPromises()
    expect(wrapper.text()).not.toContain('graph down')
    expect(wrapper.text()).toContain('No Workers in staging.')
  })

  it('groups stack members in dependency order with an aggregate status', async () => {
    failGraph = false
    graphNodes = [
      {
        kind: 'container',
        name: 'shop',
        status: 'ACTIVE',
        stack: {
          id: 'cst-demo',
          sourceKind: 'catalog',
          source: 'acme-demo-stack',
          serviceKey: 'web',
          primary: true,
          dependsOn: ['db', 'cache'],
        },
      },
      {
        kind: 'container',
        name: 'shop-db',
        status: 'ACTIVE',
        stack: {
          id: 'cst-demo',
          sourceKind: 'catalog',
          source: 'acme-demo-stack',
          serviceKey: 'db',
          primary: false,
          dependsOn: [],
        },
      },
      {
        kind: 'container',
        name: 'shop-cache',
        status: 'BUILDING',
        stack: {
          id: 'cst-demo',
          sourceKind: 'catalog',
          source: 'acme-demo-stack',
          serviceKey: 'cache',
          primary: false,
          dependsOn: [],
        },
      },
      { kind: 'container', name: 'solo', status: 'ACTIVE' },
    ]
    const wrapper = mount(ProjectPage, { global: { stubs } })
    await flushPromises()
    await nextTick()
    await flushPromises()

    const group = wrapper.get('[data-stack-group]')
    expect(group.text()).toContain('acme-demo-stack')
    expect(group.text()).toContain('3 services')
    expect(group.text()).toContain('BUILDING')
    expect(wrapper.findAll('[data-stack-service]').map((row) => row.text())).toEqual([
      expect.stringContaining('shop-cache'),
      expect.stringContaining('shop-db'),
      expect.stringContaining('shop'),
    ])
    expect(wrapper.text()).toContain('solo')
  })

  it('retries the project load itself', async () => {
    failProject = true
    const wrapper = mount(ProjectPage, { global: { stubs } })
    await flushPromises()
    expect(wrapper.text()).toContain('project down')
    failProject = false
    await buttonWith(wrapper, 'Retry')!.trigger('click')
    await flushPromises()
    expect(wrapper.text()).not.toContain('project down')
  })
})

/* Workflow detail ---------------------------------------------------------- */

describe('workflow detail lookup failure', () => {
  const api = vi.fn()
  let failServices = true

  beforeEach(() => {
    failServices = true
    api.mockReset()
    stubVueGlobals()
    stubAction()
    vi.stubGlobal('useRoute', () => ({ params: { name: 'order-fulfillment' }, query: {} }))
    vi.stubGlobal('useCellSelection', () => ({ activeCell: ref('cell-1') }))
    vi.stubGlobal('useToasts', () => ({ ok: vi.fn(), err: vi.fn() }))
    vi.stubGlobal('useLazyAsyncData', () => ({
      data: ref({ instances: [] }),
      pending: ref(false),
      error: ref(null),
      refresh: vi.fn(async () => {}),
    }))
    vi.stubGlobal('consoleApi', api)
    vi.stubGlobal(
      'waitForOp',
      vi.fn(async () => ({ status: 'DONE', result: {} }))
    )
    api.mockImplementation(async (url: string) => {
      if (url.includes('/services')) {
        if (failServices) throw new Error('services down')
        return {
          workflows: [
            {
              workflowId: 'wf-1',
              workerId: 'team-1:api-worker',
              name: 'order-fulfillment',
              className: 'OrderFlow',
              teamId: 'team-1',
            },
          ],
        }
      }
      return {}
    })
  })
  afterEach(() => vi.unstubAllGlobals())

  it('shows the lookup error with Retry instead of a permanent skeleton', async () => {
    const wrapper = mount(WorkflowDetailPage, {
      global: {
        stubs: {
          UiButton: ButtonStub,
          UiBadge: BadgeStub,
          UiSkeletonPage: true,
          UiSelect: SelectStub,
          UiDialog: true,
          ResourceMetricHistory: true,
          NuxtLink: LinkStub,
        },
      },
    })
    await flushPromises()
    expect(wrapper.text()).toContain('Could not load this workflow')
    expect(wrapper.text()).toContain('services down')
    failServices = false
    await buttonWith(wrapper, 'Retry')!.trigger('click')
    await flushPromises()
    expect(wrapper.text()).not.toContain('services down')
    expect(wrapper.text()).toContain('OrderFlow')
  })
})

/* Workflows list stats ----------------------------------------------------- */

describe('workflow list stats failure', () => {
  const api = vi.fn()
  let failWfOneStats = true
  const stats = (instances: number) => ({
    instances,
    storageBytes: 100,
    ops: 3,
    pendingOps: 1,
    sampledAt: '2026-01-01T00:00:00.000Z',
  })

  beforeEach(() => {
    failWfOneStats = true
    api.mockReset()
    stubVueGlobals()
    stubAction()
    vi.stubGlobal('useCellSelection', () => ({ activeCell: ref('cell-1') }))
    vi.stubGlobal('useRouter', () => ({ push: vi.fn() }))
    vi.stubGlobal('useLazyAsyncData', asyncDataStub)
    vi.stubGlobal('consoleApi', api)
    api.mockImplementation(async (url: string) => {
      if (url.includes('/services')) {
        return {
          workflows: [
            {
              workflowId: 'wf-1',
              workerId: 'team-1:api',
              name: 'wf-one',
              className: 'One',
              configEtag: '"1"',
            },
            {
              workflowId: 'wf-2',
              workerId: 'team-1:api',
              name: 'wf-two',
              className: 'Two',
              configEtag: '"2"',
            },
          ],
        }
      }
      if (url.includes('/workflows/wf-one/stats')) {
        if (failWfOneStats) throw new Error('stats down')
        return stats(4)
      }
      if (url.includes('/workflows/wf-two/stats')) return stats(7)
      return {}
    })
  })
  afterEach(() => vi.unstubAllGlobals())

  it('marks failed stats unavailable, notes excluded totals, and retries', async () => {
    const wrapper = mount(WorkflowsPage, {
      global: {
        stubs: {
          UiButton: ButtonStub,
          UiMetricCard: MetricCardStub,
          UiMetricFoot: DivSlot,
          UiNum: NumStub,
          UiTabs: DivSlot,
          UiTab: LinkStub,
          UiIcon: true,
          UiIconButton: IconButtonStub,
          UiSkeletonRows: true,
          ConfigPublication: true,
          WorkflowSettings: true,
          UiDialog: true,
          RowMenu: true,
          NuxtLink: LinkStub,
        },
      },
    })
    await flushPromises()
    await nextTick()
    await flushPromises()
    expect(wrapper.text()).toContain('wf-one')
    expect(wrapper.text()).toContain('unavailable')
    expect(wrapper.text()).toContain('excluded from totals')
    failWfOneStats = false
    await buttonWith(wrapper, 'Retry')!.trigger('click')
    await flushPromises()
    expect(wrapper.text()).not.toContain('excluded from totals')
    expect(wrapper.text()).not.toContain('unavailable')
  })
})

/* Cron tab ----------------------------------------------------------------- */

describe('worker cron tab feedback', () => {
  const api = vi.fn()
  const waitForOpMock = vi.fn()
  let failPreview = true
  let releaseOp!: (v: { status: string; result: { outcome: string } }) => void
  const detail = ref<unknown>(null)

  beforeEach(() => {
    failPreview = true
    api.mockReset()
    waitForOpMock.mockReset()
    detail.value = {
      worker: { workerId: 'team-1:app', teamId: 'team-1', name: 'app', activeVersionId: 'v1' },
      versions: [{ versionId: 'v1', crons: [{ scheduleId: 'nightly', expression: '0 0 * * *' }] }],
    }
    stubVueGlobals()
    vi.stubGlobal('useRoute', () => ({ params: { name: 'app' }, query: {} }))
    vi.stubGlobal('useWorkerDetail', () => ({ detail, refresh: vi.fn(async () => {}) }))
    vi.stubGlobal('useCellSelection', () => ({ activeCell: ref('cell-1') }))
    vi.stubGlobal('consoleApi', api)
    vi.stubGlobal('waitForOp', waitForOpMock)
    vi.stubGlobal('workerPath', workerPath)
    waitForOpMock.mockImplementation(
      () =>
        new Promise((resolve) => {
          releaseOp = resolve
        })
    )
    api.mockImplementation(async (url: string) => {
      if (url.includes('/cron/preview')) {
        if (failPreview) throw new Error('preview down')
        return { times: ['2030-01-01T00:00:00.000Z'] }
      }
      if (url.includes('/logs')) return { logs: [] }
      if (url.includes('/cron/run')) return { opId: 'op-1' }
      return {}
    })
  })
  afterEach(() => vi.unstubAllGlobals())

  const stubs = { UiButton: ButtonStub, UiBadge: BadgeStub, NuxtLink: LinkStub }

  it('shows next-run preview failures as unknown with a retry', async () => {
    const wrapper = mount(CronPage, { global: { stubs } })
    await flushPromises()
    expect(wrapper.text()).toContain('unknown')
    expect(buttonWith(wrapper, 'Retry')).toBeDefined()
    failPreview = false
    await buttonWith(wrapper, 'Retry')!.trigger('click')
    await flushPromises()
    expect(wrapper.text()).not.toContain('unknown')
  })

  it('disables Run now while queued and refuses a duplicate manual run', async () => {
    failPreview = false
    const wrapper = mount(CronPage, { global: { stubs } })
    await flushPromises()
    const runButton = () => buttonWith(wrapper, 'Run now')!
    expect(runButton().attributes('disabled')).toBeUndefined()
    await runButton().trigger('click')
    await flushPromises()
    const runCalls = () =>
      api.mock.calls.filter(([url]) => String(url).includes('/cron/run')).length
    expect(runCalls()).toBe(1)
    expect(runButton().attributes('disabled')).toBeDefined()
    await runButton().trigger('click')
    await flushPromises()
    expect(runCalls()).toBe(1)
    releaseOp({ status: 'DONE', result: { outcome: 'ok' } })
    await flushPromises()
    expect(wrapper.text()).toContain('outcome: ok')
    expect(runButton().attributes('disabled')).toBeUndefined()
  })
})

/* KV detail clipboard ------------------------------------------------------ */

describe('kv detail clipboard failures', () => {
  const api = vi.fn()
  const waitForOpMock = vi.fn()
  const toastOk = vi.fn()
  const toastErr = vi.fn()
  const writeText = vi.fn()

  beforeEach(() => {
    api.mockReset()
    waitForOpMock.mockReset()
    toastOk.mockReset()
    toastErr.mockReset()
    writeText.mockReset()
    stubVueGlobals()
    stubAction()
    vi.stubGlobal('useRoute', () => ({ params: { namespace: 'ns-1' }, query: {} }))
    vi.stubGlobal('useRouter', () => ({ push: vi.fn() }))
    vi.stubGlobal('useCellSelection', () => ({ activeCell: ref('cell-1') }))
    vi.stubGlobal('useToasts', () => ({ ok: toastOk, err: toastErr }))
    vi.stubGlobal('consoleApi', api)
    vi.stubGlobal('waitForOp', waitForOpMock)
    vi.stubGlobal('navigator', { clipboard: { writeText } })
    api.mockImplementation(
      async (url: string, init?: { method?: string; body?: { kind?: string } }) => {
        if (url.includes('/kv/namespaces') && !init) {
          return {
            namespaces: [
              {
                namespaceId: 'ns-1',
                title: 'NS One',
                teamId: 'team-1',
                createdAt: '2026-01-01T00:00:00.000Z',
              },
            ],
          }
        }
        if (init?.method === 'POST')
          return { opId: init.body?.kind === 'KV_GET' ? 'get-op' : 'list-op' }
        return {}
      }
    )
    waitForOpMock.mockImplementation(async (_cell: string, opId: string) =>
      opId === 'get-op'
        ? { status: 'DONE', result: { found: true, value: 'hello value' } }
        : { status: 'DONE', result: { keys: [{ name: 'alpha' }], complete: true } }
    )
  })
  afterEach(() => vi.unstubAllGlobals())

  const stubs = {
    UiButton: ButtonStub,
    UiIconButton: IconButtonStub,
    UiIcon: true,
    UiBadge: BadgeStub,
    ResourceBindingChip: true,
    UiSkeletonRows: true,
    UiDialog: ConditionalDialogStub,
    UiSelect: SelectStub,
    UiCodeEditor: true,
    UiNum: NumStub,
    NuxtLink: LinkStub,
  }

  it('toasts an error instead of silently failing when copy is unavailable', async () => {
    writeText.mockRejectedValue(new Error('denied'))
    const wrapper = mount(KvDetailPage, { global: { stubs } })
    await flushPromises()
    await wrapper.find('button[aria-label="Copy ID"]').trigger('click')
    await flushPromises()
    expect(toastErr).toHaveBeenCalledWith('copy failed — clipboard unavailable')
    expect(toastOk.mock.calls.some(([m]) => String(m).includes('copied'))).toBe(false)

    // Copy value follows the same path once a key is being viewed.
    const keyLink = wrapper.findAll('a').find((a) => a.text() === 'alpha')
    expect(keyLink).toBeDefined()
    await keyLink!.trigger('click')
    await flushPromises()
    await buttonWith(wrapper, 'Copy value')!.trigger('click')
    await flushPromises()
    expect(toastErr).toHaveBeenCalledTimes(2)
    expect(toastErr).toHaveBeenLastCalledWith('copy failed — clipboard unavailable')
  })

  it('confirms a successful copy', async () => {
    writeText.mockResolvedValue(undefined)
    const wrapper = mount(KvDetailPage, { global: { stubs } })
    await flushPromises()
    await wrapper.find('button[aria-label="Copy ID"]').trigger('click')
    await flushPromises()
    expect(toastErr).not.toHaveBeenCalled()
    expect(toastOk).toHaveBeenCalledWith('namespace id copied')
  })

  it('renders zh-CN detail actions and preserves the prefix input across locale switches', async () => {
    const { setLocale } = useI18n()
    const wrapper = mount(KvDetailPage, { global: { stubs } })
    await flushPromises()
    const filter = wrapper.get('input[aria-label="Filter keys by prefix"]')
    await filter.setValue('alpha')

    setLocale('zh-CN')
    await nextTick()

    expect((filter.element as HTMLInputElement).value).toBe('alpha')
    expect(filter.attributes('aria-label')).toBe(zhCN['kvDetail.filterAria'])
    expect(wrapper.text()).toContain(zhCN['kv.delete'])
    expect(wrapper.text()).toContain(zhCN['kvDetail.bulkWrite'])
    expect(wrapper.text()).toContain(zhCN['kvDetail.bulkDelete'])
    expect(wrapper.text()).toContain(zhCN['kvDetail.addKey'])
    expect(wrapper.find(`button[aria-label="${zhCN['kvDetail.copyId']}"]`).exists()).toBe(true)
    expect(wrapper.text()).not.toContain(zhCN['kvDetail.deleteNamespace.body'])

    await buttonWith(wrapper, zhCN['kv.delete'])!.trigger('click')
    await nextTick()
    expect(wrapper.text()).toContain(zhCN['kvDetail.deleteNamespace.body'])
    expect(buttonWith(wrapper, zhCN['common.cancel'])).toBeTruthy()
  })
})

/* Notifications catalog ----------------------------------------------------- */

describe('notifications event-type catalog failure', () => {
  const api = vi.fn()
  const teamsPending = ref(false)
  const teamsError = ref<string | null>(null)
  const refreshTeams = vi.fn(async () => {})
  let failCatalog = true
  let failChannels = false

  beforeEach(() => {
    failCatalog = true
    teamsPending.value = false
    teamsError.value = null
    refreshTeams.mockClear()
    failChannels = false
    api.mockReset()
    stubVueGlobals()
    stubAction()
    vi.stubGlobal('useTeamSelection', () => ({
      activeTeam: ref('team-1'),
      teams: ref([]),
      pending: teamsPending,
      error: teamsError,
      refresh: refreshTeams,
    }))
    vi.stubGlobal('useLazyAsyncData', asyncDataStub)
    vi.stubGlobal('useToasts', () => ({ ok: vi.fn(), err: vi.fn() }))
    vi.stubGlobal('consoleApi', api)
    api.mockImplementation(async (url: string) => {
      if (url.includes('/notifications/event-types')) {
        if (failCatalog) throw new Error('event types down')
        return {
          smtpConfigured: false,
          eventTypes: [
            {
              type: 'worker.failed',
              scope: 'global',
              severity: 'error',
              emitted: true,
              description: 'A worker failed',
            },
          ],
        }
      }
      if (url.includes('/rotate-secret')) return { secret: 'rotated-secret' }
      if (url.includes('/notifications/channels')) {
        if (failChannels) throw new Error('channels down')
        return [
          {
            id: 'ch-1',
            teamId: null,
            kind: 'webhook',
            name: 'ops-hook',
            enabled: true,
            events: ['worker.failed'],
            url: 'https://example.com/hook',
            createdAt: '2026-01-01T00:00:00.000Z',
            lastDelivery: null,
          },
        ]
      }
      return {}
    })
  })
  afterEach(() => vi.unstubAllGlobals())

  it('shows the catalog failure with Retry instead of an empty Events fieldset', async () => {
    const wrapper = mount(NotificationsPage, {
      global: { stubs: { UiButton: ButtonStub, UiIcon: true, UiSelect: SelectStub } },
    })
    await flushPromises()
    await buttonWith(wrapper, 'Add channel')!.trigger('click')
    await flushPromises()
    expect(wrapper.text()).toContain('Could not load event types: event types down')
    expect(wrapper.text()).not.toContain('No event types available')
    // While the catalog failed there is nothing to subscribe to, so the
    // form must not silently create an event-less channel.
    expect(buttonWith(wrapper, 'Create channel')!.attributes('disabled')).toBeDefined()
    failCatalog = false
    await buttonWith(wrapper, 'Retry')!.trigger('click')
    await flushPromises()
    expect(wrapper.text()).not.toContain('event types down')
    expect(wrapper.text()).toContain('worker.failed')
    expect(buttonWith(wrapper, 'Create channel')!.attributes('disabled')).toBeUndefined()
  })

  it('shows a team-scope fetch failure with retry instead of silently using platform scope', async () => {
    teamsError.value = 'teams endpoint down'
    const wrapper = mount(NotificationsPage, {
      global: { stubs: { UiButton: ButtonStub, UiIcon: true, UiSelect: SelectStub } },
    })
    await flushPromises()
    const failure = wrapper.get('[data-test="notification-team-scope-error"]')
    expect(failure.text()).toContain('Could not load team scopes')
    expect(failure.text()).toContain('teams endpoint down')
    await failure.find('button').trigger('click')
    expect(refreshTeams).toHaveBeenCalled()
  })

  it('confirms a secret rotation in an alert dialog naming consequences before POSTing', async () => {
    const wrapper = mount(NotificationsPage, {
      global: {
        stubs: { UiButton: ButtonStub, UiIcon: true, UiSelect: SelectStub, teleport: true },
      },
    })
    await flushPromises()
    expect(wrapper.text()).toContain('ops-hook')
    const alertDialog = () => wrapper.get('[role="alertdialog"]')
    const dialogButton = (text: string) =>
      alertDialog()
        .findAll('button')
        .find((button) => button.text() === text)!

    await buttonWith(wrapper, 'Rotate secret')!.trigger('click')
    await flushPromises()
    expect(alertDialog().text()).toContain('Rotate signing secret?')
    expect(alertDialog().text()).toContain(
      "Rotate the signing secret for 'ops-hook'? The old secret stops working immediately."
    )
    expect(api.mock.calls.some(([url]) => String(url).includes('/rotate-secret'))).toBe(false)
    await dialogButton('Cancel').trigger('click')
    await flushPromises()
    expect(wrapper.find('[role="alertdialog"]').exists()).toBe(false)
    expect(api.mock.calls.some(([url]) => String(url).includes('/rotate-secret'))).toBe(false)

    await buttonWith(wrapper, 'Rotate secret')!.trigger('click')
    await flushPromises()
    await dialogButton('Rotate signing secret').trigger('click')
    await flushPromises()
    expect(api.mock.calls.some(([url]) => String(url).includes('/rotate-secret'))).toBe(true)
    expect(wrapper.text()).toContain('rotated-secret')
  })

  it('confirms channel deletion in an alert dialog naming consequences before DELETE', async () => {
    const wrapper = mount(NotificationsPage, {
      global: {
        stubs: { UiButton: ButtonStub, UiIcon: true, UiSelect: SelectStub, teleport: true },
      },
    })
    await flushPromises()
    const deleteCalls = () =>
      api.mock.calls.filter(
        ([url, options]) =>
          String(url).includes('/notifications/channels') &&
          (options as { method?: string } | undefined)?.method === 'DELETE'
      )
    const alertDialog = () => wrapper.get('[role="alertdialog"]')
    const dialogButton = (text: string) =>
      alertDialog()
        .findAll('button')
        .find((button) => button.text() === text)!

    await buttonWith(wrapper, 'Delete')!.trigger('click')
    await flushPromises()
    expect(alertDialog().text()).toContain('Delete notification channel?')
    expect(alertDialog().text()).toContain(
      "Delete channel 'ops-hook'? Pending deliveries are dropped."
    )
    expect(deleteCalls()).toHaveLength(0)
    await dialogButton('Cancel').trigger('click')
    await flushPromises()
    expect(wrapper.find('[role="alertdialog"]').exists()).toBe(false)
    expect(deleteCalls()).toHaveLength(0)

    await buttonWith(wrapper, 'Delete')!.trigger('click')
    await flushPromises()
    await dialogButton('Delete channel').trigger('click')
    await flushPromises()
    expect(deleteCalls()).toHaveLength(1)
  })

  it('retries the channel list from its error row', async () => {
    failChannels = true
    const wrapper = mount(NotificationsPage, {
      global: { stubs: { UiButton: ButtonStub, UiIcon: true, UiSelect: SelectStub } },
    })
    await flushPromises()
    expect(wrapper.text()).toContain('channels down')
    failChannels = false
    await buttonWith(wrapper, 'Retry')!.trigger('click')
    await flushPromises()
    expect(wrapper.text()).not.toContain('channels down')
    expect(wrapper.text()).toContain('ops-hook')
  })
})

/* Worker detail shell error ------------------------------------------------- */

describe('worker detail load error', () => {
  const refreshMock = vi.fn(async () => {})

  beforeEach(() => {
    refreshMock.mockReset()
    stubVueGlobals()
    stubAction()
    vi.stubGlobal('useRoute', () => ({ params: { name: 'app' }, query: {}, name: 'workers-name' }))
    vi.stubGlobal('useRouter', () => ({ push: vi.fn() }))
    vi.stubGlobal('useWorkerDetail', () => ({
      detail: ref(null),
      pending: ref(false),
      error: ref('detail down'),
      notFound: ref(false),
      refresh: refreshMock,
    }))
    vi.stubGlobal('useCellSelection', () => ({ activeCell: ref('cell-1'), cells: ref([]) }))
    vi.stubGlobal('useCellCapabilities', () => ({ has: () => false }))
    vi.stubGlobal('useCopy', () => ({ copy: vi.fn(async () => {}) }))
  })
  afterEach(() => vi.unstubAllGlobals())

  it('renders a translated alert with Retry and a back link', async () => {
    const wrapper = mount(WorkerDetailPage, {
      global: {
        stubs: {
          UiButton: ButtonStub,
          UiSkeletonPage: true,
          NuxtLink: LinkStub,
          UiBadge: BadgeStub,
          UiTabs: true,
          UiTab: true,
          UiDialog: true,
          UiIcon: true,
          UiIconButton: IconButtonStub,
        },
      },
    })
    await flushPromises()
    const alert = wrapper.find('[role="alert"]')
    expect(alert.exists()).toBe(true)
    expect(alert.text()).toContain('detail down')
    expect(wrapper.text()).toContain('Could not load this worker.')
    expect(wrapper.text()).toContain('Back to workers')
    const before = refreshMock.mock.calls.length
    await buttonWith(wrapper, 'Retry')!.trigger('click')
    expect(refreshMock.mock.calls.length).toBeGreaterThan(before)
  })
})

describe('worker deploy discard confirmation', () => {
  const api = vi.fn()

  beforeEach(() => {
    api.mockReset()
    stubVueGlobals()
    stubAction()
    vi.stubGlobal('useRoute', () => ({ params: { name: 'app' }, query: {}, name: 'workers-name' }))
    vi.stubGlobal('useRouter', () => ({ push: vi.fn() }))
    vi.stubGlobal('useWorkerDetail', () => ({
      detail: ref({
        worker: {
          workerId: 'team-1:app',
          teamId: 'team-1',
          name: 'app',
          status: 'ACTIVE',
          activeVersionId: 'v1',
          entrypoint: 'main.js',
          compatibilityDate: '2026-01-01',
          statusReason: null,
          deployedAt: null,
        },
        versions: [
          {
            versionId: 'v1',
            status: 'ACTIVE',
            isActive: true,
            createdAt: '2026-01-01T00:00:00.000Z',
          },
        ],
        vars: [],
        jsonVars: null,
        observability: null,
        cache: null,
        secretKeys: [],
        hostnames: [],
        queueConsumers: [],
        tailConsumers: [],
      }),
      pending: ref(false),
      error: ref(null),
      notFound: ref(false),
      refresh: vi.fn(async () => {}),
    }))
    vi.stubGlobal('useCellSelection', () => ({ activeCell: ref('cell-1'), cells: ref([]) }))
    vi.stubGlobal('useCellCapabilities', () => ({ has: () => false }))
    vi.stubGlobal('useCopy', () => ({ copy: vi.fn(async () => {}) }))
    vi.stubGlobal('canonicalHostname', () => null)
    vi.stubGlobal('workerUrl', (host: string) => `https://${host}`)
    vi.stubGlobal('navigateTo', vi.fn())
    vi.stubGlobal('consoleApi', api)
    api.mockImplementation(async (path: string) => {
      if (path.includes('/versions/v1/source'))
        return {
          mainModule: 'main.js',
          modules: [{ name: 'main.js', type: 'esModule', text: 'export default {}' }],
          config: {},
        }
      throw new Error('unexpected ' + path)
    })
  })
  afterEach(() => vi.unstubAllGlobals())

  it('asks in the shared alert dialog before closing a dirty deploy dialog', async () => {
    const guard = mount(DirtyGuardDialog, {
      attachTo: document.body,
      global: { components: { UiButton }, stubs: { teleport: true } },
    })
    const wrapper = mount(WorkerDetailPage, {
      global: {
        stubs: {
          UiButton: ButtonStub,
          UiSkeletonPage: true,
          NuxtLink: LinkStub,
          UiBadge: BadgeStub,
          UiTabs: true,
          UiTab: true,
          UiIcon: true,
          UiIconButton: IconButtonStub,
          RowMenu: true,
          WorkerModules: true,
          WorkerVersionSettings: true,
          WorkerAssetDirectory: true,
          teleport: true,
        },
      },
    })
    await flushPromises()
    await buttonWith(wrapper, 'Deploy')!.trigger('click')
    await flushPromises()
    const deployDialog = () => wrapper.get('[role="dialog"]')
    const alertDialog = () => guard.get('[role="alertdialog"]')
    const dialogButton = (kind: 'dialog' | 'alertdialog', text: string) => {
      const root =
        kind === 'dialog' ? wrapper.get('[role="dialog"]') : guard.get('[role="alertdialog"]')
      return root.findAll('button').find((button) => button.text() === text)!
    }
    const source = deployDialog().get('textarea')
    expect(dirtyGuardActive.value).toBe(false)
    await source.setValue('export default { edited: true }')
    await flushPromises()
    expect(dirtyGuardActive.value).toBe(true)

    await dialogButton('dialog', 'Cancel').trigger('click')
    await flushPromises()
    expect(alertDialog().text()).toContain('Discard unsaved changes?')
    expect(alertDialog().text()).toContain(
      'You have unsaved changes. Leaving now will discard them.'
    )
    expect(deployDialog().exists()).toBe(true)

    await dialogButton('alertdialog', 'Cancel').trigger('click')
    await flushPromises()
    expect(guard.find('[role="alertdialog"]').exists()).toBe(false)
    expect(deployDialog().exists()).toBe(true)
    expect(dirtyGuardActive.value).toBe(true)

    await dialogButton('dialog', 'Cancel').trigger('click')
    await flushPromises()
    await dialogButton('alertdialog', 'Discard').trigger('click')
    await flushPromises()
    expect(guard.find('[role="alertdialog"]').exists()).toBe(false)
    expect(wrapper.find('[role="dialog"]').exists()).toBe(false)
    expect(dirtyGuardActive.value).toBe(false)
  })
})

/* Source wiring for states that need a full page/backend to mount ---------- */

describe('feedback wiring in larger pages (source assertions)', () => {
  const read = (file: string) => readFileSync(join(process.cwd(), 'app/pages', file), 'utf8')

  it('gives notification row actions one runner per operation kind, disabled while busy', () => {
    const src = read('notifications.vue')
    for (const runner of [
      'createAction',
      'testAction',
      'toggleAction',
      'rotateAction',
      'removeAction',
      'deliveriesAction',
    ]) {
      expect(src).toContain(`const ${runner} = useAction()`)
    }
    expect(src).toContain('withChannelBusy')
    expect(src).toContain(':disabled="channelBusy(channel) || testAction.pending.value"')
    expect(src).toContain(':disabled="channelBusy(channel) || toggleAction.pending.value"')
    expect(src).toContain(':disabled="channelBusy(channel) || deliveriesAction.pending.value"')
    expect(src).toContain(':disabled="channelBusy(channel) || rotateAction.pending.value"')
    expect(src).toContain(':disabled="channelBusy(channel) || removeAction.pending.value"')
    expect(src).not.toMatch(/(^|\n)const action = useAction\(\)/)
  })

  it('does not misreport a failed worker-detail lookup as having no hostname', () => {
    const src = read('workers/index.vue')
    const guard = src.indexOf('if (detail === undefined) return')
    const toast = src.indexOf("t('workers.noHostname'")
    expect(guard).toBeGreaterThan(-1)
    expect(toast).toBeGreaterThan(guard)
  })

  it('surfaces bucket-info failure and an apply affordance in the R2 object browser', () => {
    const src = read('r2/[bucket]/objects/[[...path]].vue')
    expect(src).toContain('bucketInfoError')
    expect(src).toContain("t('r2Objects.bucketInfoLoadFailed'")
    expect(src).toContain('@click="loadBucketInfo()"')
    expect(src).toContain("t('common.retry')")
    expect(src).toContain('@click="applySearch"')
    expect(src).toContain("t('common.search')")
    expect(src).toContain("t('r2Objects.searchHint')")
  })

  it('distinguishes loading and failed binding lookups from no size', () => {
    const src = read('workers/[name]/bindings.vue')
    expect(src).toContain('listStateFor')
    expect(src).toContain('retryLookups')
    expect(src).toContain("t('worker.bindings.sizeLoading')")
    expect(src).toContain("t('common.unavailable')")
    expect(src).toContain('error: sizesError')
    expect(src).toContain('error: d1Error')
    expect(src).toContain('error: queueError')
  })

  it('handles both KV clipboard writes with an error toast', () => {
    const src = read('kv/[namespace].vue')
    expect(src.match(/common\.copyFailed/g)).toHaveLength(2)
  })

  it('does not render stale KV rows underneath a list load error', () => {
    const src = read('kv/index.vue')
    expect(src).toContain('v-for="n in (error ? [] : filtered)"')
  })
})
