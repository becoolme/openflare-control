import { mount } from '@vue/test-utils'
import { defineComponent, h, reactive } from 'vue'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { consoleApi } from '~/composables/useConsoleApi'
import { useLogTail, type LogPage } from '~/composables/useLogTail'

vi.mock('~/composables/useConsoleApi', () => ({ consoleApi: vi.fn() }))

const route = reactive({
  path: '/logs',
  fullPath: '/logs',
  query: {} as Record<string, string>,
})

function fullPath(path: string, query: Record<string, string>) {
  const encoded = new URLSearchParams(query).toString()
  return encoded ? `${path}?${encoded}` : path
}

const push = vi.fn(async (location: { path: string; query: Record<string, string> }) => {
  route.query = { ...location.query }
  route.fullPath = fullPath(location.path, location.query)
})
const router = {
  push,
  resolve: (location: { path: string; query: Record<string, string> }) => ({
    fullPath: fullPath(location.path, location.query),
  }),
}

vi.stubGlobal('useRoute', () => route)
vi.stubGlobal('useRouter', () => router)

const mockApi = vi.mocked(consoleApi)

type Tail = ReturnType<typeof useLogTail>

function row(id: string, tsMs: number) {
  return { id, tsMs, level: 'info', kind: 'log', message: `m${id}` }
}

function page(
  logs: ReturnType<typeof row>[],
  nextCursor: string | null = null,
  hasMore = false
): LogPage {
  return { logs, nextCursor, hasMore }
}

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

async function flush() {
  for (let index = 0; index < 10; index++) await Promise.resolve()
}

function mountTail(options: Parameters<typeof useLogTail>[0]) {
  let tail!: Tail
  const Harness = defineComponent({
    setup() {
      tail = useLogTail(options)
      return () => h('div')
    },
  })
  const wrapper = mount(Harness)
  return {
    wrapper,
    get tail() {
      return tail
    },
  }
}

const options = {
  filterKeys: ['q', 'level', 'kind', 'since', 'until'] as const,
  url: (filters: string) => `/api/logs?limit=200&${filters}`,
  intervalMs: 1000,
}

beforeEach(() => {
  vi.useFakeTimers()
  route.path = '/logs'
  route.fullPath = '/logs'
  route.query = {}
  push.mockClear()
  mockApi.mockReset()
})

function mockHidden(hidden: boolean) {
  Object.defineProperty(document, 'hidden', { configurable: true, value: hidden })
}

afterEach(() => {
  vi.useRealTimers()
  mockHidden(false)
})

describe('useLogTail', () => {
  it('loads the newest page, tails after the newest id, pages older and returns to latest', async () => {
    const latest = page([row('3', 3000), row('2', 2000)], '2000:2')
    const tail = page([row('4', 4000)])
    const older = page([row('1', 1000)])
    mockApi.mockImplementation(async (url: string) => {
      if (url.includes('before=')) return older
      if (url.includes('afterId=')) return tail
      return latest
    })

    const { wrapper, tail: state } = mountTail(options)
    await flush()
    expect(mockApi).toHaveBeenCalledTimes(1)
    expect(state.logs.value.map((l) => l.id)).toEqual(['3', '2'])
    expect(state.nextCursor.value).toBe('2000:2')
    expect(state.historical.value).toBe(false)

    await vi.advanceTimersByTimeAsync(1000)
    expect(mockApi).toHaveBeenCalledTimes(2)
    expect(mockApi.mock.calls[1]![0]).toContain('afterId=3')
    expect(state.logs.value.map((l) => l.id)).toEqual(['4', '3', '2'])

    await state.load('older')
    const olderUrl = mockApi.mock.calls[2]![0]
    expect(olderUrl).toContain('before=2000%3A2')
    expect(state.historical.value).toBe(true)
    expect(state.logs.value.map((l) => l.id)).toEqual(['1'])
    expect(state.nextCursor.value).toBeNull()

    // Historical mode suspends the timer until Latest runs again.
    const callsAfterOlder = mockApi.mock.calls.length
    await vi.advanceTimersByTimeAsync(5000)
    expect(mockApi).toHaveBeenCalledTimes(callsAfterOlder)

    await state.load('latest')
    expect(state.historical.value).toBe(false)
    expect(state.logs.value.map((l) => l.id)).toEqual(['3', '2'])

    wrapper.unmount()
  })

  it('merges tail pages and caps the list at the configured limit', async () => {
    mockApi.mockResolvedValueOnce(page([row('3', 3000), row('2', 2000)], '2000:2'))
    mockApi.mockResolvedValueOnce(page([row('4', 4000), row('2', 2000)]))
    const { wrapper, tail: state } = mountTail({ ...options, limit: 2 })
    await flush()

    await vi.advanceTimersByTimeAsync(1000)
    // Row 2 arrives again; the id map keeps one copy and the list keeps the
    // two newest rows.
    expect(state.logs.value.map((l) => l.id)).toEqual(['4', '3'])
    expect(state.nextCursor.value).toBe('3000:3')

    wrapper.unmount()
  })

  it('ignores a response that settles after unmount', async () => {
    const pending = deferred<LogPage>()
    mockApi.mockReturnValue(pending.promise)
    const { wrapper, tail: state } = mountTail(options)
    await flush()
    expect(state.loading.value).toBe(true)

    wrapper.unmount()
    pending.resolve(page([row('1', 1000)]))
    await flush()
    await vi.advanceTimersByTimeAsync(5000)

    expect(state.logs.value).toEqual([])
    expect(state.fetchError.value).toBe('')
    expect(mockApi).toHaveBeenCalledTimes(1)
  })

  it('pauses tail polling while the tab is hidden and refreshes on return', async () => {
    mockApi.mockResolvedValue(page([row('2', 2000)]))
    const { wrapper } = mountTail(options)
    await flush()
    expect(mockApi).toHaveBeenCalledTimes(1)

    mockHidden(true)
    document.dispatchEvent(new Event('visibilitychange'))
    await vi.advanceTimersByTimeAsync(5000)
    expect(mockApi).toHaveBeenCalledTimes(1)

    mockHidden(false)
    document.dispatchEvent(new Event('visibilitychange'))
    await flush()
    expect(mockApi).toHaveBeenCalledTimes(2)
    expect(mockApi.mock.calls[1]![0]).toContain('afterId=2')

    wrapper.unmount()
  })

  it('decodes URL filters into the form and pushes edited filters back', async () => {
    route.query = { level: 'error', since: '1000' }
    route.fullPath = '/logs?level=error&since=1000'
    mockApi.mockResolvedValue(page([]))
    const { wrapper, tail: state } = mountTail(options)
    await flush()

    expect(state.form.level).toBe('error')
    expect(state.form.since).toBe(new Date(1000).toISOString().slice(0, -1))
    expect(mockApi.mock.calls[0]![0]).toContain('level=error&since=1000')

    state.form.q = 'boom'
    await state.applyFilters()
    expect(push).toHaveBeenCalledWith({
      path: '/logs',
      query: { level: 'error', since: '1000', q: 'boom' },
    })
    await flush()
    expect(mockApi.mock.calls.at(-1)![0]).toContain('q=boom&level=error&since=1000')

    wrapper.unmount()
  })
})
