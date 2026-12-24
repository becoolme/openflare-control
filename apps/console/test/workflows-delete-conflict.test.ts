import { enableAutoUnmount, flushPromises, mount } from '@vue/test-utils'
import {
  computed,
  defineComponent,
  h,
  nextTick,
  onBeforeUnmount,
  onMounted,
  reactive,
  ref,
  watch,
} from 'vue'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import WorkflowsPage from '~/pages/workflows/index.vue'
import { useAction } from '~/composables/useAction'
import { ConsoleApiError } from '~/composables/useConsoleApi'

enableAutoUnmount(afterEach)

const api = vi.fn()
const activeCell = ref('cell-1')

const ButtonStub = defineComponent({
  props: {
    disabled: { type: Boolean, default: false },
    loading: { type: Boolean, default: false },
    type: { type: String, default: 'button' },
    variant: { type: String, default: '' },
  },
  setup(props, { attrs, slots }) {
    return () =>
      h(
        'button',
        { ...attrs, type: props.type, disabled: props.disabled || props.loading },
        slots.default?.()
      )
  },
})
const IconButtonStub = defineComponent({
  props: { icon: { type: String, default: '' }, label: { type: String, default: '' } },
  setup(props, { attrs }) {
    return () => h('button', { ...attrs, 'aria-label': props.label })
  },
})
const DivSlot = { template: '<div><slot /></div>' }
const MetricCardStub = defineComponent({
  setup(_, { slots }) {
    return () => h('div', {}, [slots.value?.(), slots.default?.()])
  },
})
const NumStub = defineComponent({
  props: { value: { type: Number, default: undefined }, kind: { type: String, default: '' } },
  setup(props) {
    return () => h('span', {}, String(props.value ?? '—'))
  },
})
const LinkStub = { props: ['to'], template: '<a><slot /></a>' }
const DialogStub = defineComponent({
  props: { open: { type: Boolean, default: false }, label: { type: String, default: '' } },
  setup(props, { slots }) {
    return () => (props.open ? h('div', {}, [slots.title?.(), slots.default?.()]) : null)
  },
})
const RowMenuStub = defineComponent({
  props: { actions: { type: Array, default: () => [] } },
  emits: ['pick', 'close'],
  setup(_props, { emit }) {
    return () =>
      h('div', {}, [
        h('button', { type: 'button' }, 'Open workflow'),
        h('button', { type: 'button', onClick: () => emit('pick', 'delete') }, 'Delete workflow'),
      ])
  },
})

let refreshPage: (() => Promise<void>) | undefined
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
  refreshPage = refresh
  return { data, pending, error, refresh }
}

type Row = {
  workflowId: string
  workerId: string
  name: string
  className: string
  configEtag: string
}
const row = (configEtag: string): Row => ({
  workflowId: 'wf-1',
  workerId: 'team-1:api',
  name: 'wf-one',
  className: 'One',
  configEtag,
})
const rows = (count: number): Row[] =>
  Array.from({ length: count }, (_, i) => ({
    workflowId: `wf-${i}`,
    workerId: `team-1:api-${i}`,
    name: `wf-${i}`,
    className: 'One',
    configEtag: `etag-${i}`,
  }))
const zeroStats = () => ({
  instances: 0,
  storageBytes: 0,
  ops: 0,
  pendingOps: 0,
  sampledAt: null,
})
const statsCallCount = () =>
  api.mock.calls.filter(([path]) => String(path).endsWith('/stats')).length
async function settle() {
  for (let i = 0; i < 3; i++) {
    await flushPromises()
    await nextTick()
  }
}

function mountPage() {
  return mount(WorkflowsPage, {
    global: {
      stubs: {
        UiButton: ButtonStub,
        UiIconButton: IconButtonStub,
        UiMetricCard: MetricCardStub,
        UiMetricFoot: DivSlot,
        UiNum: NumStub,
        UiTabs: DivSlot,
        UiTab: LinkStub,
        UiIcon: true,
        UiSkeletonRows: true,
        UiDialog: DialogStub,
        ConfigPublication: true,
        WorkflowSettings: true,
        RowMenu: RowMenuStub,
        NuxtLink: LinkStub,
      },
    },
  })
}

beforeEach(() => {
  api.mockReset()
  activeCell.value = 'cell-1'
  refreshPage = undefined
  for (const [name, value] of Object.entries({
    computed,
    ref,
    reactive,
    watch,
    onMounted,
    onBeforeUnmount,
    definePageMeta: () => undefined,
    consoleApi: api,
    useCellSelection: () => ({ activeCell }),
    useRouter: () => ({ push: vi.fn() }),
    useLazyAsyncData: asyncDataStub,
    useAction,
    useToasts: () => ({ ok: vi.fn(), err: vi.fn() }),
  }))
    vi.stubGlobal(name, value)
})
afterEach(() => vi.unstubAllGlobals())

describe('workflows list delete 412 recovery', () => {
  it('refreshes the row etag after 412 and deletes on re-confirm', async () => {
    let serverEtag = 'etag-1'
    let deletes = 0
    api.mockImplementation(
      async (path: string, call: { method?: string; headers?: Record<string, string> } = {}) => {
        if (path.includes('/services')) return { workflows: [row(serverEtag)] }
        if (path.includes('/workflows/wf-one/stats'))
          return { instances: 0, storageBytes: 0, ops: 0, pendingOps: 0, sampledAt: null }
        if (call.method === 'DELETE') {
          deletes++
          if (deletes === 1) {
            expect(call.headers).toEqual({ 'if-match': '"etag-1"' })
            // Someone else saved the workflow first: its etag moved on.
            serverEtag = 'etag-2'
            throw new ConsoleApiError(412, 'Workflow changed. Reload before deleting.')
          }
          expect(call.headers).toEqual({ 'if-match': '"etag-2"' })
          return { revision: 9 }
        }
        return {}
      }
    )
    const wrapper = mountPage()
    await flushPromises()
    await nextTick()
    await flushPromises()
    expect(wrapper.text()).toContain('wf-one')

    // Open the row menu and pick Delete.
    await wrapper.get('button[aria-label="More actions for wf-one"]').trigger('click')
    await flushPromises()
    await wrapper
      .findAll('button')
      .find((b) => b.text() === 'Delete workflow')!
      .trigger('click')
    await flushPromises()
    expect(wrapper.text()).toContain('Delete wf-one?')

    const dialogDelete = () =>
      wrapper
        .findAll('button')
        .filter((b) => b.text() === 'Delete')
        .pop()!
    expect(dialogDelete().attributes('disabled')).toBeDefined()
    await wrapper.get('input[aria-label="Confirm wf-one"]').setValue('wf-one')
    expect(dialogDelete().attributes('disabled')).toBeUndefined()
    await wrapper.get('form.confirm-delete').trigger('submit')
    await flushPromises()
    await nextTick()
    await flushPromises()

    const conflict = wrapper.get('[data-test="workflow-delete-conflict"]')
    expect(conflict.text()).toContain('Workflow changed. Reload before deleting.')
    expect(conflict.text()).toContain('latest version has been loaded')

    await wrapper.get('form.confirm-delete').trigger('submit')
    await flushPromises()
    expect(deletes).toBe(2)
    expect(wrapper.find('[data-test="workflow-delete-conflict"]').exists()).toBe(false)
    expect(wrapper.text()).not.toContain('Delete wf-one?')
  })

  it('reports a silently failed list reload instead of claiming the latest version loaded', async () => {
    let servicesCalls = 0
    api.mockImplementation(
      async (path: string, call: { method?: string; headers?: Record<string, string> } = {}) => {
        if (path.includes('/services')) {
          servicesCalls++
          if (servicesCalls === 2) throw new Error('services unavailable')
          return { workflows: [row('etag-1')] }
        }
        if (path.includes('/workflows/wf-one/stats'))
          return { instances: 0, storageBytes: 0, ops: 0, pendingOps: 0, sampledAt: null }
        if (call.method === 'DELETE')
          throw new ConsoleApiError(412, 'Workflow changed. Reload before deleting.')
        return {}
      }
    )
    const wrapper = mountPage()
    await flushPromises()
    await nextTick()
    await flushPromises()
    await wrapper.get('button[aria-label="More actions for wf-one"]').trigger('click')
    await flushPromises()
    await wrapper
      .findAll('button')
      .find((b) => b.text() === 'Delete workflow')!
      .trigger('click')
    await flushPromises()
    await wrapper.get('input[aria-label="Confirm wf-one"]').setValue('wf-one')
    await wrapper.get('form.confirm-delete').trigger('submit')
    await flushPromises()
    await nextTick()
    await flushPromises()

    const conflict = wrapper.get('[data-test="workflow-delete-conflict"]')
    expect(conflict.text()).toContain('Workflow changed. Reload before deleting.')
    expect(conflict.text()).toContain('could not be loaded')
    expect(conflict.text()).not.toContain('latest version has been loaded')
  })
})

describe('workflows list stats coverage', () => {
  it.each([99, 100, 101])(
    'limits the automatic stats fan-out for %i workflows and discloses omissions',
    async (count) => {
      const list = rows(count)
      api.mockImplementation(async (path: string) => {
        if (path.includes('/services')) return { workflows: list }
        if (path.endsWith('/stats')) return zeroStats()
        return {}
      })
      const wrapper = mountPage()
      await settle()

      expect(statsCallCount()).toBe(Math.min(count, 100))
      const bodyRows = wrapper.findAll('tbody tr')
      expect(bodyRows).toHaveLength(count)
      if (count <= 100) {
        expect(wrapper.text()).not.toContain('totals cover the first')
        expect(wrapper.text()).not.toContain('not loaded')
      } else {
        expect(wrapper.text()).toContain('totals cover the first 100 of 101 workflows')
        expect(bodyRows[100]!.findAll('td')[3]!.text().trim()).toBe('not loaded')
      }
    }
  )

  it('lets users load omitted rows instead of leaving them waiting forever', async () => {
    const list = rows(101)
    api.mockImplementation(async (path: string) => {
      if (path.includes('/services')) return { workflows: list }
      if (path.endsWith('/stats')) return zeroStats()
      return {}
    })
    const wrapper = mountPage()
    await settle()
    expect(statsCallCount()).toBe(100)
    expect(wrapper.findAll('tbody tr')[100]!.findAll('td')[3]!.text().trim()).toBe('not loaded')

    const loadMore = wrapper
      .findAll('button')
      .find((b) => b.text().includes('Load stats for the next workflow'))
    expect(loadMore).toBeDefined()
    await loadMore!.trigger('click')
    await settle()

    expect(statsCallCount()).toBe(101)
    expect(wrapper.findAll('tbody tr')[100]!.findAll('td')[3]!.text().trim()).toBe('0')
    expect(wrapper.text()).not.toContain('totals cover the first')
    expect(wrapper.text()).not.toContain('not loaded')
  })

  it('loads wider coverage one bounded batch at a time', async () => {
    const list = rows(201)
    api.mockImplementation(async (path: string) => {
      if (path.includes('/services')) return { workflows: list }
      if (path.endsWith('/stats')) return zeroStats()
      return {}
    })
    const wrapper = mountPage()
    await settle()
    expect(statsCallCount()).toBe(100)

    const loadMore = wrapper
      .findAll('button')
      .find((b) => b.text().includes('Load stats for the next 100 workflows'))
    expect(loadMore).toBeDefined()
    await loadMore!.trigger('click')
    await settle()

    expect(statsCallCount()).toBe(200)
    expect(wrapper.text()).toContain('totals cover the first 200 of 201 workflows')
    expect(wrapper.findAll('tbody tr')[200]!.findAll('td')[3]!.text().trim()).toBe('not loaded')
  })

  it('keeps same-cell stats visible while refreshed coverage reloads', async () => {
    const list = rows(1)
    let statsRequests = 0
    let resolveReload: ((stats: ReturnType<typeof zeroStats>) => void) | undefined
    api.mockImplementation(async (path: string) => {
      if (path.includes('/services')) return { workflows: [...list] }
      if (path.endsWith('/stats')) {
        statsRequests++
        if (statsRequests === 1) return { ...zeroStats(), instances: 5 }
        return new Promise<ReturnType<typeof zeroStats>>((resolve) => {
          resolveReload = resolve
        })
      }
      return {}
    })
    const wrapper = mountPage()
    await settle()
    const cell = () => wrapper.findAll('tbody tr')[0]!.findAll('td')[3]!.text().trim()
    expect(cell()).toBe('5')

    void refreshPage!()
    await flushPromises()
    await nextTick()
    await flushPromises()

    expect(statsRequests).toBe(2)
    expect(resolveReload).toBeDefined()
    expect(cell()).toBe('5')
    resolveReload!({ ...zeroStats(), instances: 6 })
    await settle()
    expect(cell()).toBe('6')
  })

  it('distinguishes failed requests, unloaded rows and actual zero values', async () => {
    const list = rows(101)
    api.mockImplementation(async (path: string) => {
      if (path.includes('/services')) return { workflows: list }
      if (path.includes('/workflows/wf-0/stats')) throw new Error('stats unavailable')
      if (path.endsWith('/stats')) return zeroStats()
      return {}
    })
    const wrapper = mountPage()
    await settle()

    const bodyRows = wrapper.findAll('tbody tr')
    expect(bodyRows).toHaveLength(101)
    expect(bodyRows[0]!.findAll('td')[3]!.text().trim()).toBe('unavailable')
    expect(bodyRows[1]!.findAll('td')[3]!.text().trim()).toBe('0')
    expect(bodyRows[100]!.findAll('td')[3]!.text().trim()).toBe('not loaded')
    expect(bodyRows[100]!.text()).not.toContain('unavailable')
    expect(wrapper.text()).toContain('1 workflow excluded from totals — stats unavailable')
    expect(wrapper.text()).toContain('totals cover the first 100 of 101 workflows')
  })
})
