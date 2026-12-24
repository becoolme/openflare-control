import { enableAutoUnmount, flushPromises, mount } from '@vue/test-utils'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  computed,
  defineComponent,
  h,
  onBeforeUnmount,
  onMounted,
  reactive,
  ref,
  useTemplateRef,
  watch,
} from 'vue'
import WorkerVersionContext from '~/components/WorkerVersionContext.vue'
import BindingsPage from '~/pages/workers/[name]/bindings.vue'
import CronPage from '~/pages/workers/[name]/cron.vue'
import WorkerDetailPage from '~/pages/workers/[name].vue'
import { workerPath } from '~/utils/workerPath'

enableAutoUnmount(afterEach)

const UiButtonStub = defineComponent({
  name: 'UiButton',
  props: {
    to: { type: [String, Object], default: undefined },
    disabled: { type: Boolean, default: false },
    loading: { type: Boolean, default: false },
  },
  setup(props, { attrs, slots }) {
    return () =>
      props.to
        ? h('a', { ...attrs, href: '#' }, slots.default?.())
        : h(
            'button',
            { ...attrs, type: 'button', disabled: props.disabled || props.loading },
            slots.default?.()
          )
  },
})

const WorkerAssetDirectoryStub = defineComponent({
  name: 'WorkerAssetDirectory',
  setup(_, { expose }) {
    expose({ prepare: async () => ({}) })
    return () => h('div')
  },
})

const WorkerVersionSettingsStub = defineComponent({
  name: 'WorkerVersionSettings',
  props: { initialField: { type: String, default: undefined } },
  setup(props) {
    return () =>
      h('div', {
        'data-test': 'version-settings',
        'data-initial-field': props.initialField ?? '',
      })
  },
})

function buttonsWith(wrapper: ReturnType<typeof mount>, text: string) {
  return wrapper.findAllComponents(UiButtonStub).filter((button) => button.text().includes(text))
}

const api = vi.fn()
const apiDeploySource = vi.fn(async () => ({ revision: null, activated: false }))
const navigateToMock = vi.fn(async () => undefined)
const detail = ref<unknown>(null)
const routeState = reactive({
  path: '/workers/app/bindings',
  params: { name: 'app' },
  query: { team: 'team-1' } as Record<string, string>,
  name: 'workers-name-bindings',
})

function workerDetail(activeVersionId: string | null, versions: Record<string, unknown>[]) {
  return {
    worker: {
      workerId: 'team-1:app',
      teamId: 'team-1',
      name: 'app',
      status: 'ACTIVE',
      activeVersionId,
      entrypoint: 'main.js',
      compatibilityDate: '2026-01-01',
      statusReason: null,
      deployedAt: null,
    },
    versions,
    vars: [],
    jsonVars: null,
    observability: null,
    cache: null,
    secretKeys: [],
    hostnames: [],
    bindings: [],
    queueConsumers: [],
    tailConsumers: [],
  }
}

beforeEach(() => {
  api.mockReset()
  apiDeploySource.mockClear()
  navigateToMock.mockClear()
  detail.value = null
  routeState.path = '/workers/app/bindings'
  routeState.query = { team: 'team-1' }
  routeState.name = 'workers-name-bindings'
  for (const [name, value] of Object.entries({
    computed,
    reactive,
    ref,
    watch,
    onMounted,
    onBeforeUnmount,
    useTemplateRef,
    definePageMeta: () => undefined,
    useRoute: () => routeState,
    useRouter: () => ({ push: vi.fn() }),
    useWorkerDetail: () => ({
      detail,
      pending: ref(false),
      error: ref(null),
      notFound: ref(false),
      refresh: vi.fn(async () => undefined),
    }),
    useCellSelection: () => ({ activeCell: ref('cell-1'), cells: ref([]) }),
    useCellCapabilities: () => ({ has: () => false }),
    useFeatures: () => ({
      on: () => true,
      status: () => 'on',
      resolving: ref(false),
      error: ref(null),
      loaded: ref(true),
      resolve: vi.fn(async () => undefined),
      refresh: vi.fn(async () => undefined),
    }),
    useLazyAsyncData: () => ({
      data: ref(null),
      pending: ref(false),
      error: ref(null),
      refresh: vi.fn(async () => undefined),
    }),
    useAction: () => ({
      pending: ref(false),
      error: ref(null),
      errorDetail: ref(null),
      run: async (fn: () => Promise<unknown>) => fn(),
    }),
    useCopy: () => ({ copy: vi.fn(async () => undefined) }),
    canonicalHostname: () => null,
    workerUrl: (host: string) => `https://${host}`,
    workerPath,
    navigateTo: navigateToMock,
    waitForOp: vi.fn(),
    consoleApi: api,
    apiDeploySource,
  }))
    vi.stubGlobal(name, value)
  api.mockImplementation(async (path: string) => {
    if (path.includes('/logs')) return { logs: [] }
    if (path.includes('/versions/v-draft/source'))
      return {
        mainModule: 'main.js',
        modules: [{ name: 'main.js', type: 'esModule', text: 'export default {}' }],
        config: { compatibilityDate: '2026-01-01' },
      }
    throw new Error(`unexpected API path: ${path}`)
  })
})

afterEach(() => vi.unstubAllGlobals())

describe('WorkerVersionContext', () => {
  it('names an inactive base version and explains the save effect', () => {
    const wrapper = mount(WorkerVersionContext, {
      props: {
        versionId: 'v-draft',
        activeVersionId: null,
        hasSavedVersion: true,
        saveEffect: 'optional',
      },
    })

    expect(wrapper.text()).toContain('Showing saved version v-draft (not active)')
    expect(wrapper.text()).toContain(
      'Saving creates a new version; you choose whether to deploy it'
    )
  })

  it('distinguishes the active version and an always-deploying editor', () => {
    const wrapper = mount(WorkerVersionContext, {
      props: {
        versionId: 'v-live',
        activeVersionId: 'v-live',
        saveEffect: 'always',
      },
    })

    expect(wrapper.text()).toContain('Showing active version v-live')
    expect(wrapper.text()).toContain('Saving creates and deploys a new version')
  })
})

describe('worker Bindings tab editing', () => {
  it('shows the inactive fallback version and links both edit affordances to its settings field', async () => {
    detail.value = workerDetail(null, [{ versionId: 'v-draft', bindings: [] }])
    const wrapper = mount(BindingsPage, {
      global: {
        components: { UiButton: UiButtonStub, WorkerVersionContext },
        stubs: { UiSkeletonPage: true, UiSkeleton: true },
      },
    })
    await flushPromises()

    expect(wrapper.text()).toContain('Showing saved version v-draft (not active)')
    expect(wrapper.text()).toContain('No bindings on this version.')
    const edits = buttonsWith(wrapper, 'Edit bindings')
    expect(edits).toHaveLength(2)
    for (const edit of edits) {
      expect(edit.props('to')).toEqual({
        path: '/workers/app/bindings',
        query: { team: 'team-1', configure: 'bindings' },
      })
    }
  })
})

describe('worker Cron tab editing', () => {
  beforeEach(() => {
    routeState.path = '/workers/app/cron'
    routeState.name = 'workers-name-cron'
  })

  it('links the header and empty-state edit affordances to the cron settings field', async () => {
    detail.value = workerDetail('v-live', [{ versionId: 'v-live', bindings: [], crons: [] }])
    const wrapper = mount(CronPage, {
      global: {
        components: { UiButton: UiButtonStub, WorkerVersionContext },
      },
    })
    await flushPromises()

    expect(wrapper.text()).toContain('Showing active version v-live')
    expect(wrapper.text()).toContain('The active version has no cron triggers.')
    const edits = buttonsWith(wrapper, 'Edit schedule')
    expect(edits).toHaveLength(2)
    for (const edit of edits) {
      expect(edit.props('to')).toEqual({
        path: '/workers/app/cron',
        query: { team: 'team-1', configure: 'crons' },
      })
    }
  })

  it('keeps the edit affordance available when no version is active', async () => {
    detail.value = workerDetail(null, [
      {
        versionId: 'v-draft',
        bindings: [],
        crons: [{ scheduleId: 'nightly', expression: '0 0 * * *' }],
      },
    ])
    const wrapper = mount(CronPage, {
      global: {
        components: { UiButton: UiButtonStub, WorkerVersionContext },
      },
    })
    await flushPromises()

    expect(wrapper.text()).toContain('No active version')
    expect(wrapper.text()).toContain('cron triggers run only after a version is deployed')
    expect(buttonsWith(wrapper, 'Edit schedule')).toHaveLength(2)
  })
})

function mountWorkerDetail() {
  return mount(WorkerDetailPage, {
    global: {
      components: {
        UiButton: UiButtonStub,
        WorkerVersionContext,
        WorkerAssetDirectory: WorkerAssetDirectoryStub,
        WorkerVersionSettings: WorkerVersionSettingsStub,
      },
      stubs: {
        UiSkeletonPage: true,
        UiBadge: true,
        UiTabs: true,
        UiTab: true,
        UiIcon: true,
        UiIconButton: true,
        RowMenu: true,
        NuxtPage: true,
        WorkerModules: true,
        teleport: true,
      },
    },
  })
}

describe('deploy editor base version', () => {
  it('uses the newest saved version when no active version exists', async () => {
    detail.value = workerDetail(null, [{ versionId: 'v-draft', bindings: [] }])
    routeState.path = '/workers/app'
    routeState.name = 'workers-name'
    const wrapper = mountWorkerDetail()
    await flushPromises()

    await buttonsWith(wrapper, 'Deploy')[0]!.trigger('click')
    await flushPromises()

    expect(api).toHaveBeenCalledWith(
      '/api/v1/cells/cell-1/teams/team-1/workers/app/versions/v-draft/source'
    )
    const context = wrapper.get('[data-test="worker-version-context"]')
    expect(context.text()).toContain('Showing saved version v-draft (not active)')
    expect(context.text()).toContain(
      'Saving creates a new version; you choose whether to deploy it'
    )

    await wrapper.get('form').trigger('submit')
    await flushPromises()
    expect(apiDeploySource).toHaveBeenCalledWith(
      'cell-1',
      'team-1',
      'app',
      expect.objectContaining({ baseVersionId: 'v-draft' })
    )
  })

  it('opens version settings on the requested field from a configure deep link', async () => {
    detail.value = workerDetail(null, [{ versionId: 'v-draft', bindings: [] }])
    routeState.query = { team: 'team-1', configure: 'bindings' }
    const wrapper = mountWorkerDetail()
    await flushPromises()

    expect(navigateToMock).toHaveBeenCalledWith(
      {
        path: '/workers/app/bindings',
        query: { team: 'team-1' },
      },
      { replace: true }
    )
    await flushPromises()
    expect(api).toHaveBeenCalledWith(
      '/api/v1/cells/cell-1/teams/team-1/workers/app/versions/v-draft/source'
    )
    expect(wrapper.get('[data-test="version-settings"]').attributes('data-initial-field')).toBe(
      'bindings'
    )
  })
})
