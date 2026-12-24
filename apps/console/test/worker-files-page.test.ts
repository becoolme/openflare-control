import { flushPromises, mount } from '@vue/test-utils'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { computed, defineComponent, h, onMounted, ref, watch } from 'vue'
import FilesPage from '~/pages/workers/[name]/files.vue'
import WorkerVersionContext from '~/components/WorkerVersionContext.vue'
import { dirtyGuardActive } from '~/composables/useDirtyGuard'

const consoleApi = vi.fn()
const toastOk = vi.fn()
let failSourceLoads = false
const apiDeploySource = vi.fn()
const refresh = vi.fn()
const detail = ref<unknown>(null)
const activeCell = ref('local')
const actionPending = ref(false)
const actionError = ref<string | null>(null)

const CodeEditorStub = defineComponent({
  props: {
    modelValue: { type: String, required: true },
    readonly: { type: Boolean, default: false },
  },
  emits: ['update:modelValue'],
  setup(props, { emit }) {
    return () =>
      h('textarea', {
        class: 'editor-stub',
        value: props.modelValue,
        readonly: props.readonly,
        onInput: (event: Event) =>
          emit('update:modelValue', (event.target as HTMLTextAreaElement).value),
      })
  },
})
const ButtonStub = defineComponent({
  props: { disabled: { type: Boolean, default: false } },
  setup(props, { attrs, slots }) {
    return () => h('button', { ...attrs, disabled: props.disabled }, slots.default?.())
  },
})

function buttonContaining(wrapper: ReturnType<typeof mount>, text: string) {
  return wrapper.findAll('button').find((button) => button.text().includes(text))
}

beforeEach(() => {
  failSourceLoads = false
  consoleApi.mockReset()
  apiDeploySource.mockReset()
  refresh.mockReset()
  toastOk.mockReset()
  vi.useRealTimers()
  actionPending.value = false
  actionError.value = null
  activeCell.value = 'local'
  detail.value = {
    worker: {
      name: 'nginx-worker',
      teamId: 'team-1',
      activeVersionId: 'v-active',
    },
    versions: [{ versionId: 'v-active', bundleSha256: 'digest' }],
    vars: [],
    jsonVars: null,
    secretKeys: [],
    hostnames: [],
  }
  consoleApi.mockImplementation(async (path: string) => {
    if (path.includes('/versions/') && path.endsWith('/source')) {
      if (failSourceLoads) throw new Error('source unavailable')
      return {
        mainModule: 'main.js',
        modules: [
          { name: 'main.js', type: 'esModule', text: 'export default {}\n' },
          { name: 'data.bin', type: 'data', dataBase64: '/wA=' },
        ],
        config: {
          compatibilityDate: '2026-01-01',
          containers: [
            {
              className: 'Sandbox',
              imageName: 'nginx@sha256:abc',
              instance: { vcpuMicros: 250000, memoryMib: 1024, diskMb: 4000 },
            },
          ],
        },
      }
    }
    throw new Error(`unexpected API path: ${path}`)
  })
  apiDeploySource.mockResolvedValue({ revision: null, activated: true })
  const action = {
    pending: actionPending,
    error: actionError,
    run: vi.fn((fn: () => Promise<unknown>) => fn()),
  }
  for (const [name, value] of Object.entries({
    computed,
    ref,
    watch,
    onMounted,
    definePageMeta: vi.fn(),
    useRoute: () => ({ params: { name: 'nginx-worker' }, query: { team: 'team-1' } }),
    useWorkerDetail: () => ({ detail, pending: ref(false), refresh }),
    useCellSelection: () => ({ activeCell }),
    useAction: () => action,
    useToasts: () => ({ ok: toastOk }),
    consoleApi,
    apiDeploySource,
    formatBytes: (bytes: number) => `${bytes} B`,
  }))
    vi.stubGlobal(name, value)
})
afterEach(() => vi.unstubAllGlobals())

describe('worker files page', () => {
  it('shows the generated read-only effective config beside editable modules', async () => {
    const wrapper = mount(FilesPage, {
      global: {
        stubs: {
          UiCodeEditor: CodeEditorStub,
          UiButton: ButtonStub,
          UiSkeleton: true,
          UiSkeletonPage: true,
        },
      },
    })
    await flushPromises()

    expect(consoleApi).toHaveBeenCalledWith(
      '/api/v1/cells/local/teams/team-1/workers/nginx-worker/versions/v-active/source'
    )
    expect(wrapper.text()).toContain('openflare.config.json')
    // the generated config is listed after the source modules, one line each
    const items = wrapper.findAll('button.wf-item')
    expect(items.length).toBeGreaterThan(1)
    expect(items.at(-1)!.text()).toContain('openflare.config.json')
    expect(items.at(-1)!.attributes('title')).toContain('generated')

    // a source module can be saved; the read-only config has no save button
    expect(buttonContaining(wrapper, 'Save & deploy')).toBeDefined()
    const configButton = buttonContaining(wrapper, 'openflare.config.json')
    expect(configButton).toBeDefined()
    await configButton!.trigger('click')
    await flushPromises()
    expect(buttonContaining(wrapper, 'Save & deploy')).toBeUndefined()
    expect(wrapper.text()).toContain(
      'generated from the active version · read-only · edit via Deploy → Version settings'
    )
    expect(wrapper.get('textarea.editor-stub').attributes('readonly')).toBeDefined()
    // nothing to save on a read-only generated file with no other edits
    expect(wrapper.text()).not.toContain('Save & deploy')
    expect(wrapper.get('textarea.editor-stub').element).toHaveProperty('value')
    expect((wrapper.get('textarea.editor-stub').element as HTMLTextAreaElement).value).toContain(
      '"vcpuMicros": 250000'
    )
  })

  it('offers a retry that refetches the bundle after a load failure', async () => {
    failSourceLoads = true
    const wrapper = mount(FilesPage, {
      global: {
        stubs: {
          UiCodeEditor: CodeEditorStub,
          UiButton: ButtonStub,
          UiSkeleton: true,
          UiSkeletonPage: true,
        },
      },
    })
    await flushPromises()
    expect(wrapper.text()).toContain('Could not load the version source.')
    expect(wrapper.text()).toContain('source unavailable')
    const retry = buttonContaining(wrapper, 'Retry')
    expect(retry).toBeDefined()
    failSourceLoads = false
    await retry!.trigger('click')
    await flushPromises()
    const sourceCalls = consoleApi.mock.calls.filter(([path]) =>
      String(path).includes('/versions/v-active/source')
    )
    expect(sourceCalls.length).toBe(2)
    expect(wrapper.text()).not.toContain('Could not load the version source.')
    expect(wrapper.text()).toContain('main.js')
  })

  it('saves source edits against baseVersionId and preserves module types', async () => {
    const wrapper = mount(FilesPage, {
      global: {
        stubs: {
          UiCodeEditor: CodeEditorStub,
          UiButton: ButtonStub,
          UiSkeleton: true,
          UiSkeletonPage: true,
          teleport: true,
        },
      },
    })
    await flushPromises()

    const mainButton = buttonContaining(wrapper, 'main.js')
    expect(mainButton).toBeDefined()
    await mainButton!.trigger('click')
    await flushPromises()
    await wrapper.get('textarea.editor-stub').setValue('export default { edited: true }\n')
    await flushPromises()

    const save = buttonContaining(wrapper, 'Save & deploy')
    expect(save).toBeDefined()
    expect(save!.attributes('disabled')).toBeUndefined()
    expect(dirtyGuardActive.value).toBe(true)
    await save!.trigger('click')
    await flushPromises()

    // The review dialog shows the diff and nothing is posted until confirmed.
    expect(apiDeploySource).not.toHaveBeenCalled()
    expect(wrapper.text()).toContain('Review changes before deploying')
    expect(wrapper.get('.src-diff-line.is-remove').text()).toContain('export default {}')
    expect(wrapper.get('.src-diff-line.is-add').text()).toContain('export default { edited: true }')
    expect(wrapper.text()).toContain('Save version only')
    expect(dirtyGuardActive.value).toBe(true)
    await wrapper.get('[data-save-deploy]').trigger('click')
    await flushPromises()

    expect(dirtyGuardActive.value).toBe(false)
    expect(apiDeploySource).toHaveBeenCalledTimes(1)
    expect(apiDeploySource).toHaveBeenCalledWith(
      'local',
      'team-1',
      'nginx-worker',
      expect.objectContaining({
        baseVersionId: 'v-active',
        activate: true,
        publish: true,
      })
    )
    const input = apiDeploySource.mock.calls[0]![3] as {
      modules: Record<string, unknown>[]
      bindings?: unknown
    }
    expect(input.bindings).toBeUndefined()
    expect(input.modules).toContainEqual({
      name: 'main.js',
      type: 'esModule',
      text: 'export default { edited: true }\n',
    })
    expect(input.modules).toContainEqual({ name: 'data.bin', type: 'data', dataBase64: '/wA=' })
    expect(refresh).toHaveBeenCalled()
  })

  it('discloses when the Files tab uses an inactive newest version as its base', async () => {
    const current = detail.value as {
      worker: Record<string, unknown>
      versions: Record<string, unknown>[]
    }
    detail.value = {
      ...current,
      worker: { ...current.worker, activeVersionId: null },
      versions: [{ versionId: 'v-draft', bundleSha256: 'digest' }],
    }
    const wrapper = mount(FilesPage, {
      global: {
        components: { WorkerVersionContext },
        stubs: {
          UiCodeEditor: CodeEditorStub,
          UiButton: ButtonStub,
          UiSkeleton: true,
          UiSkeletonPage: true,
        },
      },
    })
    await flushPromises()

    expect(consoleApi).toHaveBeenCalledWith(
      '/api/v1/cells/local/teams/team-1/workers/nginx-worker/versions/v-draft/source'
    )
    const context = wrapper.get('[data-test="worker-version-context"]')
    expect(context.text()).toContain('Showing saved version v-draft (not active)')
    expect(context.text()).toContain('you choose whether to deploy it')
  })

  it('can save a version without deploying from the review dialog', async () => {
    apiDeploySource.mockResolvedValue({ revision: null, activated: false })
    // The real refresh replaces the worker detail; the active version stays.
    refresh.mockImplementation(async () => {
      detail.value = { ...(detail.value as Record<string, unknown>) }
    })
    const wrapper = mount(FilesPage, {
      global: {
        stubs: {
          UiCodeEditor: CodeEditorStub,
          UiButton: ButtonStub,
          UiSkeleton: true,
          UiSkeletonPage: true,
          teleport: true,
        },
      },
    })
    await flushPromises()
    await buttonContaining(wrapper, 'main.js')!.trigger('click')
    await wrapper.get('textarea.editor-stub').setValue('export default { edited: true }\n')
    await flushPromises()
    await buttonContaining(wrapper, 'Save & deploy')!.trigger('click')
    await flushPromises()
    const sourceCalls = () =>
      consoleApi.mock.calls.filter(([path]) => String(path).includes('/source')).length
    const sourceCallsBeforeSave = sourceCalls()
    await wrapper.get('[data-save-version]').trigger('click')
    await flushPromises()

    expect(apiDeploySource).toHaveBeenCalledTimes(1)
    expect(apiDeploySource.mock.calls[0]![3]).toMatchObject({
      baseVersionId: 'v-active',
      activate: false,
      publish: false,
    })
    expect(toastOk).toHaveBeenCalledWith('Version saved without deploying')
    expect(toastOk).not.toHaveBeenCalledWith('deployed — waiting for the edge')
    expect(consoleApi.mock.calls.some(([path]) => path === '/api/v1/cells/local')).toBe(false)
    expect(refresh).toHaveBeenCalled()
    expect(dirtyGuardActive.value).toBe(false)
    expect(wrapper.find('[role="dialog"]').exists()).toBe(false)
    // The editor keeps the saved edits instead of reloading the live source.
    expect(sourceCalls()).toBe(sourceCallsBeforeSave)
    expect((wrapper.get('textarea.editor-stub').element as HTMLTextAreaElement).value).toBe(
      'export default { edited: true }\n'
    )
  })

  it('registers unsaved file edits with the shared dirty guard', async () => {
    const wrapper = mount(FilesPage, {
      global: {
        stubs: {
          UiCodeEditor: CodeEditorStub,
          UiButton: ButtonStub,
          UiSkeleton: true,
          UiSkeletonPage: true,
        },
      },
    })
    await flushPromises()
    expect(dirtyGuardActive.value).toBe(false)

    await wrapper.get('textarea.editor-stub').setValue('export default { edited: true }\n')
    await flushPromises()
    expect(dirtyGuardActive.value).toBe(true)

    wrapper.unmount()
    expect(dirtyGuardActive.value).toBe(false)
  })

  it('stops edge-convergence polling and toasts after leaving the page', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    let applied = false
    apiDeploySource.mockResolvedValue({ revision: 7, activated: true })
    const cellPath = '/api/v1/cells/local'
    const baseImpl = consoleApi.getMockImplementation()
    consoleApi.mockImplementation(async (path: string, ...rest: unknown[]) => {
      if (path === cellPath)
        return {
          latestPublication: {
            revision: 7,
            ack_status: applied ? 'APPLIED' : 'PENDING',
          },
        }
      return baseImpl!(path, ...rest)
    })
    const cellCalls = () => consoleApi.mock.calls.filter(([path]) => path === cellPath).length

    const wrapper = mount(FilesPage, {
      global: {
        stubs: {
          UiCodeEditor: CodeEditorStub,
          UiButton: ButtonStub,
          UiSkeleton: true,
          UiSkeletonPage: true,
          teleport: true,
        },
      },
    })
    await flushPromises()
    await buttonContaining(wrapper, 'main.js')!.trigger('click')
    await wrapper.get('textarea.editor-stub').setValue('export default { edited: true }\n')
    await flushPromises()
    await buttonContaining(wrapper, 'Save & deploy')!.trigger('click')
    await flushPromises()
    await wrapper.get('[data-save-deploy]').trigger('click')
    await flushPromises()
    expect(toastOk).toHaveBeenCalledWith('deployed — waiting for the edge')
    expect(cellCalls()).toBeGreaterThanOrEqual(1)
    const callsAtUnmount = cellCalls()

    wrapper.unmount()
    applied = true
    await vi.advanceTimersByTimeAsync(10_000)
    await flushPromises()
    expect(cellCalls()).toBe(callsAtUnmount)
    expect(toastOk).not.toHaveBeenCalledWith('live on the edge')
  })
})
