import { enableAutoUnmount, flushPromises, mount } from '@vue/test-utils'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { computed, nextTick, onMounted, ref, watch, watchEffect } from 'vue'
import CachePurges from '~/components/CachePurges.vue'
import ConfigPublication from '~/components/ConfigPublication.vue'
import D1Insights from '~/components/D1Insights.vue'
import D1Settings from '~/components/D1Settings.vue'
import D1WriterView from '~/components/D1WriterView.vue'
import GitDeploymentEvents from '~/components/GitDeploymentEvents.vue'
import LogViewer from '~/components/LogViewer.vue'
import SecretReferences from '~/components/SecretReferences.vue'
import WorkerApiTokens from '~/components/WorkerApiTokens.vue'
import WorkerEnvironments from '~/components/WorkerEnvironments.vue'
import WorkerVersionSettings from '~/components/WorkerVersionSettings.vue'
import UiBadge from '~/components/ui/Badge.vue'
import UiButton from '~/components/ui/Button.vue'
import UiIcon from '~/components/ui/Icon.vue'
import UiIconButton from '~/components/ui/IconButton.vue'
import UiSkeleton from '~/components/ui/Skeleton.vue'
import UiSkeletonPage from '~/components/ui/SkeletonPage.vue'
import UiSkeletonRows from '~/components/ui/SkeletonRows.vue'
import UiError from '~/components/ui/Error.vue'
import UiErrorState from '~/components/ui/ErrorState.vue'
import UiErrorInline from '~/components/ui/ErrorInline.vue'
import UiMetricCard from '~/components/ui/MetricCard.vue'
import UiMetricFoot from '~/components/ui/MetricFoot.vue'
import UiKeyValueRow from '~/components/ui/KeyValueRow.vue'

enableAutoUnmount(afterEach)

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

const api = vi.fn()

beforeEach(() => {
  api.mockReset()
  for (const [name, value] of Object.entries({
    computed,
    ref,
    watch,
    watchEffect,
    onMounted,
    nextTick,
    consoleApi: api,
    useAction: () => ({ pending: ref(false), error: ref(''), run: vi.fn() }),
    useToasts: () => ({ ok: vi.fn(), err: vi.fn() }),
    useCopy: () => ({ copy: vi.fn() }),
    workerPath: () => '/workers/shop',
    waitForOp: vi.fn().mockResolvedValue({ status: 'DONE' }),
  }))
    vi.stubGlobal(name, value)
})
afterEach(() => vi.unstubAllGlobals())

const ui = {
  UiBadge,
  UiButton,
  UiError,
  UiErrorState,
  UiErrorInline,
  UiIcon,
  UiIconButton,
  UiMetricCard,
  UiMetricFoot,
  UiKeyValueRow,
  UiSkeleton,
  UiSkeletonPage,
  UiSkeletonRows,
}

describe('ConfigPublication loading', () => {
  it('shows checking instead of published until the acknowledgement arrives', async () => {
    const pending = deferred<{ publication: { ackStatus: string } }>()
    api.mockReturnValue(pending.promise)
    const w = mount(ConfigPublication, {
      props: { cell: 'cell-1', revision: 7 },
      global: { components: ui },
    })
    await nextTick()
    expect(w.text()).toContain('Checking publication…')
    expect(w.text()).not.toContain('published')
    pending.resolve({ publication: { ackStatus: 'APPLIED' } })
    await flushPromises()
    expect(w.text()).toContain('applied')
    expect(w.text()).not.toContain('Checking publication…')
  })

  it('never falls back to published when the status check fails', async () => {
    api.mockRejectedValue(new Error('status unavailable'))
    const w = mount(ConfigPublication, {
      props: { cell: 'cell-1', revision: 7 },
      global: { components: ui },
    })
    await flushPromises()
    expect(w.text()).toContain('status unavailable')
    expect(w.text()).not.toContain('published')
  })
})

describe('D1Insights loading', () => {
  it('does not offer Enable before the enabled state is known', async () => {
    const pending = deferred<{ enabled: boolean; queries: unknown[] }>()
    api.mockReturnValue(pending.promise)
    const w = mount(D1Insights, {
      props: { path: '/api/v1/cells/cell-1/d1/databases/db-1', tables: [] },
      global: { components: ui },
    })
    await nextTick()
    expect(w.text()).toContain('Loading insights…')
    expect(w.text()).not.toContain('Enable insights')
    expect(w.text()).not.toContain('Disable')
    pending.resolve({
      enabled: false,
      window: '24h',
      sort: 'duration',
      approximate: false,
      partial: false,
      droppedStatements: 0,
      queries: [],
    } as never)
    await flushPromises()
    expect(w.text()).toContain('Enable insights')
    expect(w.text()).toContain('Query Insights is disabled')
  })
})

describe('CachePurges loading', () => {
  it('shows loading instead of the empty state during the first load', async () => {
    const pending = deferred<{ purges: unknown[] }>()
    api.mockReturnValue(pending.promise)
    const w = mount(CachePurges, {
      props: { cell: 'cell-1', team: 'team-1', worker: 'shop' },
      global: { components: ui },
    })
    await nextTick()
    expect(w.text()).toContain('Loading purge history…')
    expect(w.text()).not.toContain('No purges yet.')
    pending.resolve({ purges: [] })
    await flushPromises()
    expect(w.text()).toContain('No purges yet.')
  })

  it('does not claim there are no purges when the first load fails', async () => {
    api.mockRejectedValue(new Error('purges unavailable'))
    const w = mount(CachePurges, {
      props: { cell: 'cell-1', team: 'team-1', worker: 'shop' },
      global: { components: ui },
    })
    await flushPromises()
    expect(w.text()).toContain('purges unavailable')
    expect(w.text()).not.toContain('No purges yet.')
    expect(w.text()).not.toContain('Loading purge history…')
  })
})

describe('D1Settings writer loading', () => {
  it('shows a skeleton instead of a blank Writer body while promotions load', async () => {
    const pending = deferred<unknown>()
    api.mockReturnValue(pending.promise)
    const w = mount(D1Settings, {
      props: {
        cell: 'cell-1',
        db: { database_id: 'db-1', team_id: 'team-1', cluster_id: 'cell-1', name: 'main' },
        workers: [],
        workersError: '',
      },
      global: { components: ui, stubs: { teleport: true } },
    })
    await nextTick()
    expect(w.findComponent(UiSkeletonRows).exists()).toBe(true)
    const promote = w.findAll('button').find((b) => b.text() === 'Promote writer')!
    expect((promote.element as HTMLButtonElement).disabled).toBe(true)
    pending.resolve({
      writer: { epoch: 3, addr: null, lsn: 9, updatedAt: null },
      promotions: [],
    })
    await flushPromises()
    expect(w.findComponent(UiSkeletonRows).exists()).toBe(false)
    expect(w.text()).toContain('Epoch')
    expect(w.text()).toContain('3')
  })

  it('does not keep showing the previous database writer after a switch', async () => {
    const calls: ReturnType<typeof deferred<unknown>>[] = []
    api.mockImplementation(() => {
      const call = deferred<unknown>()
      calls.push(call)
      return call.promise
    })
    const db = (id: string, name: string) => ({
      database_id: id,
      team_id: 'team-1',
      cluster_id: 'cell-1',
      name,
    })
    const w = mount(D1Settings, {
      props: { cell: 'cell-1', db: db('db-1', 'one'), workers: [], workersError: '' },
      global: { components: ui, stubs: { teleport: true } },
    })
    calls[0]!.resolve({
      writer: { epoch: 3, addr: null, lsn: 9, updatedAt: null },
      promotions: [],
    })
    await flushPromises()
    expect(w.text()).toContain('Epoch')
    await w.setProps({ db: db('db-2', 'two') })
    await nextTick()
    // The previous writer is cleared while the new database loads.
    expect(w.findComponent(UiSkeletonRows).exists()).toBe(true)
    expect(w.text()).not.toContain('Epoch')
    calls[1]!.resolve({
      writer: { epoch: 8, addr: null, lsn: 1, updatedAt: null },
      promotions: [],
    })
    await flushPromises()
    expect(w.findComponent(UiSkeletonRows).exists()).toBe(false)
    expect(w.text()).toContain('8')
  })
})

describe('D1WriterView loading', () => {
  const wProps = {
    activeCell: 'cell-1',
    databases: [{ database_id: 'db-1', name: 'primary' }],
    selected: 'db-1',
    detail: null,
    error: null,
  }
  it('shows a pending skeleton and disables Refresh while the first detail loads', async () => {
    const w = mount(D1WriterView, {
      props: { ...wProps, pending: true },
      global: { components: { ...ui, UiSelect: undefined } },
    })
    expect(w.text()).toContain('Loading writer and promotions…')
    const refresh = w.findAll('button').find((b) => b.text() === 'Refresh')!
    expect((refresh.element as HTMLButtonElement).disabled).toBe(true)
  })
})

describe('GitDeploymentEvents loading', () => {
  it('shows loading events while the first load is in flight', async () => {
    const pending = deferred<unknown>()
    api.mockReturnValue(pending.promise)
    const job = {
      cellId: 'cell-1',
      teamId: 'team-1',
      workerName: 'shop',
      deploymentId: 'dep-1',
      status: 'RUNNING',
    }
    const w = mount(GitDeploymentEvents, {
      props: { job: job as never },
      global: { components: ui },
    })
    const details = w.get('details')
    ;(details.element as HTMLDetailsElement).open = true
    await details.trigger('toggle')
    await nextTick()
    expect(w.text()).toContain('Loading events…')
    expect(w.text()).not.toContain('No events recorded')
    pending.resolve({ events: [] })
    await flushPromises()
    expect(w.text()).toContain('No events recorded')
  })
})

describe('LogViewer loading', () => {
  const baseProps = {
    logs: [{ id: '1' }],
    loading: false,
    fetchError: '',
    nextCursor: null,
    live: false,
    historical: true,
    hasEndTime: false,
    form: { q: '', level: '', since: '', until: '' },
  }
  const buttonByText = (w: ReturnType<typeof mount>, text: string) =>
    w.findAll('button').find((b) => b.text().includes(text))!

  it('disables Refresh, Apply and Latest while loading', async () => {
    const w = mount(LogViewer, {
      props: { ...baseProps, loading: true },
      global: { components: ui },
    })
    for (const label of ['Refresh', 'Apply', 'Latest']) {
      expect((buttonByText(w, label).element as HTMLButtonElement).disabled, label).toBe(true)
    }
    expect(w.get('section').attributes('aria-busy')).toBe('true')
  })

  it('marks existing rows stale on a failed reload and offers Retry', async () => {
    const w = mount(LogViewer, {
      props: { ...baseProps, fetchError: 'reload failed' },
      global: { components: ui },
    })
    const alert = w.get('[role="alert"]')
    expect(alert.text()).toContain('reload failed')
    expect(alert.text()).toContain('Showing stale results from the previous load.')
    expect(w.get('table').attributes('data-logs-stale')).toBeDefined()
    await buttonByText(w, 'Retry').trigger('click')
    expect(w.emitted('refresh')).toHaveLength(1)
  })
})

describe('SecretReferences loading', () => {
  const worker = {
    workerId: 'w-1',
    name: 'shop',
    cellId: 'cell-1',
    status: 'ACTIVE',
    selected: true,
    versionCount: 2,
  }
  function mountRefs(data: ReturnType<typeof ref>, statusValue: string) {
    vi.stubGlobal('useAsyncData', () => ({
      data,
      error: ref(null),
      status: ref(statusValue),
      refresh: vi.fn(),
    }))
    vi.stubGlobal('useCellSelection', () => ({ cellId: ref('cell-1') }))
    vi.stubGlobal('useRouter', () => ({ push: vi.fn() }))
    return mount(SecretReferences, {
      props: { path: '/api/v1/cells/cell-1/workers/shop', team: 'team-1' },
      global: { components: ui },
    })
  }

  it('keeps the loaded table visible during a refresh', async () => {
    const w = mountRefs(ref({ etag: 'e1', workers: [worker] }), 'pending')
    await nextTick()
    expect(w.text()).toContain('shop')
    expect(w.findComponent(UiSkeleton).exists()).toBe(false)
    const refresh = w.findAll('button').find((b) => b.text().includes('Refresh'))!
    expect((refresh.element as HTMLButtonElement).disabled).toBe(true)
    expect(refresh.attributes('aria-busy')).toBe('true')
  })

  it('shows the skeleton only before any data has loaded', async () => {
    const w = mountRefs(ref(undefined), 'pending')
    await nextTick()
    expect(w.findComponent(UiSkeleton).exists()).toBe(true)
    expect(w.text()).not.toContain('No saved or selected worker versions reference this secret.')
  })
})

describe('WorkerApiTokens loading', () => {
  it('does not claim there are no tokens while the first load runs', async () => {
    const pending = deferred<{ tokens: unknown[] }>()
    api.mockReturnValue(pending.promise)
    const w = mount(WorkerApiTokens, {
      props: { cell: 'cell-1', team: 'team-1', worker: 'shop' },
      global: { components: ui },
    })
    const details = w.get('details')
    ;(details.element as HTMLDetailsElement).open = true
    await details.trigger('toggle')
    await nextTick()
    expect(w.text()).toContain('Loading API tokens…')
    expect(w.text()).not.toContain('No API tokens yet.')
    pending.resolve({ tokens: [] })
    await flushPromises()
    expect(w.text()).toContain('No API tokens yet.')
  })

  it('does not claim there are no tokens when the first load fails', async () => {
    api.mockRejectedValue(new Error('tokens unavailable'))
    const w = mount(WorkerApiTokens, {
      props: { cell: 'cell-1', team: 'team-1', worker: 'shop' },
      global: { components: ui },
    })
    const details = w.get('details')
    ;(details.element as HTMLDetailsElement).open = true
    await details.trigger('toggle')
    await flushPromises()
    expect(w.text()).toContain('tokens unavailable')
    expect(w.text()).not.toContain('No API tokens yet.')
    expect(w.text()).not.toContain('Loading API tokens…')
  })
})

describe('WorkerEnvironments loading', () => {
  function mountEnv(data: ReturnType<typeof ref>) {
    const pending = computed(() => data.value === null)
    vi.stubGlobal('useAsyncData', () => ({ data, pending, error: ref(null), refresh: vi.fn() }))
    vi.stubGlobal('useCellSelection', () => ({ cellId: ref('cell-1') }))
    vi.stubGlobal('useRouter', () => ({ push: vi.fn() }))
    return mount(WorkerEnvironments, {
      props: { cell: 'cell-1', team: 'team-1', worker: 'shop' },
      global: { components: ui },
    })
  }

  it('disables Edit and shows a skeleton until the assignment loads', async () => {
    const data = ref(null)
    const w = mountEnv(data)
    await nextTick()
    expect(w.findComponent(UiSkeleton).exists()).toBe(true)
    const edit = w.findAll('button').find((b) => b.text().includes('Assign environment'))!
    expect((edit.element as HTMLButtonElement).disabled).toBe(true)
    data.value = { project: null, environment: null, members: [] }
    await nextTick()
    expect(w.findComponent(UiSkeleton).exists()).toBe(false)
    expect((edit.element as HTMLButtonElement).disabled).toBe(false)
  })
})

describe('WorkerVersionSettings resource loading', () => {
  it('labels the resource dropdown while options load and when none exist', async () => {
    const pending = deferred<unknown>()
    api.mockReturnValue(pending.promise)
    vi.stubGlobal('useAsyncData', () => ({ data: ref(null), error: ref(null), refresh: vi.fn() }))
    vi.stubGlobal('useTemplateRef', () => ref(null))
    const w = mount(WorkerVersionSettings, {
      props: {
        cell: 'cell-1',
        team: 'team-1',
        worker: 'shop',
        workerId: 'team-1:shop',
        current: {},
        modelValue: {},
        invalid: false,
      },
      global: {
        stubs: {
          UiButton: { template: '<button v-bind="$attrs"><slot /></button>' },
          UiSelect: {
            props: ['modelValue'],
            emits: ['update:modelValue'],
            template:
              '<select :value="modelValue" @change="$emit(\'update:modelValue\', $event.target.value)"><slot /></select>',
          },
        },
      },
    })
    const choose = w.findAll('button').find((b) => b.text().includes('Choose resource'))!
    await choose.trigger('click')
    await nextTick()
    const resourceSelect = w.get('select[aria-label="Resource"]')
    expect(resourceSelect.text()).toContain('Loading resources…')
    expect((resourceSelect.element as HTMLSelectElement).disabled).toBe(true)
    pending.resolve({
      kv: [{ name: 'cache', binding: { type: 'KV', resourceId: 'ns-1' } }],
    })
    await flushPromises()
    expect(resourceSelect.text()).toContain('cache')
    expect(resourceSelect.text()).not.toContain('Loading resources…')
    expect(resourceSelect.text()).not.toContain('No resources available')
  })

  it('says no resources are available after an empty catalog load', async () => {
    api.mockResolvedValue({ kv: [] })
    vi.stubGlobal('useAsyncData', () => ({ data: ref(null), error: ref(null), refresh: vi.fn() }))
    vi.stubGlobal('useTemplateRef', () => ref(null))
    const w = mount(WorkerVersionSettings, {
      props: {
        cell: 'cell-1',
        team: 'team-1',
        worker: 'shop',
        workerId: 'team-1:shop',
        current: {},
        modelValue: {},
        invalid: false,
      },
      global: {
        stubs: {
          UiButton: { template: '<button v-bind="$attrs"><slot /></button>' },
          UiSelect: {
            props: ['modelValue'],
            emits: ['update:modelValue'],
            template:
              '<select :value="modelValue" @change="$emit(\'update:modelValue\', $event.target.value)"><slot /></select>',
          },
        },
      },
    })
    await w
      .findAll('button')
      .find((b) => b.text().includes('Choose resource'))!
      .trigger('click')
    await flushPromises()
    expect(w.get('select[aria-label="Resource"]').text()).toContain('No resources available')
  })

  it('clears the loading label and re-enables the dropdown when the catalog fails', async () => {
    api.mockRejectedValue(new Error('catalog unavailable'))
    vi.stubGlobal('useAsyncData', () => ({ data: ref(null), error: ref(null), refresh: vi.fn() }))
    vi.stubGlobal('useTemplateRef', () => ref(null))
    const w = mount(WorkerVersionSettings, {
      props: {
        cell: 'cell-1',
        team: 'team-1',
        worker: 'shop',
        workerId: 'team-1:shop',
        current: {},
        modelValue: {},
        invalid: false,
      },
      global: {
        stubs: {
          UiButton: { template: '<button v-bind="$attrs"><slot /></button>' },
          UiSelect: {
            props: ['modelValue'],
            emits: ['update:modelValue'],
            template:
              '<select :value="modelValue" @change="$emit(\'update:modelValue\', $event.target.value)"><slot /></select>',
          },
        },
      },
    })
    await w
      .findAll('button')
      .find((b) => b.text().includes('Choose resource'))!
      .trigger('click')
    await flushPromises()
    const resourceSelect = w.get('select[aria-label="Resource"]')
    expect(resourceSelect.text()).not.toContain('Loading resources…')
    expect((resourceSelect.element as HTMLSelectElement).disabled).toBe(false)
    expect(w.text()).toContain('catalog unavailable')
  })
})
