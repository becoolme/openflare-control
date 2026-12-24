import { enableAutoUnmount, flushPromises, mount } from '@vue/test-utils'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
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
  type Component,
} from 'vue'
import AppsNewPage from '~/pages/apps/new.vue'
import D1ListPage from '~/pages/d1/index.vue'
import I18nText from '~/components/I18nText.vue'

enableAutoUnmount(afterEach)

const ButtonStub = defineComponent({
  props: { disabled: { type: Boolean, default: false } },
  setup(props, { attrs, slots }) {
    return () => h('button', { ...attrs, disabled: props.disabled }, slots.default?.())
  },
})
const BannerStub = defineComponent({
  setup(_, { attrs, slots }) {
    return () => h('div', attrs, slots.default?.())
  },
})
const BadgeStub = defineComponent({
  setup(_, { slots }) {
    return () => h('span', {}, slots.default?.())
  },
})
const LinkRowStub = defineComponent({
  setup(_, { slots }) {
    return () => h('tr', {}, slots.default?.())
  },
})
const MetricCardStub = defineComponent({
  setup(_, { slots }) {
    return () => h('div', { class: 'card met' }, [slots.value?.(), slots.default?.()])
  },
})
const MetricFootStub = defineComponent({
  setup(_, { slots }) {
    return () => h('span', {}, slots.default?.())
  },
})
const NumStub = defineComponent({
  props: {
    value: { type: [Number, String], default: undefined },
    kind: { type: String, default: '' },
  },
  setup(props) {
    return () => h('span', {}, String(props.value ?? '—'))
  },
})
const SelectStub = defineComponent({
  props: { modelValue: { type: String, default: '' } },
  setup(_, { attrs, slots }) {
    return () => h('select', attrs, slots.default?.())
  },
})
const IconButtonStub = defineComponent({
  props: { label: { type: String, default: '' } },
  setup(props, { attrs }) {
    return () => h('button', { ...attrs, 'aria-label': props.label })
  },
})
const simple = (tag = 'div') =>
  defineComponent({
    setup(_, { slots }) {
      return () => h(tag, {}, slots.default?.())
    },
  })

const pageComponents = {
  UiBadge: BadgeStub,
  UiBanner: BannerStub,
  UiButton: ButtonStub,
  UiDialog: simple(),
  UiIcon: simple('span'),
  UiIconButton: IconButtonStub,
  UiMetricCard: MetricCardStub,
  UiMetricFoot: MetricFootStub,
  UiNoMatchesRow: simple('tr'),
  UiNum: NumStub,
  UiSegment: ButtonStub,
  UiSegmented: simple(),
  UiSelect: SelectStub,
  UiSkeleton: simple(),
  UiSkeletonRows: simple('tr'),
  UiLinkRow: LinkRowStub,
  I18nText,
  AppGitImport: simple(),
  AppUploadDropZone: simple(),
  AppUploadPanel: simple(),
  ComposeImportReview: simple(),
  ContainerSpecForm: simple(),
  ResourceBindingChip: simple('span'),
  RowMenu: simple(),
}

function mountPage(page: Component, options: { attachTo?: Element } = {}) {
  return mount(page, {
    ...options,
    global: {
      components: pageComponents,
      stubs: { teleport: true },
    },
  })
}

/** useLazyAsyncData stand-in that actually runs the fetcher, tracks error and
 *  pending state, and lets Refresh buttons re-enter the success path. */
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
      data.value = null
      error.value = e instanceof Error ? e : new Error(String(e))
    } finally {
      pending.value = false
    }
  })
  if (opts?.watch) watch(opts.watch as never, () => void refresh())
  void refresh()
  return { data, pending, error, refresh }
}

function stubAction() {
  vi.stubGlobal('useAction', () => ({
    pending: ref(false),
    error: ref<string | null>(null),
    errorDetail: ref(null),
    run: async (fn: () => Promise<unknown>) => fn(),
  }))
}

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
    nextTick,
  }))
    vi.stubGlobal(name, value)
}

const template = {
  id: 'postgres',
  name: 'PostgreSQL',
  description: 'Relational database',
  license: 'PostgreSQL',
  versions: [{ major: '18', image: 'postgres:18', default: true }],
  defaults: { volumeGb: 10, instance: 'standard-1', database: 'app' },
  port: { name: 'pg', containerPort: 5432, protocol: 'tcp' as const },
  available: true,
}

describe('create app fetch failures', () => {
  const api = vi.fn()
  let failBuilds = false
  let failProjects = false
  let failTemplates = false
  let routeQuery: Record<string, string> = {}

  beforeEach(() => {
    api.mockReset()
    failBuilds = false
    failProjects = false
    failTemplates = false
    routeQuery = {}
    stubVueGlobals()
    stubAction()
    vi.stubGlobal('useRoute', () => ({ query: routeQuery }))
    vi.stubGlobal('useRouter', () => ({ push: vi.fn(), replace: vi.fn() }))
    vi.stubGlobal('useCellSelection', () => ({ activeCell: ref('cell-1') }))
    vi.stubGlobal('useCellCapabilities', () => ({ has: () => true }))
    vi.stubGlobal('useTeamSelection', () => ({
      activeTeam: ref('team-1'),
      teams: ref([{ teamId: 'team-1', name: 'Team 1' }]),
      refresh: vi.fn(async () => {}),
    }))
    vi.stubGlobal('useToasts', () => ({ ok: vi.fn(), err: vi.fn() }))
    vi.stubGlobal('useCopy', () => ({ copy: vi.fn(async () => {}) }))
    vi.stubGlobal('useLazyAsyncData', asyncDataStub)
    vi.stubGlobal('consoleApi', api)
    api.mockImplementation(async (path: string) => {
      if (path === '/api/v1/image-builds/settings') {
        if (failBuilds) throw new Error('build settings down')
        return { enabled: true, maxUploadBytes: 1024, uploadTtlMs: 1000 }
      }
      if (path === '/api/v1/teams/team-1/projects') {
        if (failProjects) throw new Error('projects down')
        return { projects: [{ name: 'shop', environments: [{ name: 'production' }] }] }
      }
      if (path === '/api/v1/cells/cell-1/teams/team-1/container-templates') {
        if (failTemplates) throw new Error('templates down')
        return { publicTcp: true, templates: [template] }
      }
      if (path === '/api/v1/cells/cell-1/teams/team-1/app-catalog') {
        return {
          source: {
            repository: 'acme/catalog',
            revision: 'abcdef123456',
            license: 'MIT',
            contentSha256: 'x',
          },
          templates: [],
        }
      }
      throw new Error(`unexpected ${path}`)
    })
  })
  afterEach(() => vi.unstubAllGlobals())

  it('shows image-build failure as retryable rather than disabled and recovers in place', async () => {
    failBuilds = true
    const wrapper = mountPage(AppsNewPage)
    await flushPromises()
    await nextTick()

    const card = () => wrapper.get('[data-upload-card]')
    expect(card().attributes('data-builds')).toBe('error')
    expect(card().text()).toContain(
      'Image build availability could not be loaded: build settings down'
    )
    expect(card().text()).not.toContain('Image builds are disabled')

    failBuilds = false
    await card().get('[data-build-settings-error] button').trigger('click')
    await flushPromises()
    await nextTick()
    expect(card().attributes('data-builds')).toBe('enabled')
    expect(wrapper.find('[data-build-settings-error]').exists()).toBe(false)
  })

  it('shows project and template failures with retry and restores both sections', async () => {
    failProjects = true
    failTemplates = true
    routeQuery = { source: 'image' }
    const wrapper = mountPage(AppsNewPage, { attachTo: document.body })
    await flushPromises()
    await nextTick()
    await flushPromises()

    expect(wrapper.get('[data-projects-error]').text()).toContain(
      'Projects could not be loaded: projects down'
    )
    expect(wrapper.get('[data-templates-error]').text()).toContain(
      'Templates could not be loaded: templates down'
    )
    expect(wrapper.text()).not.toContain('No official templates are available')
    expect(wrapper.find('[data-template="postgres"]').exists()).toBe(false)

    failProjects = false
    ;(wrapper.get('[data-projects-error] button').element as HTMLElement).focus()
    await wrapper.get('[data-projects-error] button').trigger('click')
    await flushPromises()
    await nextTick()
    expect(wrapper.find('[data-projects-error]').exists()).toBe(false)
    expect(document.activeElement).not.toBe(document.body)
    expect(document.activeElement?.isConnected).toBe(true)
    expect(
      wrapper.find('select[aria-label="Project mode"] option[value="existing"]').exists()
    ).toBe(true)

    failTemplates = false
    await wrapper.get('[data-templates-error] button').trigger('click')
    await flushPromises()
    await nextTick()
    expect(wrapper.find('[data-templates-error]').exists()).toBe(false)
    expect(wrapper.find('[data-template="postgres"]').exists()).toBe(true)
  })
})

describe('D1 list stats failures', () => {
  const api = vi.fn()
  let failStats = true
  let databaseCount = 101
  let holdStatsRetry = false
  let releaseStatsRetry: (() => void) | null = null

  const database = (index: number) => ({
    database_id: `db-${index}`,
    team_id: 'team-1',
    cluster_id: 'cell-1',
    name: `database-${index}`,
  })
  const stats = (index: number) => ({
    databaseId: `db-${index}`,
    ops: index,
    pendingOps: 0,
    failedOps: 0,
    pendingMigrations: index === 2 ? 1 : 0,
    sizeBytes: 1024,
    pageCount: 1,
    tableCount: 2,
    tables: ['a', 'b'],
    indexCount: 0,
    sampledAt: '2026-01-01T00:00:00.000Z',
    note: '',
  })

  beforeEach(() => {
    failStats = true
    databaseCount = 101
    holdStatsRetry = false
    releaseStatsRetry = null
    api.mockReset()
    stubVueGlobals()
    stubAction()
    vi.stubGlobal('useCellSelection', () => ({ activeCell: ref('cell-1') }))
    vi.stubGlobal('useTeamSelection', () => ({
      activeTeam: ref('team-1'),
      teams: ref([{ teamId: 'team-1', name: 'Team 1' }]),
      refresh: vi.fn(async () => {}),
    }))
    vi.stubGlobal('useRouter', () => ({ push: vi.fn() }))
    vi.stubGlobal('useLazyAsyncData', asyncDataStub)
    vi.stubGlobal('consoleApi', api)
    api.mockImplementation(async (path: string) => {
      if (path === '/api/v1/cells/cell-1/d1/databases') {
        return { databases: Array.from({ length: databaseCount }, (_, i) => database(i + 1)) }
      }
      const match = /\/d1\/databases\/db-(\d+)\/stats$/.exec(path)
      if (match) {
        const index = Number(match[1])
        if (index === 1 && failStats) throw new Error('stats down')
        if (index === 1 && holdStatsRetry) {
          return new Promise((resolve) => {
            releaseStatsRetry = () => resolve(stats(index))
          })
        }
        return stats(index)
      }
      throw new Error(`unexpected ${path}`)
    })
  })
  afterEach(() => vi.unstubAllGlobals())

  it('does not label totals partial while stats are still loading', async () => {
    databaseCount = 2
    let releaseStats!: () => void
    const gate = new Promise<void>((resolve) => {
      releaseStats = resolve
    })
    api.mockImplementation(async (path: string) => {
      if (path === '/api/v1/cells/cell-1/d1/databases') {
        return { databases: [database(1), database(2)] }
      }
      const match = /\/d1\/databases\/db-(\d+)\/stats$/.exec(path)
      if (match) return gate.then(() => stats(Number(match[1])))
      throw new Error(`unexpected ${path}`)
    })

    const wrapper = mountPage(D1ListPage)
    await flushPromises()
    await nextTick()
    await flushPromises()
    await nextTick()

    expect(api.mock.calls.some(([path]) => String(path).includes('/stats'))).toBe(true)
    expect(wrapper.text()).toContain('Loading…')
    expect(wrapper.text()).not.toContain('partial —')
    expect(wrapper.text()).not.toContain('0 pending migrations')

    releaseStats()
    await flushPromises()
    await nextTick()
  })

  it('labels totals partial when one probe fails without truncation', async () => {
    databaseCount = 2
    const wrapper = mountPage(D1ListPage)
    await flushPromises()
    await nextTick()
    await flushPromises()
    await nextTick()

    const failedRow = wrapper.findAll('tbody tr').find((row) => row.text().includes('database-1'))!
    expect(failedRow.text()).toContain('unavailable')
    expect(failedRow.text()).not.toContain('0 pending')
    expect(wrapper.text()).toContain('partial — stats reported for 1 of 2 databases')
    expect(wrapper.text()).not.toContain('Stats shown for the first 100 databases.')
    expect(wrapper.get('[data-d1-stats-error]').text()).toContain('1 database excluded from totals')
  })

  it('marks failed probes unavailable, labels totals partial and retries without a reload', async () => {
    const wrapper = mountPage(D1ListPage, { attachTo: document.body })
    await flushPromises()
    await nextTick()
    await flushPromises()
    await nextTick()

    const failedRow = () =>
      wrapper.findAll('tbody tr').find((row) => row.text().includes('database-1'))!
    expect(failedRow()).toBeDefined()
    expect(failedRow().text()).toContain('unavailable')
    expect(failedRow().text()).not.toContain('0 pending')
    expect(wrapper.text()).toContain('partial — stats reported for 99 of 101 databases')
    expect(wrapper.text()).toContain('Stats shown for the first 100 databases.')
    expect(wrapper.get('[data-d1-stats-error]').text()).toContain('1 database excluded from totals')

    failStats = false
    holdStatsRetry = true
    ;(wrapper.get('[data-d1-stats-error] button').element as HTMLElement).focus()
    await wrapper.get('[data-d1-stats-error] button').trigger('click')
    await nextTick()
    expect(releaseStatsRetry).not.toBeNull()
    expect(wrapper.find('[data-d1-stats-error]').exists()).toBe(false)
    releaseStatsRetry?.()
    await flushPromises()
    await nextTick()
    expect(wrapper.find('[data-d1-stats-error]').exists()).toBe(false)
    expect(document.activeElement).not.toBe(document.body)
    expect(document.activeElement?.isConnected).toBe(true)
    expect(failedRow().text()).toContain('0 pending')
    expect(failedRow().text()).not.toContain('unavailable')
    // The 101st database is outside the probe cap, so the totals remain partial.
    expect(wrapper.text()).toContain('partial — stats reported for 100 of 101 databases')
    expect(wrapper.text()).toContain('Stats shown for the first 100 databases.')
  })

  it('labels the team name and operation count with matching column headers', async () => {
    databaseCount = 2
    failStats = false
    const wrapper = mountPage(D1ListPage)
    await flushPromises()
    await nextTick()
    await flushPromises()
    await nextTick()

    const headers = wrapper.findAll('thead th').map((cell) => cell.text())
    expect(headers).toEqual([
      'Database',
      'Team',
      'Size',
      'Tables',
      'Migrations',
      'Node',
      'Queries (24h)',
      '',
    ])
    expect(headers).not.toContain('Bound by')
    expect(headers).not.toContain('Rows read 24h')
    const row = wrapper
      .findAll('tbody tr')
      .find((candidate) => candidate.text().includes('database-1'))!
    const cells = row.findAll('td').map((cell) => cell.text())
    expect(cells[1]).toBe('Team 1')
    expect(cells[6]).toBe('1 ops')
    expect(row.text()).not.toContain('team-1')
  })

  it('falls back to the team id when the team has no name yet', async () => {
    databaseCount = 1
    failStats = false
    vi.stubGlobal('useTeamSelection', () => ({
      activeTeam: ref('team-1'),
      teams: ref([{ teamId: 'team-1', name: '' }]),
      refresh: vi.fn(async () => {}),
    }))
    const wrapper = mountPage(D1ListPage)
    await flushPromises()
    await nextTick()
    await flushPromises()
    await nextTick()

    const row = wrapper
      .findAll('tbody tr')
      .find((candidate) => candidate.text().includes('database-1'))!
    expect(row.findAll('td')[1]!.text()).toBe('team-1')
  })
})
