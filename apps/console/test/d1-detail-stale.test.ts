import { enableAutoUnmount, flushPromises, mount } from '@vue/test-utils'
import { computed, defineComponent, h, nextTick, onBeforeUnmount, reactive, ref, watch } from 'vue'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  consoleApi: vi.fn(),
  waitForOp: vi.fn(async () => ({
    status: 'DONE',
    result: { results: [{ success: true, meta: {}, results: [{ name: 't1' }] }] },
  })),
  ConsoleApiError: class ConsoleApiError extends Error {
    readonly status: number
    readonly serverMessage: string
    constructor(status: number, message: string) {
      super(message)
      this.status = status
      this.serverMessage = message
    }
  },
}))
vi.mock('../app/composables/useConsoleApi', () => mocks)

import D1DetailPage from '~/pages/d1/[db].vue'
import { workerPath } from '~/utils/workerPath'

enableAutoUnmount(afterEach)

const activeCell = ref('cell-a')

const ButtonStub = defineComponent({
  props: {
    disabled: { type: Boolean, default: false },
    loading: { type: Boolean, default: false },
    type: { type: String, default: 'button' },
    variant: { type: String, default: '' },
    size: { type: String, default: '' },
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

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((res) => {
    resolve = res
  })
  return { promise, resolve }
}

const statsFor = (sizeBytes: number) => ({
  sizeBytes,
  tableCount: 1,
  indexCount: 0,
  ops: 0,
  pendingOps: 0,
  failedOps: 0,
  lastOpAt: null,
  sampledAt: null,
  queries24h: null,
})

beforeEach(() => {
  mocks.consoleApi.mockReset()
  mocks.waitForOp.mockClear()
  activeCell.value = 'cell-a'
  for (const [name, value] of Object.entries({
    computed,
    onBeforeUnmount,
    ref,
    reactive,
    watch,
    definePageMeta: () => undefined,
    consoleApi: mocks.consoleApi,
    useRoute: () => ({ params: { db: 'mydb' }, query: {}, path: '/d1/mydb' }),
    useCellSelection: () => ({ activeCell }),
    useConsoleAuth: () => ({ principal: ref(null), legacyBasicAuth: ref(true) }),
    useToasts: () => ({ ok: vi.fn(), err: vi.fn() }),
    workerPath,
    navigateTo: vi.fn(),
  }))
    vi.stubGlobal(name, value)
})
afterEach(() => vi.unstubAllGlobals())

describe('D1 detail stale loads', () => {
  it('never shows the previous cell stats/workers after a cell switch', async () => {
    const aStats = deferred<ReturnType<typeof statsFor>>()
    const aWorkers = deferred<{ workers: unknown[] }>()
    const bStats = deferred<ReturnType<typeof statsFor>>()
    const bWorkers = deferred<{ workers: unknown[] }>()
    mocks.consoleApi.mockImplementation(async (path: string, call: { method?: string } = {}) => {
      if (path === '/api/v1/cells/cell-a/d1/databases')
        return {
          databases: [
            { database_id: 'db-a', team_id: 'team-1', cluster_id: 'cell-a', name: 'mydb' },
          ],
        }
      if (path === '/api/v1/cells/cell-b/d1/databases')
        return {
          databases: [
            { database_id: 'db-b', team_id: 'team-1', cluster_id: 'cell-b', name: 'mydb' },
          ],
        }
      if (path.endsWith('/databases/db-a/stats')) return aStats.promise
      if (path.endsWith('/databases/db-b/stats')) return bStats.promise
      if (path.endsWith('/databases/db-a/workers')) return aWorkers.promise
      if (path.endsWith('/databases/db-b/workers')) return bWorkers.promise
      if (call.method === 'POST' && path.endsWith('/query')) return { opId: 'op-1' }
      throw new Error('unexpected ' + path)
    })
    const wrapper = mount(D1DetailPage, {
      global: {
        config: { globalProperties: { workerPath } },
        stubs: {
          UiButton: ButtonStub,
          UiIconButton: IconButtonStub,
          UiMetricCard: MetricCardStub,
          UiMetricFoot: DivSlot,
          UiNum: NumStub,
          UiTabs: DivSlot,
          UiTab: LinkStub,
          UiDialog: DialogStub,
          UiSkeletonRows: true,
          UiIcon: true,
          ResourceBindingChip: true,
          NuxtLink: LinkStub,
        },
      },
    })
    await flushPromises()
    await nextTick()
    await flushPromises()
    // Cell A's loads are in flight. Switch cell: B's loads start and win.
    activeCell.value = 'cell-b'
    await flushPromises()
    await nextTick()
    await flushPromises()

    bStats.resolve(statsFor(222))
    bWorkers.resolve({
      workers: [
        { workerId: 'wb', name: 'worker-b', teamId: 'team-1', active: true, bindingNames: ['DB'] },
      ],
    })
    await flushPromises()
    await nextTick()
    expect(wrapper.text()).toContain('222')
    expect(wrapper.text()).toContain('worker-b')

    // A's late responses must be dropped, not displayed as B's.
    aStats.resolve(statsFor(111))
    aWorkers.resolve({
      workers: [
        { workerId: 'wa', name: 'worker-a', teamId: 'team-1', active: true, bindingNames: ['DB'] },
      ],
    })
    await flushPromises()
    await nextTick()
    expect(wrapper.text()).toContain('222')
    expect(wrapper.text()).not.toContain('111')
    expect(wrapper.text()).toContain('worker-b')
    expect(wrapper.text()).not.toContain('worker-a')
  })
})
