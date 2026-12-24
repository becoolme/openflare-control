import { flushPromises, mount } from '@vue/test-utils'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  computed,
  defineComponent,
  h,
  nextTick,
  onBeforeUnmount,
  ref,
  shallowRef,
  watch,
  watchEffect,
} from 'vue'
import GitSourcePicker from '~/components/GitSourcePicker.vue'
import ResourceMetricHistory from '~/components/ResourceMetricHistory.vue'
import SecretReferences from '~/components/SecretReferences.vue'
import WorkerDependencies from '~/components/WorkerDependencies.vue'
import ListState from '~/components/ui/ListState.vue'
import { translate, useI18n } from '~/composables/useI18n'

const api = vi.fn()

const UiButton = defineComponent({
  inheritAttrs: false,
  setup(_props, { attrs, slots }) {
    return () => h('button', { ...attrs, type: 'button' }, slots.default?.())
  },
})
const global = { components: { UiButton } }

beforeEach(() => {
  api.mockReset()
  for (const [name, value] of Object.entries({
    computed,
    ref,
    shallowRef,
    watch,
    watchEffect,
    nextTick,
    onBeforeUnmount,
    consoleApi: api,
  }))
    vi.stubGlobal(name, value)
})

afterEach(() => vi.unstubAllGlobals())

describe('GitSourcePicker empty and failed catalogs', () => {
  it('retries a failed repository catalog and explains an empty one', async () => {
    api.mockRejectedValueOnce(new Error('catalog unavailable'))
    api.mockResolvedValue({ repositories: [], nextPage: null })
    const wrapper = mount(GitSourcePicker, {
      props: { installationId: '123' },
      global,
    })
    await flushPromises()

    expect(wrapper.text()).toContain('catalog unavailable')
    expect(api).toHaveBeenCalledTimes(1)
    await wrapper
      .findAll('button')
      .find((button) => button.text() === 'Retry')!
      .trigger('click')
    await flushPromises()

    expect(api).toHaveBeenCalledTimes(2)
    expect(wrapper.text()).toContain('No accessible repositories')
    expect(wrapper.text()).toContain('Check the GitHub app installation and repository access')
    expect(wrapper.findAll('button').some((button) => button.text() === 'Retry')).toBe(true)
  })

  it('offers a branch retry after a selected repository returns no branches', async () => {
    api.mockImplementation((path: string) => {
      if (String(path).includes('repositoryId='))
        return Promise.resolve({ branches: [], nextPage: null })
      return Promise.resolve({
        repositories: [{ id: 7, name: 'team/repo', defaultBranch: 'main' }],
        nextPage: null,
      })
    })
    const wrapper = mount(GitSourcePicker, {
      props: { installationId: '123' },
      global,
    })
    await flushPromises()
    await wrapper.get('input[aria-label="Authorized repository"]').trigger('focus')
    await wrapper.get('[role="option"][data-repository="team/repo"]').trigger('click')
    await flushPromises()

    expect(wrapper.text()).toContain('No branches.')
    const branchCalls = () =>
      api.mock.calls.filter(([path]) => String(path).includes('repositoryId=')).length
    expect(branchCalls()).toBe(1)
    await wrapper
      .findAll('button')
      .find((button) => button.text() === 'Retry')!
      .trigger('click')
    await flushPromises()
    expect(branchCalls()).toBe(2)
  })
})

describe('small explanatory empty states', () => {
  it('explains what an empty secret-reference result means', () => {
    vi.stubGlobal('useAsyncData', () => ({
      data: ref({ etag: 'v1', workers: [] }),
      error: ref(null),
      status: ref('success'),
      refresh: vi.fn(),
    }))
    vi.stubGlobal('useCellSelection', () => ({ cellId: ref('cell-1') }))
    vi.stubGlobal('useRouter', () => ({ push: vi.fn() }))
    const wrapper = mount(SecretReferences, {
      props: { path: '/api/v1/secrets/store/name', team: 'team-1' },
      global,
    })
    expect(wrapper.text()).toContain('No saved or selected worker versions reference this secret.')
  })

  it('explains how cross-worker references are created', () => {
    vi.stubGlobal('useLazyAsyncData', () => ({
      data: ref({ dependencies: [] }),
      error: ref(null),
      status: ref('success'),
      refresh: vi.fn(),
    }))
    const wrapper = mount(WorkerDependencies, {
      props: { cell: 'cell-1', team: 'team-1', name: 'api', version: null },
      global,
    })
    expect(wrapper.text().replace(/\s+/g, ' ')).toContain(
      'service, Durable Object or workflow bindings'
    )
  })

  it('clears a filtered-list empty state through the shared row action', async () => {
    const wrapper = mount(ListState, {
      props: { colspan: 4, state: 'nomatch' },
      global,
    })
    expect(wrapper.text()).toContain('No matches.')
    await wrapper.get('button').trigger('click')
    expect(wrapper.emitted('clear')).toHaveLength(1)
    expect(wrapper.attributes('data-list-state')).toBe('nomatch')
  })

  it('renders distinct empty, error and retry states in the shared list row', async () => {
    const empty = mount(ListState, {
      props: { colspan: 4, state: 'empty', message: 'Nothing here yet.' },
      global,
    })
    expect(empty.text()).toContain('Nothing here yet.')
    expect(empty.find('button').exists()).toBe(false)

    const error = mount(ListState, {
      props: { colspan: 4, state: 'error', error: 'network down', retrying: true },
      global,
    })
    expect(error.attributes('data-list-state')).toBe('error')
    expect(error.get('[role="alert"]').text()).toBe('network down')
    const retry = error.get('button')
    expect(retry.text()).toBe('Retry')
    expect(retry.attributes('disabled')).toBeDefined()
    await error.setProps({ retrying: false })
    await retry.trigger('click')
    expect(error.emitted('retry')).toHaveLength(1)
  })
})

describe('ResourceMetricHistory empty period', () => {
  it('switches to the seven-day period and reloads it from the empty state', async () => {
    vi.stubGlobal(
      'useLazyAsyncData',
      (
        key: unknown,
        fn: () => Promise<unknown>,
        options?: {
          watch?: unknown[]
        }
      ) => {
        const data = shallowRef<unknown>(null)
        const error = ref<Error | null>(null)
        const status = ref('pending')
        const refresh = async () => {
          status.value = 'pending'
          error.value = null
          try {
            data.value = await fn()
            status.value = 'success'
          } catch (e) {
            error.value = e as Error
            status.value = 'error'
          }
        }
        void refresh()
        // Nuxt refetches when a reactive key changes; mirror that here.
        if (typeof key === 'function') watch(key as () => unknown, () => void refresh())
        if (options?.watch) watch(options.watch, () => void refresh())
        return { data, error, status, refresh }
      }
    )
    api.mockResolvedValue({ points: [] })
    const wrapper = mount(ResourceMetricHistory, {
      props: { kind: 'd1', path: '/api/v1/d1/db/stats' },
      global,
    })
    await flushPromises()

    expect(wrapper.text()).toContain('No samples in this period.')
    expect(wrapper.text()).toContain('Try a longer period.')
    expect(api.mock.calls[0]?.[0]).toContain('history=24h')

    await wrapper
      .findAll('button')
      .find((button) => button.text() === 'Show 7 days')!
      .trigger('click')
    await flushPromises()
    await nextTick()

    expect(api.mock.calls.some(([path]) => String(path).includes('history=7d'))).toBe(true)
  })

  it('localizes the failed-refresh notice and retry action', async () => {
    useI18n().setLocale('zh-CN')
    try {
      vi.stubGlobal('useLazyAsyncData', () => ({
        data: shallowRef({
          points: [
            {
              startMs: 1_700_000_000_000,
              sampledAtMs: 1_700_000_000_000,
              values: { sizeBytes: 2048 },
              partial: false,
            },
          ],
        }),
        error: ref(new Error('history service unavailable')),
        status: ref('error'),
        refresh: vi.fn(),
      }))
      const wrapper = mount(ResourceMetricHistory, {
        props: { kind: 'd1', path: '/api/v1/d1/db/stats' },
        global,
      })
      const text = wrapper.text()
      expect(text).toContain(translate('zh-CN', 'resourceHistory.refreshError'))
      expect(text).not.toContain("Couldn't refresh history")
      expect(
        wrapper
          .findAll('button')
          .some((button) => button.text() === translate('zh-CN', 'common.retry'))
      ).toBe(true)
    } finally {
      useI18n().setLocale('en')
    }
  })
})
