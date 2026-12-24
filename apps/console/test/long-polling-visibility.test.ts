import { flushPromises, mount } from '@vue/test-utils'
import { computed, defineComponent, h, onMounted, ref, watch } from 'vue'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import AdvisoryNotice from '~/components/AdvisoryNotice.vue'
import { useUpdateAvailable, useUpdatePolling } from '~/composables/useUpdateAvailable'

const updateApi = vi.hoisted(() => ({
  status: vi.fn(),
  check: vi.fn(),
}))

vi.mock('~/composables/useConsoleApi', () => ({
  apiUpdateStatus: updateApi.status,
  apiUpdateCheck: updateApi.check,
}))

const POLL_MS = 30 * 60 * 1000

function mockHidden(hidden: boolean) {
  Object.defineProperty(document, 'hidden', { configurable: true, value: hidden })
}

const authUpdaterConfigured = ref<boolean | null>(true)
const authRefresh = vi.fn(async () => undefined)

beforeEach(() => {
  vi.useFakeTimers()
  mockHidden(false)
  authUpdaterConfigured.value = true
  authRefresh.mockClear()
  updateApi.status.mockReset()
  updateApi.check.mockReset()
  for (const [name, value] of Object.entries({
    computed,
    ref,
    watch,
    onMounted,
    useState: <T>(_key: string, init: () => T) => ref(init()),
    useConsoleAuth: () => ({ updaterConfigured: authUpdaterConfigured, refresh: authRefresh }),
    useToasts: () => ({ ok: vi.fn(), err: vi.fn() }),
  }))
    vi.stubGlobal(name, value)
})

afterEach(() => {
  vi.useRealTimers()
  mockHidden(false)
  vi.unstubAllGlobals()
})

describe('long-interval polling visibility', () => {
  it('pauses advisory refreshes while hidden and refreshes once when visible again', async () => {
    const refresh = vi.fn(async () => undefined)
    vi.stubGlobal('useAdvisories', () => ({
      active: computed(() => []),
      error: ref(null),
      refresh,
      dismiss: vi.fn(async () => undefined),
    }))
    mockHidden(true)
    const wrapper = mount(AdvisoryNotice, { global: { stubs: { teleport: true } } })
    await flushPromises()

    await vi.advanceTimersByTimeAsync(POLL_MS * 2)
    expect(refresh).not.toHaveBeenCalled()

    mockHidden(false)
    document.dispatchEvent(new Event('visibilitychange'))
    await flushPromises()
    expect(refresh).toHaveBeenCalledTimes(1)

    mockHidden(true)
    document.dispatchEvent(new Event('visibilitychange'))
    await vi.advanceTimersByTimeAsync(POLL_MS * 2)
    expect(refresh).toHaveBeenCalledTimes(1)
    wrapper.unmount()
  })

  it('pauses update checks while hidden and resumes them when visible again', async () => {
    updateApi.status.mockResolvedValue({ support: { supported: true } })
    updateApi.check.mockResolvedValue({ updateAvailable: true, latestVersion: '1.2.3' })
    const Harness = defineComponent({
      setup() {
        useUpdatePolling()
        return () => h('div')
      },
    })
    mockHidden(true)
    const wrapper = mount(Harness)
    await flushPromises()

    await vi.advanceTimersByTimeAsync(POLL_MS * 2)
    expect(updateApi.status).not.toHaveBeenCalled()
    expect(updateApi.check).not.toHaveBeenCalled()

    mockHidden(false)
    document.dispatchEvent(new Event('visibilitychange'))
    await flushPromises()
    expect(updateApi.status).toHaveBeenCalledTimes(1)
    expect(updateApi.check).toHaveBeenCalledTimes(1)

    mockHidden(true)
    document.dispatchEvent(new Event('visibilitychange'))
    await vi.advanceTimersByTimeAsync(POLL_MS * 2)
    expect(updateApi.status).toHaveBeenCalledTimes(1)
    expect(updateApi.check).toHaveBeenCalledTimes(1)
    wrapper.unmount()
  })

  it('does not start the registry check when the tab hides during the status request', async () => {
    updateApi.status.mockResolvedValue({ support: { supported: true } })
    updateApi.check.mockResolvedValue({ updateAvailable: true, latestVersion: '1.2.3' })
    let finishStatus!: (value: { support: { supported: boolean } }) => void
    updateApi.status.mockImplementationOnce(
      () =>
        new Promise<{ support: { supported: boolean } }>((resolve) => {
          finishStatus = resolve
        })
    )
    const Harness = defineComponent({
      setup() {
        useUpdatePolling()
        return () => h('div')
      },
    })
    const wrapper = mount(Harness)
    await flushPromises()
    expect(updateApi.status).toHaveBeenCalledTimes(1)

    mockHidden(true)
    document.dispatchEvent(new Event('visibilitychange'))
    finishStatus({ support: { supported: true } })
    await flushPromises()
    expect(updateApi.check).not.toHaveBeenCalled()

    mockHidden(false)
    document.dispatchEvent(new Event('visibilitychange'))
    await flushPromises()
    expect(updateApi.status).toHaveBeenCalledTimes(2)
    expect(updateApi.check).toHaveBeenCalledTimes(1)
    wrapper.unmount()
  })

  it('makes no update requests when the updater profile is not configured', async () => {
    authUpdaterConfigured.value = false
    const Harness = defineComponent({
      setup() {
        useUpdatePolling()
        return () => h('div')
      },
    })
    const wrapper = mount(Harness)
    await flushPromises()
    await vi.advanceTimersByTimeAsync(POLL_MS * 2)
    document.dispatchEvent(new Event('visibilitychange'))
    await flushPromises()
    expect(updateApi.status).not.toHaveBeenCalled()
    expect(updateApi.check).not.toHaveBeenCalled()
    wrapper.unmount()
  })

  it('reports repeated background check failures and clears them after success', async () => {
    const shared = new Map<string, unknown>()
    vi.stubGlobal('useState', <T>(key: string, init: () => T) => {
      if (!shared.has(key)) shared.set(key, ref(init()))
      return shared.get(key) as ReturnType<typeof ref<T>>
    })
    updateApi.status.mockResolvedValue({ support: { supported: true } })
    updateApi.check.mockRejectedValue(
      Object.assign(new Error('registry down'), { code: 'REGISTRY_UNAVAILABLE' })
    )
    const Harness = defineComponent({
      setup() {
        useUpdatePolling()
        return () => h('div')
      },
    })
    const wrapper = mount(Harness)
    await flushPromises()
    const state = useUpdateAvailable()
    expect(state.failureKind.value).toBe('registry')
    expect(state.failureCount.value).toBe(1)
    expect(state.lastCheckFailed.value).toBe(false)

    await vi.advanceTimersByTimeAsync(POLL_MS)
    await flushPromises()
    expect(state.failureCount.value).toBe(2)
    expect(state.lastCheckFailed.value).toBe(true)
    expect(state.failureKind.value).toBe('registry')

    updateApi.check.mockResolvedValue({ updateAvailable: true, latestVersion: '1.2.3' })
    await vi.advanceTimersByTimeAsync(POLL_MS)
    await flushPromises()
    expect(state.failureCount.value).toBe(0)
    expect(state.lastCheckFailed.value).toBe(false)
    expect(state.failureKind.value).toBeNull()
    expect(state.latest.value).toBe('1.2.3')
    wrapper.unmount()
  })

  it('marks a failed status request as an updater failure', async () => {
    const shared = new Map<string, unknown>()
    vi.stubGlobal('useState', <T>(key: string, init: () => T) => {
      if (!shared.has(key)) shared.set(key, ref(init()))
      return shared.get(key) as ReturnType<typeof ref<T>>
    })
    updateApi.status.mockRejectedValue(
      Object.assign(new Error('updater unreachable'), { code: 'UPDATER_UNAVAILABLE' })
    )
    const Harness = defineComponent({
      setup() {
        useUpdatePolling()
        return () => h('div')
      },
    })
    const wrapper = mount(Harness)
    await flushPromises()
    const state = useUpdateAvailable()
    expect(state.failureKind.value).toBe('updater')
    expect(state.failureCount.value).toBe(1)
    wrapper.unmount()
  })

  it('marks an unclassified status failure as unknown, not as the updater', async () => {
    const shared = new Map<string, unknown>()
    vi.stubGlobal('useState', <T>(key: string, init: () => T) => {
      if (!shared.has(key)) shared.set(key, ref(init()))
      return shared.get(key) as ReturnType<typeof ref<T>>
    })
    updateApi.status.mockRejectedValue(new Error('connection refused'))
    const Harness = defineComponent({
      setup() {
        useUpdatePolling()
        return () => h('div')
      },
    })
    const wrapper = mount(Harness)
    await flushPromises()
    const state = useUpdateAvailable()
    expect(state.failureKind.value).toBe('unknown')
    expect(state.failureCount.value).toBe(1)
    wrapper.unmount()
  })
})
