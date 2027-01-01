import { enableAutoUnmount, flushPromises, mount } from '@vue/test-utils'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { computed, defineComponent, h, onMounted, reactive, ref, watch } from 'vue'
import WorkerSettingsPage from '~/pages/workers/[name]/settings.vue'
import type { WorkerDetail } from '~/composables/useConsoleApi'

enableAutoUnmount(afterEach)

const useWorkerDetailMock = vi.fn()
const useCellSelectionMock = vi.fn()
const useWorkerGitDeployMock = vi.fn()
const useActionMock = vi.fn()
const route = {
  params: { name: 'worker-a' },
  query: { team: 'team-1' },
  hash: '#git-build',
}

const detail = ref<WorkerDetail | null>(null)
const activeCell = ref('cell-1')
const gitBinding = ref<Record<string, unknown> | null>(null)

const workerDetail: WorkerDetail = {
  worker: {
    workerId: 'team-1:worker-a',
    teamId: 'team-1',
    name: 'worker-a',
    status: 'ACTIVE',
    activeVersionId: null,
    entrypoint: 'main.js',
    compatibilityDate: '2026-01-01',
    statusReason: null,
    deployedAt: null,
  },
  versions: [],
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

const GitBuildSettingsProbe = defineComponent({
  name: 'GitBuildSettings',
  props: { expand: { type: Boolean, default: false } },
  setup(props) {
    return () =>
      h('div', {
        'data-test': 'git-build-settings-probe',
        'data-expand': String(props.expand),
      })
  },
})

function mountPage() {
  return mount(WorkerSettingsPage, {
    global: { components: { GitBuildSettings: GitBuildSettingsProbe } },
  })
}

describe('worker settings build-variables hash link', () => {
  beforeEach(() => {
    detail.value = workerDetail
    activeCell.value = 'cell-1'
    gitBinding.value = { status: 'ACTIVE' }
    route.hash = '#git-build'
    useWorkerDetailMock.mockReset()
    useCellSelectionMock.mockReset()
    useWorkerGitDeployMock.mockReset()
    useActionMock.mockReset()
    useWorkerDetailMock.mockReturnValue({
      detail,
      pending: ref(false),
      refresh: vi.fn(),
    })
    useCellSelectionMock.mockReturnValue({ activeCell })
    useWorkerGitDeployMock.mockReturnValue({
      installations: ref([]),
      activeInstallations: ref([]),
      connections: ref([]),
      activeConnections: ref([]),
      binding: gitBinding,
      jobs: ref([]),
      latestJob: computed(() => null),
      pending: ref(false),
      unavailable: ref(false),
      error: ref(null),
      refresh: vi.fn(),
      stopPolling: vi.fn(),
    })
    useActionMock.mockReturnValue({
      pending: ref(false),
      error: ref(null),
      errorDetail: ref(null),
      run: vi.fn(),
    })
    for (const [name, value] of Object.entries({
      computed,
      ref,
      reactive,
      watch,
      onMounted,
      definePageMeta: () => undefined,
      useRoute: () => route,
      useWorkerDetail: useWorkerDetailMock,
      useCellSelection: useCellSelectionMock,
      useWorkerGitDeploy: useWorkerGitDeployMock,
      useAction: useActionMock,
    }))
      vi.stubGlobal(name, value)
  })

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('passes expand to the build settings card for #git-build', async () => {
    const wrapper = mountPage()
    await flushPromises()

    expect(wrapper.get('[data-test="git-build-settings-probe"]').attributes('data-expand')).toBe(
      'true'
    )
  })

  it('keeps the build settings card closed for other settings links', async () => {
    route.hash = ''
    const wrapper = mountPage()
    await flushPromises()

    expect(wrapper.get('[data-test="git-build-settings-probe"]').attributes('data-expand')).toBe(
      'false'
    )
  })
})
