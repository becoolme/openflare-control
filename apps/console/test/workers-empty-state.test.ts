import { flushPromises, mount } from '@vue/test-utils'
import { computed, defineComponent, h, onMounted, reactive, ref, watch, type Ref } from 'vue'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import WorkersPage from '~/pages/workers/index.vue'
import { useAction } from '~/composables/useAction'
import { useI18n } from '~/composables/useI18n'
import type { CellInfo } from '~/composables/useConsoleApi'

let activeCell: Ref<string>
let cells: Ref<CellInfo[]>
const featureOn = ref<Record<string, boolean>>({})
const principal = ref<{ kind: 'admin' | 'member'; login: string } | null>(null)

const DialogStub = defineComponent({
  props: { open: { type: Boolean, default: false } },
  setup(props, { slots }) {
    return () => (props.open ? h('div', { class: 'dialog-stub' }, slots.default?.()) : null)
  },
})
const ButtonStub = defineComponent({
  props: { disabled: { type: Boolean, default: false } },
  setup(props, { attrs, slots }) {
    return () => h('button', { ...attrs, disabled: props.disabled }, slots.default?.())
  },
})

function cell(cellId: string, workerCount: number): CellInfo {
  return {
    cellId,
    clusterId: 'cluster-1',
    revision: 1,
    capabilities: {},
    lastPollAt: null,
    workerCount,
    status: 'ACTIVE',
  }
}

beforeEach(() => {
  useI18n().setLocale('en')
  activeCell = ref('cell-1')
  cells = ref([cell('cell-1', 0), cell('local', 14)])
  featureOn.value = {}
  principal.value = null
  const activeTeam = ref('team-1')
  const overlayState = reactive<Record<string, boolean>>({})
  for (const [name, value] of Object.entries({
    computed,
    ref,
    reactive,
    watch,
    onMounted,
    definePageMeta: () => undefined,
    useAction,
    useToasts: () => ({ ok: vi.fn(), err: vi.fn() }),
    useOverlays: () => ({
      isOpen: (key: string) => Boolean(overlayState[key]),
      toggle: (key: string) => {
        overlayState[key] = !overlayState[key]
      },
      close: (key: string) => {
        overlayState[key] = false
      },
    }),
    useCellSelection: () => ({ activeCell, cells, pending: ref(false) }),
    useTeamSelection: () => ({
      activeTeam,
      teams: ref([{ teamId: 'team-1', name: 'Team' }]),
      pending: ref(false),
      error: ref(null),
      loaded: ref(true),
      refresh: vi.fn(),
    }),
    useCellCapabilities: () => ({ has: () => false }),
    useFeatures: () => ({
      on: (id: string) => featureOn.value[id] !== false,
      status: (id: string) => (featureOn.value[id] === false ? 'off' : 'on'),
      resolving: ref(false),
      error: ref(null),
      loaded: ref(true),
      resolve: vi.fn(async () => undefined),
      refresh: vi.fn(async () => undefined),
    }),
    useCopy: () => ({ copy: vi.fn() }),
    useConsoleAuth: () => ({ principal, legacyBasicAuth: ref(false) }),
    useRouter: () => ({ push: vi.fn() }),
    navigateTo: vi.fn(async () => undefined),
    useLazyAsyncData: () => ({
      data: ref(null),
      pending: ref(false),
      error: ref(null),
      refresh: vi.fn(async () => undefined),
    }),
    consoleApi: vi.fn(async () => ({ workers: [] })),
    apiCreateWorker: vi.fn(),
    apiDeployTemplate: vi.fn(),
    formatCount: (value: number | undefined) => String(value ?? 0),
    formatSampleInterval: (value: number | undefined) => `${value ?? 0}ms`,
    canonicalHostname: () => null,
    workerUrl: (host: string) => `https://${host}`,
  }))
    vi.stubGlobal(name, value)
})

afterEach(() => {
  vi.unstubAllGlobals()
  useI18n().setLocale('en')
})

async function mountWorkersPage() {
  const wrapper = mount(WorkersPage, {
    global: {
      stubs: {
        UiDialog: DialogStub,
        UiButton: ButtonStub,
      },
    },
  })
  await flushPromises()
  return wrapper
}

describe('workers empty state across cells', () => {
  it('mentions work on other cells when the active cell is empty', async () => {
    const wrapper = await mountWorkersPage()
    expect(wrapper.text()).toContain('Team team-1 has no workers on cell-1 — create one above.')
    expect(wrapper.get('[data-test="other-cells-hint"]').text()).toBe('14 workers on other cells.')
  })

  it('counts only other cells and uses the singular form for one worker', async () => {
    cells.value = [cell('cell-1', 3), cell('local', 1)]
    const wrapper = await mountWorkersPage()
    expect(wrapper.get('[data-test="other-cells-hint"]').text()).toBe('1 worker on other cells.')
  })

  it('keeps the plain empty state when no other cell has workers', async () => {
    cells.value = [cell('cell-1', 0), cell('local', 0)]
    const wrapper = await mountWorkersPage()
    expect(wrapper.text()).toContain('Team team-1 has no workers on cell-1 — create one above.')
    expect(wrapper.find('[data-test="other-cells-hint"]').exists()).toBe(false)
  })

  it('does not claim other cells have work before any cell is selected', async () => {
    activeCell.value = ''
    const wrapper = await mountWorkersPage()
    expect(wrapper.text()).toContain('Team team-1 has no workers on no cell selected')
    expect(wrapper.find('[data-test="other-cells-hint"]').exists()).toBe(false)
  })

  it('hides worker templates owned by a feature that is not on', async () => {
    cells.value = [
      {
        ...cell('cell-1', 0),
        capabilities: { containers: true, analyticsEngine: true },
      },
    ]
    featureOn.value = { workerContainers: false, analytics: true }
    let wrapper = await mountWorkersPage()
    let cards = wrapper.findAll('button.tpl').map((card) => card.text())
    expect(cards.some((text) => text.includes('Container'))).toBe(false)
    expect(cards.some((text) => text.includes('Analytics Engine'))).toBe(true)
    wrapper.unmount()

    featureOn.value = { workerContainers: true, analytics: false }
    wrapper = await mountWorkersPage()
    cards = wrapper.findAll('button.tpl').map((card) => card.text())
    expect(cards.some((text) => text.includes('Container'))).toBe(true)
    expect(cards.some((text) => text.includes('Analytics Engine'))).toBe(false)
  })
  it('shows plain template availability copy to members without capability syntax', async () => {
    const wrapper = await mountWorkersPage()
    expect(wrapper.text()).toContain('Not available on this cell. Ask your administrator.')
    expect(wrapper.text()).not.toContain('lacks cron')
    expect(wrapper.find('[data-operator-docs-link]').attributes('href')).toBe(
      'https://docs.openflare.app/guides/console-setup/#worker-templates-and-cell-capabilities'
    )
    expect(wrapper.find('[data-operator-admin-details]').exists()).toBe(false)
  })

  it('lets an administrator expand the missing capabilities for each template', async () => {
    principal.value = { kind: 'admin', login: 'admin' }
    const wrapper = await mountWorkersPage()
    const details = wrapper.get('[data-operator-admin-details]')
    expect(details.text()).toContain('Cell cell-1 lacks cron')
  })
})
