import { enableAutoUnmount, mount } from '@vue/test-utils'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { computed, nextTick, onBeforeUnmount, onMounted, reactive, ref, watch } from 'vue'
import LogsExplorer from '~/components/observability/LogsExplorer.vue'

enableAutoUnmount(afterEach)
vi.stubGlobal('computed', computed)
vi.stubGlobal('ref', ref)
vi.stubGlobal('watch', watch)
vi.stubGlobal('reactive', reactive)
vi.stubGlobal('onMounted', onMounted)
vi.stubGlobal('onBeforeUnmount', onBeforeUnmount)

const api = vi.fn()
const push = vi.fn()
const route = reactive({ path: '/observability/logs', query: {}, fullPath: '/observability/logs' })
vi.stubGlobal('consoleApi', api)
vi.stubGlobal('useToasts', () => ({ ok: vi.fn(), err: vi.fn() }))
vi.stubGlobal('useRoute', () => route)
vi.stubGlobal('useRouter', () => ({
  push,
  resolve: (value: { fullPath?: string }) => ({ fullPath: value.fullPath ?? '' }),
}))
const activeTeam = ref('team-1')
const resolving = ref(false)
vi.stubGlobal('useTeamSelection', () => ({ activeTeam, resolving }))

const stubs = {
  UiButton: { template: '<button v-bind="$attrs"><slot /></button>' },
  UiBadge: { template: '<span><slot /></span>' },
  UiSegmented: { template: '<div><slot /></div>' },
  UiSegment: { template: '<button v-bind="$attrs"><slot /></button>' },
  UiSelect: { template: '<select v-bind="$attrs"><slot /></select>' },
  UiIcon: { template: '<i />' },
  UiSkeleton: { template: '<span data-skeleton />' },
  UiSkeletonRows: { template: '<tr data-skeleton-rows><td /></tr>' },
  NuxtLink: { props: ['to'], template: '<a :href="to"><slot /></a>' },
}

async function flush() {
  for (let index = 0; index < 24; index++) await Promise.resolve()
  await nextTick()
}

function mountExplorer(props: Record<string, unknown> = {}) {
  return mount(LogsExplorer, { props, global: { components: stubs } })
}

function logRow(overrides: Record<string, unknown> = {}) {
  return {
    id: 'l1',
    cursor: 'c1',
    workerId: 'team-1:shop',
    teamId: 'team-1',
    tsMs: 1_700_000_000_000,
    level: 'info',
    kind: 'log',
    message: 'hello',
    outcome: null,
    status: 200,
    invocationId: null,
    trigger: 'http',
    method: 'GET',
    url: '/health',
    cpuMs: null,
    wallMs: 3,
    scriptVersion: null,
    clientIp: null,
    country: null,
    asn: null,
    meta: null,
    fields: null,
    ...overrides,
  }
}

function buttonByText(wrapper: ReturnType<typeof mount>, text: string) {
  return wrapper.findAll('button').find((button) => button.text().trim() === text)
}

describe('the list and the volume chart load independently', () => {
  type Deferred = {
    path: string
    resolve: (value: unknown) => void
    reject: (reason: Error) => void
  }
  let rows: Deferred[]
  let stats: Deferred[]
  const T0 = 1_700_000_000_000

  beforeEach(() => {
    vi.useFakeTimers()
    rows = []
    stats = []
    activeTeam.value = 'team-1'
    resolving.value = false
    route.query = { since: String(T0 - 60_000), until: String(T0 + 600_000) }
    api.mockImplementation((path: string) => {
      if (path.includes('/fields')) return Promise.resolve({ fields: [] })
      const queue = path.includes('/logs/stats')
        ? stats
        : path.includes('/observability/logs?')
          ? rows
          : null
      if (!queue) return Promise.resolve({})
      return new Promise((resolve, reject) => queue.push({ path, resolve, reject }))
    })
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  const page = (message: string, nextCursor: string | null = null) => ({
    logs: [logRow({ id: message, message })],
    nextCursor,
  })
  const volume = (total: number) => ({
    buckets: [{ startMs: T0, total, levels: { info: total } }],
  })
  type Wrapper = ReturnType<typeof mountExplorer>
  const chart = (wrapper: Wrapper) => wrapper.find('.lv')
  const bars = (wrapper: Wrapper) =>
    wrapper.findAll('[data-hist-bucket]').map((bar) => bar.attributes('data-hist-bucket'))
  const chartLoading = (wrapper: Wrapper) =>
    wrapper.find('[data-testid="volume-skeleton"]').exists()

  async function mountLoaded() {
    const wrapper = mountExplorer()
    await flush()
    rows[0]!.resolve(page('first row', 'older'))
    await flush()
    stats[0]!.resolve(volume(3))
    await flush()
    expect(bars(wrapper)).toHaveLength(1)
    return wrapper
  }

  it('shows the list while the chart is still loading', async () => {
    const wrapper = mountExplorer()
    await flush()
    // The log store reads one query at a time; the list goes first.
    expect([rows.length, stats.length]).toEqual([1, 0])

    rows[0]!.resolve(page('early row'))
    await flush()
    expect(wrapper.text()).toContain('early row')
    expect(wrapper.find('[aria-busy="true"]').exists()).toBe(false)
    expect(chartLoading(wrapper)).toBe(true)
    expect(stats).toHaveLength(1)

    stats[0]!.resolve(volume(3))
    await flush()
    expect(chartLoading(wrapper)).toBe(false)
    expect(bars(wrapper)).toEqual([expect.stringMatching(/:3$/)])
  })

  it('shows the chart while a slow list is still loading', async () => {
    const wrapper = mountExplorer()
    await flush()
    vi.advanceTimersByTime(100)
    await flush()
    stats[0]!.resolve(volume(3))
    await flush()
    expect(bars(wrapper)).toHaveLength(1)
    expect(wrapper.find('[data-skeleton-rows]').exists()).toBe(true)
  })

  it('replaces the list when the chart fails, and retries only the chart', async () => {
    const wrapper = await mountLoaded()
    await buttonByText(wrapper, 'Refresh')!.trigger('click')
    await flush()
    rows[1]!.resolve(page('second row'))
    await flush()
    stats[1]!.reject(new Error('stats down'))
    await flush()

    expect(wrapper.text()).toContain('second row')
    expect(wrapper.text()).not.toContain('showing the last loaded results')
    // The old bars do not describe the new rows.
    expect(bars(wrapper)).toEqual([])
    expect(chart(wrapper).text()).toContain('Log volume is unavailable.')

    await chart(wrapper).find('button').trigger('click')
    await flush()
    expect([rows.length, stats.length]).toEqual([2, 3])
    expect(chartLoading(wrapper)).toBe(true)
    stats[2]!.resolve(volume(5))
    await flush()
    expect(bars(wrapper)).toEqual([expect.stringMatching(/:5$/)])
  })

  it('updates the chart when the list fails, keeping the loaded rows', async () => {
    const wrapper = await mountLoaded()
    await buttonByText(wrapper, 'Refresh')!.trigger('click')
    await flush()
    rows[1]!.reject(new Error('logs down'))
    await flush()
    stats[1]!.resolve(volume(9))
    await flush()
    expect(wrapper.text()).toContain('first row')
    expect(wrapper.text()).toContain('showing the last loaded results')
    expect(bars(wrapper)).toEqual([expect.stringMatching(/:9$/)])
  })

  it('dims the chart and its totals during a refresh with the same filters', async () => {
    const wrapper = await mountLoaded()
    await buttonByText(wrapper, 'Refresh')!.trigger('click')
    await flush()
    rows[1]!.resolve(page('second row'))
    await flush()
    expect(bars(wrapper)).toHaveLength(1)
    expect(wrapper.find('.lv-total').classes()).toContain('is-stale')
    expect(wrapper.find('.lv-body').classes()).toContain('is-stale')
    stats[1]!.resolve(volume(4))
    await flush()
    expect(wrapper.find('.is-stale').exists()).toBe(false)
  })

  it.each([
    ['a filter', { level: 'error' }],
    ['the time range', { since: String(T0 - 120_000) }],
  ])('drops the old chart and late responses when %s changes', async (_name, change) => {
    const wrapper = await mountLoaded()
    // Two changes in a row, with the first chart still in flight.
    route.query = { ...route.query, q: 'superseded' }
    await flush()
    vi.advanceTimersByTime(100)
    await flush()
    route.query = { ...route.query, q: undefined, ...change }
    await flush()
    expect([rows.length, stats.length]).toEqual([3, 2])
    expect(bars(wrapper)).toEqual([])
    expect(wrapper.find('.lv-total').exists()).toBe(false)

    rows[2]!.resolve(page('current row'))
    await flush()
    expect(wrapper.text()).toContain('current row')
    expect(chartLoading(wrapper)).toBe(true)

    // Late answers to the superseded filter, one good and one failed.
    stats[1]!.resolve(volume(7))
    rows[1]!.reject(new Error('late'))
    await flush()
    expect(bars(wrapper)).toEqual([])
    expect(chartLoading(wrapper)).toBe(true)
    expect(wrapper.text()).toContain('current row')
    expect(wrapper.find('[role="alert"]').exists()).toBe(false)

    stats[2]!.resolve(volume(2))
    await flush()
    expect(bars(wrapper)).toEqual([expect.stringMatching(/:2$/)])
  })

  it('keeps the chart response when older rows are loaded meanwhile', async () => {
    const wrapper = mountExplorer()
    await flush()
    rows[0]!.resolve(page('first row', 'older'))
    await flush()
    await buttonByText(wrapper, 'Load older')!.trigger('click')
    await flush()
    expect(rows[1]!.path).toContain('before=older')
    stats[0]!.resolve(volume(3))
    rows[1]!.resolve(page('older row'))
    await flush()
    expect(wrapper.text()).toContain('first row')
    expect(wrapper.text()).toContain('older row')
    expect(bars(wrapper)).toHaveLength(1)
  })

  it('sends no chart query for filters that were replaced during the head start', async () => {
    mountExplorer()
    await flush()
    route.query = { ...route.query, level: 'error' }
    await flush()
    vi.advanceTimersByTime(100)
    await flush()
    expect(rows).toHaveLength(2)
    expect(stats).toHaveLength(1)
    expect(stats[0]!.path).toContain('level=error')
  })

  it('waits for the team before the first chart query', async () => {
    activeTeam.value = ''
    resolving.value = true
    const wrapper = mountExplorer()
    await flush()
    rows[0]!.resolve(page('first row'))
    vi.advanceTimersByTime(100)
    await flush()
    expect(stats).toHaveLength(0)
    expect(chartLoading(wrapper)).toBe(true)

    activeTeam.value = 'team-1'
    resolving.value = false
    await flush()
    rows[1]!.resolve(page('team row'))
    await flush()
    expect(stats).toHaveLength(1)
    expect(stats[0]!.path).toContain('team=team-1')
  })

  it('still loads the chart when there turns out to be no team', async () => {
    activeTeam.value = ''
    resolving.value = true
    mountExplorer()
    await flush()
    resolving.value = false
    await flush()
    expect([rows.length, stats.length]).toEqual([1, 1])
  })
})
