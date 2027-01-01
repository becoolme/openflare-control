import { flushPromises, mount } from '@vue/test-utils'
import { computed, ref, watch, onScopeDispose } from 'vue'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import D1TimeTravel from '~/components/D1TimeTravel.vue'

/** Regression harness for the pending-op gate poll: a loadOps already in
 *  flight when the component unmounts must never arm another timer. */

const db = { database_id: 'db-1', team_id: 'team-1', cluster_id: 'cell-1', name: 'main' }
const pendingOp = {
  id: 'op-1',
  kind: 'QUERY',
  status: 'PENDING',
  created_at: '2026-01-01T00:00:00Z',
  payload: null,
  result: null,
}

function pendingOpsBody() {
  return { ops: [pendingOp] }
}

beforeEach(() => {
  vi.useFakeTimers()
  vi.stubGlobal('ref', ref)
  vi.stubGlobal('computed', computed)
  vi.stubGlobal('watch', watch)
  vi.stubGlobal('onScopeDispose', onScopeDispose)
  vi.stubGlobal('useRoute', () => ({ path: '/d1/db-1', query: {} }))
})

function mockHidden(hidden: boolean) {
  Object.defineProperty(document, 'hidden', { configurable: true, value: hidden })
}

afterEach(() => {
  vi.useRealTimers()
  mockHidden(false)
  vi.unstubAllGlobals()
})

describe('D1TimeTravel gate polling', () => {
  it('stops rescheduling once the component unmounts mid-flight', async () => {
    const calls: string[] = []
    // Every ops read resolves on demand so the in-flight window is exact.
    let resolvers: Array<(body: unknown) => void> = []
    const api = vi.fn((path: string) => {
      calls.push(path)
      return new Promise((resolve) => resolvers.push(resolve))
    })
    vi.stubGlobal('consoleApi', api)

    const wrapper = mount(D1TimeTravel, { props: { cell: 'cell-1', db } })
    // The immediate ops load is in flight; resolve it so the gate opens and
    // the quick first poll timer (800ms) arms.
    expect(api).toHaveBeenCalledTimes(1)
    resolvers.shift()?.(pendingOpsBody())
    await flushPromises()

    // Fire the first poll tick: a second loadOps goes in flight.
    vi.advanceTimersByTime(800)
    expect(api).toHaveBeenCalledTimes(2)

    // Unmount while that second read is still in flight, then let it finish.
    wrapper.unmount()
    resolvers.shift()?.(pendingOpsBody())
    await flushPromises()

    // However much time passes, no further ops read may ever fire.
    vi.advanceTimersByTime(60_000)
    await flushPromises()
    expect(api).toHaveBeenCalledTimes(2)
    expect(resolvers.length).toBe(0)
    resolvers = []
  })

  it('pauses gate polling while hidden and refreshes on return', async () => {
    const api = vi.fn(() => Promise.resolve(pendingOpsBody()))
    vi.stubGlobal('consoleApi', api)

    mount(D1TimeTravel, { props: { cell: 'cell-1', db } })
    await flushPromises()
    const initial = api.mock.calls.length

    mockHidden(true)
    document.dispatchEvent(new Event('visibilitychange'))
    vi.advanceTimersByTime(10_000)
    await flushPromises()
    expect(api.mock.calls.length).toBe(initial)

    mockHidden(false)
    document.dispatchEvent(new Event('visibilitychange'))
    await flushPromises()
    expect(api.mock.calls.length).toBe(initial + 1)
  })

  it('keeps polling while mounted and gated', async () => {
    const api = vi.fn(() => Promise.resolve(pendingOpsBody()))
    vi.stubGlobal('consoleApi', api)

    mount(D1TimeTravel, { props: { cell: 'cell-1', db } })
    await flushPromises()
    const initial = api.mock.calls.length
    vi.advanceTimersByTime(800)
    await flushPromises()
    vi.advanceTimersByTime(2_500)
    await flushPromises()
    expect(api.mock.calls.length).toBeGreaterThan(initial)
  })
})
