import { flushPromises, mount } from '@vue/test-utils'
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

const mocks = vi.hoisted(() => ({
  consoleApi: vi.fn(),
  waitForOp: vi.fn(async () => ({
    status: 'DONE',
    result: { results: [{ success: true, meta: {}, results: [] }] },
  })),
  ConsoleApiError: class ConsoleApiError extends Error {
    readonly status: number
    constructor(status: number, message: string) {
      super(message)
      this.status = status
    }
  },
}))
vi.mock('../app/composables/useConsoleApi', () => mocks)

import D1DetailPage from '~/pages/d1/[db].vue'
import { dirtyGuardActive } from '~/composables/useDirtyGuard'
import { clearD1History, d1HistoryKey, legacyD1HistoryKey } from '~/utils/d1History'
import { workerPath } from '~/utils/workerPath'

const activeCell = ref('cell-a')
const principal = ref<{ kind: 'admin' | 'member'; login: string } | null>({
  kind: 'admin',
  login: 'alice',
})
const routeState = {
  params: { db: 'mydb' },
  query: { tab: 'console', table: undefined as string | undefined },
  path: '/d1/mydb',
}
const tableExplorerRecallSql = ref<string | null>(null)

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

const D1TableExplorerStub = defineComponent({
  emits: ['query'],
  setup(_, { emit }) {
    onMounted(() => {
      if (tableExplorerRecallSql.value) emit('query', tableExplorerRecallSql.value)
    })
    return () => h('div')
  },
})

const stats = {
  sizeBytes: 1,
  tableCount: 0,
  indexCount: 0,
  ops: 0,
  pendingOps: 0,
  failedOps: 0,
  lastOpAt: null,
  sampledAt: null,
  queries24h: null,
}

beforeEach(() => {
  localStorage.clear()
  mocks.consoleApi.mockReset()
  mocks.waitForOp.mockClear()
  activeCell.value = 'cell-a'
  principal.value = { kind: 'admin', login: 'alice' }
  routeState.query = { tab: 'console', table: undefined }
  tableExplorerRecallSql.value = null
  for (const [name, value] of Object.entries({
    computed,
    onBeforeUnmount,
    ref,
    reactive,
    watch,
    definePageMeta: () => undefined,
    consoleApi: mocks.consoleApi,
    waitForOp: mocks.waitForOp,
    useRoute: () => routeState,
    useCellSelection: () => ({ activeCell }),
    useConsoleAuth: () => ({ principal, legacyBasicAuth: ref(false) }),
    useToasts: () => ({ ok: vi.fn(), err: vi.fn() }),
    workerPath,
    navigateTo: vi.fn(),
  })) {
    vi.stubGlobal(name, value)
  }
  mocks.consoleApi.mockImplementation(async (path: string, call: { method?: string } = {}) => {
    if (path === '/api/v1/cells/cell-a/d1/databases') {
      return {
        databases: [{ database_id: 'db-a', team_id: 'team-1', cluster_id: 'cell-a', name: 'mydb' }],
      }
    }
    if (path.endsWith('/stats')) return stats
    if (path.endsWith('/workers')) return { workers: [] }
    if (call.method === 'POST' && path.endsWith('/time-travel')) return { opId: 'tt-op' }
    if (call.method === 'POST' && path.endsWith('/query')) return { opId: 'op-1' }
    throw new Error('unexpected ' + path)
  })
  mocks.waitForOp.mockImplementation(async (_cell: string, opId: string) => {
    if (opId === 'tt-op') {
      return {
        status: 'DONE',
        result: {
          databaseId: 'db-a',
          targetMs: 1,
          resolvedEpoch: 0,
          resolvedLsn: 1,
          resolvedAtMs: 1,
          snapshotLsn: null,
          segmentsReplayed: 0,
          previousEpoch: 0,
          previousLsn: 1,
          newEpoch: 0,
          newLsn: 0,
          previousBookmark: 'bm-current',
          newBookmark: null,
          dryRun: true,
        },
      }
    }
    return {
      status: 'DONE',
      result: { results: [{ success: true, meta: {}, results: [] }] },
    }
  })
})
afterEach(() => vi.unstubAllGlobals())

function mountPage() {
  return mount(D1DetailPage, {
    global: {
      config: { globalProperties: { workerPath } },
      components: { D1TableExplorer: D1TableExplorerStub },
      stubs: {
        UiButton: ButtonStub,
        UiIconButton: IconButtonStub,
        UiMetricCard: MetricCardStub,
        UiMetricFoot: DivSlot,
        UiBadge: DivSlot,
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
}

describe('D1 SQL query history privacy', () => {
  it('scopes history keys to the signed-in principal and database', () => {
    expect(d1HistoryKey('admin:alice', 'db-a')).not.toBe(d1HistoryKey('admin:bob', 'db-a'))
    expect(d1HistoryKey('admin:alice', 'db/a')).not.toBe(d1HistoryKey('admin:alice', 'db'))
  })

  it('shows the current principal history and hides it from a different principal', async () => {
    const aliceKey = d1HistoryKey('admin:alice', 'db-a')
    localStorage.setItem(aliceKey, JSON.stringify(['SELECT secret FROM users']))
    const legacyKey = legacyD1HistoryKey('db-a')
    localStorage.setItem(legacyKey, JSON.stringify(['SELECT old_secret']))

    const wrapper = mountPage()
    await flushPromises()
    expect(localStorage.getItem(legacyKey)).toBeNull()

    await wrapper.find('button[aria-expanded]').trigger('click')
    expect(wrapper.findAll('.d1-hist-i').map((n) => n.text())).toEqual(['SELECT secret FROM users'])

    principal.value = { kind: 'member', login: 'bob' }
    await nextTick()
    await flushPromises()
    expect(wrapper.findAll('.d1-hist-i')).toHaveLength(0)
    // Alice's entry is untouched and only the principal-scoped key holds it.
    expect(localStorage.getItem(aliceKey)).toBe(JSON.stringify(['SELECT secret FROM users']))
  })

  it('recalling read-only SQL in the console runs it as before', async () => {
    routeState.query = { tab: 'tables', table: 'users' }
    tableExplorerRecallSql.value = 'SELECT id FROM users'
    mountPage()
    await flushPromises()

    expect(
      mocks.consoleApi.mock.calls.some(
        ([path, call]) =>
          String(path).endsWith('/query') &&
          (call as { body?: { sql?: string } } | undefined)?.body?.sql === 'SELECT id FROM users'
      )
    ).toBe(true)
  })

  it('recalling write SQL in the console never runs it automatically', async () => {
    routeState.query = { tab: 'tables', table: 'users' }
    const writeSql = 'UPDATE users SET admin = 1 WHERE id = 2'
    tableExplorerRecallSql.value = writeSql
    mountPage()
    await flushPromises()

    expect(
      mocks.consoleApi.mock.calls.some(
        ([path, call]) =>
          String(path).endsWith('/query') &&
          (call as { body?: { sql?: string } } | undefined)?.body?.sql === writeSql
      )
    ).toBe(false)
  })

  it('confirms destructive SQL, offers a Time Travel bookmark, and only then runs it', async () => {
    const wrapper = mountPage()
    await flushPromises()

    const destructiveSql = 'DELETE FROM users'
    await wrapper.get('textarea[aria-label="SQL"]').setValue(destructiveSql)
    const queryPostsFor = (sql: string) =>
      mocks.consoleApi.mock.calls.filter(
        ([path, call]) =>
          String(path).endsWith('/query') &&
          (call as { body?: { sql?: string } } | undefined)?.body?.sql === sql
      )

    const run = wrapper.findAll('button').find((button) => button.text() === 'Run query')!
    await run.trigger('click')
    await flushPromises()

    expect(wrapper.text()).toContain('Run destructive SQL?')
    expect(wrapper.text()).toContain('This SQL can remove or overwrite production data')
    expect(wrapper.text()).toContain('DELETE')
    expect(wrapper.text()).toContain(destructiveSql)
    expect(wrapper.text()).toContain('Create a bookmark of the current state first')
    expect(queryPostsFor(destructiveSql)).toHaveLength(0)

    await wrapper
      .findAll('button')
      .find((button) => button.text() === 'Create bookmark first')!
      .trigger('click')
    await flushPromises()

    expect(mocks.consoleApi).toHaveBeenCalledWith(
      '/api/v1/cells/cell-a/d1/databases/db-a/time-travel',
      expect.objectContaining({
        method: 'POST',
        body: expect.objectContaining({ dryRun: true }),
      })
    )
    expect(wrapper.text()).toContain('bm-current')
    expect(queryPostsFor(destructiveSql)).toHaveLength(0)

    await wrapper
      .findAll('button')
      .find((button) => button.text() === 'Run destructive SQL')!
      .trigger('click')
    await flushPromises()

    expect(queryPostsFor(destructiveSql)).toHaveLength(1)
    expect(queryPostsFor(destructiveSql)[0]![1]).toEqual(
      expect.objectContaining({
        method: 'POST',
        body: expect.objectContaining({ sql: destructiveSql, params: [] }),
      })
    )
  })

  it('cancelling destructive SQL submits nothing', async () => {
    const wrapper = mountPage()
    await flushPromises()

    const destructiveSql = 'UPDATE users SET admin = 1'
    await wrapper.get('textarea[aria-label="SQL"]').setValue(destructiveSql)
    await wrapper
      .findAll('button')
      .find((button) => button.text() === 'Run query')!
      .trigger('click')
    await flushPromises()

    expect(wrapper.text()).toContain('UPDATE without WHERE')
    expect(
      mocks.consoleApi.mock.calls.some(
        ([, call]) =>
          (call as { body?: { sql?: string } } | undefined)?.body?.sql === destructiveSql
      )
    ).toBe(false)

    await wrapper
      .findAll('button')
      .find((button) => button.text() === 'Cancel')!
      .trigger('click')
    await flushPromises()

    expect(wrapper.text()).not.toContain('Run destructive SQL?')
    expect(
      mocks.consoleApi.mock.calls.some(
        ([, call]) =>
          (call as { body?: { sql?: string } } | undefined)?.body?.sql === destructiveSql
      )
    ).toBe(false)
    wrapper.unmount()
  })

  it('registers unsubmitted SQL edits and marks submitted SQL clean', async () => {
    const wrapper = mountPage()
    await flushPromises()
    expect(dirtyGuardActive.value).toBe(false)

    const editor = wrapper.get('textarea[aria-label="SQL"]')
    await editor.setValue('SELECT 42')
    expect(dirtyGuardActive.value).toBe(true)

    await editor.setValue("SELECT name, sql FROM sqlite_master WHERE type = 'table' ORDER BY name;")
    expect(dirtyGuardActive.value).toBe(false)

    await editor.setValue('SELECT 42')
    const run = wrapper.findAll('button').find((button) => button.text() === 'Run query')!
    await run.trigger('click')
    await flushPromises()
    expect(mocks.consoleApi).toHaveBeenCalledWith(
      '/api/v1/cells/cell-a/d1/databases/db-a/query',
      expect.objectContaining({ method: 'POST' })
    )
    expect(dirtyGuardActive.value).toBe(false)
  })

  it('clears every D1 history key and keeps unrelated keys', () => {
    const keys = new Map<string, string>([
      ['openflare:d1-history:admin%3Aalice:db-a', '[]'],
      ['openflare:d1-history:admin%3Abob:db-a', '[]'],
      ['openflare-theme', 'dark'],
    ])
    const storage = {
      get length() {
        return keys.size
      },
      key: (i: number) => [...keys.keys()][i] ?? null,
      removeItem: (key: string) => {
        keys.delete(key)
      },
    }
    clearD1History(storage)
    expect([...keys.keys()]).toEqual(['openflare-theme'])
  })

  it('does not throw when localStorage is unavailable during clear', () => {
    vi.stubGlobal('localStorage', {
      get length(): number {
        throw new DOMException('blocked', 'SecurityError')
      },
    })
    expect(() => clearD1History()).not.toThrow()
  })
})
