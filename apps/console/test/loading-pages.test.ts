import { enableAutoUnmount, flushPromises, mount } from '@vue/test-utils'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { computed, nextTick, onMounted, ref, watch } from 'vue'
import DomainsPage from '~/pages/apps/[name]/domains.vue'
import AppMetricsPage from '~/pages/apps/[name]/metrics.vue'
import LegacyContainerPage from '~/pages/containers/[...path].vue'
import WorkerAnalyticsPage from '~/pages/workers/[name]/analytics.vue'
import WorkerIndexPage from '~/pages/workers/[name]/index.vue'
import I18nText from '~/components/I18nText.vue'
import UiBadge from '~/components/ui/Badge.vue'
import UiButton from '~/components/ui/Button.vue'
import UiMetricCard from '~/components/ui/MetricCard.vue'
import UiMetricFoot from '~/components/ui/MetricFoot.vue'
import UiNum from '~/components/ui/Num.vue'
import UiSkeleton from '~/components/ui/Skeleton.vue'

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
const route = {
  path: '/apps/shop/domains',
  params: { name: 'shop' },
  query: {},
}

beforeEach(() => {
  api.mockReset()
  route.path = '/apps/shop/domains'
  route.params = { name: 'shop' }
  route.query = {}
  for (const [name, value] of Object.entries({
    computed,
    ref,
    watch,
    onMounted,
    consoleApi: api,
    definePageMeta: () => undefined,
    useRoute: () => route,
    useRouter: () => ({
      push: vi.fn(),
      resolve: (v: { fullPath?: string }) => ({ fullPath: v.fullPath ?? '' }),
    }),
    useAction: () => ({
      pending: ref(false),
      error: ref(''),
      errorDetail: ref(null),
      run: vi.fn(),
    }),
    useCopy: () => ({ copy: vi.fn() }),
  }))
    vi.stubGlobal(name, value)
})
afterEach(() => vi.unstubAllGlobals())

describe('app domains loading', () => {
  beforeEach(() => {
    vi.stubGlobal('useToasts', () => ({ ok: vi.fn(), err: vi.fn() }))
  })
  it('shows loading until the first domains load completes instead of a false empty state', async () => {
    const pending = deferred<{ domains: unknown[] }>()
    api.mockReturnValue(pending.promise)
    vi.stubGlobal('useStandaloneContainer', () => ({
      detail: ref({
        container: { ports: [{ name: 'web', containerPort: 8080, protocol: 'http' }] },
      }),
      apiPath: ref('/api/v1/cells/cell-1/teams/team-1/containers/shop'),
      refresh: vi.fn(),
    }))
    const w = mount(DomainsPage, {
      global: { components: { UiBadge, UiButton, UiSkeleton }, stubs: { teleport: true } },
    })
    await nextTick()
    expect(w.text()).toContain('Loading domains…')
    expect(w.text()).not.toContain('No public domain')
    pending.resolve({ domains: [] })
    await flushPromises()
    expect(w.text()).toContain('No public domain')
    expect(w.text()).not.toContain('Loading domains…')
  })

  it('does not keep showing the previous app domains after a switch', async () => {
    const apiPath = ref('/api/v1/cells/cell-1/teams/team-1/containers/shop')
    const calls: ReturnType<typeof deferred<{ domains: unknown[] }>>[] = []
    api.mockImplementation(() => {
      const call = deferred<{ domains: unknown[] }>()
      calls.push(call)
      return call.promise
    })
    vi.stubGlobal('useStandaloneContainer', () => ({
      detail: ref({
        container: { ports: [{ name: 'web', containerPort: 8080, protocol: 'http' }] },
      }),
      apiPath,
      refresh: vi.fn(),
    }))
    const w = mount(DomainsPage, {
      global: { components: { UiBadge, UiButton, UiSkeleton }, stubs: { teleport: true } },
    })
    calls[0]!.resolve({ domains: [{ hostname: 'shop.example.com', portName: 'web' }] })
    await flushPromises()
    expect(w.text()).toContain('shop.example.com')
    apiPath.value = '/api/v1/cells/cell-1/teams/team-1/containers/other'
    await nextTick()
    await flushPromises()
    expect(w.text()).toContain('Loading domains…')
    expect(w.text()).not.toContain('shop.example.com')
    expect(w.text()).not.toContain('No public domain')
    calls[1]!.resolve({ domains: [] })
    await flushPromises()
    expect(w.text()).toContain('No public domain')
  })
})

describe('app metrics loading', () => {
  it('marks charts as updating while a new selection loads', async () => {
    const first = deferred<unknown>()
    const second = deferred<unknown>()
    const metrics = vi.fn().mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise)
    vi.stubGlobal('containerMetrics', metrics)
    vi.stubGlobal('useCellSelection', () => ({ activeCell: ref('cell-1') }))
    vi.stubGlobal('useStandaloneContainer', () => ({ teamId: ref('team-1') }))
    const payload = {
      instances: ['i-1', 'i-2'],
      series: [
        { metric: 'cpu_cores', points: [{ t: 1, v: 1 }] },
        { metric: 'memory_bytes', points: [{ t: 1, v: 2 }] },
        { metric: 'memory_max_bytes', points: [{ t: 1, v: 3 }] },
        { metric: 'net_rx_bytes', points: [{ t: 1, v: 4 }] },
        { metric: 'net_tx_bytes', points: [{ t: 1, v: 5 }] },
        { metric: 'blk_read_bytes', points: [{ t: 1, v: 6 }] },
        { metric: 'blk_write_bytes', points: [{ t: 1, v: 7 }] },
      ],
    }
    const w = mount(AppMetricsPage, {
      global: { stubs: { teleport: true } },
    })
    first.resolve(payload)
    await flushPromises()
    await nextTick()
    expect(w.find('[data-metrics-updating]').exists()).toBe(false)
    await w.get('select[aria-label="Instance"]').setValue('i-1')
    await nextTick()
    const updating = w.get('[data-metrics-updating]')
    expect(updating.text()).toContain('Updating…')
    const grid = w.get('.mc-grid-wrap')
    expect(grid.attributes('aria-busy')).toBe('true')
    expect(grid.attributes('style')).toContain('opacity')
    second.resolve(payload)
    await flushPromises()
    expect(w.find('[data-metrics-updating]').exists()).toBe(false)
  })
})

describe('legacy container page loading', () => {
  function mountLegacy(activeCellValue: string, pathValue: string, pendingValue: boolean) {
    route.params = { path: pathValue }
    route.query = {}
    vi.stubGlobal('useCellSelection', () => ({ activeCell: ref(activeCellValue) }))
    vi.stubGlobal('useLazyAsyncData', () => ({
      data: ref(null),
      pending: ref(pendingValue),
      error: ref(null),
    }))
    vi.stubGlobal('navigateTo', vi.fn())
    return mount(LegacyContainerPage, {
      global: { components: { I18nText }, stubs: { teleport: true } },
    })
  }

  it('explains to select a cell instead of spinning forever with no cell', async () => {
    const w = mountLegacy('', 'MyContainer', false)
    await nextTick()
    expect(w.text()).toContain('Select a cell')
    expect(w.text()).toContain('MyContainer')
    expect(w.text()).toContain('Workers')
    expect(w.find('[data-stub="UiSkeletonPage"]').exists()).toBe(false)
  })

  it('explains when the URL names no container class', async () => {
    const w = mountLegacy('cell-1', '', false)
    await nextTick()
    expect(w.text()).toContain('No container class given')
    expect(w.find('[data-stub="UiSkeletonPage"]').exists()).toBe(false)
  })

  it('still shows the skeleton for an actual in-flight lookup', async () => {
    const w = mountLegacy('cell-1', 'MyContainer', true)
    await nextTick()
    expect(w.find('[data-stub="UiSkeletonPage"]').exists()).toBe(true)
    expect(w.text()).not.toContain('Select a cell')
  })
})

describe('worker analytics loading', () => {
  function analyticsPayload(requests: number) {
    return {
      points: [],
      approximate: false,
      topPathsEnabled: false,
      topPaths: [],
      topCountries: [],
      totals: {
        requests,
        visitors: 1,
        bytesOut: 10,
        bytesIn: 5,
        requestsByStatus: {},
        requestsByMethod: {},
      },
    }
  }

  it('keeps labelling the loaded hostname while the next selection loads', async () => {
    const resolvers: ((value: unknown) => void)[] = []
    api.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolvers.push(resolve as never)
        })
    )
    vi.stubGlobal('useWorkerDetail', () => ({
      detail: ref({
        worker: { teamId: 'team-1', name: 'shop' },
        hostnames: [
          { hostname: 'a.example.com', routeEnabled: true, status: 'VERIFIED' },
          { hostname: 'b.example.com', routeEnabled: true, status: 'VERIFIED' },
        ],
      }),
    }))
    const w = mount(WorkerAnalyticsPage, {
      global: { components: { UiBadge }, stubs: { teleport: true } },
    })
    await nextTick()
    await flushPromises()
    // Resolve every in-flight initial load with hostname-a data.
    for (const resolve of resolvers.splice(0)) resolve(analyticsPayload(111))
    await flushPromises()
    await nextTick()
    expect(w.text()).toContain('a.example.com')
    expect(w.text()).toContain('111')

    await w.get('select[aria-label="Hostname"]').setValue('b.example.com')
    await nextTick()
    // The meta line still names the loaded selection, selects are locked,
    // and an updating badge is showing.
    expect(w.get('.ta-meta').text()).toContain('a.example.com · last')
    expect(w.get('.ta-meta').text()).not.toContain('b.example.com')
    expect(w.text()).toContain('Updating…')
    expect((w.get('select[aria-label="Hostname"]').element as HTMLSelectElement).disabled).toBe(
      true
    )
    expect((w.get('select[aria-label="Range"]').element as HTMLSelectElement).disabled).toBe(true)

    for (const resolve of resolvers.splice(0)) resolve(analyticsPayload(222))
    await flushPromises()
    await nextTick()
    expect(w.get('.ta-meta').text()).toContain('b.example.com · last')
    expect(w.text()).toContain('222')
    expect(w.text()).not.toContain('Updating…')
  })
})

describe('worker overview metrics loading', () => {
  it('shows a placeholder instead of zero while metrics load', async () => {
    const metricsData = ref<unknown>(null)
    const metricsPending = ref(true)
    vi.stubGlobal('useWorkerDetail', () => ({
      detail: ref({
        worker: {
          name: 'shop',
          teamId: 'team-1',
          workerId: 'w-1',
          entrypoint: 'index.ts',
          compatibilityDate: '2026-01-01',
          activeVersionId: null,
        },
        versions: [],
        hostnames: [],
        vars: [],
        secretKeys: [],
        cache: null,
      }),
      pending: ref(false),
      refresh: vi.fn(),
    }))
    vi.stubGlobal('useWorkerGitDeploy', () => ({
      unavailable: ref(false),
      error: ref(''),
      installations: ref([]),
      connections: ref([]),
      latestJob: ref(null),
      pending: ref(false),
      refresh: vi.fn(),
    }))
    vi.stubGlobal('useCellSelection', () => ({ activeCell: ref('cell-1') }))
    vi.stubGlobal('useCopy', () => ({ copy: vi.fn() }))
    vi.stubGlobal('useLazyAsyncData', () => ({
      data: metricsData,
      pending: metricsPending,
      error: ref(null),
    }))
    vi.stubGlobal('workerUrl', (h: string) => `https://${h}`)
    vi.stubGlobal('hostnameTone', () => 'neu')
    const w = mount(WorkerIndexPage, {
      global: {
        components: { UiMetricCard, UiMetricFoot, UiNum, UiSkeleton },
        stubs: { teleport: true },
      },
    })
    await nextTick()
    expect(w.text()).toContain('Loading…')
    expect(w.text()).not.toContain('no traffic yet')
    const loadingValues = w.findAll('.met .val').slice(0, 3)
    expect(loadingValues.map((card) => card.find('[aria-busy="true"]').exists())).toEqual([
      true,
      true,
      true,
    ])
    // A completed load with no metrics payload is unavailable, not zero.
    metricsPending.value = false
    await nextTick()
    expect(w.text()).toContain('metrics unavailable')
    expect(
      w
        .findAll('.met .val')
        .slice(0, 3)
        .map((card) => card.text().trim())
    ).toEqual(['—', '—', '—'])
    // A real zero response still renders as zero.
    metricsData.value = {
      requests: 0,
      errors: 0,
      latency: { p50: 1, p99: 2 },
    }
    metricsPending.value = false
    await nextTick()
    expect(w.text()).not.toContain('Loading…')
    const loadedValues = w.findAll('.met .val').map((card) => card.text().trim())
    expect(loadedValues.slice(0, 2)).toEqual(['0', '0'])
    expect(w.text()).toContain('no traffic yet')
  })
})
