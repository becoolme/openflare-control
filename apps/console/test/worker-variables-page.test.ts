import { enableAutoUnmount, flushPromises, mount } from '@vue/test-utils'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { computed, defineComponent, h, nextTick, onMounted, ref, watch } from 'vue'
import VariablesPage from '~/pages/workers/[name]/variables.vue'
import UiBanner from '~/components/ui/Banner.vue'
import { ConsoleApiError, type WorkerDetail } from '~/composables/useConsoleApi'
import { useI18n } from '~/composables/useI18n'

enableAutoUnmount(afterEach)

vi.stubGlobal('computed', computed)
vi.stubGlobal('ref', ref)
vi.stubGlobal('watch', watch)
vi.stubGlobal('onMounted', onMounted)
vi.stubGlobal('definePageMeta', () => undefined)
vi.stubGlobal('useTemplateRef', () => ref(null))

const apiGitBindingMock = vi.fn()
const useWorkerDetailMock = vi.fn()
const useCellSelectionMock = vi.fn()
vi.stubGlobal('apiGitBinding', apiGitBindingMock)
vi.stubGlobal('useWorkerDetail', useWorkerDetailMock)
vi.stubGlobal('useCellSelection', useCellSelectionMock)
vi.stubGlobal('useRoute', () => ({ params: { name: 'worker-a' }, query: { team: 'team-1' } }))

const detail = ref<WorkerDetail | null>(null)
const detailPending = ref(false)
const refreshDetail = vi.fn()
const activeCell = ref('cell-1')
const cells = ref([{ cellId: 'cell-1', capabilities: { jsonBindings: true } }])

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

const EnvVarsSecretsStub = defineComponent({
  name: 'EnvVarsSecrets',
  props: {
    title: { type: String, default: '' },
    varsHint: { type: String, default: '' },
    varsNotice: { type: String, default: '' },
  },
  setup(props) {
    return () =>
      h('section', [h('h2', props.title), h('p', props.varsHint), h('p', props.varsNotice)])
  },
})

function mountPage() {
  return mount(VariablesPage, {
    global: {
      components: { UiBanner, EnvVarsSecrets: EnvVarsSecretsStub },
    },
  })
}

async function flush() {
  await flushPromises()
  await nextTick()
}

describe('worker variables page runtime and build variable guidance', () => {
  beforeEach(() => {
    useI18n().setLocale('en')
    detail.value = workerDetail
    detailPending.value = false
    activeCell.value = 'cell-1'
    apiGitBindingMock.mockReset()
    refreshDetail.mockReset()
    useWorkerDetailMock.mockReturnValue({
      detail,
      pending: detailPending,
      refresh: refreshDetail,
    })
    useCellSelectionMock.mockReturnValue({ activeCell, cells })
  })

  afterEach(() => {
    useI18n().setLocale('en')
  })

  it('labels runtime variables and links Git-connected workers to build settings', async () => {
    apiGitBindingMock.mockResolvedValue({ binding: { status: 'ACTIVE' } })
    const wrapper = mountPage()
    await flush()

    expect(apiGitBindingMock).toHaveBeenCalledWith('cell-1', 'team-1', 'worker-a')
    expect(wrapper.text()).toContain('Runtime variables')
    expect(wrapper.text()).toContain('Available to the Worker as env at runtime.')
    expect(wrapper.text()).toContain(
      'The next CLI deploy replaces plain variables with the vars in the project config (keep_vars is ignored); secrets are kept.'
    )

    const pointer = wrapper.get('[data-test="build-variables-pointer"]')
    expect(pointer.text()).toContain('Build variables')
    expect(pointer.text()).toContain(
      'Git-triggered builds use separate build variables and secrets.'
    )
    expect(pointer.get('a').attributes('href')).toBe(
      '/workers/worker-a/settings?team=team-1#git-build'
    )
    expect(wrapper.find('[data-test="local-build-note"]').exists()).toBe(false)
  })

  it('does not refetch the binding when the same worker detail refreshes', async () => {
    apiGitBindingMock.mockResolvedValue({ binding: { status: 'ACTIVE' } })
    mountPage()
    await flush()
    expect(apiGitBindingMock).toHaveBeenCalledTimes(1)

    detail.value = {
      ...workerDetail,
      worker: { ...workerDetail.worker },
      vars: [{ key: 'REGION', value: 'eu' }],
    }
    await flush()

    expect(apiGitBindingMock).toHaveBeenCalledTimes(1)
  })

  it('explains local builds when the worker has no Git binding', async () => {
    apiGitBindingMock.mockRejectedValue(
      new ConsoleApiError(404, 'Git repository binding not found', 'OF_GIT_BINDING_NOT_FOUND')
    )
    const wrapper = mountPage()
    await flush()

    const note = wrapper.get('[data-test="local-build-note"]')
    expect(note.text()).toContain('Local of deploy builds use the local shell environment.')
    expect(note.text()).toContain('Build variables apply only to Git-triggered builds.')
    expect(wrapper.find('[data-test="build-variables-pointer"]').exists()).toBe(false)
    expect(wrapper.text()).toContain('Runtime variables')
  })

  it('does not guess the build-variable state when the binding cannot be read', async () => {
    apiGitBindingMock.mockRejectedValue(new ConsoleApiError(404, 'Not found'))
    const wrapper = mountPage()
    await flush()

    expect(wrapper.find('[data-test="build-variables-pointer"]').exists()).toBe(false)
    expect(wrapper.find('[data-test="local-build-note"]').exists()).toBe(false)
    expect(wrapper.text()).toContain('Runtime variables')
  })
})
