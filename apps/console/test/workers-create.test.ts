import { flushPromises, mount } from '@vue/test-utils'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { computed, defineComponent, h, onMounted, reactive, ref, watch } from 'vue'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import WorkersPage from '~/pages/workers/index.vue'
import { useAction } from '~/composables/useAction'
import { useI18n } from '~/composables/useI18n'

const apiCreateWorker = vi.fn()
const apiGitInstallations = vi.fn()

const DialogStub = defineComponent({
  props: { open: { type: Boolean, default: false } },
  setup(props, { slots }) {
    return () =>
      props.open ? h('div', { class: 'dialog-stub' }, [slots.title?.(), slots.default?.()]) : null
  },
})
const ButtonStub = defineComponent({
  props: { disabled: { type: Boolean, default: false } },
  setup(props, { attrs, slots }) {
    return () => h('button', { ...attrs, disabled: props.disabled }, slots.default?.())
  },
})

function blockedSessionStorage() {
  const fail = (name: string) =>
    vi.fn(() => {
      throw new DOMException(`${name} blocked`, 'SecurityError')
    })
  return {
    getItem: fail('getItem'),
    setItem: fail('setItem'),
    removeItem: fail('removeItem'),
    clear: fail('clear'),
    key: fail('key'),
  }
}

function workersPageFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name)
    if (entry.isDirectory()) return workersPageFiles(path)
    return entry.name.endsWith('.vue') ? [path] : []
  })
}

beforeEach(() => {
  useI18n().setLocale('en')
  apiCreateWorker.mockReset()
  apiGitInstallations.mockReset()
  apiGitInstallations.mockResolvedValue({
    installations: [{ installationId: 'ins_1', accountLogin: 'octo', status: 'ACTIVE' }],
  })
  const activeCell = ref('cell-1')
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
    useCellSelection: () => ({
      activeCell,
      cells: ref([{ cellId: 'cell-1', status: 'ACTIVE', capabilities: {} }]),
      pending: ref(false),
    }),
    useTeamSelection: () => ({
      activeTeam,
      teams: ref([{ teamId: 'team-1', name: 'Team' }]),
      pending: ref(false),
      error: ref(null),
      loaded: ref(true),
      refresh: vi.fn(),
    }),
    useCellCapabilities: () => ({ has: () => false }),
    useCopy: () => ({ copy: vi.fn() }),
    useRouter: () => ({ push: vi.fn() }),
    navigateTo: vi.fn(async () => undefined),
    useLazyAsyncData: () => ({
      data: ref(null),
      pending: ref(false),
      error: ref(null),
      refresh: vi.fn(async () => undefined),
    }),
    consoleApi: vi.fn(async () => ({ workers: [] })),
    apiCreateWorker,
    apiGitInstallations,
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

describe('worker create with blocked session storage', () => {
  it('calls the create API with a stable key and reuses it on retry', async () => {
    const storage = blockedSessionStorage()
    vi.stubGlobal('sessionStorage', storage)
    apiCreateWorker.mockRejectedValueOnce(new Error('network disconnected')).mockResolvedValueOnce({
      worker: {
        workerId: 'worker-1',
        teamId: 'team-1',
        name: 'my-worker',
        status: 'ACTIVE',
        activeVersionId: 'v1',
        entrypoint: 'index.js',
        compatibilityDate: '2026-01-01',
        statusReason: null,
        deployedAt: null,
      },
    })

    const wrapper = mount(WorkersPage, {
      global: {
        stubs: {
          UiDialog: DialogStub,
          UiButton: ButtonStub,
        },
      },
    })
    await flushPromises()

    const createButton = wrapper
      .findAll('button')
      .find((button) => button.text().includes('Create worker'))
    expect(createButton).toBeDefined()
    await createButton!.trigger('click')
    await flushPromises()

    await wrapper.get('#worker-create-name').setValue('my-worker')
    await wrapper.get('form').trigger('submit')
    await flushPromises()
    expect(apiCreateWorker).toHaveBeenCalledTimes(1)

    await wrapper.get('form').trigger('submit')
    await flushPromises()
    expect(apiCreateWorker).toHaveBeenCalledTimes(2)

    const firstKey = apiCreateWorker.mock.calls[0]![3]
    const secondKey = apiCreateWorker.mock.calls[1]![3]
    expect(typeof firstKey).toBe('string')
    expect(firstKey).toBeTruthy()
    expect(secondKey).toBe(firstKey)
    expect(apiCreateWorker).toHaveBeenNthCalledWith(
      1,
      'cell-1',
      'team-1',
      'my-worker',
      firstKey,
      undefined,
      'hello'
    )
    expect(storage.getItem).toHaveBeenCalled()
    expect(storage.setItem).toHaveBeenCalled()
  })

  it('does not access sessionStorage directly in worker pages', () => {
    const files = workersPageFiles(join(process.cwd(), 'app/pages/workers'))
    expect(files.length).toBeGreaterThan(0)
    for (const file of files) {
      expect(readFileSync(file, 'utf8'), file).not.toMatch(/\bsessionStorage\s*\./)
    }
  })

  it('explains that the Git submit stays disabled until a repository is selected', async () => {
    const wrapper = mount(WorkersPage, {
      global: {
        stubs: {
          UiDialog: DialogStub,
          UiButton: ButtonStub,
        },
      },
    })
    await flushPromises()
    await wrapper
      .findAll('button')
      .find((button) => button.text().includes('Create worker'))!
      .trigger('click')
    await flushPromises()

    await wrapper.get('form select').setValue('git')
    await flushPromises()

    expect(wrapper.text()).toContain('Select a repository and branch.')
    const submit = wrapper
      .findAll('button')
      .find((button) => button.text().includes('Create and queue'))
    expect(submit?.attributes('disabled')).toBeDefined()
  })

  it('shows the worker name format error on blur before the first submit', async () => {
    const wrapper = mount(WorkersPage, {
      global: {
        stubs: {
          UiDialog: DialogStub,
          UiButton: ButtonStub,
        },
      },
    })
    await flushPromises()
    await wrapper
      .findAll('button')
      .find((button) => button.text().includes('Create worker'))!
      .trigger('click')
    await flushPromises()

    const input = wrapper.get('#worker-create-name')
    await input.setValue('Bad_Name')
    expect(wrapper.find('#worker-create-name-error').exists()).toBe(false)
    await input.trigger('blur')
    expect(wrapper.get('#worker-create-name-error').text()).toContain('Invalid worker name')
    expect(apiCreateWorker).not.toHaveBeenCalled()
  })

  it('does not flag an untouched empty name on blur', async () => {
    const wrapper = mount(WorkersPage, {
      global: {
        stubs: {
          UiDialog: DialogStub,
          UiButton: ButtonStub,
        },
      },
    })
    await flushPromises()
    await wrapper
      .findAll('button')
      .find((button) => button.text().includes('Create worker'))!
      .trigger('click')
    await flushPromises()

    // Leaving the empty field (for example to pick a source) must not insert
    // an error above the rest of the form and shift what is being clicked.
    await wrapper.get('#worker-create-name').trigger('blur')
    expect(wrapper.find('#worker-create-name-error').exists()).toBe(false)
  })
})
