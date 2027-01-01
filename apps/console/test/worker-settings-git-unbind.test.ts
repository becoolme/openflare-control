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
const apiUnbindMock = vi.fn()
const route = { params: { name: 'worker-a' }, query: { team: 'team-1' }, hash: '' }

const detail = ref<WorkerDetail | null>(null)
const activeCell = ref('cell-1')
const gitBinding = ref<Record<string, unknown> | null>(null)
const refresh = vi.fn()
const actionError = ref<Record<string, unknown> | null>(null)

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

const WorkerGitDeployProbe = defineComponent({
  name: 'WorkerGitDeploy',
  props: {
    binding: { type: Object as () => Record<string, unknown> | null, default: null },
    error: { type: String, default: '' },
    errorStatus: { type: Number, default: 0 },
  },
  emits: ['unbind'],
  setup(props) {
    return () =>
      h('div', {
        'data-test': 'git-unbind-probe',
        'data-revision': String(props.binding?.revision ?? ''),
        'data-error': props.error ?? '',
        'data-status': String(props.errorStatus ?? ''),
      })
  },
})

function mountPage() {
  return mount(WorkerSettingsPage, {
    global: {
      components: {
        GitBuildSettings: defineComponent({ name: 'GitBuildSettings', render: () => null }),
        WorkerGitDeploy: WorkerGitDeployProbe,
      },
    },
  })
}

describe('worker settings git unbind', () => {
  beforeEach(() => {
    detail.value = workerDetail
    activeCell.value = 'cell-1'
    gitBinding.value = { status: 'DISABLED', revision: 'rev-1', bindingId: 'gb-binding' }
    actionError.value = null
    apiUnbindMock.mockReset()
    refresh.mockReset()
    refresh.mockImplementation(async () => {
      gitBinding.value = { status: 'DISABLED', revision: 'rev-2', bindingId: 'gb-binding' }
    })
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
      refresh,
      stopPolling: vi.fn(),
    })
    useActionMock.mockReturnValue({
      pending: ref(false),
      error: ref(null),
      errorDetail: actionError,
      run: vi.fn(async (fn: () => Promise<unknown>) => {
        try {
          return await fn()
        } catch (error) {
          const e = error as Error & { status?: number }
          actionError.value = { message: e.message, status: e.status }
          return undefined
        }
      }),
    })
    for (const [name, value] of Object.entries({
      computed,
      ref,
      reactive,
      watch,
      onMounted,
      apiUnbindWorkerGit: apiUnbindMock,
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

  it('sends the confirmation revision, refreshes, then exposes the 412 conflict', async () => {
    apiUnbindMock.mockRejectedValue(
      Object.assign(new Error('Git binding changed. Reload before removing.'), { status: 412 })
    )
    const wrapper = mountPage()
    await flushPromises()

    wrapper.findComponent(WorkerGitDeployProbe).vm.$emit('unbind', 'rev-1')
    await flushPromises()

    expect(apiUnbindMock).toHaveBeenCalledWith('cell-1', 'team-1', 'worker-a', 'rev-1')
    expect(refresh).toHaveBeenCalledTimes(1)
    const probe = wrapper.get('[data-test="git-unbind-probe"]')
    expect(probe.attributes('data-revision')).toBe('rev-2')
    expect(probe.attributes('data-status')).toBe('412')
    expect(probe.attributes('data-error')).toBe('Git binding changed. Reload before removing.')
  })
})
