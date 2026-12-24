import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { computed, ref } from 'vue'
import type { WorkerDetail, WorkerInfo } from '~/composables/useConsoleApi'

const stateStore = new Map<string, ReturnType<typeof ref>>()
const cookieStore = new Map<string, ReturnType<typeof ref>>()

const routeQuery = ref<{ team?: string }>({})
vi.stubGlobal('useRoute', () => ({
  get query() {
    return routeQuery.value
  },
}))
vi.stubGlobal('computed', computed)
vi.stubGlobal('useState', (key: string, init: () => unknown) => {
  if (!stateStore.has(key)) stateStore.set(key, ref(init()))
  return stateStore.get(key)
})
vi.stubGlobal('useCookie', (key: string, options?: { default?: () => unknown }) => {
  if (!cookieStore.has(key)) cookieStore.set(key, ref(options?.default?.() ?? null))
  return cookieStore.get(key)
})

const fetchMock = vi.fn()
vi.stubGlobal('$fetch', fetchMock)

const api = await import('~/composables/useConsoleApi')

function worker(name: string): WorkerInfo {
  return {
    workerId: `team-1:${name}`,
    teamId: 'team-1',
    name,
    status: 'ACTIVE',
    activeVersionId: null,
    entrypoint: 'main.js',
    compatibilityDate: '2026-01-01',
    statusReason: null,
    deployedAt: null,
  }
}

function detailFor(name: string, versionId: string): WorkerDetail {
  return {
    worker: { ...worker(name), activeVersionId: versionId },
    versions: [{ versionId, status: 'ACTIVE', createdAt: '2026-01-01T00:00:00.000Z' }],
    vars: [],
    jsonVars: null,
    observability: null,
    cache: null,
    secretKeys: [],
    hostnames: [],
    queueConsumers: [],
    tailConsumers: [],
  }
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

describe('useWorkerDetail scoped state', () => {
  const calls: { url: string; deferred: ReturnType<typeof deferred> }[] = []

  beforeEach(() => {
    routeQuery.value = {}
    calls.length = 0
    stateStore.clear()
    cookieStore.clear()
    fetchMock.mockReset()
    fetchMock.mockImplementation((url: unknown) => {
      const next = deferred()
      calls.push({ url: String(url), deferred: next })
      return next.promise
    })
    api.useCellSelection().cellId.value = 'cell-1'
  })

  const workersPayload = () => ({ data: { workers: [worker('a'), worker('b')] } })
  const detailPayload = (name: string, versionId: string) => ({
    data: detailFor(name, versionId),
  })

  it('reads a team-qualified name directly and isolates its cache', async () => {
    routeQuery.value = { team: 'team-a' }
    const state = api.useWorkerDetail(ref('demo'))
    const read = state.refresh()
    expect(calls[0]!.url).toContain('/teams/team-a/workers/demo')
    routeQuery.value = { team: 'team-b' }
    calls[0]!.deferred.resolve(detailPayload('demo', 'a1'))
    await read
    expect(state.detail.value).toBeNull()
    const next = state.refresh()
    expect(calls[1]!.url).toContain('/teams/team-b/workers/demo')
    calls[1]!.deferred.resolve(detailPayload('demo', 'b1'))
    await next
    expect(state.detail.value?.worker.activeVersionId).toBe('b1')
  })

  it('rejects an ambiguous legacy URL without fetching either team', async () => {
    const state = api.useWorkerDetail(ref('demo'))
    const read = state.refresh()
    calls[0]!.deferred.resolve({
      data: { workers: [worker('demo'), { ...worker('demo'), teamId: 'other' }] },
    })
    await read
    expect(calls).toHaveLength(1)
    expect(state.error.value).toMatchObject({ message: expect.stringContaining('Multiple teams') })
    expect(state.detail.value).toBeNull()
  })

  it('never renders the previous worker while the next worker loads', async () => {
    const name = ref('a')
    const state = api.useWorkerDetail(name)

    const firstA = state.refresh()
    await flush()
    expect(calls).toHaveLength(1)

    name.value = 'b'
    expect(state.detail.value).toBeNull()
    const firstB = state.refresh()
    await flush()
    expect(calls).toHaveLength(2)

    calls[1]!.deferred.resolve(workersPayload())
    await flush()
    expect(calls).toHaveLength(3)
    expect(calls[2]!.url).toContain('/workers/b')
    calls[2]!.deferred.resolve(detailPayload('b', 'version-b'))
    await flush()
    expect(state.detail.value?.worker.name).toBe('b')

    // The slow read for A may still populate A's own cache entry, but it can
    // never overwrite the currently selected B scope.
    calls[0]!.deferred.resolve(workersPayload())
    await flush()
    if (calls[3]) calls[3].deferred.resolve(detailPayload('a', 'version-a'))
    await flush()
    await Promise.allSettled([firstA, firstB])
    expect(state.detail.value?.worker.name).toBe('b')
    expect(state.detail.value?.worker.activeVersionId).toBe('version-b')
  })

  it('a stale same-scope detail response cannot overwrite a newer refresh', async () => {
    const name = ref('a')
    const state = api.useWorkerDetail(name)

    const oldRefresh = state.refresh()
    await flush()
    calls[0]!.deferred.resolve(workersPayload())
    await flush()
    expect(calls).toHaveLength(2)
    expect(calls[1]!.url).toContain('/workers/a')

    const newRefresh = state.refresh()
    await flush()
    expect(calls).toHaveLength(3)
    calls[2]!.deferred.resolve(workersPayload())
    await flush()
    expect(calls).toHaveLength(4)

    calls[3]!.deferred.resolve(detailPayload('a', 'version-new'))
    await flush()
    expect(state.detail.value?.worker.activeVersionId).toBe('version-new')

    calls[1]!.deferred.resolve(detailPayload('a', 'version-stale'))
    await flush()
    await Promise.allSettled([oldRefresh, newRefresh])
    expect(state.detail.value?.worker.activeVersionId).toBe('version-new')
  })
})

afterAll(() => {
  vi.unstubAllGlobals()
})
