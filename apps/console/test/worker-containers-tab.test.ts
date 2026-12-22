import { flushPromises, mount } from '@vue/test-utils'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { computed, onMounted, reactive, ref, useTemplateRef, watch } from 'vue'
import WorkerDetailPage from '~/pages/workers/[name].vue'

const featureOn = ref<Record<string, boolean>>({})
const capabilityOn = ref<Record<string, boolean>>({})

function detailWithContainers() {
  return {
    worker: {
      workerId: 'team-1:app',
      teamId: 'team-1',
      name: 'app',
      status: 'ACTIVE',
      activeVersionId: 'v1',
      entrypoint: 'main.js',
      compatibilityDate: '2026-01-01',
      statusReason: null,
      deployedAt: null,
    },
    versions: [
      {
        versionId: 'v1',
        status: 'ACTIVE',
        isActive: true,
        createdAt: '2026-01-01T00:00:00.000Z',
        containers: [{ className: 'Sandbox' }],
      },
    ],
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

function mountDetail() {
  return mount(WorkerDetailPage, {
    global: {
      stubs: {
        UiTabs: { template: '<div><slot /></div>' },
        UiTab: { template: '<a><slot /></a>' },
        NuxtPage: true,
      },
    },
  })
}

beforeEach(() => {
  featureOn.value = { workerContainers: true }
  capabilityOn.value = { containers: true }
  for (const [name, value] of Object.entries({
    computed,
    ref,
    reactive,
    watch,
    onMounted,
    useTemplateRef,
    definePageMeta: () => undefined,
    useRoute: () => ({ params: { name: 'app' }, query: {}, name: 'workers-name' }),
    useRouter: () => ({ push: vi.fn() }),
    useWorkerDetail: () => ({
      detail: ref(detailWithContainers()),
      pending: ref(false),
      error: ref(null),
      notFound: ref(false),
      refresh: vi.fn(async () => undefined),
    }),
    useCellSelection: () => ({ activeCell: ref('cell-1'), cells: ref([]) }),
    useCellCapabilities: () => ({ has: (key: string) => capabilityOn.value[key] === true }),
    useFeatures: () => ({
      on: (id: string) => featureOn.value[id] !== false,
      status: (id: string) => (featureOn.value[id] === false ? 'off' : 'on'),
      resolving: ref(false),
      error: ref(null),
      loaded: ref(true),
      resolve: vi.fn(async () => undefined),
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
    navigateTo: vi.fn(async () => undefined),
    consoleApi: vi.fn(),
  }))
    vi.stubGlobal(name, value)
})

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('worker Containers tab feature gate', () => {
  it('shows the tab when the feature and cell capability are on', async () => {
    const wrapper = mountDetail()
    await flushPromises()
    expect(wrapper.text()).toContain('Containers')
    expect(wrapper.text()).toContain('Analytics')
  })

  it('hides the tab when the installation feature is not on', async () => {
    featureOn.value = { workerContainers: false }
    const wrapper = mountDetail()
    await flushPromises()
    expect(wrapper.text()).not.toContain('Containers')
  })

  it('hides the Analytics tab when its installation feature is not on', async () => {
    featureOn.value = { analytics: false }
    const wrapper = mountDetail()
    await flushPromises()
    expect(wrapper.text()).toContain('Containers')
    expect(wrapper.text()).not.toContain('Analytics')
  })

  it('keeps the per-cell capability requirement when the feature is on', async () => {
    capabilityOn.value = { containers: false }
    const wrapper = mountDetail()
    await flushPromises()
    expect(wrapper.text()).not.toContain('Containers')
  })
})
